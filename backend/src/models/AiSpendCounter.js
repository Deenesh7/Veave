const mongoose = require('mongoose');

/**
 * Shared AI spend counters (WP3 / F-COST4). Held in the database, so every app instance sees the same totals.
 *
 * `_id` is the counter key, e.g. `platform:day:2026-12-26`, `platform:month:2026-12`, `user:<id>:day:2026-12-26`,
 * `model:<model>:day:2026-12-26`, `category:<name>:day:2026-12-26`.
 *
 *   usd            confirmed provider cost (OpenRouter usage.cost)
 *   estimatedUsd   cost counted for calls whose real cost was not reported (conservative, never charged to a user)
 *   reservedUsd    held for calls in flight; a call is admitted only if usd + estimatedUsd + reservedUsd + its hold fits the limit
 *   credits        credits charged (per-user daily credit limit)
 *   alerted        threshold percentages already announced for this period (each alert is raised once)
 */
const aiSpendCounterSchema = new mongoose.Schema({
  _id: { type: String },
  usd: { type: Number, default: 0 },
  estimatedUsd: { type: Number, default: 0 },
  reservedUsd: { type: Number, default: 0 },
  credits: { type: Number, default: 0 },
  calls: { type: Number, default: 0 },
  failedCalls: { type: Number, default: 0 },
  alerted: { type: [Number], default: [] },
  expiresAt: { type: Date, required: true } // old periods are removed automatically
}, { timestamps: true });

aiSpendCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('AiSpendCounter', aiSpendCounterSchema);
