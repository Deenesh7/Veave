const User = require('../models/User');
const { AuthError, ForbiddenError } = require('../utils/errors');
const sessions = require('../services/auth/sessionService');

// Records when an account was last seen, at most once every 5 minutes per account (no write on every request).
const SEEN_EVERY_MS = 5 * 60 * 1000;
const lastSeen = new Map();
function touchActive(user) {
  const now = Date.now();
  if (now - (lastSeen.get(String(user._id)) || 0) < SEEN_EVERY_MS) return;
  if (lastSeen.size > 5000) lastSeen.clear();
  lastSeen.set(String(user._id), now);
  User.updateOne({ _id: user._id }, { $set: { lastActiveAt: new Date(now) } }).catch(() => {});
}

function assertNotSuspended(user) {
  if (user.status === 'suspended') {
    const error = new ForbiddenError('This account has been suspended. Contact support.', 'ACCOUNT_SUSPENDED');
    throw error;
  }
}

/**
 * Loads the account behind the request's access token (Bearer header or the HttpOnly session cookie). The token must verify (algorithm,
 * signature, expiry, issuer, audience), its session must still be live (not signed out, not revoked by a password change or suspension)
 * and the account must exist and not be suspended. A cookie-authenticated request that changes something must pass the CSRF check.
 */
async function authenticate(req) {
  const { token, viaCookie } = sessions.tokenOf(req);
  if (!token) return null;
  const claims = sessions.verifyAccessToken(token);
  const user = await User.findById(claims.userId);
  if (!user || !(await sessions.sessionIsLive(claims, user, token))) {
    const error = new AuthError('Your session has ended. Please log in again.');
    error.code = 'TOKEN_INVALID';
    throw error;
  }
  assertNotSuspended(user);
  if (viaCookie) sessions.assertCsrf(req);
  req.authSession = { id: claims.sessionId, legacy: claims.legacy, viaCookie };
  return user;
}

function signedIn(req, user) {
  req.user = user;
  touchActive(user);
  require('../utils/aiContext').enter({ userId: user._id });
}

const auth = async (req, res, next) => {
  try {
    const user = await authenticate(req);
    if (!user) throw new AuthError('Not authorized to access this route');
    signedIn(req, user);
    next();
  } catch (error) {
    next(error);
  }
};

// Guests (no token) are allowed. A token that is present but expired/invalid is NOT a guest: answering 401
// lets the client refresh or re-login instead of silently saving work under no account.
const optionalAuth = async (req, res, next) => {
  try {
    const user = await authenticate(req);
    if (!user) { req.user = null; return next(); }
    signedIn(req, user);
    return next();
  } catch (error) {
    return next(error);
  }
};

auth.optionalAuth = optionalAuth;
module.exports = auth;

