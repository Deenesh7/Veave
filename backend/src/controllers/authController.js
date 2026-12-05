const jwt = require('jsonwebtoken');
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

// The client has no refresh flow, so a 15 minute token silently logged users out mid-session.
// Lifetime is configurable (ACCESS_TOKEN_TTL, e.g. "12h" or "7d"); default 7 days.
const ACCESS_TOKEN_TTL = () => process.env.ACCESS_TOKEN_TTL || '7d';
const ttlToMs = (ttl) => {
  const match = String(ttl).match(/^(\d+)\s*([smhd])$/i);
  if (!match) return 7 * 24 * 60 * 60 * 1000;
  return Number(match[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2].toLowerCase()];
};

const generateTokens = (userId) => {
  const accessToken = jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL() });
  const refreshToken = jwt.sign({ id: userId }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });
  return { accessToken, refreshToken };
};

// Invitations sent to this email join their groups the moment the person signs in or up (no "accept" step).
const joinPendingGroups = async (user) => {
  if (!user || user.status === 'suspended') return [];
  const joined = await require('../services/collaboration/invitationService').autoAcceptPending(user);
  // Accounts that came through a watched account (testveave@gmail.com ...) are on the Post Paid Plan, including ones that joined before.
  await require('../services/billing/postPaidOnInvite').ensureForUser(await User.findById(user._id).select('name email role plan').lean());
  return joined;
};

const suspendedBody = { success: false, error: { message: 'This account has been suspended. Contact support.', statusCode: 403, code: 'ACCOUNT_SUSPENDED' } };

const sendAuthResponse = (res, user, statusCode = 200) => {
  if (user.status === 'suspended') return res.status(403).json(suspendedBody);
  User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date(), lastActiveAt: new Date() } }).catch(() => {});
  if (user.role === 'ADMIN') require('../services/admin/auditService').record(user, 'ADMIN_LOGIN', { resourceType: 'user', resourceId: user._id });
  const { accessToken, refreshToken } = generateTokens(user._id);

  res.cookie('token', accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    maxAge: ttlToMs(ACCESS_TOKEN_TTL())
  });

  return res.status(statusCode).json({
    success: true,
    data: {
      user,
      token: accessToken,
      refreshToken
    }
  });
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
    return sendAuthResponse(res, fresh, 201);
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
    return sendAuthResponse(res, user, 200);
  } catch (error) {
    next(error);
  }
};

exports.logout = async (req, res, next) => {
  try {
    if (req.user?.role === 'ADMIN') require('../services/admin/auditService').record(req.user, 'ADMIN_LOGOUT', { resourceType: 'user', resourceId: req.user._id });
    res.cookie('token', 'none', {
      expires: new Date(Date.now() + 10 * 1000),
      httpOnly: true
    });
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
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

exports.refreshToken = async (req, res, next) => {
  try {
    const { token } = req.body;
    if (!token) throw new AuthError('Refresh token required');

    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id);
    if (!user) throw new AuthError('User not found');

    return sendAuthResponse(res, user, 200);
  } catch (error) {
    next(new AuthError('Invalid refresh token'));
  }
};

// ==========================================
// GOOGLE OAUTH
// ==========================================

/**
 * GET /api/auth/google
 * Redirects browser to Google's consent screen
 */
exports.googleAuthInit = (req, res) => {
  const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  try {
    // A browser is navigating here, so a problem has to be shown on the login page, not as a JSON error.
    const problem = oauthService.googleConfigProblem();
    if (problem) {
      console.error(`Google sign-in is not configured: ${problem}`);
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(problem)}`);
    }
    return res.redirect(oauthService.getGoogleAuthUrl());
  } catch (error) {
    return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(error.message || 'Google sign-in failed to start')}`);
  }
};

/**
 * GET /api/auth/google/callback
 * Handles redirect back from Google with authorization code
 */
