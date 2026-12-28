/**
 * Billing for AI requests that run inside the HTTP call (the code assistant's /ai/modify, the agent chat and the planner + builder
 * agents), on the same terms as a background modify job (aiCreationController.startJob, jobManager.createJob + commitWorker.settleJob):
 *  - before any AI work: the account must be signed in, may use the AI, and credits are HELD (billing/billingService.reserve, WP3): as
 *    many as the request's execution budget allows at most, as far as the balances go, but at least the estimate of an edit plus the
 *    usual safety buffer (MODIFY_ESTIMATED_TOKENS). The request's budget is capped at the hold, so it can never cost more than was held;
 *  - after the request succeeded: the tokens it really used (every OpenRouter call made for it) are charged from the hold once
 *    (billingService.settle), the project's own credits first, and the rest is returned. Unlimited accounts pay nothing. A failed or
 *    cancelled request returns the whole hold (billingService.release). A crash in between is finished by billing recovery;
 *  - a retried request with the same idempotency key never runs or charges twice, and an account that pays for credits runs one such
 *    request at a time (also not beside a background website job), so parallel requests cannot all pass the credit check before any
 *    of them is charged.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const BilledAIRequest = require('../../models/BilledAIRequest');
const usageService = require('./usageService');
const billing = require('./billingService');
const aiContext = require('../../utils/aiContext');
const logger = require('../../utils/logger');
const { AuthError, ConflictError } = require('../../utils/errors');

const aiConfig = require('../../config/aiConfig');

// AI_REQUEST_HEARTBEAT_MS, AI_REQUEST_STALE_MS and MODIFY_ESTIMATED_TOKENS are read from config/aiConfig (checked, documented defaults).
const HEARTBEAT_MS = () => aiConfig.number('AI_REQUEST_HEARTBEAT_MS');
// A request whose process stopped beating for this long (crash, restart) no longer blocks the account.
const STALE_MS = () => aiConfig.number('AI_REQUEST_STALE_MS');
const FEATURES = { modify: 'Website edit', 'agent-chat': 'AI agent', 'plan-build': 'AI agent: plan and build' };

/** The same estimate (with the safety buffer) a background modify job is checked against before it starts: the least a request holds. */
const estimatedCredits = () => billing.estimateCredits(aiConfig.number('MODIFY_ESTIMATED_TOKENS'));

const runningError = () => new ConflictError('Another AI request is still running for your account. Wait for it to finish, then try again.', 'AI_REQUEST_RUNNING');

async function claim({ userId, projectId, kind, idempotencyKey, exclusive }) {
  const key = idempotencyKey ? `${userId}:${kind}:${String(idempotencyKey).slice(0, 200)}` : `${userId}:${kind}:${crypto.randomUUID()}`;
  // The one-request-at-a-time rule is the unique index one_active_paid_request: it must exist before the first claim (Mongoose builds
  // indexes in the background after start-up; init() waits for them once and is free afterwards).
  await BilledAIRequest.init();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await BilledAIRequest.create({ key, userId, projectId: projectId || null, kind, exclusive });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const same = await BilledAIRequest.findOne({ key }).lean();
      if (same) {
        throw new ConflictError(same.status === 'active'
          ? 'This request is already running. Wait for it to finish.'
          : 'This request was already processed. It was not run or charged again.', 'DUPLICATE_REQUEST');
      }
      const running = await BilledAIRequest.findOne({ userId, status: 'active', exclusive: true }).lean();
      if (!running) continue; // it finished meanwhile
      if (Date.now() - new Date(running.heartbeatAt).getTime() <= STALE_MS()) throw runningError();
      await BilledAIRequest.updateOne({ _id: running._id, status: 'active', heartbeatAt: running.heartbeatAt }, { $set: { status: 'abandoned', finishedAt: new Date(), error: 'The request stopped responding.', errorCode: 'REQUEST_ABANDONED' } });
    }
  }
  throw runningError();
}

/** The failure's own code (AppError codes such as AI_BUDGET_EXHAUSTED); null when the error has none. */
const codeOf = (error) => (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : null);

async function finish(id, fields) {
  await BilledAIRequest.updateOne({ _id: id, status: 'active' }, { $set: { ...fields, finishedAt: new Date() } }).catch((error) => logger.warn(`AI request ${id} could not be closed: ${error.message}`));
}

/** True when this account (in this project) has a paid AI request running; used by jobConcurrency for background jobs. */
async function hasActiveRequest(userId, { ignoreId = null } = {}) {
  if (!userId) return false;
  const filter = { userId, status: 'active', exclusive: true, heartbeatAt: { $gte: new Date(Date.now() - STALE_MS()) } };
  if (ignoreId) filter._id = { $ne: ignoreId };
  return Boolean(await BilledAIRequest.exists(filter));
}

/**
 * Claims and checks a billed AI request BEFORE any AI work or any response is sent. Throws AuthError (401), PlanLimitError (403),
 * ConflictError (409: duplicate key or another request running). Returns a handle whose run(operation) does the work, then charges
 * once on success; abort(error) closes a claimed request that will not run.
 */
