// API-level operations for connecting a custom domain: validate, start/retry/inspect the durable workflow, disconnect.
// The long-running work lives in domainOrchestrator; everything here is quick and re-checks authorisation on every call.
const DomainConnection = require('../../models/DomainConnection');
const PublishedSite = require('../../models/PublishedSite');
const Project = require('../../models/Project');
const { AppError, NotFoundError, ValidationError } = require('../../utils/errors');
const { hostingConfig, domainConfig, customDomainSupport } = require('./config');
const { normalizeHostname, classifyHostname, servedHostnames } = require('./domainValidation');
const verification = require('./domainVerification');
const planner = require('./dnsPlanner');
const orchestrator = require('./domainOrchestrator');
const { invalidateSite } = require('./staticServer');

const conflict = (message) => new AppError(message, 409);

/**
 * The owner chose Root Domain or Subdomain in the publish screen. The server classifies the name itself (domainValidation.classifyHostname);
 * the two must agree, so the DNS record the owner was shown is the one this connection really needs.
 */
function assertDomainType(target, domainType) {
  if (domainType === undefined || domainType === null || domainType === '') return;
  if (!['root', 'subdomain'].includes(domainType)) throw new ValidationError('Choose Root Domain or Subdomain.');
  const kind = domainType === 'root' ? 'apex' : 'subdomain';
  if (target.kind === kind) return;
  throw new ValidationError(kind === 'apex'
    ? `${target.hostname} is a subdomain of ${target.apex}. Choose Subdomain, or enter ${target.apex} to connect the root domain.`
    : (target.typedWww
      ? `${target.apex} with www is connected as a root domain (the root and www together). Choose Root Domain.`
      : `${target.hostname} is a root domain. Choose Root Domain, or enter a subdomain such as blog.${target.hostname}.`));
}

// Starts a worker pass immediately so the user sees progress without waiting for the next scheduler tick. Tests (and
// operators who want only the scheduler) can switch it off; the durable loop does the same work either way.
const kick = (connectionId, deps) => (process.env.DOMAIN_ORCHESTRATOR_AUTORUN === 'false'
  ? Promise.resolve(null) : orchestrator.runNow(connectionId, deps || {}).catch(() => null));
const LIVE = { live: true };

/** This server must have a public address: a customer's DNS record can never point at localhost. */
function assertSupported() {
  const support = customDomainSupport();
  if (!support.available) throw conflict(support.reason);
}

// auto: use a connected DNS account when the domain's DNS lives there, else manual. cloudflare / godaddy: that account only. manual: never.
const DNS_MODES = ['auto', 'manual', 'cloudflare', 'godaddy'];
function normalizeDnsMode(value) {
  const mode = String(value || 'auto').toLowerCase();
  if (!DNS_MODES.includes(mode)) throw new ValidationError(`Choose a DNS option: ${DNS_MODES.join(', ')}.`);
  return mode;
}

const STEPS = [
  { key: 'validating_request', label: 'Validating domain' },
  { key: 'pending_verification', label: 'Verifying DNS records' },
  { key: 'configuring_dns', label: 'Configuring DNS' },
  { key: 'dns_pending', label: 'DNS propagation' },
  { key: 'deploying', label: 'Publishing website' },
  { key: 'configuring_routing', label: 'Routing your domain' },
  { key: 'ssl_pending', label: 'Configuring HTTPS' },
  { key: 'checking_health', label: 'Checking website availability' }
];
// Where each stage sits in the user-facing step list.
const STEP_OF = { validating_request: 0, pending_verification: 1, verified: 1, configuring_dns: 2, dns_pending: 3, deploying: 4, configuring_routing: 5, ssl_pending: 6, checking_health: 7, active: 8 };

