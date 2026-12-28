const User = require('../models/User');
const oauthService = require('../services/oauthService');
const { ValidationError, AuthError } = require('../utils/errors');

// Turn Google's terse OAuth errors into something the user can act on.
const describeGoogleError = (raw) => {
  const text = String(raw || '');
  const redirectUri = oauthService.googleRedirectUri();
  if (/access_denied/i.test(text)) {
    return 'Google denied the sign-in. If you cancelled, try again. Otherwise the OAuth app is in Testing mode: add this Google account under "Test users" on the OAuth consent screen.';
  }
  if (/redirect_uri_mismatch/i.test(text)) {
    return `Google rejected the redirect address. Add exactly this under "Authorized redirect URIs" for your OAuth client: ${redirectUri}`;
  }
  if (/invalid_client|unauthorized_client|client_secret|client was not found/i.test(text)) {
    return 'Google does not accept the client ID / secret in backend/.env. Copy both from the same OAuth client in Google Cloud Console (no quotes or spaces) and restart the backend.';
  }
  if (/invalid_grant|malformed auth code|bad request/i.test(text)) {
    return 'The Google sign-in code expired or was already used (or the redirect address differs from the one registered). Click "Continue with Google" again.';
  }
  if (/wrong recipient|audience/i.test(text)) {
    return 'The Google token was issued for a different client ID than GOOGLE_CLIENT_ID in backend/.env.';
  }
  if (/token used (too early|too late)|clock/i.test(text)) {
    return 'The computer clock is out of sync with Google. Turn on automatic date & time and try again.';
  }
  return text;
};

const sessions = require('../services/auth/sessionService');
const oauthTx = require('../services/auth/oauthTransactions');

// Where the browser lands after a provider sign-in (the frontend). Required: a guessed default would send users to the wrong place.
const clientUrl = () => {
  const value = String(process.env.CLIENT_URL || '').replace(/\/+$/, '');
  if (!value && process.env.NODE_ENV === 'production') throw new Error('CLIENT_URL is not set.');
  return value || 'http://localhost:5173';
};
const loginError = (message) => `${clientUrl()}/login?error=${encodeURIComponent(String(message || 'Sign-in failed').slice(0, 300))}`;

// Invitations sent to this email join their groups the moment the person signs in or up (no "accept" step).
const joinPendingGroups = async (user) => {
  if (!user || user.status === 'suspended') return [];
  const joined = await require('../services/collaboration/invitationService').autoAcceptPending(user);
  // Accounts that came through a watched account (testveave@gmail.com ...) are on the Post Paid Plan, including ones that joined before.
  await require('../services/billing/postPaidOnInvite').ensureForUser(await User.findById(user._id).select('name email role plan').lean());
  return joined;
};

const suspendedBody = { success: false, error: { message: 'This account has been suspended. Contact support.', statusCode: 403, code: 'ACCOUNT_SUSPENDED' } };

// Starts a session (HttpOnly cookies) and answers with the account. No token is ever put in the response body or a URL.
const sendAuthResponse = async (req, res, user, statusCode = 200) => {
  if (user.status === 'suspended') return res.status(403).json(suspendedBody);
  User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date(), lastActiveAt: new Date() } }).catch(() => {});
  if (user.role === 'ADMIN') require('../services/admin/auditService').record(user, 'ADMIN_LOGIN', { resourceType: 'user', resourceId: user._id });
  const { accessExpiresAt } = await sessions.issueSession(res, user, req);
  res.set('Cache-Control', 'no-store');
  return res.status(statusCode).json({ success: true, data: { user, accessExpiresAt } });
};

exports.register = async (req, res, next) => {
  try {
    const { name, email, password } = req.body;
    
    if (!name || !email || !password) {
      throw new ValidationError('Please provide name, email, and password');
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      throw new ValidationError('Email already in use');
    }

    const settings = require('../services/admin/settingsService');
    if (!(await settings.get('platform')).registrationOpen) throw new ValidationError('New registrations are closed right now.');
    const user = await User.create({ name, email, password });
    await require('../services/admin/newUserService').onUserCreated(user);
    const fresh = await User.findById(user._id);
    await joinPendingGroups(fresh);
    return sendAuthResponse(req, res, fresh, 201);
  } catch (error) {
    next(error);
  }
};

