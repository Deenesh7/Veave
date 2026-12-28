/**
 * Platform and per-account AI spending limits (WP3 / F-COST4), enforced in the database so every app instance shares them.
 *
 * Every paid provider call is admitted by admitCall() BEFORE it is sent, and finished with ticket.finish() when its answer (or error)
 * arrives:
 *   1. the emergency stop is checked (AI_EMERGENCY_STOP, or the admin switch stored in PlatformSetting `aiEmergencyStop`);
 *   2. for each counter that applies (platform day, platform month, the account's day, the model's day, the category's day) a hold of
 *      AI_CALL_RESERVE_USD is added with ONE conditional update: it succeeds only if confirmed + estimated + held + this hold still
 *      fits the limit. If any counter refuses, the holds already taken are returned and the call is refused. Concurrent calls
 *      therefore cannot together pass a limit (each needs room for its own hold);
 *   3. finish() returns the hold and adds the real cost: the provider's `usage.cost` when reported (confirmed), otherwise
 *      AI_UNKNOWN_CALL_COST_USD (estimated). Estimated cost counts against budgets but is never charged to a user.
 * Threshold alerts (AI_BUDGET_ALERT_PERCENTS) are raised once per counter and period.
 */
const mongoose = require('mongoose');
const AiSpendCounter = require('../../models/AiSpendCounter');
const { billingSettings } = require('../../config/billingConfig');
const { AppError } = require('../../utils/errors');
const logger = require('../../utils/logger');

class SpendLimitError extends AppError {
  constructor(message, code = 'AI_SPEND_LIMIT', details = null) {
    super(message, 429);
    this.code = code;
    if (details) this.details = details;
  }
}

const EMERGENCY_KEY = 'aiEmergencyStop';
const day = (now) => now.toISOString().slice(0, 10);
const month = (now) => now.toISOString().slice(0, 7);
const endOfDay = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2));
const endOfMonth = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1));
const safe = (value) => String(value || '').replace(/[^\w./:@-]/g, '_').slice(0, 120);
const round = (value) => Math.round(Number(value || 0) * 1e6) / 1e6;

/** The counters a call by `userId` to `model` in `category` is held against, with their limits. */
function countersFor({ userId, model, category }, settings, now = new Date()) {
  const list = [
    { key: `platform:day:${day(now)}`, limit: settings.platformDailyUsd, label: 'the platform\'s daily AI budget', scope: 'platform', expiresAt: endOfDay(now) },
    { key: `platform:month:${month(now)}`, limit: settings.platformMonthlyUsd, label: 'the platform\'s monthly AI budget', scope: 'platform', expiresAt: endOfMonth(now) }
  ];
  if (userId) list.push({ key: `user:${safe(userId)}:day:${day(now)}`, limit: settings.userDailyUsd, label: 'your daily AI limit', scope: 'user', expiresAt: endOfDay(now) });
  if (model && settings.modelDailyUsd[model]) list.push({ key: `model:${safe(model)}:day:${day(now)}`, limit: settings.modelDailyUsd[model], label: `the daily budget of model ${model}`, scope: 'model', expiresAt: endOfDay(now) });
  if (category && settings.categoryDailyUsd[category]) list.push({ key: `category:${safe(category)}:day:${day(now)}`, limit: settings.categoryDailyUsd[category], label: `the daily budget of ${category}`, scope: 'category', expiresAt: endOfDay(now) });
  return list;
}

async function ensure(counter) {
  await AiSpendCounter.updateOne({ _id: counter.key }, { $setOnInsert: { expiresAt: counter.expiresAt } }, { upsert: true }).catch((error) => {
    if (error?.code !== 11000) throw error; // a concurrent upsert created it first
  });
}

/** Adds `amount` to the hold of `counter` only if it still fits; true when taken. */
async function hold(counter, amount) {
  await ensure(counter);
  const taken = await AiSpendCounter.findOneAndUpdate(
    { _id: counter.key, $expr: { $lte: [{ $add: ['$usd', '$estimatedUsd', '$reservedUsd', amount] }, counter.limit] } },
    { $inc: { reservedUsd: amount } },
    { new: true, projection: { _id: 1 } }
  ).lean();
  return Boolean(taken);
}

/** Is the emergency stop on? (environment switch, or the admin switch in the database) */
async function emergencyStop(settings = billingSettings()) {
  if (settings.emergencyStopEnv) return { on: true, reason: 'AI_EMERGENCY_STOP is set in the server environment.' };
  const PlatformSetting = require('../../models/PlatformSetting');
  const doc = await PlatformSetting.findOne({ key: EMERGENCY_KEY }).lean();
  return doc?.value?.on ? { on: true, reason: doc.value.reason || 'An administrator stopped AI spending.', at: doc.value.at, by: doc.updatedBy } : { on: false };
}