// One honest sentence per step: what the backend has actually confirmed, or what it is waiting for right now.
function stepDetail(connection, key, state) {
  const dns = connection.dns || {};
  const automatic = dns.mode === 'automatic';
  const where = dns.provider && dns.provider !== 'unknown' ? dns.provider : 'your DNS provider';
  if (state === 'pending') return null;
  switch (key) {
    case 'validating_request': return state === 'done' ? 'The domain name is valid.' : null;
    case 'pending_verification': {
      if (connection.verification?.method === 'dns-txt') {
        if (state === 'done') return 'The ownership TXT record was found in public DNS.';
        return automatic ? `Veave wrote the TXT record at ${where}; waiting for it to appear in public DNS.` : 'Waiting for you to add the TXT record at your DNS provider.';
      }
      const how = { provider: `through your ${where} account`, 'dns-transition': 'because the record appeared after this request started', 'prior-claim': 'from an earlier verified connection of your account' }[connection.verification?.proofMethod] || '';
      if (state === 'done') return `The A record points at Veave on every public DNS server checked${how ? `, and control of the domain was confirmed ${how}` : ''}.`;
      const bad = (connection.dns?.checks || []).filter((check) => !check.ok).map((check) => check.problem).filter(Boolean);
      if (automatic) return bad[0] || `Veave is setting the A record at ${where} and checking public DNS.`;
      return bad[0] || 'Waiting for the DNS records shown below. Add them at your DNS provider; Veave checks on its own.';
    }
    case 'configuring_dns':
      if (state === 'done') return automatic ? `Records were set at ${where} and read back to confirm.` : 'You added the records.';
      if (automatic) return `Veave is changing the records at ${where}.`;
      return (dns.checks || []).find((check) => !check.ok && check.problem)?.problem || 'Add the records shown below at your DNS provider.';
    case 'dns_pending': {
      const bad = (dns.checks || []).filter((check) => !check.ok).map((check) => check.problem).filter(Boolean);
      if (state === 'done') return 'Public DNS now points the domain at Veave.';
      return bad.length ? bad[0] : 'Checking public DNS resolvers. This can take from minutes to a few hours.';
    }
    case 'deploying': return state === 'done' ? 'The website is built and ready to serve.' : 'Waiting for the website build.';
    case 'configuring_routing': return state === 'done' ? 'This domain serves your website (checked against the published files).' : 'Checking that the server answers for this domain.';
    case 'ssl_pending':
      if (state === 'done') return connection.ssl?.expiresAt ? `HTTPS certificate valid until ${new Date(connection.ssl.expiresAt).toISOString().slice(0, 10)}.` : 'HTTPS is active.';
      return connection.ssl?.error ? `Not ready yet: ${connection.ssl.error}` : 'Requesting a certificate. Needs the DNS above to be live.';
    case 'checking_health': return state === 'done' ? 'The live site answered over HTTPS with the right content.' : (connection.health?.checks?.failures || [])[0] || 'Checking the live website from outside.';
    default: return null;
  }
}

function progressSteps(connection) {
  const current = connection.stage === 'failed' ? STEP_OF[connection.failure?.stage] ?? 0 : STEP_OF[connection.stage] ?? 0;
  // Manual DNS: the records have not been seen yet, so the "Configuring DNS" step is the one waiting for the owner, not a finished one.
  const waitingForOwner = connection.stage === 'dns_pending' && connection.dns?.mode !== 'automatic' && connection.status === 'action_required';
  // Connected and verified, waiting for the first publish: the ownership step is finished, and the next one waits for the owner's Publish.
  if (connection.stage === 'verified') {
    return STEPS.map((step, index) => {
      const state = index < 2 ? 'done' : index === 2 ? 'action_required' : 'pending';
      return { key: step.key, label: step.label, state, detail: index === 2 ? 'The A record is verified and the domain is connected to this project. Press Publish Project to build the site and take it live.' : stepDetail(connection, step.key, state) };
    });
  }
  return STEPS.map((step, index) => {
    let state = connection.stage === 'active' || index < current ? 'done'
      : index === current ? (connection.stage === 'failed' ? 'failed' : connection.status === 'action_required' ? 'action_required' : 'running') : 'pending';
    if (waitingForOwner) state = index < 2 ? 'done' : index === 2 ? 'action_required' : 'pending';
    return { key: step.key, label: step.label, state, detail: stepDetail(connection, step.key, state) };
  });
}

function headline(connection) {
  if (connection.stage === 'active') return connection.health.ok === false && connection.health.checkedAt ? 'Published, but a recent check found a problem' : 'Website published successfully';
  if (connection.stage === 'failed') return 'Publishing failed';
  if (connection.status === 'action_required') return 'Action required';
  return {
    validating_request: 'Validating domain', pending_verification: 'Verifying DNS records', verified: 'Domain connected. Publish to continue', configuring_dns: 'Configuring DNS',
    dns_pending: 'Waiting for DNS to update', deploying: 'Publishing website', configuring_routing: 'Routing your domain', ssl_pending: 'Configuring HTTPS', checking_health: 'Checking website availability'
  }[connection.stage] || 'Working';
}

