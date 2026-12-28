const crypto = require('node:crypto');
const OAuthTransaction = require('../../models/OAuthTransaction');
const { authSettings } = require('../../config/securityConfig');
const { AuthError } = require('../../utils/errors');
const { sha256, random, cookieOptions } = require('./sessionService');

/**
 * The life of one Google/Apple sign-in (see models/OAuthTransaction). No token ever travels in a URL: the callback ends with a one-time
 * exchange code in the URL fragment (not sent to servers, not in Referer headers), which only the browser that started the sign-in (it
 * holds the HttpOnly binding cookie) can exchange, once, within OAUTH_EXCHANGE_TTL, for a session set in HttpOnly cookies.
 */
const BINDING_COOKIE = 'veave_oauth';
const BINDING_PATH = '/api/auth';

const refused = (message, code) => { const error = new AuthError(message); error.code = code; return error; };

/** Creates the transaction and the browser binding cookie. Returns what goes into the provider's authorization URL. */
async function start(res, { provider, intent = 'login', linkUserId = null }) {
  const settings = authSettings();
  const state = random(32);
  const nonce = random(32);
  const browserSecret = random(32);
  const codeVerifier = provider === 'google' ? random(48) : '';
  await OAuthTransaction.create({
    provider, stateHash: sha256(state), browserHash: sha256(browserSecret), nonce, codeVerifier, intent, linkUserId,
    expiresAt: new Date(Date.now() + settings.oauthTransactionTtlMs)
  });
  // Apple answers with a cross-site form POST, which a SameSite=Lax cookie would not follow; the binding is only checked at the exchange
  // (a same-site request), so Lax is right for both providers.
  res.cookie(BINDING_COOKIE, browserSecret, cookieOptions(settings, { path: BINDING_PATH, maxAge: settings.oauthTransactionTtlMs }));
  const codeChallenge = codeVerifier ? crypto.createHash('sha256').update(codeVerifier).digest('base64url') : '';
  return { state, nonce, codeChallenge };
}

/**
 * Callback: the state must belong to an unused, unexpired transaction of this provider. It is marked used in the same atomic update, so a
 * replayed or concurrent callback with the same state is refused.
 */
async function consumeState(provider, state) {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(state)) throw refused('The sign-in could not be verified (missing or malformed state). Please try again.', 'OAUTH_STATE_INVALID');
  const now = new Date();
  const tx = await OAuthTransaction.findOneAndUpdate(
    { provider, stateHash: sha256(state), consumedAt: null, expiresAt: { $gt: now } },
    { $set: { consumedAt: now } },
    { new: true }
  ).lean();
  if (tx) return tx;
  const known = await OAuthTransaction.findOne({ provider, stateHash: sha256(state) }).select('consumedAt expiresAt').lean();
  if (known?.consumedAt) throw refused('This sign-in link was already used. Please start again.', 'OAUTH_STATE_REUSED');
  if (known) throw refused('The sign-in took too long. Please start again.', 'OAUTH_STATE_EXPIRED');
  throw refused('The sign-in could not be verified. Please start again.', 'OAUTH_STATE_INVALID');
}

/** After a successful callback: records the verified identity and returns the one-time exchange code for the browser. */
async function issueExchange(tx, identity) {
  const settings = authSettings();
  const code = random(32);
  const updated = await OAuthTransaction.updateOne(
    { _id: tx._id, exchangeHash: null },
    { $set: { identity, exchangeHash: sha256(code), exchangeExpiresAt: new Date(Date.now() + settings.oauthExchangeTtlMs) } }
  );
  if (!updated.modifiedCount) throw refused('The sign-in could not be completed. Please start again.', 'OAUTH_STATE_REUSED');
  return code;
}

/**
 * Exchange: the code must be unused and unexpired, AND the request must carry the binding cookie of the browser that started the
 * sign-in (so an attacker cannot log a victim's browser into the attacker's account with a code of their own). Single use.
 */
async function exchange(req, res, code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(code)) throw refused('The sign-in could not be completed. Please try again.', 'OAUTH_EXCHANGE_INVALID');
  const browserSecret = req.cookies?.[BINDING_COOKIE];
  if (!browserSecret) throw refused('The sign-in was started in another browser or has expired. Please try again.', 'OAUTH_BROWSER_MISMATCH');
  const now = new Date();
  const tx = await OAuthTransaction.findOneAndUpdate(
    { exchangeHash: sha256(code), exchangedAt: null, exchangeExpiresAt: { $gt: now }, browserHash: sha256(browserSecret) },
    { $set: { exchangedAt: now } },
    { new: true }
  ).lean();
  res.clearCookie(BINDING_COOKIE, cookieOptions(authSettings(), { path: BINDING_PATH }));
  if (!tx) {
    const known = await OAuthTransaction.findOne({ exchangeHash: sha256(code) }).select('exchangedAt exchangeExpiresAt browserHash').lean();
    if (known?.exchangedAt) throw refused('This sign-in was already completed. Please log in again.', 'OAUTH_EXCHANGE_REUSED');
    if (known && known.browserHash !== sha256(browserSecret)) throw refused('The sign-in was started in another browser. Please try again.', 'OAUTH_BROWSER_MISMATCH');
    if (known) throw refused('The sign-in took too long. Please try again.', 'OAUTH_EXCHANGE_EXPIRED');
    throw refused('The sign-in could not be completed. Please try again.', 'OAUTH_EXCHANGE_INVALID');
  }
  return tx;
}

module.exports = { start, consumeState, issueExchange, exchange, BINDING_COOKIE };
