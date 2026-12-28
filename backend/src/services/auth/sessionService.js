const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const AuthSession = require('../../models/AuthSession');
const RevokedAccessToken = require('../../models/RevokedAccessToken');
const { authSettings } = require('../../config/securityConfig');
const { AuthError, ForbiddenError } = require('../../utils/errors');

/**
 * Sessions (WP2 / F-SEC4).
 *
 *   access token   short-lived JWT (HS256, issuer, audience, session id, token version) in the HttpOnly `token` cookie; never given to
 *                  page scripts. Requests with an `Authorization: Bearer` header are still accepted (API clients, tests).
 *   refresh token  `<session id>.<secret>` in the HttpOnly `veave_refresh` cookie, sent only to /api/auth; the database keeps a hash.
 *                  Each refresh rotates it; a replaced secret presented again (outside a short race grace) revokes the session.
 *   CSRF           a cookie-authenticated request that changes something must repeat the `veave_csrf` cookie in the X-CSRF-Token
 *                  header (double submit). A page on another site can neither read the cookie nor set the header.
 *
 * Logout revokes the session; a password change or a suspension revokes every session of the account.
 */
const COOKIES = { access: 'token', refresh: 'veave_refresh', csrf: 'veave_csrf' };
const REFRESH_PATH = '/api/auth';
const ALGORITHM = 'HS256';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sameSecret = (a, b) => {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
};

function cookieOptions(settings, { httpOnly = true, path = '/', maxAge, sameSite = 'lax' } = {}) {
  return { httpOnly, secure: settings.cookieSecure, sameSite, path, maxAge, ...(settings.cookieDomain ? { domain: settings.cookieDomain } : {}) };
}

function signAccess(user, sessionId, settings) {
  return jwt.sign({ id: String(user._id), sid: sessionId, ver: user.tokenVersion || 0, typ: 'access' }, process.env.JWT_SECRET, {
    algorithm: ALGORITHM, expiresIn: Math.floor(settings.accessTtlMs / 1000), issuer: settings.issuer, audience: settings.audience
  });
}

/**
 * Sets the session's cookies. They live exactly as long as the session has left (`lifetimeMs`), so they survive reloads and browser
 * restarts and the browser drops them when the session ends. The access cookie outlives the short token inside it, so an expired token
 * still reaches the server, which answers TOKEN_EXPIRED (the client then refreshes) instead of treating the request as a guest.
 */
function setSessionCookies(res, { accessToken, refreshToken }, settings, lifetimeMs = settings.refreshTtlMs) {
  const maxAge = Math.max(0, Math.floor(lifetimeMs));
  res.cookie(COOKIES.access, accessToken, cookieOptions(settings, { maxAge }));
  res.cookie(COOKIES.refresh, refreshToken, cookieOptions(settings, { path: REFRESH_PATH, maxAge, sameSite: 'strict' }));
  res.cookie(COOKIES.csrf, random(24), cookieOptions(settings, { httpOnly: false, maxAge, sameSite: 'strict' }));
}

function clearSessionCookies(res, settings = authSettings()) {
  res.clearCookie(COOKIES.access, cookieOptions(settings));
  res.clearCookie(COOKIES.refresh, cookieOptions(settings, { path: REFRESH_PATH, sameSite: 'strict' }));
  res.clearCookie(COOKIES.csrf, cookieOptions(settings, { httpOnly: false, sameSite: 'strict' }));
}

/** Starts a new session for the account and sets its cookies. Returns when the access token expires (for the client's information). */
async function issueSession(res, user, req = null) {
  const settings = authSettings();
  const sessionId = random(18);
  const secret = random(32);
  const now = Date.now();
  await AuthSession.create({
    _id: sessionId, userId: user._id, tokenHash: sha256(secret), expiresAt: new Date(now + settings.refreshTtlMs),
    userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 200)
  });
  setSessionCookies(res, { accessToken: signAccess(user, sessionId, settings), refreshToken: `${sessionId}.${secret}` }, settings);
  return { accessExpiresAt: new Date(now + settings.accessTtlMs).toISOString(), sessionId };
}

