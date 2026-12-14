// The durable engine that carries a DomainConnection from "user typed a domain" to "the site is live over HTTPS and was
// checked from the outside". It is a state machine over the `stage` stored on the connection:
//
//   validating_request -> pending_verification -> verified -> configuring_dns -> dns_pending -> deploying
//     -> configuring_routing -> ssl_pending -> checking_health -> active          (failed from any stage; resumable)
//
//   pending_verification checks the website's A record on several public resolvers (no separate TXT record any more). An A record that
//   points at Veave is only accepted as proof that the claimant controls the domain when it cannot have been there for someone else:
//   it appeared AFTER the claim started, or it was written through the owner's own DNS account, or the same account verified it
//   recently - and never while another account has a competing pending claim. See pending_verification.
//
// Design rules
//  * Every step is idempotent and re-reads real state (DNS, deployments, certificates) instead of trusting what it did last
//    time, so a crash, restart or duplicate worker can only repeat work, never corrupt it.
//  * A worker holds a short lease on a connection; the loop is driven by `nextRunAt`, so it survives restarts by design.
//  * "Waiting" is a normal result: DNS propagation, certificate issuance and deployments reschedule themselves with
//    exponential backoff and bounded attempts. Only a definite problem becomes `failed`.
//  * Nothing is reported active until probes from the outside (public DNS, HTTP, TLS, page content) agree.
const fs = require('node:fs/promises');
const path = require('node:path');
const DomainConnection = require('../../models/DomainConnection');
const PublishedSite = require('../../models/PublishedSite');
const Deployment = require('../../models/Deployment');
const logger = require('../../utils/logger');
const crypto = require('node:crypto');
const { hostingConfig, domainConfig, siteHost, isPublicHost, ingressHost } = require('./config');
const verification = require('./domainVerification');
const providers = require('./dnsProviders');
const planner = require('./dnsPlanner');
const liveProbes = require('./liveProbes');
const storage = require('./storage');
const { invalidateSite } = require('./staticServer');

const MAX_HISTORY = 100;
const STEP_LOOPS = 14; // stages one worker pass may chain (keeps a fresh connection moving without waiting a tick)

const defaultDeps = () => ({
  now: () => new Date(),
  random: Math.random,
  probes: liveProbes.defaultProbes,
  verification,
  providers,
  adapters: null, // tests inject fake DNS providers; otherwise the customer's connected DNS accounts are used (see dnsAccounts)
  dnsAccounts: require('./dnsAccounts'),
  startPublish: (args) => require('./deploymentService').startPublish(args),
  readActiveIndex: async (site) => {
    const html = await fs.readFile(path.join(storage.versionDir(site._id, site.activeVersion), 'index.html'));
    return { html, hash: liveProbes.bodyHash(html) };
  }
});

// ---- small state helpers ---------------------------------------------------------------------------------------------
function note(connection, message, level = 'info') {
  connection.history.push({ at: new Date(), stage: connection.stage, level, message: String(message).slice(0, 500) });
  if (connection.history.length > MAX_HISTORY) connection.history.splice(0, connection.history.length - MAX_HISTORY);
}

const jitter = (deps, ms) => Math.round(ms * (0.85 + deps.random() * 0.3));
const backoff = (deps, retries, base, max) => jitter(deps, Math.min(max, base * 2 ** Math.min(retries, 12)));

function moveTo(connection, stage, deps) {
  connection.stage = stage;
  connection.status = 'in_progress';
  connection.actionRequired = null;
  connection.retries = 0;
  connection.lastError = null;
  connection.nextRunAt = deps.now();
  note(connection, `Stage: ${stage}`);
}

function waitFor(connection, ms, deps, { message = null, status = 'in_progress', action = null } = {}) {
  connection.retries += 1;
  connection.status = status;
  connection.actionRequired = action;
  if (message) connection.lastError = message;
  connection.nextRunAt = new Date(deps.now().getTime() + ms);
}

function fail(connection, message, deps, { recoverable = true } = {}) {
  connection.failure = { stage: connection.stage === 'failed' ? connection.failure?.stage : connection.stage, message: String(message).slice(0, 500), recoverable, at: deps.now() };
  note(connection, `Failed: ${message}`, 'error');
  connection.stage = 'failed';
  connection.status = 'failed';
  connection.actionRequired = null;
  connection.lastError = String(message).slice(0, 500);
  connection.nextRunAt = null;
  connection.leaseUntil = null;
}

/** The DNS adapters that may be used for this connection: injected ones (tests), else the owner's connected accounts. */
async function adaptersOf(connection, deps) {
  if (deps.adapters) return deps.adapters;
  return deps.dnsAccounts.adaptersFor(connection).catch((error) => { logger.warn(`DNS accounts unavailable for ${connection.hostname}: ${error.message}`); return []; });
}

/** Per-hostname status: DNS and HTTPS are tracked separately for every address this connection serves. */
function setHost(connection, hostname, patch) {
  const hosts = connection.hosts && typeof connection.hosts === 'object' ? connection.hosts : {};
  const current = hosts[hostname] || {};
  connection.hosts = { ...hosts, [hostname]: { ...current, ...(patch.dns ? { dns: { ...(current.dns || {}), ...patch.dns } } : {}), ...(patch.ssl ? { ssl: { ...(current.ssl || {}), ...patch.ssl } } : {}) } };
  connection.markModified('hosts');
}

/** Remembers a record Veave wrote itself, so disconnecting can take back exactly that and nothing else. */
function rememberCreated(connection, record) {
  const list = Array.isArray(connection.dns.created) ? connection.dns.created.filter((item) => !(item.type === record.type && item.name === record.name)) : [];
  connection.dns.created = [...list, { type: record.type, name: record.name, data: record.data }];
  connection.markModified('dns');
}

async function loadSite(connection) {
  return connection.siteId ? PublishedSite.findById(connection.siteId) : PublishedSite.findOne({ projectId: connection.projectId });
}

async function endpoint(connection, site, deps) {
  const config = domainConfig();
  // A name that only exists on one machine (localhost...) is never handed to a customer's DNS.
  const target = ingressHost(site);
  // A subdomain is a CNAME: to the operator's neutral target (PUBLISH_CNAME_TARGET) or, without one, to this site's own Veave address.
  // The root domain is an A record to the server (a CNAME cannot sit at the root). Only when a subdomain has no target at all (no neutral
  // target and no Veave address for the site) does it fall back to an A record to the server; a root domain without a server address
  // uses the CNAME for its www name.
  const usable = target && isPublicHost(target) ? target : null;
  return { ipv4: config.ipv4, ipv6: config.ipv6, cnameTarget: connection.kind === 'subdomain' ? usable : (!config.ipv4 ? usable : null) };
}

// The addresses visitors must be sent to: the configured ingress, or (development) wherever the platform host resolves.
async function expectedAddresses(connection, site, deps) {
  const config = domainConfig();
  if (config.ipv4) return [config.ipv4];
  const host = ingressHost(site);
  if (!host) return [];
  const target = await deps.probes.resolveAll(host);
  return target.a;
}