async function begin({ userId, projectId = null, kind, idempotencyKey = null }) {
  if (!userId) throw new AuthError('Log in to use the AI.');
  const unlimited = await usageService.hasUnlimitedCredits(userId, { projectId });
  const request = await claim({ userId, projectId, kind, idempotencyKey, exclusive: !unlimited });
  try {
    // Checked while holding the claim, so a second request of this account cannot pass the same check before this one is charged.
    await require('./jobConcurrency').assertCanStart(userId, 'website', { ignoreRequestId: request._id });
  } catch (error) {
    await finish(request._id, { status: 'failed', error: String(error.message || error).slice(0, 500), errorCode: codeOf(error) });
    throw error;
  }

  const ref = `req:${request._id}`;
  const profile = kind === 'plan-build' ? 'build' : 'edit';
  const executionBudget = require('../ai/executionBudget');
  let held;
  try {
    const ceiling = Math.min(executionBudget.limitsFor(profile).maxCredits, require('../../config/billingConfig').billingSettings().maxCreditsPerOperation);
    const least = Math.min(estimatedCredits(), ceiling);
    held = await billing.reserve({ ref, userId, projectId, operation: kind, credits: ceiling, minCredits: least });
    await BilledAIRequest.updateOne({ _id: request._id }, { $set: { billingRef: ref } });
  } catch (error) {
    await finish(request._id, { status: 'failed', error: String(error.message || error).slice(0, 500), errorCode: codeOf(error) });
    throw error;
  }

  let settled = false;
  const abort = async (error) => {
    if (settled) return;
    settled = true;
    await billing.release(ref, `not run: ${error?.code || error?.message || 'aborted'}`).catch((releaseError) => logger.error(`AI request ${request._id}: release failed (${releaseError.message}); recovery will retry.`));
    await finish(request._id, { status: 'failed', error: String(error?.message || 'Not run').slice(0, 500), errorCode: codeOf(error) });
  };

  const run = async (operation) => {
    if (settled) throw new ConflictError('This request was already closed.', 'DUPLICATE_REQUEST');
    const meter = billing.newMeter();
    const beat = setInterval(() => {
      BilledAIRequest.updateOne({ _id: request._id, status: 'active' }, { $set: { heartbeatAt: new Date() } }).catch(() => {});
    }, HEARTBEAT_MS());
    beat.unref?.();
    // The request's AI execution budget (services/ai/executionBudget): an edit or a chat message uses the edit limits, plan-and-build
    // (a planner and one builder call per task) the build limits; either is capped at the credits held for it.
    const cap = held.unlimited ? null : { maxCredits: held.reservedCredits, maxTokens: Math.min(executionBudget.limitsFor(profile).maxTokens, held.reservedCredits * require('./plans').TOKENS_PER_CREDIT) };
    const budget = new executionBudget.ExecutionBudget({ profile, label: String(request._id), limits: cap });
    try {
      let result;
      try {
        result = await aiContext.run({ userId, projectId: projectId || undefined, feature: FEATURES[kind], billingRef: ref, billingCategory: kind }, () =>
          billing.withMeter(() => executionBudget.runWithBudget(budget, () => executionBudget.runWithDefaultTask('other', operation)), meter));
      } catch (error) {
        settled = true;
        await billing.noteUsage(ref, meter).catch(() => {});
        await billing.release(ref, `failed: ${error?.code || error?.message}`).catch((releaseError) => logger.error(`AI request ${request._id}: release failed (${releaseError.message}); recovery will retry.`));
        await finish(request._id, { status: 'failed', tokens: meter.tokens, error: String(error?.message || error).slice(0, 500), errorCode: codeOf(error) });
        throw error;
      }
      settled = true;
      // Usage first, then the request is completed, then settled: recovery settles a completed request whose settlement was interrupted.
      await billing.noteUsage(ref, meter);
      await finish(request._id, { status: 'completed', tokens: meter.tokens, creditChargedAt: new Date() });
      let credits = 0;
      try {
        const done = await billing.settle(ref, { measured: meter });
        credits = done.chargedCredits || 0;
        await BilledAIRequest.updateOne({ _id: request._id }, { $set: { creditsCharged: credits } });
      } catch (error) {
        logger.error(`AI request ${request._id}: settlement failed (${error.message}); billing recovery will settle it.`);
      }
      return { result, tokens: meter.tokens, credits, requestId: String(request._id), aiBudget: budget.summary() };
    } finally {
      clearInterval(beat);
      // What the request used of its budget (calls by kind, tokens, models, fallbacks, why it stopped) stays on its record.
      await BilledAIRequest.updateOne({ _id: request._id }, { $set: { aiBudget: budget.summary() } }).catch(() => {});
    }
  };

  return { requestId: String(request._id), run, abort };
}

/** Billing recovery: a request reservation is settled when the request completed, released when it failed or vanished. */
billing.registerResolver('req', async (reservation) => {
  const id = String(reservation._id).slice(4);
  const request = mongoose.isValidObjectId(id) ? await BilledAIRequest.findById(id).select('status heartbeatAt').lean() : null;
  if (!request) return 'release';
  if (request.status === 'completed') return 'settle';
  if (request.status === 'active' && Date.now() - new Date(request.heartbeatAt).getTime() <= STALE_MS()) return 'wait';
  return 'release';
});

/** The idempotency key a client sent (header or body), if any. */
const keyFrom = (req) => req.get?.('Idempotency-Key') || req.body?.idempotencyKey || null;

module.exports = { begin, hasActiveRequest, keyFrom, estimatedCredits };
