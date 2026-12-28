const { AuthError, ForbiddenError, ValidationError } = require('../../utils/errors');
const { fontSettings } = require('../../config/securityConfig');

/**
 * Who may change which theme palettes and custom fonts (WP2 / F-SEC7).
 *
 *   shared (userId: null)  seen by everybody, guests included; only the root administrator changes them, and only by asking for
 *                          scope "global" explicitly
 *   personal (userId)      the account's own; changed only by that account
 *
 * Guests can read the shared ones and change nothing. Project themes are separate (they live on the project and use project access).
 */
const isRootAdmin = (user) => Boolean(user && user.role === 'ADMIN' && user.isRootAdmin === true && user.status !== 'suspended');

function wantsGlobal(req) {
  return String(req.query?.scope || req.body?.scope || '').toLowerCase() === 'global';
}

/** The owner filter a write runs under. Throws for guests, and for anyone but the root administrator asking for the shared scope. */
function writeScope(req, what = 'this') {
  if (!req.user) throw new AuthError(`Log in to change ${what}.`);
  if (wantsGlobal(req)) {
    if (!isRootAdmin(req.user)) throw new ForbiddenError('Only the root administrator can change the shared design settings.', 'GLOBAL_SETTINGS_FORBIDDEN');
    return { userId: null };
  }
  return { userId: req.user._id };
}

/**
 * A custom font is a stylesheet URL that browsers load. Only https stylesheets from the configured font hosts are accepted, so a saved
 * font cannot point browsers (or anything that renders the page) at an arbitrary or internal address.
 */
function assertFontUrl(value) {
  if (value === undefined || value === null || value === '') return '';
  let url;
  try { url = new URL(String(value)); } catch { throw new ValidationError('The font address is not a valid URL.'); }
  const { hosts } = fontSettings();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname.toLowerCase())) {
    throw new ValidationError(`Fonts can only be imported from ${hosts.join(', ')} (an https stylesheet address).`);
  }
  return url.href;
}

module.exports = { writeScope, assertFontUrl, isRootAdmin };
