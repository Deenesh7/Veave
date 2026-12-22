const os = require('node:os');
const path = require('node:path');

const isProduction = () => process.env.NODE_ENV === 'production';

// Veave's production domain: the app lives at app.veave.net and every published site at <slug>.veave.net.
// Local development keeps using *.localhost, which needs no DNS and no purchase.
const PRODUCTION_DOMAIN = 'veave.net';

// Read lazily so tests and .env changes are honoured.
function hostingConfig() {
  const baseDomain = String(process.env.PUBLISH_BASE_DOMAIN || (isProduction() ? PRODUCTION_DOMAIN : 'localhost')).trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const scheme = process.env.PUBLISH_SCHEME || (isProduction() ? 'https' : 'http');
  // Dev (localhost) needs the API port in the URL; production sits behind a reverse proxy on 80/443.
  const publicPort = process.env.PUBLISH_PUBLIC_PORT !== undefined
    ? process.env.PUBLISH_PUBLIC_PORT
    : (baseDomain === 'localhost' ? String(process.env.PORT || 5000) : '');
  return {
    baseDomain,
    scheme,
    publicPort,
    storageDir: path.resolve(process.env.PUBLISH_STORAGE_DIR || path.join(__dirname, '../../../.published')),
    npmCacheDir: path.resolve(process.env.PUBLISH_NPM_CACHE_DIR || path.join(os.tmpdir(), 'veave-publish-npm-cache')),
    // Untrusted project code (vite config, plugins) runs during a build. Only a container is a real sandbox,
    // so local builds are opt-in in production.
    allowLocalBuild: process.env.PUBLISH_ALLOW_LOCAL_BUILD !== undefined
      ? process.env.PUBLISH_ALLOW_LOCAL_BUILD === 'true'
      : !isProduction(),
    installTimeoutMs: Number.parseInt(process.env.PUBLISH_INSTALL_TIMEOUT_MS, 10) || 5 * 60 * 1000,
    buildTimeoutMs: Number.parseInt(process.env.PUBLISH_BUILD_TIMEOUT_MS, 10) || 5 * 60 * 1000,
    maxSiteBytes: Number.parseInt(process.env.PUBLISH_MAX_SITE_BYTES, 10) || 1024 * 1024 * 1024,
    maxSiteFiles: Number.parseInt(process.env.PUBLISH_MAX_SITE_FILES, 10) || 20000,
    keepVersions: Math.max(2, Number.parseInt(process.env.PUBLISH_KEEP_VERSIONS, 10) || 3),
    verifyPublicUrl: process.env.PUBLISH_VERIFY_PUBLIC_URL !== undefined
      ? process.env.PUBLISH_VERIFY_PUBLIC_URL === 'true'
      : isProduction(),
    verifyOrigin: process.env.PUBLISH_VERIFY_ORIGIN || `http://127.0.0.1:${process.env.PORT || 5000}`
  };
}

function siteHost(slug, config = hostingConfig()) {
  return `${slug}.${config.baseDomain}`;
}

function siteUrl(slug, config = hostingConfig()) {
  const port = config.publicPort ? `:${config.publicPort}` : '';
  return `${config.scheme}://${siteHost(slug, config)}${port}/`;
}

