/**
 * Credit reservation and settlement for every paid AI operation (WP3). The ledger (CreditTransaction) stays the financial source of truth:
 * this service only decides WHEN credits move, and every move is a ledger row with an idempotency key derived from the reservation.
 *
 * Lifecycle (see models/CreditReservation):
 *   reserve(ref, credits)   holds credits BEFORE any provider call: the project's own balance first (an idempotent entry in
 *                           Project.creditHolds), then the account (one guarded atomic ledger change, key `reserve:<ref>`). Too few
 *                           credits → PlanLimitError and nothing is held. Also takes the credits from the account's daily allowance.
 *   settle(ref, usage)      the operation succeeded: charge = credits for the tokens really used (or the fixed price), never more than the
 *                           hold; the rest is returned (key `release:<ref>`). Usage above the hold is absorbed by the platform and recorded.
 *   release(ref, reason)    the operation failed or was abandoned: the whole hold is returned. Users are not charged for failures; the
 *                           provider cost of the failed calls is still recorded (OpenRouterCall) and counted against the spend limits.
 *   recover()               finishes interrupted reservations after crashes, lease loss or restarts (resolvers say whether the work
 *                           behind a reservation completed).
 *
 * MongoDB runs standalone here (no multi-document transactions), so correctness comes from compare-and-set on the reservation status plus
 * idempotent ledger keys: each step can be repeated safely, and only one worker wins each transition.
 */
const mongoose = require('mongoose');
const CreditReservation = require('../../models/CreditReservation');
const CreditTransaction = require('../../models/CreditTransaction');
const Project = require('../../models/Project');
const ledger = require('../admin/creditLedgerService');
const spendGuard = require('./spendGuard');
const { billingSettings } = require('../../config/billingConfig');
const { creditsForTokens, TOKENS_PER_CREDIT } = require('./plans');
const { ValidationError, ConflictError } = require('../../utils/errors');
const aiContext = require('../../utils/aiContext');
const logger = require('../../utils/logger');

const usage = () => require('./usageService');
const STALE_TRANSITION_MS = 2 * 60 * 1000;

/** A fresh usage meter: openrouterCallLog adds every provider call made inside it (tokens, cost, models). */
function newMeter() {
  return { tokens: 0, calls: 0, costUsd: 0, unknownCostCalls: 0, requestedModels: [], servedModels: [], fallbacks: 0 };
}

/** Runs fn(meter) with a usage meter in the AI context (nested meters both count the call). */
function withMeter(fn, meter = newMeter()) {
  const outer = aiContext.get().tokenMeters || [];
  return aiContext.run({ tokenMeter: meter, tokenMeters: [...outer, meter] }, () => fn(meter));
}

const meterUsage = (meter) => ({
  calls: meter?.calls || 0, tokens: meter?.tokens || 0, costUsd: Math.round((meter?.costUsd || 0) * 1e6) / 1e6, unknownCostCalls: meter?.unknownCostCalls || 0,
  requestedModels: [...new Set(meter?.requestedModels || [])].slice(0, 20), servedModels: [...new Set(meter?.servedModels || [])].slice(0, 20), fallbacks: meter?.fallbacks || 0
});

function cleanCredits(credits, settings) {
  const value = Number(credits);
  if (!Number.isInteger(value) || value < 1) throw new ValidationError('A reservation must be a whole number of credits of at least 1.');
  if (value > settings.maxCreditsPerOperation) {
    const error = new (usage().PlanLimitError)(`This operation would need ${value} credits, more than the ${settings.maxCreditsPerOperation} allowed for a single operation.`);
    error.code = 'AI_OPERATION_TOO_LARGE';
    throw error;
  }
  return value;
}

const oid = (value) => (value && mongoose.isValidObjectId(value) ? new mongoose.Types.ObjectId(String(value)) : null);