// What the browser may see: no tokens, secrets, internal addresses or stack traces.
function publicView(connection) {
  if (!connection) return { domain: null };
  const doc = connection.toObject ? connection.toObject() : connection;
  const view = {
    id: String(doc._id), domain: doc.hostname, hostname: doc.hostname, apex: doc.apex, kind: doc.kind, includeWww: doc.includeWww, canonical: doc.canonical,
    hostnames: doc.hostnames, stage: doc.stage, state: doc.status, headline: headline(doc), steps: progressSteps(doc),
    url: doc.stage === 'active' || doc.ssl?.status === 'active' ? `https://${(doc.canonical === 'www' && doc.includeWww ? `www.${doc.apex}` : doc.kind === 'apex' ? doc.apex : doc.hostname)}/` : null,
    action: doc.actionRequired ? { type: doc.actionRequired.type, message: doc.actionRequired.message, records: doc.actionRequired.records || [], conflicts: doc.actionRequired.conflicts || [], observed: doc.actionRequired.observed || null } : null,
    verification: { method: doc.verification?.method, expiresAt: doc.verification?.expiresAt, verifiedAt: doc.verification?.verifiedAt, attempts: doc.verification?.attempts, proofMethod: doc.verification?.proofMethod || null, routingVerified: Boolean(doc.verification?.verifiedAt && doc.verification?.method === 'dns-a') },
    dns: { provider: doc.dns?.provider, mode: doc.dns?.mode, preference: doc.dns?.preference || 'auto', checks: (doc.dns?.checks || []).map(({ hostname, ok, problem, state, resolvers, responded, asked }) => ({ hostname, ok, problem, state: state || null, resolvers: resolvers || null, responded: responded ?? null, asked: asked ?? null })), conflicts: doc.dns?.conflicts || null, appliedAt: doc.dns?.appliedAt, resolvedAt: doc.dns?.resolvedAt },
    ssl: { status: doc.ssl?.status, issuer: doc.ssl?.issuer, expiresAt: doc.ssl?.expiresAt, error: doc.ssl?.error },
    // DNS and HTTPS for every address on its own. An address is "served" only when both are confirmed for that address.
    hostStatus: (doc.hostnames || []).map((hostname) => {
      const host = (doc.hosts && doc.hosts[hostname]) || {};
      const dnsOk = host.dns?.ok === true;
      const sslActive = host.ssl?.status === 'active';
      return { hostname, dns: { ok: dnsOk, checked: Boolean(host.dns), problem: host.dns?.problem || null }, ssl: { status: host.ssl?.status || 'none', issuer: host.ssl?.issuer || null, expiresAt: host.ssl?.expiresAt || null, error: host.ssl?.error || null }, served: doc.stage === 'active' && dnsOk && sslActive };
    }),
    health: { ok: Boolean(doc.health?.ok), checkedAt: doc.health?.checkedAt, lastSuccessAt: doc.health?.lastSuccessAt, problems: doc.health?.checks?.failures || [] },
    failure: doc.failure ? { stage: doc.failure.stage, message: doc.failure.message, recoverable: doc.failure.recoverable } : null,
    lastError: doc.lastError || null,
    history: (doc.history || []).slice(-25).map(({ at, stage, level, message }) => ({ at, stage, level, message })),
    updatedAt: doc.updatedAt,
    // Fields the earlier domain panel relied on.
    status: doc.stage === 'active' ? 'verified' : 'pending',
    verifiedAt: doc.verification?.verifiedAt || null,
    lastCheckError: doc.lastError || null,
    records: doc.actionRequired?.records || []
  };
  return view;
}

async function ownedProject(projectId, userId) {
  return require('./deploymentService').loadOwnedProject(projectId, userId);
}

async function currentConnection(projectId) {
  return DomainConnection.findOne({ projectId, ...LIVE });
}

