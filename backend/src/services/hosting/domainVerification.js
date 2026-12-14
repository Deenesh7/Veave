// Domain connection checks.
//
// NEW connections are verified through the website's A record (see checkRouting below): the domain must resolve to Veave's publishing
// server on several independent public resolvers. An A record alone is NOT proof of ownership (anyone can point their own hostname at
// Veave, and a record that already existed proves nothing about who is claiming it now), so the orchestrator only accepts it together
// with the safeguards in domainOrchestrator.pending_verification: the record must CHANGE after the claim started, or be written through
// the owner's own DNS account, and a contested claim is never decided by DNS alone.
//
// The TXT challenge below is kept only for connections that were started before this change and are still waiting for their TXT record
// (method 'dns-txt'); new connections never ask for it. Nothing secret is stored: the expected value is recomputed from an HMAC.
const crypto = require('node:crypto');
const dns = require('node:dns');
const { AppError } = require('../../utils/errors');

const PREFIX = 'veave-site-verification=';
const RECORD_LABEL = '_veave-verify';
let warnedEphemeral = false;
let ephemeralSecret = null;

function secret() {
  const configured = process.env.DOMAIN_VERIFY_SECRET || '';
  if (configured.length >= 16) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new AppError('Domain verification is not configured on this server (DOMAIN_VERIFY_SECRET).', 503);
  }
  // Development and tests only: a stable value from the JWT secret, else one for the life of the process.
  if (process.env.JWT_SECRET) return `dev:${process.env.JWT_SECRET}`;
  ephemeralSecret = ephemeralSecret || crypto.randomBytes(32).toString('hex');
  if (!warnedEphemeral) { warnedEphemeral = true; }
  return ephemeralSecret;
}

const newNonce = () => crypto.randomBytes(16).toString('hex');

/** The TXT value the user must publish. Bound to host + user + project + nonce, so it cannot be reused elsewhere. */
function challengeValue({ hostname, userId, projectId, nonce }) {
  const mac = crypto.createHmac('sha256', secret()).update(`v1|${hostname}|${userId}|${projectId}|${nonce}`).digest('base64url');
  return `${PREFIX}${mac}`;
}

/** Where the record goes, relative to the zone and absolute. */
function challengeRecord(connection) {
  const zoneLabel = connection.kind === 'subdomain' ? `${RECORD_LABEL}.${connection.hostname.slice(0, -(connection.apex.length + 1))}` : RECORD_LABEL;
  return {
    type: 'TXT',
    name: zoneLabel,
    fqdn: `${zoneLabel}.${connection.apex}`,
    data: challengeValue({ hostname: connection.kind === 'subdomain' ? connection.hostname : connection.apex, userId: String(connection.userId), projectId: String(connection.projectId), nonce: connection.verification.nonce }),
    purpose: 'Proves you control this domain'
  };
}

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a)); const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

// Public resolvers are used instead of the server's own so a poisoned or stale local cache cannot "verify" a domain.
function resolverList() {
  const configured = (process.env.DNS_RESOLVERS || '1.1.1.1,8.8.8.8,9.9.9.9').split(',').map((item) => item.trim()).filter(Boolean);
  return configured;
}
function makeResolver(server) {
  const resolver = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
  if (server) resolver.setServers([server]);
  return resolver;
}

