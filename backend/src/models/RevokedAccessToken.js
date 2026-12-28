const mongoose = require('mongoose');

/**
 * Access tokens from before the session upgrade (no session id) that were signed out explicitly. Stored as a hash until the token would
 * have expired anyway, then removed by MongoDB.
 */
const revokedAccessTokenSchema = new mongoose.Schema({
  _id: { type: String }, // sha256 of the token
  expiresAt: { type: Date, required: true }
}, { versionKey: false });

revokedAccessTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('RevokedAccessToken', revokedAccessTokenSchema);