exports.login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      throw new ValidationError('Please provide email and password');
    }

    const user = await User.findOne({ email });
    if (!user) {
      throw new AuthError('Invalid credentials');
    }

    if (!user.password) {
      throw new AuthError('Please sign in using your OAuth provider (Google or Apple)');
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      throw new AuthError('Invalid credentials');
    }

    await joinPendingGroups(user);
    return sendAuthResponse(req, res, user, 200);
  } catch (error) {
    next(error);
  }
};

// Signs out this browser's session (works with an expired access token: the refresh cookie identifies the session).
exports.logout = async (req, res, next) => {
  try {
    if (req.user?.role === 'ADMIN') require('../services/admin/auditService').record(req.user, 'ADMIN_LOGOUT', { resourceType: 'user', resourceId: req.user._id });
    await sessions.endSession(req, res);
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
};

// Signs out every browser of the account (all sessions and all older tokens).
exports.logoutAll = async (req, res, next) => {
  try {
    await sessions.revokeAllForUser(req.user._id, 'logout-all');
    sessions.clearSessionCookies(res);
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
};

exports.getProfile = async (req, res, next) => {
  try {
    // Only ever describe the caller. (This used to fall back to the oldest account in the database for
    // anyone, which leaked that user's profile and made expired sessions look logged in.)
    const user = req.user && (req.user._id || req.user.id)
      ? await User.findById(req.user._id || req.user.id).select('-password')
      : null;
    if (!user) throw new AuthError('Not authenticated');
    // The balance is always what the billing page and the admin portal show (subscription.creditsRemaining first).
    const data = user.toObject();
    data.credits = require('../services/admin/creditLedgerService').balanceOf(data);
    data.unlimitedCredits = await require('../services/billing/usageService').hasUnlimitedCredits(user._id);
    // A browser still on a token from before the session upgrade is moved to a real session (rotating refresh token, CSRF cookie)
    // without having to log in again; the old token keeps working only until it expires.
    if (req.authSession?.legacy) {
      const { accessExpiresAt } = await sessions.issueSession(res, user, req);
      data.accessExpiresAt = accessExpiresAt;
    } else {
      sessions.ensureCsrfCookie(req, res);
    }
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

// Rotates the refresh cookie and issues a new access token. The account is checked again (suspension, revoked sessions).
exports.refreshToken = async (req, res, next) => {
  try {
    const { user, accessExpiresAt } = await sessions.rotate(req, res);
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: { user, accessExpiresAt } });
  } catch (error) {
    if (error.code === 'REFRESH_REUSED' || error.code === 'REFRESH_INVALID') sessions.clearSessionCookies(res);
    next(error);
  }
};

// ==========================================
// GOOGLE / APPLE SIGN-IN (state + nonce + PKCE, one-time exchange code; see services/auth/oauthTransactions)
// ==========================================

/** GET /api/auth/google[?intent=link]: starts a sign-in (or, signed in, connecting Google to the account). */
exports.googleAuthInit = async (req, res) => {
  try {
    // A browser is navigating here, so a problem has to be shown on the login page, not as a JSON error.
    const problem = oauthService.googleConfigProblem();
    if (problem) {
      console.error(`Google sign-in is not configured: ${problem}`);
      return res.redirect(loginError(problem));
    }
    const link = req.query.intent === 'link';
    if (link && !req.user) return res.redirect(loginError('Log in first, then connect Google from Settings.'));
    const params = await oauthTx.start(res, { provider: 'google', intent: link ? 'link' : 'login', linkUserId: link ? req.user._id : null });
    res.set('Cache-Control', 'no-store');
    return res.redirect(oauthService.getGoogleAuthUrl(params));
  } catch (error) {
    return res.redirect(loginError(error.message || 'Google sign-in failed to start'));
  }
};

/** GET /api/auth/google/callback: verifies state, code (PKCE), ID token and nonce; hands the browser a one-time exchange code. */
exports.googleAuthCallback = async (req, res) => {
  try {
    const { code, error, state } = req.query;
    if (error) {
      console.error(`Google OAuth was refused by Google: ${String(error).slice(0, 100)}`);
      return res.redirect(loginError(describeGoogleError(error)));
    }
    const tx = await oauthTx.consumeState('google', state);
    if (!code || typeof code !== 'string') return res.redirect(loginError('No authorization code provided'));
    const claims = await oauthService.verifyGoogleCode(code, tx.codeVerifier);
    const identity = oauthService.googleIdentity(claims, tx.nonce);
    const exchangeCode = await oauthTx.issueExchange(tx, identity);
    res.set('Cache-Control', 'no-store');
    // The fragment never reaches a server (no access logs, no Referer); the code alone is useless without this browser's binding cookie.
    return res.redirect(`${clientUrl()}/login#oauth=${exchangeCode}`);
  } catch (err) {
    console.error(`Google OAuth callback refused: ${err.code || ''} ${String(err.message || '').slice(0, 200)}`);
    return res.redirect(loginError(describeGoogleError(err.message) || 'Google authentication failed'));
  }
};

/** GET /api/auth/apple: starts an Apple sign-in. */
exports.appleAuthInit = async (req, res) => {
  try {
    const problem = oauthService.appleConfigProblem();
    if (problem) {
      console.error(`Apple sign-in is not configured: ${problem}`);
      return res.redirect(loginError(problem));
    }
    const link = req.query.intent === 'link';
    if (link && !req.user) return res.redirect(loginError('Log in first, then connect Apple from Settings.'));
    const params = await oauthTx.start(res, { provider: 'apple', intent: link ? 'link' : 'login', linkUserId: link ? req.user._id : null });
    res.set('Cache-Control', 'no-store');
    return res.redirect(oauthService.getAppleAuthUrl(params));
  } catch (error) {
    return res.redirect(loginError(error.message || 'Apple sign-in failed to start'));
  }
};

/** POST /api/auth/apple/callback (form_post): verifies state, ID token and nonce; hands the browser a one-time exchange code. */
exports.appleAuthCallback = async (req, res) => {
  try {
    const { id_token, error, user: userJson, state } = req.body || {};
    if (error) return res.redirect(loginError(error));
    const tx = await oauthTx.consumeState('apple', state);
    if (!id_token) return res.redirect(loginError('No ID token provided by Apple'));
    const apple = await oauthService.verifyAppleIdToken(id_token, tx.nonce);
    // Apple only provides the person's name on the first sign-in, inside `user`.
    let name = '';
    if (userJson) {
      try {
        const parsed = typeof userJson === 'string' ? JSON.parse(userJson) : userJson;
        if (parsed.name) name = [parsed.name.firstName, parsed.name.lastName].filter(Boolean).join(' ').slice(0, 120);
      } catch { /* no name */ }
    }
    const exchangeCode = await oauthTx.issueExchange(tx, { ...apple, name, avatar: '' });
    res.set('Cache-Control', 'no-store');
    return res.redirect(303, `${clientUrl()}/login#oauth=${exchangeCode}`);
  } catch (err) {
    console.error(`Apple OAuth callback refused: ${err.code || ''} ${String(err.message || '').slice(0, 200)}`);
    return res.redirect(303, loginError(err.message || 'Apple authentication failed'));
  }
};

/**
 * POST /api/auth/oauth/exchange { code }: the browser that started the sign-in turns the one-time code into a session. Only here, after
 * the browser check, is an account found, linked or created.
 */
exports.oauthExchange = async (req, res, next) => {
  try {
    const tx = await oauthTx.exchange(req, res, req.body?.code);
    const user = await oauthService.resolveOAuthUser({ provider: tx.provider, ...tx.identity, linkUserId: tx.intent === 'link' ? tx.linkUserId : null });
    if (user.status === 'suspended') return res.status(403).json(suspendedBody);
    if (tx.intent === 'link') {
      res.set('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, data: { user, linked: tx.provider } });
    }
    await joinPendingGroups(user);
    return sendAuthResponse(req, res, user, 200);
  } catch (error) {
    next(error);
  }
};
