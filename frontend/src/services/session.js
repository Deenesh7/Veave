import { API_URL } from '../config';

/**
 * The browser side of a Veave session. The tokens live in HttpOnly cookies that page scripts cannot read; what is kept here is:
 *
 *   - a plain "signed in" marker in localStorage (no secret: it only decides what the UI shows before the profile has loaded)
 *   - the CSRF header: every request that changes something repeats the readable `veave_csrf` cookie in X-CSRF-Token
 *   - refresh: an expired access token (401 TOKEN_EXPIRED) is renewed once through /auth/refresh (one request for all of a tab's callers)
 *   - signing out happens only when the server says the session is over, never because a request failed for a passing reason
 *
 * Older builds kept the access token itself in localStorage ('veave_token'); migrateLegacyToken() moves such a browser to a cookie session.
 */
const MARKER = 'veave_session';
const LEGACY_TOKEN = 'veave_token';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const hasSession = () => { try { return localStorage.getItem(MARKER) === '1'; } catch { return false; } };
export const markSignedIn = () => { try { localStorage.setItem(MARKER, '1'); } catch { /* storage unavailable */ } };
export const markSignedOut = () => { try { localStorage.removeItem(MARKER); localStorage.removeItem(LEGACY_TOKEN); } catch { /* storage unavailable */ } };

export function readCookie(name) {
  // No cookie jar (server rendering, tests, sandboxed frames): there is nothing to read.
  const jar = typeof document !== 'undefined' && typeof document.cookie === 'string' ? document.cookie : '';
  const match = jar.split('; ').find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

/** Headers a state-changing request needs (empty for reads). */
export function csrfHeaders(method = 'GET') {
  if (SAFE_METHODS.has(String(method).toUpperCase())) return {};
  const token = readCookie('veave_csrf');
  return token ? { 'X-CSRF-Token': token } : {};
}

/** What a refresh attempt found out. Only ENDED means the user must log in again. */
export const REFRESH = Object.freeze({ RENEWED: 'renewed', ENDED: 'ended', UNAVAILABLE: 'unavailable' });
// The server's answers that mean the session is over (expired, signed out, revoked, account suspended).
const ENDED_CODES = new Set(['REFRESH_INVALID', 'REFRESH_REUSED', 'ACCOUNT_SUSPENDED']);
// When another tab renewed the session at the same moment, its answer (with the new cookies) may still be on its way: wait this long.
const RACE_SETTLE_MS = 1000;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

let refreshing = null;
/**
 * Renews the access token with the refresh cookie. Concurrent callers share one request. Resolves to a REFRESH value:
 *   RENEWED      the session lives on (also when another tab renewed it at the same moment)
 *   ENDED        the server says the session is over: the user has to log in again
 *   UNAVAILABLE  the renewal could not be done right now (offline, server restarting, rate limited): the session is NOT over
 */
export function refreshSession() {
  if (!refreshing) {
    refreshing = fetch(`${API_URL}/auth/refresh`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...csrfHeaders('POST') } })
      .then(async (response) => {
        if (response.ok) { markSignedIn(); return REFRESH.RENEWED; }
        const body = await response.json().catch(() => ({}));
        const code = body?.error?.code;
        if (code === 'REFRESH_RACE') { await wait(RACE_SETTLE_MS); return REFRESH.RENEWED; }
        if (ENDED_CODES.has(code) || (response.status === 401 && !code)) return REFRESH.ENDED;
        return REFRESH.UNAVAILABLE;
      })
      .catch(() => REFRESH.UNAVAILABLE)
      .finally(() => { setTimeout(() => { refreshing = null; }, 0); });
  }
  return refreshing;
}

/** Does this failed response mean "the access token expired, refreshing may help"? */
export async function isExpiredResponse(response) {
  if (response.status !== 401) return false;
  const body = await response.clone().json().catch(() => ({}));
  return body?.error?.code === 'TOKEN_EXPIRED';
}

/** fetch() for the Veave API: sends the session cookies and the CSRF header, and retries once after renewing an expired token. */
export async function authFetch(url, options = {}) {
  const build = () => ({ credentials: 'same-origin', ...options, headers: { ...(options.headers || {}), ...csrfHeaders(options.method) } });
  const response = await fetch(url, build());
  if (options.keepalive || !(await isExpiredResponse(response))) return response;
  if ((await refreshSession()) !== REFRESH.RENEWED) return response;
  return fetch(url, build());
}

/**
 * A browser that still holds an access token from an older build sends it once to /auth/profile, which answers with a real cookie session;
 * the stored token is then deleted whatever the answer.
 */
export async function migrateLegacyToken() {
  let legacy = null;
  try { legacy = localStorage.getItem(LEGACY_TOKEN); } catch { return; }
  if (!legacy) return;
  try {
    const response = await fetch(`${API_URL}/auth/profile`, { credentials: 'same-origin', headers: { Authorization: `Bearer ${legacy}` } });
    if (response.ok) markSignedIn();
  } catch { /* offline: the cookie session (if any) still works */ }
  try { localStorage.removeItem(LEGACY_TOKEN); } catch { /* storage unavailable */ }
}
