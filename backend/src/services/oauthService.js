const axios = require('axios');
const { OAuth2Client } = require('google-auth-library');
const appleSignin = require('apple-signin-auth');
const User = require('../models/User');
const crypto = require('node:crypto');
const { AuthError, ValidationError, ForbiddenError } = require('../utils/errors');

const sameText = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// One place decides the redirect URI so the auth URL, token exchange and the setup hint always agree.
const googleRedirectUri = () => String(process.env.GOOGLE_CALLBACK_URL || `http://localhost:${process.env.PORT || 5001}/api/auth/google/callback`).trim();

class OAuthService {
  googleRedirectUri() { return googleRedirectUri(); }

  constructor() {
    this.googleClient = new OAuth2Client(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      googleRedirectUri()
    );
  }

  /** Returns a human-readable problem with the Google settings in backend/.env, or '' when they look usable. */
  googleConfigProblem() {
    const id = String(process.env.GOOGLE_CLIENT_ID || '').trim();
    const secret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/i.test(id)) {
      return `GOOGLE_CLIENT_ID in backend/.env is not a real Google client ID (it must end in .apps.googleusercontent.com). Create an OAuth client (Web application) in Google Cloud Console, add this Authorized redirect URI: ${googleRedirectUri()}, then put its Client ID and secret in backend/.env and restart the backend.`;
    }
    if (!secret || /^your[_-]/i.test(secret)) {
      return 'GOOGLE_CLIENT_SECRET in backend/.env is missing. Copy the client secret of the same OAuth client and restart the backend.';
    }
    return '';
  }

  /** Same for Apple. */
  appleConfigProblem() {
    const bad = (v) => !String(v || '').trim() || /^your[_-]/i.test(String(v));
    if (bad(process.env.APPLE_CLIENT_ID) || bad(process.env.APPLE_TEAM_ID) || bad(process.env.APPLE_KEY_ID)) {
      return 'Apple sign-in needs APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID and the private key from an Apple Developer account in backend/.env. They are not set yet.';
    }
    return '';
  }

  /**
   * Google's consent screen URL for one sign-in transaction: state (login CSRF), nonce (ID token replay) and PKCE (code interception).
   */
  getGoogleAuthUrl({ state, nonce, codeChallenge }) {
    if (!process.env.GOOGLE_CLIENT_ID) {
      throw new ValidationError('GOOGLE_CLIENT_ID is not configured in backend environment.');
    }
    if (!state || !nonce || !codeChallenge) throw new ValidationError('A Google sign-in needs a state, a nonce and a PKCE challenge.');
    const params = new URLSearchParams({
      client_id: String(process.env.GOOGLE_CLIENT_ID).trim(),
      redirect_uri: googleRedirectUri(),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account'
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  /**
   * Exchanges the authorization code (with the PKCE verifier) and returns the VERIFIED ID token claims: signature, audience, issuer and
   * expiry are checked by Google's library. An answer without an ID token is refused (no unverified userinfo fallback).
   */
  async verifyGoogleCode(code, codeVerifier) {
    try {
      const tokenResponse = await axios.post('https://oauth2.googleapis.com/token', {
        code,
        client_id: String(process.env.GOOGLE_CLIENT_ID).trim(),
        client_secret: String(process.env.GOOGLE_CLIENT_SECRET || '').trim(),
        redirect_uri: googleRedirectUri(),
        grant_type: 'authorization_code',
        code_verifier: codeVerifier
      }, { timeout: 15000, maxRedirects: 0 });
      const idToken = tokenResponse.data && tokenResponse.data.id_token;
      if (!idToken) throw new Error('Google did not return an ID token.');
      const ticket = await this.googleClient.verifyIdToken({ idToken, audience: String(process.env.GOOGLE_CLIENT_ID).trim() });
      return ticket.getPayload();
    } catch (error) {
      const errDetail = error.response?.data?.error_description || error.message;
      throw new AuthError(`Failed to authenticate with Google: ${errDetail}`);
    }
  }

  /** The account details Veave trusts from verified Google claims, after the nonce and verified-email checks. */
  googleIdentity(claims, expectedNonce) {
    if (!claims || typeof claims !== 'object') throw new AuthError('Google did not confirm the sign-in.');
    if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new AuthError('The sign-in did not come from Google.');
    if (!expectedNonce || !claims.nonce || !sameText(claims.nonce, expectedNonce)) throw new AuthError('The Google sign-in could not be matched to this browser. Please try again.');
    if (!claims.sub) throw new AuthError('Google did not return an account id.');
    if (!claims.email) throw new ValidationError('Google did not return an email address.');
    if (claims.email_verified !== true && claims.email_verified !== 'true') throw new AuthError('This Google account\'s email address is not verified. Verify it with Google, then try again.');
    return { providerId: String(claims.sub), email: String(claims.email).toLowerCase(), emailVerified: true, name: claims.name || String(claims.email).split('@')[0], avatar: claims.picture || '' };
  }

  /**
   * Generates Apple Sign-In authorization URL
   */
  getAppleAuthUrl({ state, nonce }) {
    if (!process.env.APPLE_CLIENT_ID) {
      throw new ValidationError('APPLE_CLIENT_ID is not configured in backend environment.');
    }
    if (!state || !nonce) throw new ValidationError('An Apple sign-in needs a state and a nonce.');

    const redirectUri = process.env.APPLE_CALLBACK_URL || `http://localhost:${process.env.PORT || 5001}/api/auth/apple/callback`;
    const params = new URLSearchParams({
      client_id: process.env.APPLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code id_token',
      scope: 'name email',
      response_mode: 'form_post',
      state,
      nonce
    });

    return `https://appleid.apple.com/auth/authorize?${params.toString()}`;
  }

  /**
   * Verifies Apple ID Token from client SDK or form_post callback
   */
  async verifyAppleIdToken(idToken, expectedNonce) {
    let payload;
    try {
      payload = await appleSignin.verifyIdToken(idToken, {
        audience: process.env.APPLE_CLIENT_ID,
        nonce: expectedNonce,
        ignoreExpiration: false
      });
    } catch (error) {
      throw new AuthError(`Invalid Apple ID token: ${error.message}`);
    }
    if (!expectedNonce || !payload.nonce || !sameText(payload.nonce, expectedNonce)) throw new AuthError('The Apple sign-in could not be matched to this browser. Please try again.');
    if (!payload.sub) throw new AuthError('Apple did not return an account id.');
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    return { providerId: String(payload.sub), email: payload.email ? String(payload.email).toLowerCase() : '', emailVerified: verified };
  }

  /**
   * The account a verified provider identity signs in to (WP2 / F-SEC3):
   *
   *   1. the account already linked to this provider id
   *   2. intent "link": the signed-in account that started the transaction, if the identity is not linked to anyone else
   *   3. an account with the same, provider-VERIFIED email that has no password and no other identity of this provider (nothing
   *      competes with the provider's proof of the email)
   *   4. a new account
   *
   * An unverified email never links or creates anything. An account that has a password is never taken over by email alone: its owner
   * signs in with the password and connects the provider from Settings (intent "link"), which proves control of both.
   */
  async resolveOAuthUser({ provider, providerId, email, emailVerified, name, avatar, linkUserId = null }) {
    const field = provider === 'google' ? 'googleId' : 'appleId';
    const label = provider === 'google' ? 'Google' : 'Apple';
    if (!providerId) throw new AuthError(`${label} did not return an account id.`);

    let user = await User.findOne({ [field]: providerId });
    if (linkUserId) {
      if (user && String(user._id) !== String(linkUserId)) throw new ForbiddenError(`This ${label} account is already connected to another Veave account.`, 'OAUTH_IDENTITY_IN_USE');
      if (user) return user;
      return this.linkIdentity(linkUserId, field, providerId, label);
    }
    if (user) {
      if (avatar && !user.avatar) { user.avatar = avatar; await user.save(); }
      return user;
    }

    if (!email || !emailVerified) throw new AuthError(`${label} did not confirm this email address, so it cannot be used to sign in.`);
    user = await User.findOne({ email: email.toLowerCase() });
    if (user) {
      if (user[field]) throw new ForbiddenError(`This email address belongs to a Veave account that is connected to a different ${label} account.`, 'OAUTH_IDENTITY_MISMATCH');
      if (user.password) throw new ForbiddenError(`An account with this email already signs in with a password. Log in with your password, then connect ${label} under Settings.`, 'OAUTH_LINK_REQUIRES_LOGIN');
      const linked = await this.linkIdentity(user._id, field, providerId, label);
      if (avatar && !linked.avatar) { linked.avatar = avatar; await linked.save(); }
      return linked;
    }

    if (!(await require('./admin/settingsService').get('platform')).registrationOpen) throw new ValidationError('New registrations are closed right now.');
    try {
      user = await User.create({
        name: name || email.split('@')[0],
        email: email.toLowerCase(),
        avatar: avatar || '',
        [field]: providerId
      });
    } catch (error) {
      // Two sign-ins with the same new email at the same moment: the second finds the account the first created.
      if (error.code === 11000) return this.resolveOAuthUser({ provider, providerId, email, emailVerified, name, avatar });
      throw error;
    }
    await require('./admin/newUserService').onUserCreated(user);
    return user;
  }

  /** Attaches a provider identity to one account, atomically, and never to a second account. */
  async linkIdentity(userId, field, providerId, label) {
    const linked = await User.findOneAndUpdate({ _id: userId, $or: [{ [field]: null }, { [field]: { $exists: false } }, { [field]: providerId }] }, { $set: { [field]: providerId } }, { new: true });
    if (!linked) throw new ForbiddenError(`This Veave account is already connected to a different ${label} account.`, 'OAUTH_IDENTITY_MISMATCH');
    // Two accounts linking the same identity at the same moment: the later one is undone.
    const holders = await User.find({ [field]: providerId }).select('_id').sort({ _id: 1 }).lean();
    if (holders.length > 1 && String(holders[0]._id) !== String(linked._id)) {
      await User.updateOne({ _id: linked._id, [field]: providerId }, { $unset: { [field]: 1 } });
      throw new ForbiddenError(`This ${label} account is already connected to another Veave account.`, 'OAUTH_IDENTITY_IN_USE');
    }
    return linked;
  }
}

module.exports = new OAuthService();