async function setEmergencyStop({ on, reason = '', adminId = null }) {
  const PlatformSetting = require('../../models/PlatformSetting');
  const value = { on: Boolean(on), reason: String(reason || '').slice(0, 300), at: new Date() };
  await PlatformSetting.updateOne({ key: EMERGENCY_KEY }, { $set: { value, updatedBy: adminId } }, { upsert: true });
  return value;
}

/**
 * Admits one provider call. Throws SpendLimitError (429) when the emergency stop is on or a limit has no room.
 * Returns a ticket: finish({ costUsd, ok }) once the call ended (costUsd null/undefined = unknown), or cancel() if it was never sent.
 */
// Without a database connection the limits cannot be checked. In production that refuses every call (fail closed). Outside production
// (a developer machine or a unit test with no database) the call is let through without limits, with one warning: nothing is charged
// there either, since reservations need the database too.
let warnedNoDb = false;
const NO_TICKET = Object.freeze({ finish: async () => {}, cancel: async () => {} });
function noDatabase() {
  if (mongoose.connection.readyState === 1) return false;
  if (process.env.NODE_ENV === 'production') throw new SpendLimitError('AI features are unavailable: the spend limits cannot be checked right now.', 'AI_SPEND_LIMIT');
  if (!warnedNoDb) { warnedNoDb = true; logger.warn('AI spend limits are not checked: no database connection (outside production only).'); }
  return true;
}

async function admitCall({ userId = null, model = '', category = '' } = {}) {
  const settings = billingSettings();
  if (noDatabase()) return NO_TICKET;
  const stop = await emergencyStop(settings);
  if (stop.on) throw new SpendLimitError(`AI features are paused: ${stop.reason}`, 'AI_EMERGENCY_STOP');
  const amount = settings.callReserveUsd;
  const counters = countersFor({ userId, model, category }, settings);
  const taken = [];
  for (const counter of counters) {
    if (await hold(counter, amount)) { taken.push(counter); continue; }
    await Promise.all(taken.map((c) => AiSpendCounter.updateOne({ _id: c.key }, { $inc: { reservedUsd: -amount } }).catch(() => {})));
    const message = counter.scope === 'user'
      ? 'You have reached your daily AI usage limit. It resets at midnight UTC.'
      : `AI requests are paused because ${counter.label} has been reached. Please try again later.`;
    await alertOnce(counter, 100).catch(() => {});
    throw new SpendLimitError(message, counter.scope === 'user' ? 'AI_USER_DAILY_LIMIT' : 'AI_SPEND_LIMIT', { scope: counter.scope });
  }
  let done = false;
  const release = async (inc) => {
    if (done) return;
    done = true;
    await Promise.all(taken.map((c) => AiSpendCounter.updateOne({ _id: c.key }, { $inc: { reservedUsd: -amount, ...inc } }).catch((error) => logger.warn(`AI spend counter ${c.key} not updated: ${error.message}`))));
    if (inc.usd || inc.estimatedUsd) await Promise.all(taken.filter((c) => c.scope !== 'user').map((c) => checkAlerts(c, settings).catch(() => {})));
  };
  return {
    settings,
    counters: taken.map((c) => c.key),
    /** costUsd: the provider-reported cost, or null when it is unknown (then the conservative estimate is counted). */
    finish: ({ costUsd = null, ok = true } = {}) => {
      const known = Number.isFinite(Number(costUsd)) && costUsd !== null && costUsd !== undefined;
      return release({ calls: 1, failedCalls: ok ? 0 : 1, ...(known ? { usd: round(costUsd) } : { estimatedUsd: settings.unknownCallCostUsd }) });
    },
    cancel: () => release({})
  };
}

/** Records spend that bypassed admission (e.g. a provider answer that arrived after its ticket was abandoned). */
async function addSpend({ userId = null, model = '', category = '', costUsd = null }) {
  const settings = billingSettings();
  const known = Number.isFinite(Number(costUsd)) && costUsd !== null;
  for (const counter of countersFor({ userId, model, category }, settings)) {
    await ensure(counter);
    await AiSpendCounter.updateOne({ _id: counter.key }, { $inc: known ? { usd: round(costUsd), calls: 1 } : { estimatedUsd: settings.unknownCallCostUsd, calls: 1 } });
  }
}