exports.googleAuthCallback = async (req, res, next) => {
  const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  try {
    const { code, error } = req.query;

    if (error) {
      console.error(`Google OAuth was refused by Google: ${error} (${req.query.error_description || 'no description'})`);
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(describeGoogleError(error))}`);
    }

    if (!code) {
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent('No authorization code provided')}`);
    }

    // Exchange code for Google user profile
    const googleProfile = await oauthService.verifyGoogleCode(code);

    // Find or create user
    const user = await oauthService.findOrCreateOAuthUser({
      provider: 'google',
      providerId: googleProfile.googleId,
      email: googleProfile.email,
      name: googleProfile.name,
      avatar: googleProfile.avatar
    });

    if (user.status === 'suspended') return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(suspendedBody.error.message)}`);
    User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date(), lastActiveAt: new Date() } }).catch(() => {});
    if (user.role === 'ADMIN') require('../services/admin/auditService').record(user, 'ADMIN_LOGIN', { resourceType: 'user', resourceId: user._id });
    await joinPendingGroups(user);
    // Generate token and redirect to frontend
    const { accessToken } = generateTokens(user._id);

    res.cookie('token', accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: ttlToMs(ACCESS_TOKEN_TTL())
    });

    return res.redirect(`${clientUrl}/login?token=${accessToken}`);
  } catch (err) {
    console.error('Google OAuth callback error:', err);
    return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(describeGoogleError(err.message) || 'Google authentication failed')}`);
  }
};

/**
 * POST /api/auth/google
 * Direct ID token verification from client-side SDK (Google Identity Services)
 */
exports.googleAuthVerify = async (req, res, next) => {
  try {
    const { token } = req.body;
    if (!token) throw new ValidationError('Google ID token is required');

    const googleProfile = await oauthService.verifyGoogleIdToken(token);

    const user = await oauthService.findOrCreateOAuthUser({
      provider: 'google',
      providerId: googleProfile.googleId,
      email: googleProfile.email,
      name: googleProfile.name,
      avatar: googleProfile.avatar
    });

    await joinPendingGroups(user);
    return sendAuthResponse(res, user, 200);
  } catch (error) {
    next(error);
  }
};

// ==========================================
// APPLE OAUTH
// ==========================================

/**
 * GET /api/auth/apple
 * Redirects browser to Apple Sign-In
 */
exports.appleAuthInit = (req, res) => {
  const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  try {
    const problem = oauthService.appleConfigProblem();
    if (problem) {
      console.error(`Apple sign-in is not configured: ${problem}`);
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(problem)}`);
    }
    return res.redirect(oauthService.getAppleAuthUrl());
  } catch (error) {
    return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(error.message || 'Apple sign-in failed to start')}`);
  }
};

/**
 * POST /api/auth/apple/callback
 * Apple sends a POST request with form_post response mode containing id_token and code
 */
exports.appleAuthCallback = async (req, res, next) => {
  const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  try {
    const { id_token, error, user: userJson } = req.body;

    if (error) {
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(error)}`);
    }

    if (!id_token) {
      return res.redirect(`${clientUrl}/login?error=${encodeURIComponent('No ID token provided by Apple')}`);
    }

    const appleProfile = await oauthService.verifyAppleIdToken(id_token);

    // Apple only provides user details (name) on the first sign-in inside userJson
    let userName = '';
    if (userJson) {
      try {
        const parsed = typeof userJson === 'string' ? JSON.parse(userJson) : userJson;
        if (parsed.name) {
          userName = [parsed.name.firstName, parsed.name.lastName].filter(Boolean).join(' ');
        }
      } catch (e) {
        // Ignore parse error
      }
    }

    const user = await oauthService.findOrCreateOAuthUser({
      provider: 'apple',
      providerId: appleProfile.appleId,
      email: appleProfile.email,
      name: userName
    });

    await joinPendingGroups(user);
    const { accessToken } = generateTokens(user._id);

    res.cookie('token', accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: ttlToMs(ACCESS_TOKEN_TTL())
    });

    return res.redirect(`${clientUrl}/login?token=${accessToken}`);
  } catch (err) {
    console.error('Apple OAuth callback error:', err);
    return res.redirect(`${clientUrl}/login?error=${encodeURIComponent(err.message || 'Apple authentication failed')}`);
  }
};

/**
 * POST /api/auth/apple
 * Direct token verification from Apple Sign-In JS client SDK
 */
exports.appleAuthVerify = async (req, res, next) => {
  try {
    const { token, name } = req.body;
    if (!token) throw new ValidationError('Apple token is required');

    const appleProfile = await oauthService.verifyAppleIdToken(token);

    const user = await oauthService.findOrCreateOAuthUser({
      provider: 'apple',
      providerId: appleProfile.appleId,
      email: appleProfile.email,
      name: name || ''
    });

    await joinPendingGroups(user);
    return sendAuthResponse(res, user, 200);
  } catch (error) {
    next(error);
  }
};
