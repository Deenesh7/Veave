const mongoose = require('mongoose');

/**
 * One signed-in browser (WP2 / F-SEC4). The refresh token is `<_id>.<secret>`; only a hash of the secret is stored. Every refresh replaces
 * the secret (rotation). Presenting a replaced secret again after the short race grace means it was copied: the whole session is revoked.
 * Access tokens carry the session id, so revoking the session ends them at once.
 */
const authSessionSchema = new mongoose.Schema({
  _id: { type: String },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  tokenHash: { type: String, required: true },
  previousTokenHash: { type: String, default: null },
  rotatedAt: { type: Date, default: null },
  rotations: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null },
  revokedReason: { type: String, default: '' },
  userAgent: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  lastUsedAt: { type: Date, default: Date.now }
}, { versionKey: false });

// Expired sessions are removed by MongoDB itself a day after they end (kept briefly so a late reuse is still recognised as such).
authSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });

module.exports = mongoose.model('AuthSession', authSessionSchema);
