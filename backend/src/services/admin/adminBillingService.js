/**
 * Billing auditability for administrators (WP3): credit reservations and their state, ledger rows left pending, the platform spend
 * against its limits, requested versus served models, and the emergency stop. Reads only, apart from the stop switch. No secrets, keys
 * or provider credentials are ever part of an answer.
 */
const CreditReservation = require('../../models/CreditReservation');
const CreditTransaction = require('../../models/CreditTransaction');
const OpenRouterCall = require('../../models/OpenRouterCall');
const spendGuard = require('../billing/spendGuard');
const { billingSettings } = require('../../config/billingConfig');
const { ValidationError } = require('../../utils/errors');

const clampInt = (value, min, max, fallback) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
const STATUSES = CreditReservation.STATUSES || ['RESERVING', 'RESERVED', 'SETTLING', 'SETTLED', 'RELEASING', 'RELEASED'];

/** Reservations, newest first; ?status=, ?userId=, ?open=true (not yet settled or released), ?page=, ?limit=. */
async function reservations(query = {}) {
  const filter = {};
  if (query.status) {
    if (!STATUSES.includes(String(query.status))) throw new ValidationError('Unknown reservation status.');
    filter.status = String(query.status);
  } else if (String(query.open) === 'true') filter.status = { $in: ['RESERVING', 'RESERVED', 'SETTLING', 'RELEASING'] };
  if (query.userId) filter.userId = String(query.userId);
  const limit = clampInt(query.limit, 1, 200, 50);
  const page = clampInt(query.page, 1, 10000, 1);
  const [total, rows, byStatus] = await Promise.all([
    CreditReservation.countDocuments(filter),
    CreditReservation.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CreditReservation.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, credits: { $sum: '$reservedCredits' }, charged: { $sum: '$chargedCredits' }, uncovered: { $sum: '$uncoveredCredits' } } }])
  ]);
  return { total, page, limit, byStatus, reservations: rows };
}

/** Ledger rows still pending (a change that started but did not finish) and reservations stuck in a transition. */
async function unsettled() {
  const stale = new Date(Date.now() - 10 * 60 * 1000);
  const [pendingLedger, stuck, expired] = await Promise.all([
    CreditTransaction.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(200).lean(),
    CreditReservation.find({ status: { $in: ['RESERVING', 'SETTLING', 'RELEASING'] }, updatedAt: { $lt: stale } }).limit(200).lean(),
    CreditReservation.find({ status: 'RESERVED', expiresAt: { $lt: new Date() } }).limit(200).lean()
  ]);
  return { pendingLedger, stuckReservations: stuck, expiredReservations: expired };
}

/** Platform spend against its limits today and this month, the emergency stop, and the configured limits. */
async function platform() {
  const settings = billingSettings();
  return {
    spend: await spendGuard.platformStatus(),
    emergencyStop: await spendGuard.emergencyStop(settings),
    limits: {
      platformDailyUsd: settings.platformDailyUsd, platformMonthlyUsd: settings.platformMonthlyUsd, userDailyUsd: settings.userDailyUsd,
      userDailyCredits: settings.userDailyCredits, maxCreditsPerOperation: settings.maxCreditsPerOperation, maxOutputTokensPerCall: settings.maxOutputTokensPerCall,
      modelDailyUsd: settings.modelDailyUsd, categoryDailyUsd: settings.categoryDailyUsd, alertPercents: settings.alertPercents
    }
  };
}

/** Calls where the model that answered differs from the model asked for (fallbacks, provider routing), last ?days= days. */
async function modelMismatches(query = {}) {
  const days = clampInt(query.days, 1, 90, 7);
  const since = new Date(Date.now() - days * 86400000);
  const rows = await OpenRouterCall.aggregate([
    { $match: { createdAt: { $gte: since }, requestedModel: { $nin: ['', null] }, $expr: { $ne: ['$requestedModel', '$model'] } } },
    { $group: { _id: { requested: '$requestedModel', served: '$model' }, calls: { $sum: 1 }, cost: { $sum: '$cost' }, unreported: { $sum: { $cond: ['$costReported', 0, 1] } } } },
    { $sort: { calls: -1 } }, { $limit: 100 }
  ]);
  const unreportedCost = await OpenRouterCall.countDocuments({ createdAt: { $gte: since }, costReported: false });
  return { days, mismatches: rows.map((row) => ({ requested: row._id.requested, served: row._id.served, calls: row.calls, cost: row.cost, unreportedCost: row.unreported })), callsWithoutReportedCost: unreportedCost };
}

async function setEmergencyStop({ on, reason, adminId }) {
  if (typeof on !== 'boolean') throw new ValidationError('Say whether the emergency stop is on (true) or off (false).');
  if (on && String(reason || '').trim().length < 3) throw new ValidationError('Give a reason of at least 3 characters for stopping AI.');
  await spendGuard.setEmergencyStop({ on, reason, adminId });
  return spendGuard.emergencyStop();
}

module.exports = { reservations, unsettled, platform, modelMismatches, setEmergencyStop };