/** Holds up to `credits` of the project's own balance for `ref` (idempotent); returns how many it holds. */
async function holdProject(projectId, ref, credits) {
  const id = oid(projectId);
  if (!id) return 0;
  const after = await Project.collection.findOneAndUpdate(
    { _id: id, creditBalance: { $gt: 0 }, 'creditHolds.ref': { $ne: ref } },
    [
      { $set: { __take: { $min: ['$creditBalance', credits] } } },
      { $set: { creditBalance: { $subtract: ['$creditBalance', '$__take'] }, creditHolds: { $concatArrays: [{ $ifNull: ['$creditHolds', []] }, [{ ref, credits: '$__take' }]] } } },
      { $unset: '__take' }
    ],
    { returnDocument: 'after', projection: { creditHolds: 1 } }
  );
  const doc = after?.value !== undefined && after?.ok !== undefined ? after.value : after; // driver result shape differs by version
  const source = doc || await Project.collection.findOne({ _id: id }, { projection: { creditHolds: 1 } });
  return Number((source?.creditHolds || []).find((h) => h.ref === ref)?.credits || 0);
}

/** Returns `credits` of the project's hold for `ref` to its balance and drops the hold (idempotent: only if the hold is still there). */
async function returnProject(projectId, ref, credits) {
  const id = oid(projectId);
  if (!id) return;
  await Project.collection.updateOne(
    { _id: id, 'creditHolds.ref': ref },
    [{ $set: { creditBalance: { $add: [{ $ifNull: ['$creditBalance', 0] }, credits] }, creditHolds: { $filter: { input: '$creditHolds', cond: { $ne: ['$$this.ref', ref] } } } } }]
  );
}

const keyOf = (phase, ref) => `${phase}:${ref}`.slice(0, 120);

/**
 * Reserves `credits` for operation `ref`. Idempotent: the same ref returns the existing reservation (for the same account).
 * pricing 'tokens' charges what the tokens cost (up to the hold); 'fixed' charges exactly the reserved amount on success.
 */
