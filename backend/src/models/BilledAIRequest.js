const mongoose = require('mongoose');

/**
 * One AI request that runs inside the HTTP call (the code assistant's /ai/modify, the agent chat, the planner + builder agents), so it
 * is billed like a background job: credits are checked before it runs and charged once, by the tokens it really used, when it succeeds.
 *  - `key` is unique: a retried request with the same idempotency key is recognised and never runs or charges twice.
 *  - an account that pays for credits has at most ONE such request running (`exclusive`, partial unique index): parallel requests
 *    cannot all pass the credit check before any of them is charged. Accounts with unlimited credits are not limited.
 *  - `creditChargedAt` is claimed atomically before charging, so the charge happens at most once.
 */
const billedAIRequestSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  kind: { type: String, enum: ['modify', 'agent-chat', 'plan-build'], required: true },
  status: { type: String, enum: ['active', 'completed', 'failed', 'abandoned'], default: 'active', index: true },
  exclusive: { type: Boolean, default: true },
  heartbeatAt: { type: Date, default: Date.now },
  tokens: { type: Number, default: 0 },
  creditChargedAt: { type: Date, default: null },
  creditsCharged: { type: Number, default: 0 },
  billingRef: { type: String, default: null }, // its credit reservation (billing/billingService), `req:<_id>`
  error: { type: String, default: null },
  // The failure's own machine-readable code (the error's code, for example AI_BUDGET_EXHAUSTED or INSUFFICIENT_CREDITS), for the analysis.
  errorCode: { type: String, default: null },
  // The request's AI execution budget record (services/ai/executionBudget): calls by kind, tokens, models, fallbacks, why it stopped.
  aiBudget: { type: mongoose.Schema.Types.Mixed, default: null },
  finishedAt: { type: Date, default: null }
}, { timestamps: true });

billedAIRequestSchema.index({ userId: 1 }, { unique: true, name: 'one_active_paid_request', partialFilterExpression: { status: 'active', exclusive: true } });

module.exports = mongoose.model('BilledAIRequest', billedAIRequestSchema);