/** The TXT record to show before connecting: the same one the connection will look for. */
function ownershipRecord({ userId, projectId, target }) {
  const nonce = verification.stableNonce({ userId: String(userId), projectId: String(projectId), hostname: target.hostname });
  const { type, name, data } = verification.challengeRecord({ kind: target.kind, hostname: target.hostname, apex: target.apex, userId, projectId, verification: { nonce } });
  return { type, name, value: data };
}

/** Cheap preflight for the UI: is this hostname acceptable, who runs its DNS, and is it free to claim? */
async function check(userId, hostnameInput, { providers = require('./dnsProviders'), projectId = null } = {}) {
  const parsed = normalizeHostname(hostnameInput);
  if (!parsed.ok) throw new ValidationError(parsed.error);
  const target = classifyHostname(parsed.hostname);
  const taken = await DomainConnection.findOne({ hostnames: target.hostname, claimed: true, live: true }).select('userId').lean();
  const provider = await providers.detectProvider(target.apex).catch(() => ({ id: 'unknown', label: 'your DNS provider', found: false }));
  const access = await providers.resolveAdapter(target.apex, { provider }).catch(() => ({ authorized: false }));
  return {
    hostname: target.hostname, apex: target.apex, kind: target.kind, label: target.label, typedWww: Boolean(target.typedWww),
    available: !taken, connectedToYou: Boolean(taken && String(taken.userId) === String(userId)),
    reason: taken ? 'This domain is already connected to a project.' : null,
    dns: { provider: provider.id, providerLabel: provider.label, automatic: Boolean(access.authorized) },
    ownershipRecord: projectId ? ownershipRecord({ userId, projectId, target }) : null
  };
}

/**
 * Start (or update) the connection for a project. Idempotent: asking again for the same hostname returns the running one.
 * `move` lets the same user transfer a verified domain from another of their own projects.
 */
/** Everything that can reject a domain request, with no side effects (used to fail BEFORE a publish is started). */
async function assertConnectable({ projectId, userId, hostname: input, move = false, domainType = null }) {
  assertSupported();
  await ownedProject(projectId, userId);
  const parsed = normalizeHostname(input);
  if (!parsed.ok) throw new ValidationError(parsed.error);
  const target = classifyHostname(parsed.hostname);
  assertDomainType(target, domainType);
  const hostnames = servedHostnames(target, { includeWww: true });
  const holder = await DomainConnection.findOne({ hostnames: { $in: hostnames }, claimed: true, live: true, projectId: { $ne: projectId } }).select('userId').lean();
  if (holder && (String(holder.userId) !== String(userId) || !move)) {
    throw conflict(String(holder.userId) !== String(userId)
      ? 'That domain is already connected to another project. If it is yours, disconnect it from the other account first.'
      : 'That domain is connected to another one of your projects. Disconnect it there, or confirm the move.');
  }
  return target;
}

