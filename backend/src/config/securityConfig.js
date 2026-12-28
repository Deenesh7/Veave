/**
 * Security settings in one place (WP2): sessions and tokens, OAuth transactions, font sources and the outbound network policy.
 * Everything that differs per environment comes from environment variables; the defaults below are safe values for every environment.
 * Secret values are validated here and never logged.
 */
const DURATION = /^(\d+)\s*(ms|s|m|h|d)$/i;
const UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

class SecurityConfigError extends Error {
  constructor(message) { super(message); this.name = 'SecurityConfigError'; this.code = 'SECURITY_CONFIG'; }
}

function durationMs(name, value, fallback) {
  const raw = value === undefined || value === null || String(value).trim() === '' ? fallback : String(value).trim();
  const match = DURATION.exec(raw);
  if (!match) throw new SecurityConfigError(`${name} must be a duration such as 15m, 12h or 30d (got "${raw}").`);
  return Number(match[1]) * UNIT_MS[match[2].toLowerCase()];
}

function bool(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (/^(true|1|yes)$/i.test(String(value))) return true;
  if (/^(false|0|no)$/i.test(String(value))) return false;
  throw new SecurityConfigError(`${name} must be true or false.`);
}

function positiveInteger(name, value, fallback) {
  const raw = value === undefined || value === null || String(value).trim() === '' ? String(fallback) : String(value).trim();
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new SecurityConfigError(`${name} must be a whole number of at least 1 (got "${raw}").`);
  return Number(raw);
}

function list(value, fallback) {
  const raw = value === undefined || value === '' ? fallback : value;
  return String(raw).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

// Values that ship in examples, tutorials and this repository's own development files. A secret equal to (or built on) one of them is
// public knowledge, whatever its length.
const KNOWN_WEAK = /^(?:secret|changeme|change[-_]?me|password|jwt[-_]?secret|your[-_].*|test[-_]?secret.*|dev[-_]?secret.*|example.*|default.*|supersecret.*|mysecret.*|veave.*secret.*)$/i;
const MIN_SECRET_LENGTH = 32;
const MIN_DISTINCT_CHARACTERS = 12;

/** Problems with one signing secret (never includes the value). */
function secretProblems(name, value) {
  const secret = String(value || '');
  if (!secret) return [`${name} is not set`];
  const problems = [];
  if (secret.length < MIN_SECRET_LENGTH) problems.push(`${name} is shorter than ${MIN_SECRET_LENGTH} characters`);
  if (new Set(secret).size < MIN_DISTINCT_CHARACTERS) problems.push(`${name} uses fewer than ${MIN_DISTINCT_CHARACTERS} different characters`);
  if (KNOWN_WEAK.test(secret) || /(?:secret|change|password|example|your_|your-)/i.test(secret)) problems.push(`${name} looks like a placeholder or default value`);
  return problems;
}

/**
 * Checks the token signing secrets. Production refuses to start with a weak, default or reused secret; other environments get the list
 * of problems back so the caller can warn. JWT_REFRESH_SECRET is only needed while old refresh tokens may exist; new refresh tokens are
 * random values stored as hashes, so it is checked only when set.
 */
function assertTokenSecrets(env = process.env) {
  const problems = secretProblems('JWT_SECRET', env.JWT_SECRET);
  if (env.JWT_REFRESH_SECRET) {
    problems.push(...secretProblems('JWT_REFRESH_SECRET', env.JWT_REFRESH_SECRET));
    if (env.JWT_REFRESH_SECRET === env.JWT_SECRET) problems.push('JWT_REFRESH_SECRET must differ from JWT_SECRET');
  }
  if (problems.length && env.NODE_ENV === 'production') {
    throw new SecurityConfigError(`Refusing to start: ${problems.join('; ')}. Generate a new value with \`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"\` (see deploy/ops/SECURITY_MIGRATION.md).`);
  }
  return problems;
}

/** Session and token lifecycle. */
function authSettings(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const settings = {
    production,
    accessTtlMs: durationMs('ACCESS_TOKEN_TTL', env.ACCESS_TOKEN_TTL, '15m'),
    // How long a sign-in lasts, counted from the moment of signing in (refreshing never extends it). After it the user logs in again.
    refreshTtlMs: durationMs('REFRESH_TOKEN_TTL', env.REFRESH_TOKEN_TTL, '7d'),
    // A refresh token that was replaced moments ago is a second tab racing the first, not a theft: it is refused without ending the session.
    reuseGraceMs: durationMs('REFRESH_REUSE_GRACE', env.REFRESH_REUSE_GRACE, '10s'),
    // Refreshes allowed per session (not per IP: many people behind one office network must not use up each other's refreshes) per window.
    // Kept apart from the login limit, so failed logins on a shared network never stop a signed-in user from renewing their session.
    refreshRateWindowMs: durationMs('AUTH_REFRESH_RATE_WINDOW', env.AUTH_REFRESH_RATE_WINDOW, '15m'),
    refreshRateMax: positiveInteger('AUTH_REFRESH_RATE_MAX', env.AUTH_REFRESH_RATE_MAX, 60),
    issuer: String(env.JWT_ISSUER || 'veave'),
    audience: String(env.JWT_AUDIENCE || 'veave-app'),
    // Access tokens issued before the session upgrade carry no session id. They stay valid until they expire (at most their old 7 day
    // lifetime) unless the account's sessions were revoked; set false once that time has passed after the upgrade.
    acceptLegacyTokens: bool('AUTH_ACCEPT_LEGACY_TOKENS', env.AUTH_ACCEPT_LEGACY_TOKENS, true),
    cookieSecure: bool('AUTH_COOKIE_SECURE', env.AUTH_COOKIE_SECURE, production),
    cookieDomain: env.AUTH_COOKIE_DOMAIN ? String(env.AUTH_COOKIE_DOMAIN) : undefined,
    oauthTransactionTtlMs: durationMs('OAUTH_TRANSACTION_TTL', env.OAUTH_TRANSACTION_TTL, '10m'),
    oauthExchangeTtlMs: durationMs('OAUTH_EXCHANGE_TTL', env.OAUTH_EXCHANGE_TTL, '2m')
  };
  if (settings.accessTtlMs > 24 * UNIT_MS.h) throw new SecurityConfigError('ACCESS_TOKEN_TTL must be at most 24h: sessions last through the refresh token, not the access token.');
  if (settings.refreshTtlMs < settings.accessTtlMs) throw new SecurityConfigError('REFRESH_TOKEN_TTL must be longer than ACCESS_TOKEN_TTL.');
  if (production && !settings.cookieSecure) throw new SecurityConfigError('AUTH_COOKIE_SECURE cannot be false in production.');
  return settings;
}

/** Hosts a saved custom font stylesheet may come from (it is loaded by every browser that opens the design system). */
function fontSettings(env = process.env) {
  return { hosts: list(env.CUSTOM_FONT_URL_HOSTS, 'fonts.googleapis.com') };
}

module.exports = { authSettings, assertTokenSecrets, secretProblems, fontSettings, durationMs, SecurityConfigError };