async function reserve({ ref, userId, projectId = null, operation, credits, minCredits = null, pricing = 'tokens', ttlMs = null }) {
  if (!ref || !userId || !operation) throw new ValidationError('A reservation needs a reference, an account and an operation.');
  const settings = billingSettings();
  const amount = cleanCredits(credits, settings);
  // minCredits < credits makes a flexible hold: as much as the balances have, up to `credits`, but never less than minCredits (the
  // caller then caps the work's execution budget at what was really held, so it cannot use more than it paid for).
  const least = minCredits === null ? amount : Math.min(amount, cleanCredits(minCredits, settings));
  const existing = await CreditReservation.findById(ref).lean();
  if (existing) {
    if (String(existing.userId) !== String(userId)) throw new ConflictError('This billing reference belongs to another account.', 'BILLING_REF_CONFLICT');
    return { ...existing, duplicate: true };
  }
  const unlimited = await usage().hasUnlimitedCredits(userId, { projectId });
  let doc;
  try {
    doc = await CreditReservation.create({ _id: ref, userId, projectId: oid(projectId), operation, pricing, unlimited, reservedCredits: amount, status: 'RESERVING', expiresAt: new Date(Date.now() + (ttlMs || settings.reservationTtlMs)) });
  } catch (error) {
    if (error?.code === 11000) return { ...(await CreditReservation.findById(ref).lean()), duplicate: true };
    throw error;
  }
  if (unlimited) {
    return CreditReservation.findOneAndUpdate({ _id: ref, status: 'RESERVING' }, { $set: { status: 'RESERVED' } }, { new: true }).lean();
  }
  let dailyHeld = false;
  let fromProject = 0;
  try {
    // The monthly token allowance (existing plan rule) still applies; it is a read, the credit hold below is the atomic part.
    if (!(await projectHas(projectId, amount))) await usage().assertCanUseAI(userId, { projectId });
    dailyHeld = await spendGuard.holdUserCredits(userId, amount, settings);
    if (!dailyHeld) throw new spendGuard.SpendLimitError(`You have reached your daily limit of ${settings.userDailyCredits} AI credits. It resets at midnight UTC.`, 'AI_USER_DAILY_CREDITS');
    fromProject = await holdProject(projectId, ref, amount);
    let fromUser = 0;
    const need = amount - fromProject;
    for (let attempt = 0; need > 0 && attempt < 3; attempt += 1) {
      // The ledger change itself is guarded (balance >= amount, atomically); the read only sizes a flexible hold.
      const take = least === amount ? need : Math.min(need, await accountBalance(userId));
      if (fromProject + take < least) break;
      try {
        await ledger.applyChange({ userId, amount: -take, type: 'CREDIT_USAGE', reason: `Credits held for AI ${operation}`, idempotencyKey: keyOf('reserve', ref), projectId: projectId || undefined, meta: { reservation: ref, phase: 'hold', operation } });
        fromUser = take;
        break;
      } catch (error) {
        if (!(error instanceof ValidationError && /Not enough credits/.test(error.message))) throw error;
        if (least === amount) break;
      }
    }
    if (fromProject + fromUser < least) {
      throw new (usage().PlanLimitError)(`This needs ${least === amount ? '' : 'at least '}${least} credits${fromProject ? ` (${fromProject} available from the project)` : ''} and your balance cannot cover it. Buy more credits or upgrade your plan.`);
    }
    const held = fromProject + fromUser;
    if (held < amount) { await spendGuard.holdUserCredits(userId, -(amount - held), settings).catch(() => {}); }
    return await CreditReservation.findOneAndUpdate({ _id: ref, status: 'RESERVING' }, { $set: { status: 'RESERVED', reservedCredits: held, 'held.project': fromProject, 'held.user': fromUser } }, { new: true }).lean();
  } catch (error) {
    // Nothing may stay held for a reservation that could not be completed.
    await returnProject(projectId, ref, fromProject).catch(() => {});
    if (dailyHeld) await spendGuard.holdUserCredits(userId, -amount, settings).catch(() => {});
    const partial = await CreditTransaction.findOne({ idempotencyKey: keyOf('reserve', ref), status: 'completed' }).lean().catch(() => null);
    if (partial) await ledger.applyChange({ userId, amount: -Number(partial.amount), type: 'CREDIT_REFUND', reason: `Credits returned for AI ${operation} (not started)`, idempotencyKey: keyOf('release', ref), grant: false, meta: { reservation: ref, phase: 'return' } }).catch(() => {});
    await CreditReservation.updateOne({ _id: ref, status: 'RESERVING' }, { $set: { status: 'RELEASED', outcome: `refused: ${error.code || error.message}`.slice(0, 200), settledAt: new Date() } }).catch(() => {});
    void doc;
    throw error;
  }
}

async function accountBalance(userId) {
  const user = await require('../../models/User').findById(userId).select('credits subscription.creditsRemaining').lean();
  return Math.max(0, Math.floor(Number(user?.subscription?.creditsRemaining ?? user?.credits ?? 0)));
}

async function projectHas(projectId, amount) {
  const id = oid(projectId);
  if (!id) return false;
  const p = await Project.collection.findOne({ _id: id }, { projection: { creditBalance: 1 } });
  return Number(p?.creditBalance || 0) >= amount;
}

/** Stores the usage measured so far on an open reservation (used by recovery if the process dies before settling). */
async function noteUsage(ref, measured) {
  if (!ref || !measured) return;
  await CreditReservation.updateOne({ _id: ref, status: { $in: ['RESERVED', 'RESERVING'] } }, { $set: { usage: meterUsage(measured) } });
}

/**
 * Settles a successful operation. `measured` is a usage meter (or the stored usage); `fixedCredits` overrides token pricing.
 * Idempotent: a settled reservation returns as is; a released one cannot be charged.
 */
