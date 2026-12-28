const rateLimit = require('express-rate-limit');
const { authSettings } = require('../config/securityConfig');
const { refreshSessionIdOf } = require('../services/auth/sessionService');

const isDev = process.env.NODE_ENV !== 'production';

const isLocalhost = (req) => {
  const ip = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.includes('127.0.0.1');
};

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 10000 : 3000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // In local development or localhost requests, never rate-limit
    if (isDev || isLocalhost(req)) return true;
    // Never rate-limit static assets, icons, or favicon
    if (req.path === '/favicon.ico' || req.originalUrl?.includes('favicon.ico')) return true;
    // Never rate-limit background job polling status endpoints
    if (req.originalUrl?.includes('/api/ai/jobs/')) return true;
    return false;
  },
  message: { success: false, error: { message: 'Too many requests, please try again later.' } }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 500 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDev || isLocalhost(req),
  message: { success: false, error: { message: 'Too many authentication attempts, please try again later.' } }
});

// Renewing a session is not a login attempt: it has its own limit, counted per session (a guessed refresh token is useless: its secret is
// 256 random bits), so people sharing one network address never use up each other's renewals and get signed out.
const { refreshRateWindowMs, refreshRateMax } = authSettings();
const refreshLimiter = rateLimit({
  windowMs: refreshRateWindowMs,
  max: refreshRateMax,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDev || isLocalhost(req),
  keyGenerator: (req) => { const sessionId = refreshSessionIdOf(req); return sessionId ? `session:${sessionId}` : `ip:${req.ip}`; },
  message: { success: false, error: { message: 'Too many session renewals, please try again shortly.', code: 'REFRESH_RATE_LIMITED' } }
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 500 : 200,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDev || isLocalhost(req),
  message: { success: false, error: { message: 'Too many AI requests, please try again later.' } }
});

const uploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: isDev ? 1000 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDev || isLocalhost(req),
  message: { success: false, error: { message: 'Too many uploads, please wait a few minutes and try again.' } }
});

// The admin API: a generous limit for browsing, a strict one for operations that change money-like data or upload files.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 5000 : 1500,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { success: false, error: { message: 'Too many admin requests, please slow down.' } }
});

const adminSensitiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 500 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { success: false, error: { message: 'Too many sensitive admin operations, please wait a few minutes.' } }
});

// Payments: starting a checkout or verifying one. Keyed by account, not IP, so shared networks are not punished.
const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 500 : 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user ? `u:${req.user._id}` : `ip:${req.ip}`),
  skip: () => process.env.NODE_ENV === 'test',
  message: { success: false, error: { message: 'Too many payment attempts. Please wait a few minutes and try again.' } }
});

module.exports = { paymentLimiter, generalLimiter, authLimiter, refreshLimiter, aiLimiter, uploadLimiter, adminLimiter, adminSensitiveLimiter };