/** Looks the TXT record up on every configured public resolver; the proof counts if any of them shows the exact value. */
async function checkChallenge(connection, { resolvers = null } = {}) {
  const expected = challengeRecord(connection);
  const list = resolvers || resolverList().map((server) => ({ server, resolver: makeResolver(server) }));
  const seen = [];
  for (const { server, resolver } of list) {
    try {
      const records = (await resolver.resolveTxt(expected.fqdn)).map((parts) => parts.join(''));
      seen.push(...records);
      if (records.some((value) => safeEqual(value.trim(), expected.data))) return { verified: true, record: expected, via: server };
    } catch (error) {
      if (!['ENOTFOUND', 'ENODATA', 'ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error.code)) throw error;
    }
  }
  const wrong = seen.filter((value) => value.startsWith(PREFIX));
  return { verified: false, record: expected, reason: wrong.length ? 'A verification record exists but its value is wrong or belongs to a different request.' : 'The verification TXT record was not found yet.' };
}

// ---- A-record routing verification (multi-resolver) -------------------------------------------------------------------------

const MISSING = ['ENOTFOUND', 'ENODATA'];
const TRANSIENT = ['ETIMEOUT', 'ETIMEDOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EAI_AGAIN', 'ECANCELLED'];
const sorted = (list) => [...new Set(list)].sort();
const sameSet = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const lower = (value) => String(value).replace(/\.$/, '').toLowerCase();

/** What ONE public resolver says about a hostname. A resolver that could not answer at all is reported as such, never as "empty". */
async function queryResolver({ server, resolver }, hostname) {
  const out = { server, a: [], aaaa: [], cname: [], status: 'ok', code: null };
  let answered = 0;
  let transient = null;
  for (const [key, fn] of [['a', 'resolve4'], ['aaaa', 'resolve6'], ['cname', 'resolveCname']]) {
    try { out[key] = sorted((await resolver[fn](hostname)).map(lower)); answered += 1; }
    catch (error) {
      if (MISSING.includes(error.code)) { answered += 1; continue; }
      if (TRANSIENT.includes(error.code)) { transient = error.code; continue; }
      throw error;
    }
  }
  if (!answered) { out.status = 'timeout'; out.code = transient; }
  return out;
}

/**
 * Looks one hostname up on every public resolver and judges it against the addresses Veave serves from.
 *   verified     every responding resolver (at least `minResolvers` of them) returns exactly the expected addresses, with no stale AAAA and no CNAME
 *   propagating  resolvers disagree: some already show the expected address, others still show nothing or the old one
 *   wrong-ip     the domain resolves, but to somewhere else
 *   conflict     the expected address is there next to other A records (visitors would be sent to the other host too)
 *   stale-aaaa   the A record is right but an IPv6 (AAAA) record still sends visitors elsewhere
 *   cname        a CNAME sits at the name (it overrides any A record there)
 *   not-found    nothing resolves yet
 *   timeout      too few resolvers answered to say anything (neither right nor wrong)
 */
async function checkARecord(hostname, expected, { resolvers = null, minResolvers = 2, expectedV6 = null, allowCname = null } = {}) {
  const want = sorted(expected.map(lower));
  const list = resolvers || resolverList().map((server) => ({ server, resolver: makeResolver(server) }));
  const perResolver = await Promise.all(list.map((entry) => queryResolver(entry, hostname).catch((error) => ({ server: entry.server, a: [], aaaa: [], cname: [], status: 'timeout', code: error.code || 'ERROR' }))));
  const responders = perResolver.filter((item) => item.status === 'ok');
  const base = { hostname, expected: want, perResolver, responded: responders.length, asked: perResolver.length };
  const result = (state, problem, extra = {}) => ({ ...base, state, ok: state === 'verified', problem, ...extra });
  if (responders.length < Math.min(minResolvers, perResolver.length)) {
    return result('timeout', `Only ${responders.length} of ${perResolver.length} public DNS servers answered for ${hostname}, which is not enough to judge it. Veave will check again.`);
  }
  const cnameOf = (item) => item.cname.filter((target) => !allowCname || target !== lower(allowCname));
  const cnames = sorted(responders.flatMap(cnameOf));
  if (cnames.length) return result('cname', `${hostname} is a CNAME to ${cnames.join(', ')}. A CNAME overrides the A record, so remove it and add the A record below.`, { conflicting: cnames });
  const v6 = sorted(responders.flatMap((item) => item.aaaa)).filter((address) => !expectedV6 || lower(address) !== lower(expectedV6));
  const right = responders.filter((item) => sameSet(item.a, want));
  const extras = sorted(responders.flatMap((item) => item.a)).filter((address) => !want.includes(address));
  if (right.length === responders.length) {
    if (v6.length) return result('stale-aaaa', `${hostname} still has an IPv6 (AAAA) record (${v6.join(', ')}) that sends some visitors to another host. Remove it.`, { conflicting: v6 });
    return result('verified', null);
  }
  const hasExpected = (item) => item.a.some((address) => want.includes(address));
  const anyExpected = responders.some(hasExpected);
  if (responders.every(hasExpected) && extras.length) {
    return result('conflict', `${hostname} has the Veave address and also ${extras.join(', ')}. Remove the other A record(s) so every visitor reaches Veave.`, { conflicting: extras });
  }
  if (!responders.some((item) => item.a.length)) return result('not-found', `${hostname} does not resolve yet.`);
  if (!anyExpected) return result('wrong-ip', `${hostname} points to ${extras.join(', ')} instead of ${want.join(', ')}.`, { conflicting: extras });
  return result('propagating', `${hostname} is not consistent yet: ${right.length} of ${responders.length} public DNS servers show ${want.join(', ')}. DNS changes can take from minutes to a few hours.`, { conflicting: extras });
}

/** Judges every hostname of a connection (or the given list). Returns { hosts, ok }. */
async function checkRouting(hostnames, expected, options = {}) {
  const list = options.resolvers || resolverList().map((server) => ({ server, resolver: makeResolver(server) }));
  const hosts = await Promise.all((Array.isArray(hostnames) ? hostnames : [hostnames]).map((hostname) => checkARecord(hostname, expected, { ...options, resolvers: list })));
  return { hosts, ok: hosts.length > 0 && hosts.every((host) => host.ok) };
}

/** True when any public resolver already returns one of the expected addresses (used for the claim-time snapshot). */
const pointsAtExpected = (host) => host.perResolver.some((item) => item.a.some((address) => host.expected.includes(address)));

module.exports = { challengeValue, challengeRecord, checkChallenge, newNonce, checkARecord, checkRouting, pointsAtExpected, PREFIX, RECORD_LABEL, resolverList, makeResolver };