async function dnsPointsHere(hostname, expected, deps) {
  const resolved = await deps.probes.resolveAll(hostname);
  const config = domainConfig();
  const staleV6 = resolved.aaaa.filter((ip) => !config.ipv6 || ip !== config.ipv6);
  const wrongV4 = resolved.a.filter((ip) => !expected.includes(ip));
  const ok = resolved.a.length > 0 && wrongV4.length === 0 && staleV6.length === 0 && expected.length > 0;
  return { hostname, ok, a: resolved.a, aaaa: resolved.aaaa, cname: resolved.cname, transient: resolved.transientErrors.length > 0 && resolved.a.length === 0,
    problem: ok ? null : resolved.a.length === 0
      ? `${hostname} does not resolve yet.`
      : wrongV4.length ? `${hostname} still points to ${wrongV4.join(', ')} instead of ${expected.join(', ')}.`
      : `${hostname} has an IPv6 (AAAA) record (${staleV6.join(', ')}) that does not belong to Veave.` };
}

/**
 * Reads the zone at the owner's DNS provider, changes only what the connection needs (A records, never anyone else's records), and reads it
 * back. outcome: 'applied' (the provider holds the records), 'manual' (Veave has no access, the owner must do it), 'wait' (this pass already
 * scheduled a wait, asked for a confirmation or failed the connection).
 */
async function syncProviderRecords(c, deps, target) {
  const provider = { id: c.dns.provider || 'unknown', found: Boolean(c.dns.provider && c.dns.provider !== 'unknown'), label: c.dns.provider || 'your DNS provider' };
  const access = await deps.providers.resolveAdapter(c.apex, { provider, adapters: await adaptersOf(c, deps) });
  if (access.transient) { waitFor(c, backoff(deps, c.retries, 10000, 120000), deps, { message: access.reason }); return { outcome: 'wait' }; }
  if (!access.adapter) return { outcome: 'manual', access };

  // Read first, change only what is needed, then read again to prove it.
  const existing = await access.adapter.listRecords(c.apex);
  const relevant = existing.map(planner.normalizeRecord);
  const plan = planner.planDnsChanges(c, relevant, target, { confirmReplace: c.dns.confirmReplace });
  c.dns.plan = { actions: plan.actions.map(({ op, type, name, data, reason }) => ({ op, type, name, data, reason })), satisfied: plan.satisfied.length };
  c.dns.conflicts = plan.conflicts.map(({ code, name, type, message, blocking, records }) => ({ code, name, type, message, blocking, records: (records || []).map((r) => ({ type: r.type, name: r.name, data: r.data })) }));
  c.markModified('dns');
  if (plan.error) { fail(c, plan.error, deps); return { outcome: 'wait' }; }
  if (plan.manual) {
    waitFor(c, 5 * 60 * 1000, deps, { status: 'action_required', message: plan.conflicts.find((x) => x.blocking)?.message, action: {
      type: 'dns-conflict', message: 'Some existing DNS records cannot be changed automatically. Resolve them at your DNS provider; Veave will continue on its own.', conflicts: c.dns.conflicts, records: planner.manualInstructions(c, target, null) } });
    return { outcome: 'wait' };
  }
  if (plan.blocked) {
    waitFor(c, 5 * 60 * 1000, deps, { status: 'action_required', message: 'Existing DNS records would be replaced; confirmation is required.', action: {
      type: 'confirm-replace', message: 'Connecting this domain replaces the records below. Confirm to continue, or keep them and use a subdomain.', conflicts: c.dns.conflicts, plan: c.dns.plan.actions } });
    return { outcome: 'wait' };
  }
  for (const action of plan.actions) {
    if (action.op === 'delete') await access.adapter.deleteRecord(c.apex, { type: action.type, name: action.name });
    else await access.adapter.setRecord(c.apex, { type: action.type, name: action.name, data: action.data, ttl: action.ttl || 600 });
    if (action.op === 'set') rememberCreated(c, { type: action.type, name: action.name, data: action.data });
    note(c, `DNS ${action.op} ${action.type} ${action.name}${action.data ? ` -> ${action.data}` : ''}`);
  }
  // Verify what the provider now holds.
  const after = (await access.adapter.listRecords(c.apex)).map(planner.normalizeRecord);
  const recheck = planner.planDnsChanges(c, after, target, { confirmReplace: true });
  const outstanding = recheck.actions.filter((action) => action.op === 'set');
  if (outstanding.length) {
    waitFor(c, backoff(deps, c.retries, 10000, 120000), deps, { message: `The DNS provider has not applied ${outstanding.map((a) => `${a.type} ${a.name}`).join(', ')} yet.` });
    if (c.retries > 6) fail(c, 'The DNS provider did not apply the records.', deps);
    return { outcome: 'wait' };
  }
  c.dns.appliedAt = deps.now();
  c.markModified('dns');
  note(c, 'DNS records are configured at the provider.');
  return { outcome: 'applied', access };
}

// ---- A-record verification helpers -----------------------------------------------------------------------------------

const summarizeHost = (host) => ({ hostname: host.hostname, ok: host.ok, state: host.state, problem: host.problem || null, a: sortedUnion(host.perResolver, 'a'), aaaa: sortedUnion(host.perResolver, 'aaaa'), cname: sortedUnion(host.perResolver, 'cname'),
  responded: host.responded, asked: host.asked, resolvers: host.perResolver.map(({ server, a, aaaa, cname, status }) => ({ server, a, aaaa, cname, status })) });
function sortedUnion(perResolver, key) { return [...new Set(perResolver.flatMap((item) => item[key] || []))].sort(); }

/** The pending claim of ANOTHER account for the same names (it is still alive: not failed, not expired, not removed). */
async function competingClaim(c, deps) {
  const rival = await DomainConnection.findOne({
    _id: { $ne: c._id }, userId: { $ne: c.userId }, hostnames: { $in: c.hostnames }, live: true, claimed: false,
    status: { $in: ['in_progress', 'action_required'] }, 'verification.expiresAt': { $gt: deps.now() }
  }).select('_id').lean();
  return Boolean(rival);
}

/** Has this same account verified every one of these names before, recently? Then the earlier proof still stands. */
async function priorClaim(c, deps) {
  const since = new Date(deps.now().getTime() - domainConfig().reverifyMs);
  for (const hostname of c.hostnames) {
    const earlier = await DomainConnection.exists({ _id: { $ne: c._id }, userId: c.userId, hostnames: hostname, 'verification.verifiedAt': { $gte: since } });
    if (!earlier) return false;
  }
  return true;
}

/** Name of a temporary A record that exists only to show that a DNS account really controls the live zone. */
function probeName(c) {
  const label = `_veave-${crypto.createHash('sha256').update(`${c._id}|${c.verification.nonce}`).digest('hex').slice(0, 12)}`;
  return c.kind === 'subdomain' ? `${label}.${c.hostname.slice(0, -(c.apex.length + 1))}` : label;
}