function parseRefresh(raw) {
  const match = /^([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{32,128})$/.exec(String(raw || ''));
  return match ? { sessionId: match[1], secret: match[2] } : null;
}

/** The session id named by the request's refresh cookie, or null (no secret is read or checked here). */
const refreshSessionIdOf = (req) => parseRefresh(req.cookies?.[COOKIES.refresh])?.sessionId || null;

const refreshRefused = (code = 'REFRESH_INVALID') => { const error = new AuthError('Your session has ended. Please log in again.'); error.code = code; return error; };

/**
 * Exchanges the refresh cookie for a new access token and a new refresh token (rotation). The swap is one atomic update on the stored
 * hash, so two refreshes with the same token can never both succeed. Rechecks the account (suspension, token version) every time.
 */
async function rotate(req, res) {
  const settings = authSettings();
  const presented = parseRefresh(req.cookies?.[COOKIES.refresh]);
  if (!presented) throw refreshRefused();
  const hash = sha256(presented.secret);
  const now = new Date();
  const live = { _id: presented.sessionId, tokenHash: hash, revokedAt: null, expiresAt: { $gt: now } };
  const current = await AuthSession.findOne(live).select('userId').lean();
  if (!current) {
    const known = await AuthSession.findById(presented.sessionId).lean();
    if (known && !known.revokedAt && known.previousTokenHash === hash) {
      // A token that was just replaced: another tab refreshed at the same moment. Refused, but the session (and the other tab) lives on.
      if (known.rotatedAt && now - known.rotatedAt <= settings.reuseGraceMs) throw refreshRefused('REFRESH_RACE');
      await revokeSession(known._id, 'refresh-token-reuse');
      throw refreshRefused('REFRESH_REUSED');
    }
    throw refreshRefused();
  }
  // The account is checked BEFORE the token is replaced, so a refused refresh never uses up the browser's token.
  const User = require('../../models/User');
  const user = await User.findById(current.userId);
  if (!user) { await revokeSession(current._id, 'account-missing'); throw refreshRefused(); }
  // Refused while suspended (every request checks it too). The session is not revoked: restoring the account restores access, as the
  // admin tools promise; "sign out everywhere" or a password change ends sessions for good.
  if (user.status === 'suspended') throw new ForbiddenError('This account has been suspended. Contact support.', 'ACCOUNT_SUSPENDED');
  // The swap itself is one atomic update on the presented hash: of two refreshes with the same token, only one can succeed.
  const secret = random(32);
  const session = await AuthSession.findOneAndUpdate(
    live,
    { $set: { tokenHash: sha256(secret), previousTokenHash: hash, rotatedAt: now, lastUsedAt: now }, $inc: { rotations: 1 } },
    { new: true }
  ).lean();
  if (!session) throw refreshRefused('REFRESH_RACE');
  // The session keeps the end it got at sign-in: refreshing renews the access token, never the session itself.
  setSessionCookies(res, { accessToken: signAccess(user, session._id, settings), refreshToken: `${session._id}.${secret}` }, settings, new Date(session.expiresAt).getTime() - Date.now());
  return { user, accessExpiresAt: new Date(Date.now() + settings.accessTtlMs).toISOString() };
}

async function revokeSession(sessionId, reason) {
  if (!sessionId) return;
  await AuthSession.updateOne({ _id: String(sessionId), revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
}

/** Ends every session of the account: all refresh tokens stop working and every access token fails its version check. */
async function revokeAllForUser(userId, reason) {
  const User = require('../../models/User');
  await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });
  await AuthSession.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
}

const tokenError = (message, code) => { const error = new AuthError(message); error.code = code; return error; };

/**
 * Verifies an access token: signature with the one allowed algorithm, expiry, issuer and audience. Tokens from before the session
 * upgrade (no session id, issuer or audience) are accepted only while AUTH_ACCEPT_LEGACY_TOKENS allows it. Returns its claims.
 */
function verifyAccessToken(token) {
  const settings = authSettings();
  const secret = process.env.JWT_SECRET;
  if (!secret) throw tokenError('Invalid session. Please log in again.', 'TOKEN_INVALID');
  let unverified;
  try { unverified = jwt.decode(token, { complete: true }); } catch { unverified = null; }
  if (!unverified || unverified.header?.alg !== ALGORITHM || !unverified.payload || typeof unverified.payload !== 'object') throw tokenError('Invalid session. Please log in again.', 'TOKEN_INVALID');
  const legacy = !unverified.payload.sid;
  if (legacy && !settings.acceptLegacyTokens) throw tokenError('Your session expired. Please log in again.', 'TOKEN_EXPIRED');
  try {
    const claims = jwt.verify(token, secret, legacy ? { algorithms: [ALGORITHM] } : { algorithms: [ALGORITHM], issuer: settings.issuer, audience: settings.audience });
    if (!claims.id || (!legacy && claims.typ !== 'access')) throw new Error('malformed');
    return { userId: String(claims.id), sessionId: legacy ? null : String(claims.sid), version: legacy ? null : Number(claims.ver || 0), legacy, expiresAt: claims.exp ? new Date(claims.exp * 1000) : null };
  } catch (error) {
    if (error.name === 'TokenExpiredError') throw tokenError('Your session expired. Please log in again.', 'TOKEN_EXPIRED');
    throw tokenError('Invalid session. Please log in again.', 'TOKEN_INVALID');
  }
}

/** Is the session behind verified claims still live for this account (not revoked, same token version)? */
async function sessionIsLive(claims, user, token) {
  if (claims.legacy) {
    if ((user.tokenVersion || 0) !== 0) return false; // the account's sessions were revoked after this token was issued
    return !(await RevokedAccessToken.exists({ _id: sha256(token) }));
  }
  if (claims.version !== (user.tokenVersion || 0)) return false;
  return Boolean(await AuthSession.exists({ _id: claims.sessionId, userId: user._id, revokedAt: null, expiresAt: { $gt: new Date() } }));
}

/** The access token of a request and where it came from (a Bearer header is never sent by a browser on its own: no CSRF check). */
function tokenOf(req) {
  const header = req.headers.authorization;
  if (header && /^Bearer\s+/i.test(header)) {
    const value = header.replace(/^Bearer\s+/i, '').trim();
    if (value && !['null', 'undefined', 'none'].includes(value)) return { token: value, viaCookie: false };
  }
  const cookie = req.cookies?.[COOKIES.access];
  if (cookie && !['null', 'undefined', 'none'].includes(cookie)) return { token: cookie, viaCookie: true };
  return { token: null, viaCookie: false };
}

/** Double-submit check for a cookie-authenticated request that changes something. */
function assertCsrf(req) {
  if (SAFE_METHODS.has(req.method)) return;
  if (!sameSecret(req.headers['x-csrf-token'], req.cookies?.[COOKIES.csrf])) {
    throw new ForbiddenError('This request could not be verified. Reload the page and try again.', 'CSRF_FAILED');
  }
}

/** Signs out the request's session (or, for a token from before the upgrade, that one token) and clears the cookies. */
async function endSession(req, res) {
  const settings = authSettings();
  const refresh = parseRefresh(req.cookies?.[COOKIES.refresh]);
  if (refresh) await revokeSession(refresh.sessionId, 'logout');
  const { token } = tokenOf(req);
  if (token) {
    try {
      const claims = verifyAccessToken(token);
      if (claims.sessionId) await revokeSession(claims.sessionId, 'logout');
      else if (claims.expiresAt) await RevokedAccessToken.updateOne({ _id: sha256(token) }, { $set: { expiresAt: claims.expiresAt } }, { upsert: true });
    } catch { /* an expired or invalid token needs no revoking */ }
  }
  clearSessionCookies(res, settings);
}

/** Gives a browser that still has a CSRF-less legacy session the cookie it needs (set with the session from now on). */
function ensureCsrfCookie(req, res) {
  if (req.cookies?.[COOKIES.csrf]) return;
  const settings = authSettings();
  res.cookie(COOKIES.csrf, random(24), cookieOptions(settings, { httpOnly: false, maxAge: settings.refreshTtlMs, sameSite: 'strict' }));
}

module.exports = {
  COOKIES, issueSession, rotate, revokeSession, revokeAllForUser, verifyAccessToken, sessionIsLive, tokenOf, assertCsrf, endSession,
  clearSessionCookies, ensureCsrfCookie, refreshSessionIdOf, sha256, random, sameSecret, cookieOptions
};
