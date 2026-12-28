const mongoose = require('mongoose');

/**
 * One sign-in with Google or Apple, from "Continue with Google" to the session (WP2 / F-SEC3).
 *
 *   start      random state, nonce and PKCE verifier are created; the browser gets a random binding secret in an HttpOnly cookie
 *   callback   the state must match an unused, unexpired transaction (single use); the ID token's nonce must match
 *   exchange   the callback hands the browser a one-time code; only the browser holding the binding cookie can turn it into a session
 *
 * Only hashes of the state, the binding secret and the exchange code are stored.
 */
const oauthTransactionSchema = new mongoose.Schema({
  provider: { type: String, enum: ['google', 'apple'], required: true },
  stateHash: { type: String, required: true, unique: true },
  browserHash: { type: String, required: true },
  nonce: { type: String, required: true },
  codeVerifier: { type: String, default: '' },
  intent: { type: String, enum: ['login', 'link'], default: 'login' },
  linkUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
  // The verified identity from the provider (set by the callback, used at the exchange: no account changes before the browser check).
  identity: {
    providerId: { type: String, default: null },
    email: { type: String, default: '' },
    emailVerified: { type: Boolean, default: false },
    name: { type: String, default: '' },
    avatar: { type: String, default: '' }
  },
  exchangeHash: { type: String, default: null },
  exchangeExpiresAt: { type: Date, default: null },
  exchangedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });

oauthTransactionSchema.index({ exchangeHash: 1 }, { unique: true, partialFilterExpression: { exchangeHash: { $type: 'string' } } });
// Removed by MongoDB an hour after they expire (long enough to recognise a replayed state as "used" in the meantime).
oauthTransactionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 });

module.exports = mongoose.model('OAuthTransaction', oauthTransactionSchema);