/**
 * The A record points at Veave consistently. That is routing, not ownership: anyone may point a name at Veave, and a record that was already
 * there (a leftover of another account, a site someone else runs) says nothing about the person claiming it now. Control is accepted only from:
 *   provider        the owner's own DNS account (Cloudflare / GoDaddy) edits the live zone. A temporary probe A record is written through that
 *                   account and must show up in public DNS: a lookalike zone created in some other account for a domain it does not control
 *                   (which the provider accepts but the internet never reads) cannot do that
 *   prior-claim     the same account verified these names recently
 *   dns-txt-proof   a TXT record unique to this claim is in the zone (asked for when the A record was already there)
 *   dns-transition  the record was NOT there when the claim started (or the owner removed it and put it back while Veave watched), so
 *                   whoever edits this zone changed it after the claim began - and no other account is claiming the same names right now
 * Returns { method, label } or { wait: true } after scheduling the wait / action the owner must see.
 */
async function proveControl(c, deps, { expected, options, adapterAccess, target }) {
  const proof = c.dns.proof;

  if (c.dns.authorized && adapterAccess?.adapter) {
    if (!proof.liveZoneProvenAt) {
      const name = probeName(c);
      const fqdn = `${name}.${c.apex}`;
      await adapterAccess.adapter.setRecord(c.apex, { type: 'A', name, data: expected[0], ttl: 600 });
      rememberCreated(c, { type: 'A', name, data: expected[0] });
      const seen = await deps.verification.checkRouting([fqdn], expected, options);
      if (!seen.ok) {
        waitFor(c, backoff(deps, c.retries, 15000, 5 * 60 * 1000), deps, { message: `Waiting for the proof record ${fqdn} to appear in public DNS (${seen.hosts[0].problem || seen.hosts[0].state}). That shows the DNS account really controls this domain.` });
        return { wait: true };
      }
      await adapterAccess.adapter.deleteRecord(c.apex, { type: 'A', name }).catch(() => {});
      c.dns.created = (c.dns.created || []).filter((item) => !(item.type === 'A' && item.name === name));
      proof.liveZoneProvenAt = deps.now();
      c.markModified('dns');
      note(c, 'The DNS account controls the live zone (temporary proof record seen in public DNS and removed).');
    }
    return { method: 'provider', label: `your ${c.dns.provider} account` };
  }

  // The TXT record is unique to this account, project and host: it proves control in either order, with no further step.
  const challenge = c.verification.ownershipVerifiedAt ? { verified: true } : await deps.verification.checkChallenge(c, { resolvers: deps.resolvers });
  if (challenge.verified) return { method: 'dns-txt-proof', label: 'the ownership TXT record' };

  if (await priorClaim(c, deps)) return { method: 'prior-claim', label: 'an earlier verified connection of this account' };

  if (await competingClaim(c, deps)) {
    waitFor(c, 5 * 60 * 1000, deps, { status: 'action_required', message: 'Another Veave account has also asked to connect this domain. A DNS record alone cannot show which of you owns it.', action: {
      type: 'contested', message: 'Another account has a pending request for this domain, so the A record alone cannot prove it is yours. Connect your Cloudflare or GoDaddy account (Veave then proves control through it), or wait until the other request ends. Nothing is connected until then.', records: planner.manualInstructions(c, target, null) } });
    return { wait: true };
  }

  const unproven = c.hostnames.filter((name) => {
    const seen = proof.hosts[name] || {};
    if (!seen.baselineAtVeave) return false;
    return !(seen.sawAwayAt && seen.firstConsistentAt && new Date(seen.sawAwayAt) <= new Date(seen.firstConsistentAt));
  });
  if (unproven.length) {
    // The record was already there, so only the TXT record can prove who is asking.
    waitFor(c, 20000, deps, { status: 'action_required', message: `${unproven.join(', ')} already pointed at Veave before this request, which is not proof that it is yours.`, action: {
      type: 'add-txt-proof', message: `Add the TXT record below at your DNS provider to prove this domain is yours, and keep the other record. Veave continues on its own. ${unproven.join(', ')} already points at Veave from before this request, so that record alone proves nothing.`, records: planner.manualInstructions(c, target, challenge.record), observed: c.dns.checks } });
    return { wait: true };
  }
  return { method: 'dns-transition', label: 'the A record appearing after this request started' };
}

/** What the owner sees while the records are not right yet: the exact A record, and what each public resolver answers. */
function waitForRecords(c, deps, target, routing, notReady) {
  const problems = notReady.map((host) => host.problem).filter(Boolean);
  const blocking = notReady.some((host) => ['conflict', 'cname', 'stale-aaaa', 'wrong-ip'].includes(host.state));
  if (c.dns.authorized) { waitFor(c, backoff(deps, c.retries, 15000, 5 * 60 * 1000), deps, { message: problems.join(' ') || 'Waiting for the A record to appear in public DNS.' }); return; }
  if (c.verification.ownershipVerifiedAt && !blocking) { waitFor(c, backoff(deps, c.retries, 20000, 2 * 60 * 1000), deps, { message: `Ownership is confirmed. ${problems.join(' ')} Veave keeps checking.` }); return; }
  const where = c.dns.provider && c.dns.provider !== 'unknown' ? c.dns.provider : 'your DNS provider';
  waitFor(c, 20000, deps, { status: 'action_required', message: problems.join(' ') || 'The DNS record was not found yet.', action: {
    type: blocking ? 'dns-conflict' : 'add-dns-records',
    message: `Add these records at ${where}. Veave checks on its own and continues as soon as it sees them. DNS changes can take from minutes to a few hours.`,
    records: [...planner.manualInstructions(c, target, null), { ...deps.verification.challengeRecord(c), ttl: 600 }], observed: c.dns.checks,
    conflicts: notReady.filter((host) => ['conflict', 'cname', 'stale-aaaa', 'wrong-ip'].includes(host.state)).map((host) => ({ code: host.state, name: host.hostname, message: host.problem, blocking: false })) } });
}

