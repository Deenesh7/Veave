/**
 * Every published site gets a free address, <slug>.<base domain>. Those addresses only open when the base domain's DNS has a wildcard
 * ("*") record pointing at this server; the base domain's own record ("@") does not cover them. Without it publishing still succeeds
 * and the site is served, but nobody can reach it unless it has its own domain. The administrators are told (Admin -> Notifications)
 * at startup, on every health interval and whenever a publish finds the address missing, at most once a day while it stays broken.
 */
const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const { hostingConfig, domainConfig, customDomainSupport } = require('./config');
const logger = require('../../utils/logger');

const MISSING = 'WILDCARD_DNS_MISSING';
const WRONG = 'WILDCARD_DNS_WRONG';

/** The record the administrator must add: type A, name "*", value this server's address (PUBLISH_SERVER_IP). */
function recordToAdd(config = hostingConfig()) {
  return { type: 'A', name: '*', host: `*.${config.baseDomain}`, value: domainConfig().ipv4 };
}

/**
 * Asks DNS for a name under the base domain that no site uses. With a wildcard record it resolves (to this server); without one it does
 * not exist. A resolver failure is not proof that the record is missing, so it is reported as unknown, never as missing.
 */
async function checkWildcardDns({ config = hostingConfig(), resolver = dns } = {}) {
  // A base domain like "localhost" exists only on this machine: there is no public DNS to check.
  if (!customDomainSupport(config).available) return { ok: true, skipped: true };
  const probe = `dns-check-${crypto.randomBytes(5).toString('hex')}.${config.baseDomain}`;
  try {
    const addresses = await resolver.resolve4(probe);
    const { ipv4 } = domainConfig();
    if (ipv4 && !addresses.includes(ipv4)) return { ok: false, code: WRONG, probe, addresses };
    return { ok: true, probe, addresses };
  } catch (error) {
    if (error?.code === 'ENOTFOUND') return { ok: false, code: MISSING, probe };
    return { ok: true, unknown: true, probe, error: error?.message || String(error) };
  }
}

/** One critical admin notification per base domain per day (the dedupe key), with the exact record to add or correct. */
async function notifyAdmins(result, config = hostingConfig()) {
  const base = config.baseDomain;
  const record = recordToAdd(config);
  const target = record.value || "this server's public IP address (PUBLISH_SERVER_IP is not set)";
  const wrong = result.code === WRONG;
  const title = wrong
    ? `Published sites' .${base} addresses point to the wrong server`
    : `Published sites' .${base} addresses do not open`;
  const message = wrong
    ? `The "*" DNS record of ${base} points to ${(result.addresses || []).join(', ')}, not to this server. Change it at the ${base} DNS provider to: type A, name *, value ${target}. Sites on their own domain are not affected.`
    : `The DNS of ${base} has no "*" (wildcard) record, so no <name>.${base} address opens; the "@" record covers only ${base} itself. Add it at the ${base} DNS provider: type A, name *, value ${target}. Sites on their own domain are not affected.`;
  return require('../admin/notificationService').create({
    type: 'SYSTEM_ERROR',
    severity: 'critical',
    title,
    message,
    data: { check: result.code, probe: result.probe || null, record },
    dedupeKey: `wildcard-dns:${base}:${new Date().toISOString().slice(0, 10)}`
  });
}

/** Checks, and tells the administrators when the record is missing or wrong. Never throws. */
async function checkAndNotify(options = {}) {
  try {
    const result = await checkWildcardDns(options);
    if (!result.ok) {
      logger.warn(`Wildcard DNS check: ${result.code} for ${result.probe}${result.addresses ? ` (${result.addresses.join(', ')})` : ''}.`);
      await notifyAdmins(result, options.config);
    }
    return result;
  } catch (error) {
    logger.warn(`Wildcard DNS check skipped: ${error.message}`);
    return { ok: true, unknown: true, error: error.message };
  }
}

let timer = null;
/** At startup, then on the hosting health interval (DOMAIN_HEALTH_INTERVAL_HOURS), so the notice comes even when nobody publishes. */
function start() {
  if (timer) return;
  checkAndNotify();
  timer = setInterval(() => checkAndNotify(), domainConfig().healthIntervalMs);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { checkWildcardDns, checkAndNotify, notifyAdmins, recordToAdd, start, stop, MISSING, WRONG };
