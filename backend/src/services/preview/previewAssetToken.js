/**
 * Preview asset tokens. The stored token (48 hex characters) names a project's compiled preview and never changes while the project lives,
 * so a copy of an old URL would work for ever. What is handed out is a SIGNED token that stops working after a while:
 *
 *   <48 hex: the stored token><8 hex: expiry, seconds since 1970><16 hex: signature>
 *
 * The signature (HMAC-SHA256 over the token, the expiry and what the token is for) is made with a secret only the server knows, so a
 * token cannot be given a later expiry or be used for something else. The result is still plain hex, so URLs built from it keep working
 * wherever the studio reads `/api/preview-assets/<hex>/…`.
 */
const crypto = require('node:crypto');
const logger = require('../../utils/logger');

const SCOPE = 'preview-asset:v1';
const BASE = /^[a-f0-9]{48}$/;
const SIGNED = /^([a-f0-9]{48})([a-f0-9]{8})([a-f0-9]{16})$/;

let fallbackSecret = null;
function secret() {
  const configured = process.env.PREVIEW_ASSET_SECRET || process.env.JWT_SECRET;
  if (configured && !/^your_|change_this/i.test(configured)) return configured;
  // No secret configured: one is made for this process (tokens then stop working at a restart, until the preview is opened again).
  if (!fallbackSecret) { fallbackSecret = crypto.randomBytes(32).toString('hex'); logger.warn('PREVIEW_ASSET_SECRET is not set (and JWT_SECRET is a placeholder): preview asset tokens are signed with a key made for this process.'); }
  return fallbackSecret;
}

const ttlSeconds = () => Math.max(60, Number.parseInt(process.env.PREVIEW_ASSET_TTL_SECONDS, 10) || 24 * 60 * 60);
const sign = (base, expiry) => crypto.createHmac('sha256', secret()).update(`${SCOPE}|${base}|${expiry}`).digest('hex').slice(0, 16);

/** The signed, expiring token to hand out for a stored token (null stays null). */
function issue(base, { now = Date.now(), ttl = ttlSeconds() } = {}) {
  if (!BASE.test(String(base || ''))) return base || null;
  const expiry = Math.floor(now / 1000) + ttl;
  const hex = expiry.toString(16).padStart(8, '0');
  return `${base}${hex}${sign(base, hex)}`;
}

/**
 * The stored token behind what a URL carried, or null: not a token, a wrong signature, an expired one. A bare 48-character token (handed
 * out before signing existed) is accepted only while PREVIEW_ASSET_LEGACY_TOKENS is not "off".
 */
function resolve(raw, { now = Date.now() } = {}) {
  const value = String(raw || '');
  const signed = SIGNED.exec(value);
  if (signed) {
    const [, base, hex, signature] = signed;
    const expected = Buffer.from(sign(base, hex));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    if (Number.parseInt(hex, 16) * 1000 < now) return null;
    return base;
  }
  if (BASE.test(value) && String(process.env.PREVIEW_ASSET_LEGACY_TOKENS || 'on').toLowerCase() !== 'off') return value;
  return null;
}

module.exports = { issue, resolve, ttlSeconds };