/** Connections started before the A-record change that are still waiting for their TXT record keep their original check. */
async function legacyTxtVerification(c, deps) {
  const cfg = domainConfig();
  if (c.verification.expiresAt && deps.now() > c.verification.expiresAt) {
    fail(c, 'The verification request expired before the DNS record was found. Start verification again to get a fresh record.', deps);
    return;
  }
  const site = await loadSite(c);
  const record = deps.verification.challengeRecord(c);
  const target = await endpoint(c, site, deps);

  // Who runs this domain's DNS, and can Veave change it?
  if (!c.dns.provider || c.dns.authorized === false && c.retries === 0) {
    const provider = await deps.providers.detectProvider(c.apex).catch(() => ({ id: 'unknown', label: 'your DNS provider', found: false }));
    const access = await deps.providers.resolveAdapter(c.apex, { provider, adapters: await adaptersOf(c, deps) });
    if (access.transient) { waitFor(c, backoff(deps, c.retries, 10000, 120000), deps, { message: access.reason }); return; }
    c.dns.provider = provider.id;
    c.dns.authorized = access.authorized;
    c.dns.mode = access.authorized ? 'automatic' : 'manual';
    note(c, access.authorized ? `DNS for ${c.apex} is managed at ${provider.label}; Veave can configure it.` : `DNS for ${c.apex} is managed at ${provider.label}; manual setup. ${access.reason || ''}`);
    c.markModified('dns');
  }
  // With authority, Veave publishes the challenge itself (only that one record).
  if (c.dns.authorized && !c.dns.txtWritten) {
    const access = await deps.providers.resolveAdapter(c.apex, { provider: { id: c.dns.provider, found: true, label: c.dns.provider }, adapters: await adaptersOf(c, deps) });
    if (!access.adapter) { c.dns.authorized = false; c.dns.mode = 'manual'; c.markModified('dns'); waitFor(c, 5000, deps, { message: access.reason }); return; }
    await access.adapter.setRecord(c.apex, { type: 'TXT', name: record.name, data: record.data, ttl: 600 });
    c.dns.txtWritten = true;
    rememberCreated(c, { type: 'TXT', name: record.name, data: record.data });
    note(c, `Wrote the ownership TXT record ${record.name}.`);
  }

  c.verification.attempts += 1;
  c.verification.lastCheckedAt = deps.now();
  const result = await deps.verification.checkChallenge(c, { resolvers: deps.resolvers });
  if (result.verified) { c.verification.verifiedAt = deps.now(); note(c, `Ownership verified via DNS TXT (${result.via || 'public resolver'}).`); moveTo(c, 'verified', deps); return; }

  if (c.dns.authorized) {
    waitFor(c, backoff(deps, c.retries, 15000, 5 * 60 * 1000), deps, { message: `${result.reason} Waiting for DNS to propagate.` });
  } else {
    const instructions = planner.manualInstructions(c, {}, record) /* ownership first: the CNAME / A record is shown only after Publish */;
    waitFor(c, 60000, deps, { status: 'action_required', message: result.reason, action: {
      type: 'add-dns-records', message: `Add these records at ${c.dns.provider && c.dns.provider !== 'unknown' ? c.dns.provider : 'your DNS provider'}. Ownership is verified automatically as soon as the TXT record is visible.`, records: instructions } });
  }
}