async function connect({ projectId, userId, hostname: input, includeWww = true, canonical = 'none', confirmReplace = false, move = false, dnsMode = 'auto', domainType = null, deps = null }) {
  assertSupported();
  await ownedProject(projectId, userId);
  const preference = normalizeDnsMode(dnsMode);
  const parsed = normalizeHostname(input);
  if (!parsed.ok) throw new ValidationError(parsed.error);
  const target = classifyHostname(parsed.hostname);
  assertDomainType(target, domainType);
  if (!['none', 'apex', 'www'].includes(canonical)) throw new ValidationError('Invalid canonical host choice.');
  const wantWww = target.kind === 'apex' ? Boolean(includeWww || target.typedWww) : false;
  const hostnames = servedHostnames(target, { includeWww: wantWww });
  const effectiveCanonical = target.kind === 'apex' && wantWww ? canonical : 'none';

  const site = await PublishedSite.findOne({ projectId, userId });
  // No site yet is fine: connecting comes first (ownership is proven), and publishing afterwards takes the domain live.

  // Another project already holds a VERIFIED claim on any of these hostnames.
  const holder = await DomainConnection.findOne({ hostnames: { $in: hostnames }, claimed: true, live: true, projectId: { $ne: projectId } }).select('userId projectId hostname').lean();
  if (holder) {
    if (String(holder.userId) !== String(userId)) throw conflict('That domain is already connected to another project. If it is yours, disconnect it from the other account first.');
    if (!move) throw conflict('That domain is connected to another one of your projects. Disconnect it there, or confirm the move.');
    await disconnect({ projectId: holder.projectId, userId });
  }

  const existing = await currentConnection(projectId);
  if (existing) {
    if (existing.hostname === target.hostname) {
      existing.includeWww = wantWww; existing.canonical = effectiveCanonical; existing.hostnames = hostnames;
      if (confirmReplace) existing.dns.confirmReplace = true;
      if (existing.dns.preference !== preference) { existing.dns.preference = preference; existing.dns.authorized = false; existing.dns.provider = null; existing.dns.txtWritten = false; existing.markModified('dns'); }
      if (existing.status !== 'removed' && existing.stage !== 'failed') { existing.nextRunAt = new Date(); await existing.save(); kick(existing._id, deps); return publicView(await DomainConnection.findById(existing._id)); }
      await existing.save();
      return retry({ projectId, userId, deps });
    }
    await disconnect({ projectId, userId });
  }

  const connection = new DomainConnection({
    userId, projectId, siteId: site?._id || null, hostname: target.hostname, apex: target.apex, kind: target.kind,
    includeWww: wantWww, canonical: effectiveCanonical, hostnames,
    verification: { method: 'dns-a', nonce: verification.stableNonce({ userId: String(userId), projectId: String(projectId), hostname: target.hostname }), expiresAt: new Date(Date.now() + domainConfig().verifyTtlMs) },
    dns: { confirmReplace: Boolean(confirmReplace), preference },
    history: [{ at: new Date(), stage: 'validating_request', level: 'info', message: `Connecting ${target.hostname}` }]
  });
  try { await connection.save(); }
  catch (error) {
    if (error.code === 11000) { const raced = await currentConnection(projectId); if (raced) return publicView(raced); }
    throw error;
  }
  kick(connection._id, deps);
  return publicView(await DomainConnection.findById(connection._id));
}

async function status(projectId, userId) {
  await ownedProject(projectId, userId);
  return publicView(await currentConnection(projectId));
}

/** "Check again": reset the wait and run the workflow now. */
async function verifyNow({ projectId, userId, deps = null }) {
  await ownedProject(projectId, userId);
  const connection = await currentConnection(projectId);
  if (!connection) throw new ValidationError('No domain is connected to this project.');
  if (connection.stage === 'failed') return retry({ projectId, userId, deps });
  await DomainConnection.updateOne({ _id: connection._id }, { $set: { nextRunAt: new Date(), retries: 0 } });
  await kick(connection._id, deps);
  return publicView(await DomainConnection.findById(connection._id));
}

/** Resume a failed (recoverable) workflow from the stage that failed, with a fresh challenge if it had expired. */
async function retry({ projectId, userId, deps = null }) {
  await ownedProject(projectId, userId);
  const connection = await currentConnection(projectId);
  if (!connection) throw new ValidationError('No domain is connected to this project.');
  if (connection.stage !== 'failed') return verifyNow({ projectId, userId, deps });
  if (connection.failure && connection.failure.recoverable === false) throw conflict(connection.failure.message || 'This connection cannot be retried. Disconnect it and start again.');
  const failedAt = connection.failure?.stage && connection.failure.stage !== 'failed' ? connection.failure.stage : 'pending_verification';
  const resumeAt = ['validating_request', 'pending_verification'].includes(failedAt) ? 'pending_verification' : failedAt;
  const wasLegacy = connection.verification.method === 'dns-txt';
  const expiredBefore = Boolean(connection.verification.expiresAt && connection.verification.expiresAt < new Date());
  if (resumeAt === 'pending_verification' || (connection.verification.expiresAt && connection.verification.expiresAt < new Date())) {
    connection.verification.nonce = verification.stableNonce({ userId: String(userId), projectId: String(projectId), hostname: connection.hostname });
    connection.verification.expiresAt = new Date(Date.now() + domainConfig().verifyTtlMs);
    connection.verification.attempts = 0;
    connection.dns.txtWritten = false;
    // A connection that was still waiting for the old TXT record moves to the A record. A new claim period also starts a new claim-time
    // DNS snapshot (what was already there before it is not proof for it); a retry inside the same period keeps the original snapshot.
    if (resumeAt === 'pending_verification') {
      if (expiredBefore || wasLegacy) connection.dns.proof = null;
      connection.verification.method = 'dns-a';
    }
    connection.markModified('dns');
  }
  connection.stage = resumeAt;
  connection.status = 'in_progress'; connection.retries = 0; connection.failure = null; connection.lastError = null; connection.actionRequired = null;
  connection.nextRunAt = new Date();
  connection.history.push({ at: new Date(), stage: connection.stage, level: 'info', message: 'Retrying' });
  await connection.save();
  kick(connection._id, deps);
  return publicView(await DomainConnection.findById(connection._id));
}