async function settle(ref, { measured = null, fixedCredits = null, outcome = 'completed' } = {}) {
  let doc = await CreditReservation.findById(ref).lean();
  if (!doc) throw new ValidationError(`No credit reservation ${ref}.`);
  if (doc.status === 'SETTLED') return doc;
  if (['RELEASING', 'RELEASED'].includes(doc.status)) throw new ConflictError('This operation was already released and cannot be charged.', 'BILLING_ALREADY_RELEASED');
  const used = measured ? meterUsage(measured) : doc.usage;
  if (doc.status !== 'SETTLING') {
    doc = await CreditReservation.findOneAndUpdate({ _id: ref, status: 'RESERVED' }, { $set: { status: 'SETTLING', usage: used }, $inc: { attempts: 1 } }, { new: true }).lean();
    if (!doc) return settleRetry(ref);
  } else {
    await CreditReservation.updateOne({ _id: ref }, { $inc: { attempts: 1 } });
  }
  const amount = doc.reservedCredits;
  const due = fixedCredits !== null ? Number(fixedCredits)
    : doc.pricing === 'fixed' ? amount
      : (used?.calls || used?.tokens) ? creditsForTokens(used.tokens) : 0;
  const charge = doc.unlimited ? 0 : Math.min(due, amount);
  const uncovered = doc.unlimited ? 0 : Math.max(0, due - amount);
  const fromProject = Math.min(charge, doc.held?.project || 0);
  const fromUser = Math.min(charge - fromProject, doc.held?.user || 0);
  try {
    if (!doc.unlimited) {
      await returnProject(doc.projectId, ref, (doc.held?.project || 0) - fromProject);
      const back = (doc.held?.user || 0) - fromUser;
      if (back > 0) await ledger.applyChange({ userId: doc.userId, amount: back, type: 'CREDIT_REFUND', reason: `Unused credits returned for AI ${doc.operation}`, idempotencyKey: keyOf('release', ref), grant: false, projectId: doc.projectId || undefined, meta: { reservation: ref, phase: 'return', operation: doc.operation } });
      if (fromProject > 0) await ledger.recordProjectUsage({ userId: doc.userId, projectId: doc.projectId, previousBalance: fromProject, newBalance: 0, reason: `AI ${doc.operation} (paid from the project's credits)` });
    }
  } catch (error) {
    await CreditReservation.updateOne({ _id: ref }, { $set: { lastError: String(error.message).slice(0, 300) } }).catch(() => {});
    throw error; // stays SETTLING: recovery retries (every step above is idempotent)
  }
  const done = await CreditReservation.findOneAndUpdate(
    { _id: ref, status: 'SETTLING' },
    { $set: { status: 'SETTLED', chargedCredits: charge, refundedCredits: amount - charge, uncoveredCredits: uncovered, outcome, settledAt: new Date(), lastError: '' } },
    { new: true }
  ).lean();
  if (!done) return CreditReservation.findById(ref).lean();
  if (!doc.unlimited && amount - charge > 0) await spendGuard.holdUserCredits(doc.userId, -(amount - charge)).catch(() => {});
  if (uncovered > 0) logger.warn(`Billing ${ref}: ${uncovered} credit(s) of usage above the hold were absorbed by the platform.`);
  return done;
}

async function settleRetry(ref) {
  const doc = await CreditReservation.findById(ref).lean();
  if (doc?.status === 'SETTLED') return doc;
  if (doc?.status === 'SETTLING') return settle(ref);
  throw new ConflictError(`The credit reservation ${ref} is ${doc?.status || 'missing'} and cannot be settled.`, 'BILLING_BAD_STATE');
}