// ---- stage handlers --------------------------------------------------------------------------------------------------
const handlers = {
  async validating_request(c, deps) {
    moveTo(c, 'pending_verification', deps);
  },

  async pending_verification(c, deps) {
    if (c.verification.method === 'dns-txt') return legacyTxtVerification(c, deps);
    const cfg = domainConfig();
    if (c.verification.expiresAt && deps.now() > c.verification.expiresAt) {
      fail(c, 'The connection request expired before the DNS A record was found. Retry to start again.', deps);
      return;
    }
    const site = await loadSite(c);
    const expected = await expectedAddresses(c, site, deps);
    if (!expected.length) { fail(c, 'The hosting endpoint address is not configured (PUBLISH_SERVER_IP), so the A record cannot be checked.', deps); return; }
    const target = await endpoint(c, site, deps);
    const options = { resolvers: deps.resolvers, minResolvers: cfg.minResolvers, expectedV6: cfg.ipv6, allowCname: target.cnameTarget };

    // Who runs this domain's DNS, and can Veave change it?
    if (!c.dns.provider || c.dns.authorized === false && c.retries === 0) {
      const provider = await deps.providers.detectProvider(c.apex).catch(() => ({ id: 'unknown', label: 'your DNS provider', found: false }));
      const access = await deps.providers.resolveAdapter(c.apex, { provider, adapters: await adaptersOf(c, deps) });
      if (access.transient) { waitFor(c, backoff(deps, c.retries, 10000, 120000), deps, { message: access.reason }); return; }
      c.dns.provider = provider.id;
      c.dns.authorized = access.authorized;
      c.dns.mode = access.authorized ? 'automatic' : 'manual';
      note(c, access.authorized ? `DNS for ${c.apex} is managed at ${provider.label}; Veave can configure it.` : `DNS for ${c.apex} is managed at ${provider.label}; manual setup. ${access.reason || ''}`);
      c.markModified('dns');
    }
    c.verification.method = 'dns-a';

    // 1. What public DNS says BEFORE anything is written for this claim. An A record that is already there proves nothing about who is
    //    claiming the name now, so the snapshot decides which kind of proof is needed. An inconclusive snapshot is simply repeated.
    if (!c.dns.proof?.baselineAt) {
      const snapshot = await deps.verification.checkRouting(c.hostnames, expected, options);
      const unclear = snapshot.hosts.filter((host) => host.state === 'timeout');
      if (unclear.length) { waitFor(c, backoff(deps, c.retries, 10000, 60000), deps, { message: `Checking the current DNS of ${unclear.map((host) => host.hostname).join(', ')}: ${unclear[0].problem}` }); return; }
      c.dns.proof = { baselineAt: deps.now(), hosts: Object.fromEntries(snapshot.hosts.map((host) => [host.hostname, { baselineState: host.state, baselineAtVeave: deps.verification.pointsAtExpected(host), sawAwayAt: null, firstConsistentAt: null }])) };
      c.markModified('dns');
      const already = snapshot.hosts.filter((host) => c.dns.proof.hosts[host.hostname].baselineAtVeave).map((host) => host.hostname);
      note(c, already.length ? `${already.join(', ')} already points at Veave before this claim; the record alone cannot prove ownership.` : 'Recorded the current DNS before the claim.');
    }

    // 2. With the owner's own DNS account Veave writes the A record itself; otherwise the owner is shown it.
    let adapterAccess = null;
    if (c.dns.authorized) {
      const synced = await syncProviderRecords(c, deps, target);
      if (synced.outcome === 'wait') return;
      if (synced.outcome === 'manual') { c.dns.authorized = false; c.dns.mode = 'manual'; c.markModified('dns'); waitFor(c, 5000, deps, { message: synced.access?.reason }); return; }
      adapterAccess = synced.access;
    }

    // Ownership is its own question, answered by the TXT record whether or not the name routes yet. Once seen it stays proven.
    if (!c.dns.authorized && !c.verification.ownershipVerifiedAt) {
      const challenge = await deps.verification.checkChallenge(c, { resolvers: deps.resolvers });
      if (challenge.verified) { c.verification.ownershipVerifiedAt = deps.now(); note(c, `Ownership of ${c.hostname} confirmed by its TXT record.`); }
    }
    const owned = Boolean(c.verification.ownershipVerifiedAt);

    // 3. Look at the A record on every public resolver.
    c.verification.attempts += 1;
    c.verification.lastCheckedAt = deps.now();
    const routing = await deps.verification.checkRouting(c.hostnames, expected, options);
    // With ownership proven, one correct answer is enough when no server gives a different one: "no such name" elsewhere is a cache or a
    // nameserver that has not caught up. A wrong address, another CNAME or a stray AAAA still blocks.
    if (owned) {
      for (const host of routing.hosts.filter((item) => ['not-found', 'propagating'].includes(item.state))) {
        const addresses = host.perResolver.flatMap((item) => item.a);
        if (addresses.length && addresses.every((address) => expected.includes(address))) Object.assign(host, { ok: true, state: 'verified', problem: null });
      }
    }
    c.dns.checks = routing.hosts.map(summarizeHost);
    c.markModified('dns');
    for (const host of routing.hosts) setHost(c, host.hostname, { dns: { ok: host.ok, problem: host.problem || null, checkedAt: deps.now() } });
    const proof = c.dns.proof;
    const minAnswers = Math.min(cfg.minResolvers, routing.hosts[0]?.asked || cfg.minResolvers);
    for (const host of routing.hosts) {
      const seen = proof.hosts[host.hostname] || (proof.hosts[host.hostname] = { baselineState: null, baselineAtVeave: false, sawAwayAt: null, firstConsistentAt: null });
      if (host.ok) seen.firstConsistentAt = seen.firstConsistentAt || deps.now();
      else seen.firstConsistentAt = null;
      // "Away" counts only when enough resolvers answered and not one of them shows the Veave address.
      if (host.responded >= minAnswers && !deps.verification.pointsAtExpected(host)) seen.sawAwayAt = seen.sawAwayAt || deps.now();
    }
    c.markModified('dns');

    const notReady = routing.hosts.filter((host) => !host.ok);
    if (notReady.length) { waitForRecords(c, deps, target, routing, notReady); return; }
    const stableFor = (name) => (proof.hosts[name]?.firstConsistentAt ? deps.now() - new Date(proof.hosts[name].firstConsistentAt) : 0);
    if (!owned && c.hostnames.some((name) => stableFor(name) < cfg.stableMs)) {
      waitFor(c, Math.min(20000, Math.max(1000, cfg.stableMs)), deps, { message: 'The A record is visible. Confirming that every public DNS server keeps giving the same answer.' });
      return;
    }

    // 4. The record is right and stable. Is it proof that THIS claimant controls the domain?
    const authority = await proveControl(c, deps, { expected, options, adapterAccess, target });
    if (authority.wait) return;
    c.verification.verifiedAt = deps.now();
    c.verification.proofMethod = authority.method;
    note(c, `${c.hostnames.join(', ')} resolves to Veave on every public DNS server checked (${routing.hosts[0].responded} answering); control confirmed by ${authority.label}.`);
    moveTo(c, 'verified', deps);
  },

  async verified(c, deps) {
    // Exclusive claim: a hostname can be verified for one project at a time. The unique partial index decides races.
    try {
      const claimed = await DomainConnection.findOneAndUpdate({ _id: c._id, claimed: false }, { $set: { claimed: true } }, { new: true });
      if (!claimed) {
        const current = await DomainConnection.findById(c._id).select('claimed').lean(); // already ours (a retried step)
        if (!current?.claimed) throw Object.assign(new Error('lost claim'), { code: 'LOST' });
      }
      c.claimed = true;
    } catch (error) {
      if (error.code === 11000 || error.code === 'LOST') { fail(c, 'This domain is already connected to another project. Disconnect it there first.', deps, { recoverable: false }); return; }
      throw error;
    }
    // Connect comes before Publish: once ownership is proven, wait here until the site has been published.
    if (!(await loadSite(c))) { c.status = 'in_progress'; c.actionRequired = null; c.lastError = 'Domain verified. Publish the project to take it live.'; c.nextRunAt = new Date(deps.now().getTime() + 30000); return; }
    moveTo(c, 'configuring_dns', deps);
  },

  async configuring_dns(c, deps) {
    const site = await loadSite(c);
    if (!site) { waitFor(c, 30000, deps, { message: 'The project is not published (the build failed or was taken down). Fix that and press Publish again; this domain stays connected and continues from here.' }); return; }
    const target = await endpoint(c, site, deps);
    const synced = await syncProviderRecords(c, deps, target);
    if (synced.outcome === 'wait') return;
    if (synced.outcome === 'manual') {
      const plan = planner.planDnsChanges(c, [], target, {});
      if (plan.error) { fail(c, plan.error, deps, { recoverable: true }); return; }
      c.dns.authorized = false; c.dns.mode = 'manual';
      c.markModified('dns');
      // Nothing is asked for here: the next step looks at DNS and shows the records only if they are really missing.
      moveTo(c, 'dns_pending', deps);
      return;
    }
    moveTo(c, 'dns_pending', deps);
    c.nextRunAt = new Date(deps.now().getTime() + 5000);
  },

  async dns_pending(c, deps) {
    const cfg = domainConfig();
    const site = await loadSite(c);
    if (!site) { waitFor(c, 30000, deps, { message: 'The project is not published (the build failed or was taken down). Fix that and press Publish again; this domain stays connected and continues from here.' }); return; }
    const expected = await expectedAddresses(c, site, deps);
    if (!expected.length) { fail(c, 'The hosting endpoint address is not configured, so DNS cannot be checked.', deps); return; }
    const checks = await Promise.all(c.hostnames.map((hostname) => dnsPointsHere(hostname, expected, deps)));
    c.dns.checks = checks.map(({ hostname, ok, a, cname, problem }) => ({ hostname, ok, a, cname, problem }));
    c.markModified('dns');
    for (const check of checks) setHost(c, check.hostname, { dns: { ok: check.ok, problem: check.problem || null, checkedAt: deps.now() } });
    if (checks.every((check) => check.ok)) { c.dns.resolvedAt = deps.now(); c.markModified('dns'); note(c, `DNS points ${c.hostnames.join(', ')} at Veave.`); moveTo(c, 'deploying', deps); return; }
    const startedAt = c.dns.appliedAt || c.createdAt;
    if (deps.now() - new Date(startedAt) > cfg.dnsWaitMs) {
      fail(c, `DNS did not point at Veave within ${Math.round(cfg.dnsWaitMs / 3600000)} hours. ${checks.filter((x) => !x.ok).map((x) => x.problem).join(' ')}`, deps);
      return;
    }
    const problems = checks.filter((check) => !check.ok).map((check) => check.problem);
    // Records seen and verified a moment ago that a server now shows nothing for are a DNS delay, not something to add again.
    const onlyMissing = Boolean(c.verification.verifiedAt) && checks.every((check) => check.ok || !check.a.length);
    if (c.dns.authorized) waitFor(c, backoff(deps, c.retries, 20000, 10 * 60 * 1000), deps, { message: problems.join(' ') });
    else if (onlyMissing && c.retries < 30) waitFor(c, backoff(deps, c.retries, 20000, 2 * 60 * 1000), deps, { message: `${problems.join(' ')} It was verified already, so there is nothing to add; Veave keeps checking.` });
    else {
      const records = planner.manualInstructions(c, await endpoint(c, site, deps), null);
      waitFor(c, 60000, deps, { status: 'action_required', message: problems.join(' '), action: { type: 'add-dns-records', message: 'Waiting for these DNS records. Veave checks automatically.', records, observed: c.dns.checks } });
    }
  },

  async deploying(c, deps) {
    const cfg = domainConfig();
    const site = await loadSite(c);
    if (!site) { waitFor(c, 30000, deps, { message: 'The project is not published (the build failed or was taken down). Fix that and press Publish again; this domain stays connected and continues from here.' }); return; }
    c.siteId = site._id;
    const live = site.status === 'published' && site.activeVersion;
    const running = await Deployment.findOne({ siteId: site._id, status: 'running' }).select('deploymentId').lean();
    if (running) {
      c.deployment.deploymentId = running.deploymentId;
      c.deployment.waitingSince = c.deployment.waitingSince || deps.now();
      waitFor(c, 5000, deps, { message: 'Waiting for the website build to finish.' });
      if (deps.now() - c.deployment.waitingSince > cfg.deployWaitMs) fail(c, 'The website build is taking too long.', deps);
      return;
    }
    if (!live) {
      const last = await Deployment.findOne({ siteId: site._id }).sort({ createdAt: -1 }).lean();
      if (last?.status === 'failed' && c.deployment.deploymentId === last.deploymentId) { fail(c, `Publishing the website failed: ${last.error?.message || 'unknown error'}. Fix the problem and retry.`, deps); return; }
      if (c.retries < 3) {
        const deployment = await deps.startPublish({ projectId: c.projectId, userId: c.userId });
        c.deployment.deploymentId = deployment.id;
        note(c, 'Started publishing the website.');
        waitFor(c, 5000, deps);
        return;
      }
      fail(c, 'The website is not published.', deps);
      return;
    }
    // A published build must really exist on disk before a domain is pointed at it.
    let index;
    try { index = await deps.readActiveIndex(site); } catch { fail(c, 'The published website files are missing; publish the site again.', deps); return; }
    if (!index.html.length) { fail(c, 'The published website has an empty home page.', deps); return; }
    c.deployment.deploymentId = site.activeDeploymentId;
    c.deployment.version = site.activeVersion;
    c.deployment.readyAt = deps.now();
    c.markModified('deployment');
    moveTo(c, 'configuring_routing', deps);
  },

  async configuring_routing(c, deps) {
    const site = await loadSite(c);
    if (!site || site.status !== 'published') { c.stage = 'deploying'; c.nextRunAt = deps.now(); return; }
    const primary = c.kind === 'subdomain' ? c.hostname : c.apex;
    // A stale, never-verified legacy claim must not block a verified owner; a verified claim of someone else must.
    const holder = await PublishedSite.findOne({ customDomain: primary, _id: { $ne: site._id } }).select('customDomainStatus').lean();
    if (holder) {
      if (holder.customDomainStatus === 'verified') { fail(c, 'This domain is already connected to another project.', deps, { recoverable: false }); return; }
      await PublishedSite.updateOne({ _id: holder._id }, { $unset: { customDomain: 1 }, $set: { customDomainStatus: 'none', customDomainToken: '' } });
    }
    await PublishedSite.updateOne({ _id: site._id }, { $set: {
      customDomain: primary, customDomainStatus: 'verified', customDomainVerifiedAt: c.verification.verifiedAt || deps.now(), customDomainError: '',
      customDomainWww: c.hostnames.length > 1 || c.kind === 'subdomain' ? c.includeWww : false, customDomainCanonical: c.canonical === 'none' ? '' : c.canonical } });
    invalidateSite(site.slug, primary);
    for (const hostname of c.hostnames) invalidateSite(null, hostname);
    // The routing layer must answer for every hostname with exactly this site's files.
    const index = await deps.readActiveIndex(site);
    // The check identifies itself: visitors are only served once routing is on, which is what this check decides.
    const { INTERNAL_CHECK_HEADER, internalCheckToken } = require('./staticServer');
    const headers = { [INTERNAL_CHECK_HEADER]: internalCheckToken() };
    for (const hostname of c.hostnames) {
      const response = await deps.probes.request({ protocol: 'http:', ip: originHost(), port: originPort(), hostname, path: '/', headers }).catch((error) => ({ error: error.message }));
      if (response.error || response.status !== 200 || response.hash !== index.hash) {
        waitFor(c, backoff(deps, c.retries, 3000, 60000), deps, { message: `Routing check failed for ${hostname}: ${response.error || `HTTP ${response.status}, content did not match the published site`}` });
        if (c.retries > 8) fail(c, `Routing for ${hostname} does not serve the published site.`, deps);
        return;
      }
    }
    c.routing.activatedAt = deps.now();
    note(c, `Routing active for ${c.hostnames.join(', ')}.`);
    moveTo(c, 'ssl_pending', deps);
  },

  async ssl_pending(c, deps) {
    const cfg = domainConfig();
    const site = await loadSite(c);
    if (!site || site.status !== 'published') { fail(c, 'The project is no longer published.', deps, { recoverable: false }); return; }
    const caa = await deps.probes.caaStatus(c.apex).catch(() => ({ present: false, allowed: true }));
    if (caa.present && !caa.allowed) {
      c.ssl.status = 'failed'; c.ssl.error = 'CAA records block certificate issuance.'; c.markModified('ssl');
      waitFor(c, 5 * 60 * 1000, deps, { status: 'action_required', message: `A CAA record at ${caa.at} does not allow Let's Encrypt or ZeroSSL, so HTTPS cannot be issued.`, action: {
        type: 'caa-blocked', message: `Add a CAA record allowing "letsencrypt.org" at ${caa.at} (or remove the restriction). Veave retries automatically.`, records: [{ type: 'CAA', name: '@', data: '0 issue "letsencrypt.org"' }] } });
      return;
    }
    const expected = await expectedAddresses(c, site, deps);
    c.ssl.status = 'pending'; c.ssl.lastCheckedAt = deps.now();
    const failures = [];
    let probe = null;
    for (const hostname of c.hostnames) {
      const resolved = await deps.probes.resolveAll(hostname);
      const ip = resolved.a.find((address) => expected.includes(address) && deps.probes.isPublicAddress(address));
      if (!ip) { failures.push(`${hostname} does not resolve to Veave yet`); setHost(c, hostname, { dns: { ok: false, problem: `${hostname} does not resolve to Veave yet`, checkedAt: deps.now() }, ssl: { status: 'pending', error: 'Waiting for DNS' } }); continue; }
      // The first handshake for a new hostname makes the TLS terminator obtain a certificate on demand.
      const result = await deps.probes.tlsProbe({ ip, hostname, timeout: c.retries === 0 ? 60000 : 20000 });
      if (!result.ok) { failures.push(`${hostname}: ${result.error || 'certificate not valid'}`); setHost(c, hostname, { dns: { ok: true, problem: null, checkedAt: deps.now() }, ssl: { status: 'pending', error: result.error || 'certificate not valid', checkedAt: deps.now() } }); }
      else { probe = !probe || result.validTo < probe.validTo ? result : probe; setHost(c, hostname, { dns: { ok: true, problem: null, checkedAt: deps.now() }, ssl: { status: 'active', issuer: result.issuer, expiresAt: result.validTo, error: null, checkedAt: deps.now() } }); }
    }
    // A certificate that is about to expire has not been renewed yet: keep asking for a fresh one instead of calling it done.
    if (!failures.length && probe && probe.daysLeft !== null && probe.daysLeft < cfg.sslRenewWithinDays) failures.push(`the certificate expires in ${probe.daysLeft} days and has not renewed`);
    if (failures.length) {
      c.ssl.error = failures.join('; ').slice(0, 400);
      c.markModified('ssl');
      if (c.retries + 1 >= cfg.maxSslAttempts) {
        c.ssl.status = 'failed';
        if (c.health.lastSuccessAt) {
          // The site has been live: do not mark the whole connection failed. Keep serving, record the problem, look again later.
          c.stage = 'active'; c.status = 'active'; c.retries = 0; c.lastError = `HTTPS needs attention: ${c.ssl.error}`;
          c.nextRunAt = new Date(deps.now().getTime() + 60 * 60 * 1000);
          note(c, c.lastError, 'error');
          return;
        }
        fail(c, `HTTPS could not be set up: ${c.ssl.error}. Check that the domain's DNS points at Veave and has no CAA restriction; certificate authorities also limit repeated requests.`, deps);
        return;
      }
      waitFor(c, backoff(deps, c.retries, 20000, 15 * 60 * 1000), deps, { message: c.ssl.error });
      return;
    }
    Object.assign(c.ssl, { status: 'active', issuer: probe.issuer, validFrom: probe.validFrom, expiresAt: probe.validTo, error: null });
    c.markModified('ssl');
    note(c, `HTTPS certificate is valid until ${probe.validTo.toISOString().slice(0, 10)}.`);
    moveTo(c, 'checking_health', deps);
  },

  async checking_health(c, deps) {
    const cfg = domainConfig();
    const result = await runHealth(c, deps);
    applyHealth(c, result, deps);
    if (result.ok) { c.status = 'active'; c.stage = 'active'; c.retries = 0; c.lastError = null; c.actionRequired = null; c.failure = null; c.nextRunAt = new Date(deps.now().getTime() + cfg.healthIntervalMs); note(c, 'All live checks passed. The website is published.'); return; }
    if (result.tlsProblem) { c.stage = 'ssl_pending'; c.retries = 0; c.nextRunAt = deps.now(); note(c, `Certificate problem during health check: ${result.tlsProblem}`, 'warn'); return; }
    if (c.retries + 1 >= cfg.maxHealthAttempts) { fail(c, `The live website did not pass its checks: ${result.failures.join('; ')}`, deps); return; }
    waitFor(c, backoff(deps, c.retries, 15000, 5 * 60 * 1000), deps, { message: result.failures.join('; ') });
  },

  async active(c, deps) {
    const cfg = domainConfig();
    const result = await runHealth(c, deps);
    applyHealth(c, result, deps);
    c.nextRunAt = new Date(deps.now().getTime() + (result.ok ? cfg.healthIntervalMs : 10 * 60 * 1000));
    if (result.ok) { c.lastError = null; return; }
    c.lastError = result.failures.join('; ').slice(0, 500);
    note(c, `Live check found a problem: ${c.lastError}`, 'warn');
    // A certificate that is invalid or close to expiry is repaired by re-running issuance; routing stays untouched.
    if (result.tlsProblem) { c.stage = 'ssl_pending'; c.status = 'in_progress'; c.retries = 0; c.nextRunAt = deps.now(); }
  }
};

