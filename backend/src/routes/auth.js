const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const auth = require('../middleware/auth');
const { authLimiter, refreshLimiter } = require('../middleware/rateLimiter');

// Starting a provider sign-in reads the session if there is one ("connect Google" while signed in); a broken session is just no session.
const sessionIfAny = (req, res, next) => auth.optionalAuth(req, res, (error) => { if (error) req.user = null; next(); });

// Standard Auth (sessions live in HttpOnly cookies; see services/auth/sessionService)
router.post('/register', authLimiter, authController.register);
router.post('/login', authLimiter, authController.login);
router.post('/logout', sessionIfAny, authController.logout);
router.post('/logout-all', auth, authController.logoutAll);
router.get('/profile', auth.optionalAuth, authController.getProfile);
router.post('/refresh', refreshLimiter, authController.refreshToken);

// Google / Apple: redirect flow only (state, nonce, PKCE, one-time exchange). The old endpoints that accepted an ID token posted by the
// page (no state or nonce binding) are gone.
router.get('/google', authLimiter, sessionIfAny, authController.googleAuthInit);
router.get('/google/callback', authLimiter, authController.googleAuthCallback);
router.get('/apple', authLimiter, sessionIfAny, authController.appleAuthInit);
router.post('/apple/callback', authLimiter, authController.appleAuthCallback);
router.post('/oauth/exchange', authLimiter, authController.oauthExchange);

module.exports = router;