// Custom-domain workflow settings (read lazily so tests and .env changes are honoured).
function domainConfig() {
  const hours = (name, fallback) => Math.max(0.0001, Number.parseFloat(process.env[name])) || fallback;
  const ms = (name, fallback) => Math.max(1, Number.parseInt(process.env[name], 10)) || fallback;
  return {
    // Where customers' domains must point. Nothing is hardcoded: both come from the deployment's environment.
    ipv4: String(process.env.PUBLISH_SERVER_IP || '').trim() || null,
    ipv6: String(process.env.PUBLISH_SERVER_IPV6 || '').trim() || null,
    // A neutral name customers' CNAME records may point at (for example edge.veave.net -> this server). Without it a CNAME points
    // at the site's own Veave address, which only exists while the Veave subdomain is switched on.
    cnameTarget: String(process.env.PUBLISH_CNAME_TARGET || '').trim().toLowerCase() || null,
    verifyTtlMs: hours('DOMAIN_VERIFY_TTL_HOURS', 168) * 3600 * 1000,         // how long a challenge stays valid
    // A-record routing verification: how many public resolvers must answer, how long the right answer must stay the same, and how long an
    // earlier verified claim by the same account still counts as proof (see domainOrchestrator.pending_verification).
    minResolvers: Math.max(1, Number.parseInt(process.env.DOMAIN_MIN_RESOLVERS, 10) || 2),
    stableMs: Number.isFinite(Number.parseInt(process.env.DOMAIN_STABLE_MS, 10)) ? Math.max(0, Number.parseInt(process.env.DOMAIN_STABLE_MS, 10)) : 60 * 1000,
    reverifyMs: (Math.max(0.0001, Number.parseFloat(process.env.DOMAIN_REVERIFY_DAYS)) || 30) * 24 * 3600 * 1000,
    dnsWaitMs: hours('DOMAIN_DNS_WAIT_HOURS', 72) * 3600 * 1000,              // propagation allowance
    healthIntervalMs: hours('DOMAIN_HEALTH_INTERVAL_HOURS', 6) * 3600 * 1000, // re-check of live domains
    tickMs: ms('DOMAIN_ORCHESTRATOR_INTERVAL_MS', 10000),
    leaseMs: ms('DOMAIN_STEP_LEASE_MS', 5 * 60 * 1000),
    maxSslAttempts: ms('DOMAIN_SSL_MAX_ATTEMPTS', 8),
    maxHealthAttempts: ms('DOMAIN_HEALTH_MAX_ATTEMPTS', 6),
    sslRenewWithinDays: ms('DOMAIN_SSL_RENEW_WITHIN_DAYS', 14),
    deployWaitMs: ms('DOMAIN_DEPLOY_WAIT_MS', 30 * 60 * 1000)
  };
}

/**
 * Can customers connect their own domain on this server? Only when published sites live under a real public domain: a customer's
 * DNS record can never point at "localhost" or any other name that exists only on one machine. (Tests may allow it explicitly.)
 */
function customDomainSupport(config = hostingConfig()) {
  if (process.env.DOMAIN_ALLOW_LOCAL === 'true') return { available: true, reason: null };
  const base = config.baseDomain;
  const reserved = ['localhost', 'local', 'internal', 'test', 'invalid', 'example', 'lan', 'home', 'corp', 'localdomain'];
  const publicName = base.includes('.') && !reserved.includes(base.split('.').at(-1)) && !/^\d+(\.\d+){3}$/.test(base);
  return publicName ? { available: true, reason: null }
    : { available: false, reason: 'Custom domains can only be connected on the live Veave server. This local copy has no public address, so a domain could never point at it. Publish here with the free address, then connect your domain from the live app.' };
}

/** The host a customer's CNAME should point at, or null when there is none (then the records use the server's IP address). */
function ingressHost(site, config = hostingConfig()) {
  const configured = domainConfig().cnameTarget;
  if (configured) return configured;
  return !site || site.subdomainEnabled === false ? null : siteHost(site.slug, config);
}

/** A host name another computer could actually reach (never localhost-style names, IP addresses or single labels). */
function isPublicHost(host) {
  if (process.env.DOMAIN_ALLOW_LOCAL === 'true') return String(host || '').includes('.');
  const name = String(host || '').toLowerCase().replace(/\.$/, '');
  const labels = name.split('.');
  const reserved = ['localhost', 'local', 'internal', 'test', 'invalid', 'example', 'lan', 'home', 'corp', 'localdomain'];
  return labels.length >= 2 && !reserved.includes(labels.at(-1)) && !/^\d+(\.\d+){3}$/.test(name);
}

module.exports = { hostingConfig, domainConfig, siteHost, siteUrl, customDomainSupport, isPublicHost, ingressHost, PRODUCTION_DOMAIN };