/**
 * Takes back what Veave wrote in the customer's DNS when the domain is disconnected: only records that still hold exactly the
 * value Veave wrote. Anything the customer changed or added since is left alone. Never throws (a leftover record is harmless).
 */
async function rollbackDns(connection, deps = defaultDeps()) {
  const created = Array.isArray(connection.dns?.created) ? connection.dns.created : [];
  if (!created.length || connection.dns.mode !== 'automatic') return { removed: [], kept: [] };
  const removed = []; const kept = [];
  try {
    const access = await deps.providers.resolveAdapter(connection.apex, { provider: { id: connection.dns.provider, found: true, label: connection.dns.provider }, adapters: await adaptersOf(connection, deps) });
    if (!access.adapter) return { removed, kept: created, reason: access.reason };
    const present = (await access.adapter.listRecords(connection.apex)).map(planner.normalizeRecord);
    for (const record of created) {
      const here = present.filter((item) => item.type === record.type && item.name === planner.normalizeRecord(record).name);
      const ours = here.length === 1 && String(here[0].data).replace(/\.$/, '').toLowerCase() === String(record.data).replace(/\.$/, '').toLowerCase();
      if (ours) { await access.adapter.deleteRecord(connection.apex, { type: record.type, name: record.name }); removed.push(record); } else kept.push(record);
    }
  } catch (error) { logger.warn(`DNS rollback for ${connection.hostname} was not completed: ${error.message}`); }
  return { removed, kept };
}