/** Returns the whole hold of a failed or abandoned operation. Idempotent; a settled reservation is never released. */
async function release(ref, reason = 'failed') {
  let doc = await CreditReservation.findById(ref).lean();
  if (!doc) return null;
  if (doc.status === 'RELEASED') return doc;
  if (['SETTLING', 'SETTLED'].includes(doc.status)) return doc; // the work succeeded: settlement owns it
  if (doc.status !== 'RELEASING') {
    doc = await CreditReservation.findOneAndUpdate({ _id: ref, status: { $in: ['RESERVED', 'RESERVING'] } }, { $set: { status: 'RELEASING', outcome: String(reason).slice(0, 200) }, $inc: { attempts: 1 } }, { new: true }).lean();
    if (!doc) return release(ref, reason);
  }
  try {
    if (!doc.unlimited) {
      // What was really taken: the project's hold entry, and the account's `reserve:` ledger row (RESERVING may have stopped half way).
      const project = oid(doc.projectId) ? await Project.collection.findOne({ _id: oid(doc.projectId) }, { projection: { creditHolds: 1 } }) : null;
      const heldProject = Number((project?.creditHolds || []).find((h) => h.ref === ref)?.credits || 0);
      await returnProject(doc.projectId, ref, heldProject);
      const hold = await CreditTransaction.findOne({ idempotencyKey: keyOf('reserve', ref) }).lean();
      if (hold?.status === 'pending') throw new Error('LEDGER_PENDING: the hold\'s ledger row is pending; an administrator must check this reservation.');
      const heldUser = hold?.status === 'completed' ? -Number(hold.amount) : 0;
      if (heldUser > 0) await ledger.applyChange({ userId: doc.userId, amount: heldUser, type: 'CREDIT_REFUND', reason: `Credits returned for AI ${doc.operation} (${String(reason).slice(0, 80)})`, idempotencyKey: keyOf('release', ref), grant: false, projectId: doc.projectId || undefined, meta: { reservation: ref, phase: 'return', operation: doc.operation } });
    }
  } catch (error) {
    await CreditReservation.updateOne({ _id: ref }, { $set: { lastError: String(error.message).slice(0, 300) } }).catch(() => {});
    throw error;
  }
  const done = await CreditReservation.findOneAndUpdate({ _id: ref, status: 'RELEASING' }, { $set: { status: 'RELEASED', refundedCredits: doc.reservedCredits, settledAt: new Date(), lastError: '' } }, { new: true }).lean();
  if (done && !doc.unlimited) await spendGuard.holdUserCredits(doc.userId, -doc.reservedCredits).catch(() => {});
  return done || CreditReservation.findById(ref).lean();
}

/**
 * Runs `fn(meter)` as one billed operation: reserve → run (inside a usage meter and an execution budget) → settle on success,
 * release on failure. Returns fn's result. `credits` is the most the operation may cost.
 */
async function runBilled({ ref, userId, projectId = null, operation, credits, pricing = 'tokens', budget = 'edit', chargeIf = null }, fn) {
  const run = await holdThenRun({ ref, userId, projectId, operation, credits, pricing, budget, chargeIf });
  return run(fn);
}

/** Holds the credits now and returns run(fn), which does the billed work (settle on success, release on failure). */
async function holdThenRun({ ref, userId, projectId = null, operation, credits, pricing = 'tokens', budget = 'edit', chargeIf = null }) {
  const executionBudget = require('../ai/executionBudget');
  // Token-priced work holds what its execution budget allows at most (as far as the balances go, but at least the estimate `credits`),
  // and its budget is then capped at the hold: it can never use more credits than were held, so nothing is left unpaid.
  const ceiling = Math.min(executionBudget.limitsFor(budget).maxCredits, billingSettings().maxCreditsPerOperation);
  const flexible = pricing === 'tokens' && ceiling > credits;
  const held = await reserve({ ref, userId, projectId, operation, credits: flexible ? ceiling : credits, minCredits: flexible ? credits : null, pricing });
  // A repeated idempotency key must never run the work again unbilled (or bill it twice).
  if (held?.duplicate) throw new ConflictError('This request was already received (same idempotency key).', 'DUPLICATE_REQUEST');
  const cap = held.unlimited ? null : { maxCredits: held.reservedCredits, maxTokens: Math.min(executionBudget.limitsFor(budget).maxTokens, held.reservedCredits * TOKENS_PER_CREDIT) };
  const runWithBudget = (options, work) => executionBudget.runWithBudget(new executionBudget.ExecutionBudget({ ...options, limits: cap }), work);
  return (fn) => runHeld({ ref, userId, projectId, budget, chargeIf, held, runWithBudget }, fn);
}

