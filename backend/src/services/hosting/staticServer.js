const fs = require('node:fs');
const path = require('node:path');
const PublishedSite = require('../../models/PublishedSite');
const DomainConnection = require('../../models/DomainConnection');
const { hostingConfig } = require('./config');
const { validateSlug } = require('./slug');
const { versionDir, SAFE_VERSION } = require('./storage');
const { resolveInside } = require('./safePath');

const crypto = require('node:crypto');
// Lets the publish step check the files of a site whose Veave address is switched off. Derived from a server secret, so only this
// server (not a visitor) can produce it.
const INTERNAL_CHECK_HEADER = 'x-veave-internal-check';
const internalCheckToken = () => crypto.createHash('sha256').update(`internal-check:${process.env.JWT_SECRET || process.env.DOMAIN_VERIFY_SECRET || 'dev'}`).digest('hex');

const TTL_MS = 5000;
const cache = new Map();
const MAX_CACHE_ENTRIES = 2000;

// Bounded: probes for random hostnames must not grow the map forever.
function remember(key, value) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k);
    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  }
  cache.set(key, value);
}

function invalidateSite(slug, customDomain) {
  if (slug) cache.delete(slug);
  if (customDomain) cache.delete(`domain:${customDomain}`);
}

async function lookupSite(slug) {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.site;
  const site = await PublishedSite.findOne({ slug }).select('slug status activeVersion subdomainEnabled').lean();
  remember(slug, { site, at: Date.now() });
  return site;
}

// A hostname serves a site only through a connection that is verified (claimed), routed and in a serving stage. Exact host
// match: "www.x.com" is served only if it was connected, never because "x.com" was.
// `pending` is for this server's own routing check only (see INTERNAL_CHECK_HEADER): the check runs before routing is switched on, so it
// must be able to see a claimed domain that is being routed. Visitors never get this view, and it is never cached.
async function lookupSiteByDomain(hostname, { pending = false } = {}) {
  const host = String(hostname || '').toLowerCase();
  const key = `domain:${host}`;
  const hit = pending ? null : cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.result;
  let result = { site: null, redirect: null };
  const connection = await DomainConnection.findOne({
    hostnames: host, claimed: true, live: true,
    ...(pending ? { stage: { $in: ['configuring_routing', 'ssl_pending', 'checking_health', 'active'] } }
      : { 'routing.activatedAt': { $ne: null }, stage: { $in: ['ssl_pending', 'checking_health', 'active'] } })
  }).select('siteId canonical includeWww apex kind ssl.status').lean();
  if (connection) {
    const site = await PublishedSite.findById(connection.siteId).select('slug status activeVersion').lean();
    // Redirect root <-> www only once HTTPS works, so visitors are never sent to an address that cannot load.
    const wanted = connection.kind === 'apex' && connection.includeWww && connection.canonical !== 'none'
      ? (connection.canonical === 'www' ? `www.${connection.apex}` : connection.apex) : null;
    result = { site, redirect: !pending && wanted && wanted !== host && connection.ssl?.status === 'active' ? wanted : null };
  } else {
    // Domains connected before the workflow existed keep working until they are reconnected through it.
    const bare = host.replace(/^www\./, '');
    const legacy = await PublishedSite.findOne({ customDomain: bare, customDomainStatus: 'verified' }).select('slug status activeVersion customDomainWww').lean();
    if (legacy && (host === bare || legacy.customDomainWww !== false) && !(await DomainConnection.exists({ siteId: legacy._id, live: true }))) result = { site: legacy, redirect: null };
  }
  if (!pending) remember(key, { result, at: Date.now() });
  return result;
}

// "<slug>.<base>[:port]" -> slug, or null when the host is not a published-site host.
function slugFromHost(hostname, baseDomain) {
  const host = String(hostname || '').toLowerCase();
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!label || label.includes('.')) return null;
  return label;
}

function cacheControlFor(relativePath) {
  if (/\.html?$/i.test(relativePath)) return 'no-cache';
  // Vite emits content-hashed files under assets/: safe to cache forever, and a new deploy changes the names.
  if (/^assets\/.+-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(relativePath)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

function statFile(file) {
  return fs.promises.stat(file).then((stat) => (stat.isFile() ? stat : null)).catch(() => null);
}

function sendNotFoundPage(res, root, message) {
  const custom = path.join(root, '404.html');
  return statFile(custom).then((stat) => {
    if (stat) return res.status(404).set('Cache-Control', 'no-cache').sendFile('404.html', { root, dotfiles: 'deny' });
    return res.status(404).type('text/plain').send(message);
  });
}

async function serveHostedSite(req, res, next) {
  const { baseDomain } = hostingConfig();
  const slug = slugFromHost(req.hostname, baseDomain);
  const hostLower = String(req.hostname || '').toLowerCase();
  const isOwnHost = hostLower === baseDomain || hostLower.endsWith(`.${baseDomain}`) || hostLower === 'localhost' || /^[\d.]+$/.test(hostLower) || hostLower.endsWith('.localhost');
  const isCustomHost = !slug && !isOwnHost;
  if (!isCustomHost && (!slug || validateSlug(slug))) return next(); // not a site host (reserved labels such as "app" fall through to the API)
  try {
    const internal = req.headers[INTERNAL_CHECK_HEADER] === internalCheckToken();
    const found = isCustomHost ? await lookupSiteByDomain(hostLower, { pending: internal }) : { site: await lookupSite(slug), redirect: null };
    const site = found.site;
    if (isCustomHost && !site) return next();
    if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).set('Allow', 'GET, HEAD').end();
    if (found.redirect) return res.redirect(301, `https://${found.redirect}${req.originalUrl}`);
    if (!site || site.status !== 'published' || !SAFE_VERSION.test(String(site.activeVersion))) {
      return res.status(404).type('text/plain').send('This site is not published.');
    }
    // The Veave address is one of two independent ways to publish. When it is off, only a custom domain serves the site.
    if (!isCustomHost && site.subdomainEnabled === false && !internal) {
      return res.status(404).type('text/plain').send('This site is not published.');
    }
    const root = versionDir(site._id, site.activeVersion);
    let requested;
    try { requested = decodeURIComponent(req.path); } catch { return res.status(400).type('text/plain').send('Bad request'); }
    let relative = requested.replace(/^\/+/, '');
    if (!relative || relative.endsWith('/')) relative += 'index.html';
    const target = resolveInside(root, relative);
    if (!target) return res.status(400).type('text/plain').send('Bad request');

    let file = await statFile(target);
    let servedRelative = relative;
    if (!file) {
      const directoryIndex = resolveInside(root, `${relative}/index.html`);
      if (directoryIndex && await statFile(directoryIndex)) {
        file = true; servedRelative = `${relative}/index.html`;
      }
    }
    if (!file) {
      // Missing files with an extension are real 404s; extensionless paths are client-side routes -> SPA fallback.
      const looksLikeAsset = path.posix.extname(relative) !== '';
      if (looksLikeAsset) return await sendNotFoundPage(res, root, 'Not found');
      servedRelative = 'index.html';
    }
    res.set({
      'Cache-Control': cacheControlFor(servedRelative),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    return res.sendFile(servedRelative, { root, dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) res.status(error.status || 500).type('text/plain').send('Site file unavailable.');
    });
  } catch (error) {
    if (!res.headersSent) res.status(503).type('text/plain').send('Site temporarily unavailable.');
  }
}

module.exports = { serveHostedSite, invalidateSite, slugFromHost, cacheControlFor, lookupSiteByDomain, INTERNAL_CHECK_HEADER, internalCheckToken };