const originHost = () => new URL(hostingConfig().verifyOrigin).hostname;
const originPort = () => Number(new URL(hostingConfig().verifyOrigin).port) || 80;

/** Outside-in checks of every hostname. Returns { ok, failures[], checks, tlsProblem }. */
async function runHealth(c, deps) {
  const cfg = domainConfig();
  const site = await loadSite(c);
  const failures = [];
  const checks = [];
  let tlsProblem = null;
  if (!site || site.status !== 'published' || !site.activeVersion) return { ok: false, failures: ['The site is not published.'], checks, tlsProblem };
  const expected = await expectedAddresses(c, site, deps);
  const index = await deps.readActiveIndex(site).catch(() => null);
  if (!index) return { ok: false, failures: ['The published files are missing.'], checks, tlsProblem };
  let soonest = null;

  for (const hostname of c.hostnames) {
    const entry = { hostname };
    checks.push(entry);
    const dnsState = await dnsPointsHere(hostname, expected, deps);
    entry.dns = { ok: dnsState.ok, a: dnsState.a };
    if (!dnsState.ok) { failures.push(dnsState.problem); continue; }
    const ip = dnsState.a.find((address) => expected.includes(address) && deps.probes.isPublicAddress(address));
    if (!ip) { failures.push(`${hostname} resolves to an address Veave does not serve from.`); continue; }

    const canonicalHost = canonicalOf(c);
    const redirectsTo = canonicalHost && canonicalHost !== hostname && c.ssl.status === 'active' ? canonicalHost : null;

    const http = await deps.probes.request({ protocol: 'http:', ip, hostname, path: '/' }).catch((error) => ({ error: error.message }));
    entry.httpRedirect = !http.error && [301, 302, 307, 308].includes(http.status) && /^https:\/\//i.test(String(http.headers?.location || ''));
    if (!entry.httpRedirect) failures.push(`${hostname}: http:// does not redirect to https:// (${http.error || `HTTP ${http.status}`}).`);

    const cert = await deps.probes.tlsProbe({ ip, hostname });
    entry.tls = { ok: cert.ok, issuer: cert.issuer, daysLeft: cert.daysLeft, error: cert.error || null };
    if (!cert.ok) { failures.push(`${hostname}: ${cert.error || 'certificate not valid'}`); tlsProblem = cert.error || 'certificate not valid'; continue; }
    if (cert.daysLeft !== null && cert.daysLeft < cfg.sslRenewWithinDays) { failures.push(`${hostname}: the certificate expires in ${cert.daysLeft} days and has not renewed.`); tlsProblem = 'certificate close to expiry'; }
    if (!soonest || cert.validTo < soonest.validTo) soonest = cert;

    const page = await deps.probes.request({ protocol: 'https:', ip, hostname, path: '/' }).catch((error) => ({ error: error.message }));
    if (redirectsTo) {
      entry.content = { ok: [301, 308].includes(page.status) && String(page.headers?.location || '').includes(redirectsTo), status: page.status };
      if (!entry.content.ok) failures.push(`${hostname} should redirect to ${redirectsTo} (HTTP ${page.status || page.error}).`);
      continue;
    }
    entry.content = { ok: !page.error && page.status === 200 && page.hash === index.hash, status: page.status || null };
    if (!entry.content.ok) failures.push(`${hostname}: the live page ${page.error ? `could not be fetched (${page.error})` : page.status !== 200 ? `returned HTTP ${page.status}` : 'does not match the published website'}.`);
    // Single-page-app deep links and a real static asset.
    if (entry.content.ok) {
      const route = await deps.probes.request({ protocol: 'https:', ip, hostname, path: '/__veave_route_check__/nested' }).catch((error) => ({ error: error.message }));
      entry.route = { ok: !route.error && route.status === 200 && route.hash === index.hash };
      if (!entry.route.ok) failures.push(`${hostname}: nested routes do not serve the site.`);
      const asset = firstAsset(index.html.toString('utf8'));
      if (asset) {
        const response = await deps.probes.request({ protocol: 'https:', ip, hostname, path: asset }).catch((error) => ({ error: error.message }));
        entry.asset = { path: asset, ok: !response.error && response.status === 200 && !/text\/html/i.test(String(response.headers?.['content-type'] || '')) };
        if (!entry.asset.ok) failures.push(`${hostname}: ${asset} did not load (${response.error || `HTTP ${response.status}`}).`);
      }
    }
  }
  return { ok: failures.length === 0, failures, checks, tlsProblem, soonest };
}