/** The user agrees that existing A/AAAA/CNAME records for the connected names may be replaced. */
async function confirmReplace({ projectId, userId, deps = null }) {
  await ownedProject(projectId, userId);
  const connection = await currentConnection(projectId);
  if (!connection) throw new ValidationError('No domain is connected to this project.');
  connection.dns.confirmReplace = true;
  connection.nextRunAt = new Date();
  await connection.save();
  await kick(connection._id, deps);
  return publicView(await DomainConnection.findById(connection._id));
}

function instructions(view) {
  return { stage: view.stage, records: view.action?.records || [], message: view.action?.message || null };
}

async function health({ projectId, userId, refresh = false, deps = null }) {
  await ownedProject(projectId, userId);
  const connection = await currentConnection(projectId);
  if (!connection) throw new ValidationError('No domain is connected to this project.');
  const fresh = connection.health.checkedAt && Date.now() - new Date(connection.health.checkedAt).getTime() < 30000;
  if (refresh && !fresh && ['active', 'checking_health'].includes(connection.stage)) {
    const result = await orchestrator.runHealth(connection, { ...orchestrator.defaultDeps(), ...(deps || {}) });
    connection.health.ok = result.ok; connection.health.checkedAt = new Date(); if (result.ok) connection.health.lastSuccessAt = new Date();
    connection.health.checks = { failures: result.failures, hosts: result.checks };
    connection.markModified('health');
    await connection.save();
  }
  return { ...publicView(connection), checks: connection.health.checks?.hosts || [] };
}

/**
 * Disconnect: stop serving the domain and release the exclusive claim. DNS records and the deployed site are left alone
 * (a customer's records are never deleted automatically); only the ownership TXT Veave itself published is removed.
 */
async function disconnect({ projectId, userId, deps = null }) {
  await ownedProject(projectId, userId);
  const connection = await currentConnection(projectId);
  if (!connection) return { domain: null };
  await orchestrator.releaseRouting(connection).catch(() => {});
  // Take back the DNS records Veave itself wrote (only those, and only if they still hold what Veave wrote).
  const rolledBack = await orchestrator.rollbackDns(connection, { ...orchestrator.defaultDeps(), ...(deps || {}) }).catch(() => ({ removed: [], kept: [] }));
  if (rolledBack.removed.length) connection.history.push({ at: new Date(), stage: connection.stage, level: 'info', message: `Removed ${rolledBack.removed.length} DNS record(s) that Veave created.` });
  connection.live = false; connection.claimed = false; connection.status = 'removed'; connection.removedAt = new Date(); connection.nextRunAt = null; connection.leaseUntil = null;
  connection.history.push({ at: new Date(), stage: connection.stage, level: 'info', message: 'Disconnected' });
  await connection.save();
  for (const host of connection.hostnames) invalidateSite(null, host);
  return { domain: null };
}

/** The workflow's question from Caddy's on-demand TLS: may a certificate be issued for this exact host? */
async function isIssuableHostname(input) {
  const parsed = normalizeHostname(input);
  if (!parsed.ok) return false;
  const connection = await DomainConnection.findOne({
    hostnames: parsed.hostname, claimed: true, live: true, 'routing.activatedAt': { $ne: null }, stage: { $in: ['ssl_pending', 'checking_health', 'active'] }
  }).select('siteId').lean();
  if (!connection) return false;
  return Boolean(await PublishedSite.exists({ _id: connection.siteId, status: 'published' }));
}

module.exports = { connect, assertConnectable, status, verifyNow, retry, confirmReplace, disconnect, health, check, instructions, publicView, isIssuableHostname, progressSteps, STEPS };