/** Takes `credits` from the account's daily credit allowance atomically (true when it fits); negative amounts give credits back. */
async function holdUserCredits(userId, credits, settings = billingSettings(), now = new Date()) {
  const counter = { key: `user:${safe(userId)}:day:${day(now)}`, expiresAt: endOfDay(now) };
  await ensure(counter);
  if (credits <= 0) { await AiSpendCounter.updateOne({ _id: counter.key }, { $inc: { credits } }); return true; }
  const taken = await AiSpendCounter.findOneAndUpdate(
    { _id: counter.key, $expr: { $lte: [{ $add: ['$credits', credits] }, settings.userDailyCredits] } },
    { $inc: { credits } }, { new: true, projection: { _id: 1 } }
  ).lean();
  return Boolean(taken);
}

async function alertOnce(counter, percent) {
  const added = await AiSpendCounter.updateOne({ _id: counter.key, alerted: { $ne: percent } }, { $addToSet: { alerted: percent } });
  if (!added.modifiedCount) return;
  const notifications = require('../admin/notificationService');
  await notifications.create({
    type: 'AI_SPEND', severity: percent >= 100 ? 'critical' : 'warning',
    title: percent >= 100 ? `AI spending stopped: ${counter.label} reached` : `AI spending at ${percent}% of ${counter.label}`,
    message: `Counter ${counter.key} reached ${percent}% of its limit of $${counter.limit}.`,
    data: { counter: counter.key, percent, limit: counter.limit }, dedupeKey: `ai-spend:${counter.key}:${percent}`
  });
}

async function checkAlerts(counter, settings) {
  const doc = await AiSpendCounter.findById(counter.key).lean();
  if (!doc) return;
  const used = (doc.usd + doc.estimatedUsd) / counter.limit * 100;
  for (const percent of settings.alertPercents) if (used >= percent && !(doc.alerted || []).includes(percent)) await alertOnce(counter, percent);
}

/** Today's and this month's platform totals and the limits (admin visibility). */
async function platformStatus(now = new Date()) {
  const settings = billingSettings();
  const keys = [`platform:day:${day(now)}`, `platform:month:${month(now)}`];
  const docs = await AiSpendCounter.find({ _id: { $in: keys } }).lean();
  const byKey = Object.fromEntries(docs.map((d) => [d._id, d]));
  const view = (key, limit) => {
    const d = byKey[key] || {};
    return { key, limitUsd: limit, confirmedUsd: round(d.usd), estimatedUsd: round(d.estimatedUsd), inFlightUsd: round(d.reservedUsd), calls: d.calls || 0, failedCalls: d.failedCalls || 0, percent: Math.round(((d.usd || 0) + (d.estimatedUsd || 0)) / limit * 1000) / 10 };
  };
  return { day: view(keys[0], settings.platformDailyUsd), month: view(keys[1], settings.platformMonthlyUsd), emergencyStop: await emergencyStop(settings), limits: { userDailyUsd: settings.userDailyUsd, userDailyCredits: settings.userDailyCredits, maxCreditsPerOperation: settings.maxCreditsPerOperation, modelDailyUsd: settings.modelDailyUsd, categoryDailyUsd: settings.categoryDailyUsd } };
}

/**
 * Runs one provider request that does not go through the central OpenRouter wrapper (images, audio, the prompt engine): admitted by the
 * spend limits first, its reported cost counted afterwards (unknown → the conservative estimate). `send` returns the provider's body.
 */
async function guardedCall({ model = '', category = '' } = {}, send) {
  const context = require('../../utils/aiContext').get();
  const ticket = await admitCall({ userId: context.userId || null, model, category: category || context.billingCategory || context.feature || '' });
  require('../ai/openrouterCallLog').noteRequested(model);
  try {
    const data = await send();
    await ticket.finish({ costUsd: data?.usage?.cost ?? null, ok: true });
    return data;
  } catch (error) {
    await ticket.finish({ costUsd: null, ok: false });
    throw error;
  }
}

/** Counts one start of `operation` by the account in the current minute; false when the per-minute limit is used up (all instances). */
async function takeRate(userId, operation, limit = billingSettings().operationPerMinute, now = new Date()) {
  const key = `rate:${safe(operation)}:${safe(userId)}:${now.toISOString().slice(0, 16)}`;
  await ensure({ key, expiresAt: new Date(now.getTime() + 10 * 60 * 1000) });
  const taken = await AiSpendCounter.findOneAndUpdate({ _id: key, calls: { $lt: limit } }, { $inc: { calls: 1 } }, { new: true, projection: { _id: 1 } }).lean();
  return Boolean(taken);
}

module.exports = { takeRate, guardedCall, admitCall, addSpend, holdUserCredits, emergencyStop, setEmergencyStop, platformStatus, SpendLimitError, countersFor };
