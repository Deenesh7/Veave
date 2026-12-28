/**
 * Does the cloned website's navigation reach every page the real website's navigation reaches?
 *
 * The real menu is read from the live home page (header and nav elements, in menu order). Each entry is followed through the site's
 * redirects, because a menu "folder" ("About Us", /about-us) usually just forwards to its first page (/profile). The clone's menu is
 * read from the project's own navigation files (header, navbar, menu, footer components and the route list): every internal address
 * they link to. An entry of the real menu is MISSING when the page it leads to exists in the project but nothing in the clone's
 * navigation links to it, and a link is WRONG when the clone sends a menu label somewhere other than where the real menu does.
 */

const { untrustedFetch } = require('../security/networkPolicy'); // every download of an untrusted URL: DNS-pinned, redirects re-validated (WP2 / F-SEC5)
const NAV_FILE = /(?:^|\/)(?:[\w-]*(?:nav|header|menu|topbar|masthead)[\w-]*)\.(?:jsx?|tsx?)$/i;

const decode = (text) => String(text || '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const cleanLabel = (html) => decode(String(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = (value) => {
  const path = String(value || '/').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
  return path || '/';
};
const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Menu entries of the real site's home page, in order: [{ label, path }] (same site only, de-duplicated). */
function menuEntriesFromHtml(html, origin) {
  const chrome = [...String(html || '').matchAll(/<(header|nav)\b[\s\S]*?<\/\1>/gi)].map((match) => match[0]).join('\n');
  const out = [];
  const seen = new Set();
  const host = (value) => value.replace(/^www\./i, '').toLowerCase();
  for (const match of chrome.matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const href = (match[1].match(/\bhref\s*=\s*["']([^"']+)["']/i) || [])[1];
    const label = cleanLabel(match[2]);
    if (!href || !label || /^(?:#|mailto:|tel:|javascript:)/i.test(href)) continue;
    let url;
    try { url = new URL(decode(href), origin); } catch { continue; }
    if (host(url.hostname) !== host(new URL(origin).hostname)) continue;
    if (/\.(?:jpe?g|png|gif|webp|svg|pdf|css|js)$/i.test(url.pathname)) continue;
    const path = norm(url.pathname);
    const key = `${path}|${slug(label)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, path });
  }
  return out;
}

/** Every internal address (and the label next to it, when there is one) the clone's navigation files link to. */
function linksInProject(files) {
  const links = [];
  for (const file of files) {
    if (file.encoding === 'base64' || typeof file.content !== 'string' || !file.content) continue;
    if (!NAV_FILE.test(file.path) || /\/pages\//.test(file.path)) continue;
    const text = file.content;
    for (const match of text.matchAll(/\[\s*(['"`])([^'"`\n]{1,60})\1\s*,\s*(['"`])(\/[^'"`\s]*)\3\s*\]/g)) links.push({ label: match[2], path: norm(match[4]), file: file.path });
    for (const match of text.matchAll(/\{[^{}]*\}/g)) {
      const label = (match[0].match(/\b(?:label|name|title|text)\s*:\s*(['"`])([^'"`\n]{1,60})\1/) || [])[2];
      const path = (match[0].match(/\b(?:href|to|path|url)\s*:\s*(['"`])(\/[^'"`\s]*)\1/) || [])[2];
      if (path) links.push({ label: label || '', path: norm(path), file: file.path });
    }
    for (const match of text.matchAll(/<(?:Link|NavLink|a)\b[^>]*?\b(?:to|href)\s*=\s*(?:\{\s*)?(['"`])(\/[^'"`\s]*)\1[^>]*>([^<{]*)/g)) links.push({ label: match[3].trim(), path: norm(match[2]), file: file.path });
    for (const match of text.matchAll(/\b(?:to|href)\s*=\s*\{\s*([^}]*)\}/g)) {
      for (const path of match[1].matchAll(/(['"`])(\/[^'"`\s]*)\1/g)) links.push({ label: '', path: norm(path[2]), file: file.path });
    }
  }
  return links;
}

/**
 * @param real     [{ label, path }] from menuEntriesFromHtml
 * @param resolve  async (path) => final path after redirects (injectable; the default follows nothing)
 * @param projectPaths  the pages (routes) the project has
 */
async function auditNavigation({ real, files, projectPaths, resolve = async (path) => path, rendered = null }) {
  const have = new Set(projectPaths.map(norm));
  // What the rendered menu really links to wins over what the source text mentions (a list can hold entries that are never drawn).
  const links = Array.isArray(rendered) && rendered.length ? rendered.map((link) => ({ label: link.label || '', path: norm(link.path), file: 'rendered' })) : linksInProject(files);
  const linked = new Set(links.map((link) => link.path));
  const missing = [];
  const wrong = [];
  const unreachable = [];
  const targets = {};
  for (const entry of real) {
    const target = norm(await resolve(entry.path).catch(() => entry.path));
    targets[entry.path] = target;
    if (target === '/' && entry.path !== '/') continue;
    if (!have.has(target) && !have.has(entry.path)) { unreachable.push({ ...entry, target }); continue; }
    const here = [target, entry.path].find((path) => have.has(path));
    // The clone's menu has an entry with this label: it must lead where the real one leads. Otherwise the page itself must be linked somewhere.
    const sameLabel = links.filter((link) => slug(link.label) && slug(link.label) === slug(entry.label));
    if (sameLabel.length) {
      if (!sameLabel.some((link) => [here, entry.path, target].includes(link.path))) wrong.push({ label: entry.label, has: sameLabel[0].path, wants: here });
    } else if (!(linked.has(here) || linked.has(entry.path) || linked.has(target))) {
      missing.push({ label: entry.label, path: here });
    }
  }
  return { missing, wrong, unreachable, checked: real.length, rendered: [...linked], targets };
}

function describe(result) {
  const parts = [];
  if (result.missing.length) parts.push(`${result.missing.length} page(s) in the real menu are not linked from the clone's menu: ${result.missing.map((item) => `${item.label} (${item.path})`).join(', ')}`);
  if (result.wrong.length) parts.push(`${result.wrong.length} menu link(s) go to a different page than on the real site: ${result.wrong.map((item) => `${item.label} -> ${item.has} (real: ${item.wants})`).join(', ')}`);
  if (result.unreachable.length) parts.push(`${result.unreachable.length} menu entr${result.unreachable.length === 1 ? 'y leads' : 'ies lead'} to pages not cloned yet: ${result.unreachable.map((item) => item.label).join(', ')}`);
  return parts.join('. ');
}

/** Runs inside the rendered page: every internal link in the header, menus and navigation (hidden dropdown entries included). */
function inspectNavLinks() {
  const out = [];
  const seen = new Set();
  for (const anchor of document.querySelectorAll('header a[href], nav a[href], [role="navigation"] a[href]')) {
    let url;
    try { url = new URL(anchor.getAttribute('href'), location.href); } catch { continue; }
    if (url.origin !== location.origin) continue;
    const label = (anchor.textContent || anchor.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    const key = `${url.pathname}|${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, path: url.pathname });
  }
  return out;
}

/** The real site's menu and a resolver that follows its redirects (every hop checked as a public address, same site only). */
async function fetchRealMenu({ sourceUrl, validateUrl, signal }) {
  const origin = new URL(sourceUrl).origin;
  const host = (value) => value.replace(/^www\./i, '').toLowerCase();
  const get = async (start, { head = false } = {}) => {
    let url = start;
    for (let hop = 0; hop < 5; hop += 1) {
      signal?.throwIfAborted?.();
      await validateUrl(url);
      const response = await untrustedFetch(url, { method: head ? 'HEAD' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; VeaveCloner/1.0)' } });
      const next = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && next) {
        const target = new URL(next, url);
        if (host(target.hostname) !== host(new URL(origin).hostname)) return { url, body: '' };
        url = target.href;
        continue;
      }
      return { url, body: head || !response.ok ? '' : await response.text() };
    }
    return { url, body: '' };
  };
  const home = await get(`${origin}/`);
  const entries = menuEntriesFromHtml(home.body, origin);
  const cache = new Map();
  const resolve = async (path) => {
    if (!cache.has(path)) cache.set(path, get(`${origin}${path}`, { head: true }).then((result) => new URL(result.url).pathname).catch(() => path));
    return cache.get(path);
  };
  return { entries, resolve };
}

module.exports = { inspectNavLinks, fetchRealMenu, menuEntriesFromHtml, linksInProject, auditNavigation, describe };
