const mongoose = require('mongoose');

/**
 * One paid AI operation's credit hold (WP3). It is not a second balance: every credit it moves is a row in the existing ledger
 * (CreditTransaction), written with an idempotency key derived from this reservation's id, so the ledger stays the source of truth.
 *
 *   RESERVING   the record exists; the hold on the balance is being written (ledger key `reserve:<ref>`)
 *   RESERVED    credits are held; the operation may run
 *   SETTLING    the operation succeeded; the charge is being finalised and the unused part returned (ledger key `release:<ref>`)
 *   SETTLED     final: chargedCredits were spent, refundedCredits returned
 *   RELEASING   the operation failed or was abandoned; the whole hold is being returned
 *   RELEASED    final: nothing was charged
 *
 * Every transition is a compare-and-set on `status`, so duplicate workers, retries and the recovery sweep cannot charge or refund twice.
 */
const STATUSES = ['RESERVING', 'RESERVED', 'SETTLING', 'SETTLED', 'RELEASING', 'RELEASED'];
const OPEN = ['RESERVING', 'RESERVED', 'SETTLING', 'RELEASING'];

const sourceSchema = new mongoose.Schema({
  project: { type: Number, default: 0 }, // taken from the project's own credit balance
  user: { type: Number, default: 0 } // taken from the account's balance
}, { _id: false });

const creditReservationSchema = new mongoose.Schema({
  _id: { type: String }, // the reference: `job:<jobId>`, `req:<id>`, `op:<operation>:<user>:<key>` ...
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  operation: { type: String, required: true }, // the billing category (enhance-prompt, screenshot, generation, ...)
  status: { type: String, enum: STATUSES, default: 'RESERVING', index: true },
  unlimited: { type: Boolean, default: false }, // the account is never charged; the record still tracks usage for audit and budgets
  reservedCredits: { type: Number, default: 0 },
  held: { type: sourceSchema, default: () => ({}) },
  chargedCredits: { type: Number, default: 0 },
  refundedCredits: { type: Number, default: 0 },
  uncoveredCredits: { type: Number, default: 0 }, // usage above the hold: absorbed by the platform and recorded, never taken afterwards
  pricing: { type: String, enum: ['tokens', 'fixed'], default: 'tokens' },
  usage: {
    calls: { type: Number, default: 0 },
    tokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 }, // provider-reported cost
    unknownCostCalls: { type: Number, default: 0 }, // calls whose cost the provider did not report
    requestedModels: { type: [String], default: [] },
    servedModels: { type: [String], default: [] },
    fallbacks: { type: Number, default: 0 }
  },
  outcome: { type: String, default: '' }, // why it was settled or released
  attempts: { type: Number, default: 0 }, // settlement / release attempts (recovery)
  lastError: { type: String, default: '' },
  expiresAt: { type: Date, required: true }, // past this, an open reservation is examined by recovery
  settledAt: { type: Date, default: null }
}, { timestamps: true });

creditReservationSchema.index({ status: 1, expiresAt: 1 });
creditReservationSchema.index({ status: 1, updatedAt: 1 });
creditReservationSchema.index({ userId: 1, createdAt: -1 });

const CreditReservation = mongoose.model('CreditReservation', creditReservationSchema);
CreditReservation.STATUSES = STATUSES;
CreditReservation.OPEN = OPEN;
module.exports = CreditReservation;