function firstAsset(html) {
  const match = html.match(/(?:src|href)=["'](\/assets\/[^"'#?]+\.(?:js|css|mjs))["']/i);
  return match ? match[1] : null;
}

function canonicalOf(c) {
  if (c.kind === 'subdomain' || !c.includeWww || c.canonical === 'none') return null;
  return c.canonical === 'www' ? `www.${c.apex}` : c.apex;
}

function applyHealth(c, result, deps) {
  c.health.ok = result.ok;
  c.health.checkedAt = deps.now();
  if (result.ok) c.health.lastSuccessAt = deps.now();
  c.health.checks = { failures: result.failures, hosts: result.checks };
  c.markModified('health');
  for (const entry of result.checks || []) {
    if (entry.dns) setHost(c, entry.hostname, { dns: { ok: entry.dns.ok, problem: entry.dns.ok ? null : (result.failures.find((line) => line.includes(entry.hostname)) || null), checkedAt: deps.now() } });
    if (entry.tls) setHost(c, entry.hostname, { ssl: { status: entry.tls.ok ? 'active' : 'failed', issuer: entry.tls.issuer || null, error: entry.tls.error || null, checkedAt: deps.now() } });
  }
  if (result.soonest) {
    Object.assign(c.ssl, { status: 'active', issuer: result.soonest.issuer, validFrom: result.soonest.validFrom, expiresAt: result.soonest.validTo, lastCheckedAt: deps.now(), error: null });
    c.markModified('ssl');
  }
}

// ---- engine ------------------------------------------------------------------------------------------------------------
async function advance(connection, depsOverride = {}) {
  const deps = { ...defaultDeps(), ...depsOverride };
  for (let i = 0; i < STEP_LOOPS; i += 1) {
    const handler = handlers[connection.stage];
    if (!handler) break;
    const stageBefore = connection.stage;
    try {
      await handler(connection, deps);
    } catch (error) {
      logger.warn(`Domain ${connection.hostname} stage ${connection.stage} error: ${error.message}`);
      const transient = !error.statusCode || error.statusCode >= 500;
      if (transient && connection.retries < 12) waitFor(connection, backoff(deps, connection.retries, 15000, 10 * 60 * 1000), deps, { message: error.message });
      else fail(connection, error.message, deps, { recoverable: transient });
    }
    // A domain that never became healthy must not keep routing traffic after the workflow gave up.
    if (connection.stage === 'failed' && connection.routing.activatedAt && !connection.health.lastSuccessAt) {
      await releaseRouting(connection).catch((error) => logger.warn(`Could not release routing for ${connection.hostname}: ${error.message}`));
    }
    await connection.save();
    const waiting = connection.nextRunAt && connection.nextRunAt > deps.now();
    if (connection.stage === 'failed' || waiting || connection.stage === stageBefore) break;
  }
  return connection;
}

/** Removes the hostname -> site mapping this connection created. Never touches DNS or the deployment itself. */
async function releaseRouting(connection) {
  const primary = connection.kind === 'subdomain' ? connection.hostname : connection.apex;
  const site = connection.siteId ? await PublishedSite.findById(connection.siteId) : null;
  if (site && site.customDomain === primary) {
    await PublishedSite.updateOne({ _id: site._id }, { $unset: { customDomain: 1 }, $set: { customDomainStatus: 'none', customDomainToken: '', customDomainVerifiedAt: null, customDomainError: '', customDomainCanonical: '' } });
  }
  invalidateSite(site?.slug, primary);
  for (const hostname of connection.hostnames) invalidateSite(null, hostname);
  connection.routing.activatedAt = null;
}

/** One pass of the worker loop: lease due connections and advance each. */
async function tick(depsOverride = {}) {
  const deps = { ...defaultDeps(), ...depsOverride };
  const cfg = domainConfig();
  const now = deps.now();
  const due = await DomainConnection.find({
    live: true, status: { $in: ['in_progress', 'action_required', 'active'] }, nextRunAt: { $lte: now },
    $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }]
  }).sort({ nextRunAt: 1 }).limit(20).select('_id');
  let processed = 0;
  for (const { _id } of due) {
    const leased = await DomainConnection.findOneAndUpdate(
      { _id, live: true, nextRunAt: { $lte: now }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + cfg.leaseMs) } }, { new: true });
    if (!leased) continue;
    try { await advance(leased, depsOverride); processed += 1; }
    catch (error) { logger.error(`Domain ${leased.hostname} worker error: ${error.stack || error.message}`); }
    finally { await DomainConnection.updateOne({ _id: leased._id }, { $set: { leaseUntil: null } }).catch(() => {}); }
  }
  return processed;
}

let timer = null;
function start() {
  if (timer) return;
  const run = () => tick().catch((error) => logger.error(`Domain orchestrator tick failed: ${error.message}`));
  timer = setInterval(run, domainConfig().tickMs);
  timer.unref?.();
  run();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

/** Ask for an immediate pass over one connection (user pressed "check again"); the loop still owns execution. */
async function runNow(connectionId, depsOverride = {}) {
  const connection = await DomainConnection.findOneAndUpdate(
    { _id: connectionId, live: true, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date() } }] },
    { $set: { leaseUntil: new Date(Date.now() + domainConfig().leaseMs), nextRunAt: new Date() } }, { new: true });
  if (!connection) return null;
  try { return await advance(connection, depsOverride); }
  finally { await DomainConnection.updateOne({ _id: connectionId }, { $set: { leaseUntil: null } }).catch(() => {}); }
}

module.exports = { advance, tick, start, stop, runNow, runHealth, releaseRouting, rollbackDns, handlers, defaultDeps, canonicalOf };