async function runHeld({ ref, userId, projectId, budget, chargeIf, held, runWithBudget }, fn) {
  const meter = newMeter();
  let result;
  try {
    result = await aiContext.run({ userId: String(userId), projectId: projectId ? String(projectId) : undefined, billingRef: ref }, () =>
      withMeter(() => runWithBudget({ profile: budget, label: ref }, () => fn(meter)), meter));
  } catch (error) {
    await noteUsage(ref, meter).catch(() => {});
    await release(ref, `failed: ${error.code || error.message}`).catch((releaseError) => logger.error(`Billing ${ref}: release failed (${releaseError.message}); recovery will retry.`));
    throw error;
  }
  if (chargeIf && !chargeIf(result)) {
    // The user did not get what was paid for (e.g. a degraded fallback): nothing is charged; the provider cost stays recorded.
    await noteUsage(ref, meter).catch(() => {});
    await release(ref, 'not charged: result degraded').catch((error) => logger.error(`Billing ${ref}: release failed (${error.message}); recovery will retry.`));
    return { result, billing: { charged: 0, reserved: held.reservedCredits, refunded: held.reservedCredits } };
  }
  try {
    const settled = await settle(ref, { measured: meter });
    return { result, billing: { charged: settled.chargedCredits, reserved: settled.reservedCredits, refunded: settled.refundedCredits } };
  } catch (error) {
    // The work is done and its credits are held: recovery settles it. The user keeps the result; the charge cannot escape.
    await noteUsage(ref, meter).catch(() => {});
    logger.error(`Billing ${ref}: settlement failed (${error.message}); recovery will settle it.`);
    return { result, billing: { pending: true } };
  }
}

/** Estimated credits for an operation from a token estimate, with the configured safety buffer. */
function estimateCredits(tokens) {
  const buffer = Number.parseFloat(process.env.ESTIMATE_BUFFER_PERCENT);
  const factor = 1 + (Number.isFinite(buffer) && buffer >= 0 ? buffer / 100 : 0.3);
  return Math.max(1, Math.ceil((Number(tokens) || 0) * factor / TOKENS_PER_CREDIT));
}

// ---- Recovery -------------------------------------------------------------------------------------------------------------------
const resolvers = new Map();
/** prefix → async (reservation) => 'settle' | 'release' | 'wait' (does the work behind this reservation exist, and did it complete?) */
function registerResolver(prefix, fn) { resolvers.set(prefix, fn); }

async function recover({ now = new Date(), limit = 200 } = {}) {
  const stale = new Date(now.getTime() - STALE_TRANSITION_MS);
  const report = { settled: 0, released: 0, waiting: 0, failed: 0 };
  const rows = await CreditReservation.find({ $or: [
    { status: { $in: ['RESERVING', 'SETTLING', 'RELEASING'] }, updatedAt: { $lt: stale } },
    { status: 'RESERVED', expiresAt: { $lt: now } }
  ] }).limit(limit).lean();
  for (const row of rows) {
    try {
      if (row.status === 'SETTLING') { await settle(row._id); report.settled += 1; continue; }
      if (row.status === 'RESERVING' || row.status === 'RELEASING') { await release(row._id, row.outcome || 'interrupted'); report.released += 1; continue; }
      const resolver = resolvers.get(String(row._id).split(':')[0]);
      const verdict = resolver ? await resolver(row) : 'release';
      if (verdict === 'settle') { await settle(row._id, { outcome: 'completed (recovered)' }); report.settled += 1; }
      else if (verdict === 'wait') { await CreditReservation.updateOne({ _id: row._id, status: 'RESERVED' }, { $set: { expiresAt: new Date(now.getTime() + billingSettings().reservationTtlMs) } }); report.waiting += 1; }
      else { await release(row._id, 'abandoned (recovered)'); report.released += 1; }
    } catch (error) {
      report.failed += 1;
      logger.error(`Billing recovery of ${row._id} failed: ${error.message}`);
      await require('../admin/notificationService').create({ type: 'BILLING', severity: 'critical', title: 'A credit reservation could not be finished', message: `${row._id}: ${error.message}`.slice(0, 500), data: { reservation: row._id }, dedupeKey: `billing-recovery:${row._id}` });
    }
  }
  return report;
}

module.exports = { reserve, settle, release, runBilled, holdThenRun, noteUsage, recover, registerResolver, newMeter, withMeter, meterUsage, estimateCredits, keyOf };
