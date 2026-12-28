const dns = require('node:dns');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');

/**
 * Where the server may connect on behalf of a user or of web content (WP2 / F-SEC5). One policy for every outbound path: server-side
 * fetches, browser navigation (through guardedProxy), redirects and WebSockets.
 *
 *   isBlockedAddress(ip)    private, loopback, link-local, metadata, reserved, multicast, documentation and translation ranges, IPv6
 *                           forms that embed an IPv4 address (mapped, compatible, NAT64, 6to4, Teredo) checked by the embedded address
 *   parsePublicUrl(value)   the URL rules (schemes, no credentials, no local names, literal IPs checked, trailing dots normalised)
 *   guardedLookup           a dns.lookup replacement that refuses blocked answers: given to the socket itself, so the address checked is
 *                           the address connected to (no DNS rebinding between check and use)
 *   publicFetch(url, opts)  fetch()-compatible client for untrusted URLs: guarded lookup, every redirect re-validated, bounded size/time
 */
class BlockedDestinationError extends Error {
  constructor(message, code = 'BLOCKED_ADDRESS') { super(message); this.name = 'BlockedDestinationError'; this.code = code; }
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
];
const V6_BLOCKED = [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['2001:10::', 28], ['2001:20::', 28], ['fc00::', 7], ['fe80::', 10],
  ['fec0::', 10], ['ff00::', 8], ['3fff::', 20], ['5f00::', 16]
];
const blocked = new net.BlockList();
for (const [address, prefix] of V4_BLOCKED) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of V6_BLOCKED) blocked.addSubnet(address, prefix, 'ipv6');

/** Expands an IPv6 address to its eight 16-bit groups (numbers), or null. */
function ipv6Groups(address) {
  let value = String(address).toLowerCase().split('%')[0];
  if (!net.isIPv6(value)) return null;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (dotted) {
    const parts = dotted[1].split('.').map(Number);
    value = value.slice(0, -dotted[1].length) + `${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(value.includes('::') ? missing : 0).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

const v4From = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** The IPv4 address an IPv6 address carries (mapped, compatible, NAT64, 6to4, Teredo), or null. */
function embeddedIPv4(address) {
  const g = ipv6Groups(address);
  if (!g) return null;
  const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return v4From(g[6], g[7]); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4From(g[6], g[7]); // ::ffff:0:a.b.c.d (IPv4-translated)
  if (zero(0, 6) && (g[6] !== 0 || g[7] > 1)) return v4From(g[6], g[7]); // ::a.b.c.d (IPv4-compatible, deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4From(g[6], g[7]); // 64:ff9b::/96 (NAT64)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return v4From(g[6], g[7]); // 64:ff9b:1::/48 (local NAT64)
  if (g[0] === 0x2002) return v4From(g[1], g[2]); // 2002::/16 (6to4)
  if (g[0] === 0x2001 && g[1] === 0) return v4From(g[6] ^ 0xffff, g[7] ^ 0xffff); // 2001::/32 (Teredo client, obfuscated)
  return null;
}

/** True when a connection to this IP address must not be made. Anything that is not a valid IP address is blocked. */
function isBlockedAddress(address) {
  const value = String(address || '').replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(value)) return blocked.check(value, 'ipv4');
  if (!net.isIPv6(value)) return true;
  if (blocked.check(value, 'ipv6')) return true;
  const inner = embeddedIPv4(value);
  if (inner) {
    // 6to4 and Teredo relay to arbitrary hosts: refused outright, whatever they embed.
    const g = ipv6Groups(value);
    if (g[0] === 0x2002 || (g[0] === 0x2001 && g[1] === 0)) return true;
    return blocked.check(inner, 'ipv4');
  }
  return false;
}

const LOCAL_NAMES = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa|in-addr\.arpa|ip6\.arpa)$/i;

/**
 * Parses a URL a user or a web page supplied. Refuses other schemes, credentials, local names and blocked IP literals (WHATWG URL already
 * turns decimal, octal, hex and short IPv4 forms into dotted quads). The host is returned without brackets or a trailing dot.
 */
function parsePublicUrl(value, { protocols = ['http:', 'https:'] } = {}) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new BlockedDestinationError('That is not a valid web address.', 'INVALID_URL'); }
  if (!protocols.includes(url.protocol)) throw new BlockedDestinationError(`Only ${protocols.map((p) => p.replace(':', '')).join(' and ')} addresses can be used.`, 'INVALID_URL');
  if (url.username || url.password) throw new BlockedDestinationError('Addresses with a user name or password are not allowed.', 'INVALID_URL');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host || host.length > 253 || /[\s%\\]/.test(host) || host.startsWith('.') || host.includes('..')) throw new BlockedDestinationError('That web address has an invalid host name.', 'INVALID_URL');
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedDestinationError('Local and private addresses are not allowed.');
  } else if (LOCAL_NAMES.test(host) || !host.includes('.')) {
    throw new BlockedDestinationError('Local and private addresses are not allowed.');
  }
  return { url, host };
}

/** Resolves a host and checks every answer; all must be public. Returns the answers. */
async function resolvePublic(host, lookup = dns.promises.lookup) {
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedDestinationError('Local and private addresses are not allowed.');
    return [{ address: host, family: net.isIPv4(host) ? 4 : 6 }];
  }
  let records;
  try { records = await lookup(host, { all: true, verbatim: true }); } catch {
    throw new BlockedDestinationError(`The address ${host} could not be resolved.`, 'UNRESOLVED');
  }
  if (!records.length || records.some((record) => isBlockedAddress(record.address))) throw new BlockedDestinationError('The address points to a private or reserved network.');
  return records;
}

/** Validates a URL and its DNS answers (the check before a connection; the connection itself uses guardedLookup). */
async function assertPublicUrl(value, options = {}) {
  const { url, host } = parsePublicUrl(value, options);
  await resolvePublic(host, options.lookup);
  return url;
}

/** dns.lookup with the policy applied to every answer: give it to sockets/agents so the checked address is the connected address. */
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const wantAll = Boolean(options && options.all);
  const host = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const done = (records) => (wantAll ? callback(null, records) : callback(null, records[0].address, records[0].family));
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) return callback(new BlockedDestinationError('Local and private addresses are not allowed.'));
    return done([{ address: host, family: net.isIPv4(host) ? 4 : 6 }]);
  }
  dns.lookup(host, { all: true, verbatim: true }, (error, records) => {
    if (error) return callback(error);
    if (!records.length || records.some((record) => isBlockedAddress(record.address))) return callback(new BlockedDestinationError('The address points to a private or reserved network.'));
    return done(records);
  });
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * fetch() for untrusted URLs. Every hop is parsed with the policy and connected through guardedLookup (no rebinding window); redirects are
 * followed by hand (each target re-validated) up to maxRedirects, or returned (redirect: 'manual'), or refused (redirect: 'error').
 * Returns a standard Response. Options: method, headers, body, redirect, maxRedirects (5), timeoutMs (20s), maxBytes (25 MB), signal; allowHosts (exact "host:port")
 * and validate (a caller-injected check that replaces the policy for every hop) exist only for tests that stand in for a public server;
 * production callers pass neither.
 */
async function publicFetch(input, options = {}) {
  const { method = 'GET', headers = {}, body, redirect = 'follow', maxRedirects = 5, timeoutMs = 20000, maxBytes = 25 * 1024 * 1024, signal, allowHosts = [], validate = null } = options;
  const allowed = new Set(allowHosts.map((h) => String(h).toLowerCase()));
  let current = String(input instanceof URL ? input.href : input);
  let currentMethod = String(method).toUpperCase();
  let currentBody = body;
  for (let hop = 0; ; hop += 1) {
    const asIs = new URL(current);
    if (validate) await validate(asIs.href);
    const exempt = Boolean(validate) || allowed.has(`${asIs.hostname}:${asIs.port || (asIs.protocol === 'https:' ? 443 : 80)}`);
    const url = exempt ? asIs : parsePublicUrl(current).url;
    const response = await requestOnce(url, { method: currentMethod, headers, body: currentBody, timeoutMs, maxBytes, signal, lookup: exempt ? undefined : guardedLookup });
    if (!REDIRECT.has(response.status) || redirect === 'manual') return response;
    if (redirect === 'error') throw new BlockedDestinationError('The address redirected, which is not allowed here.', 'REDIRECT_REFUSED');
    const location = response.headers.get('location');
    if (!location) return response;
    if (hop >= maxRedirects) throw new BlockedDestinationError('The address redirected too many times.', 'TOO_MANY_REDIRECTS');
    current = new URL(location, url).href;
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) { currentMethod = 'GET'; currentBody = undefined; }
  }
}

function requestOnce(url, { method, headers, body, timeoutMs, maxBytes, signal, lookup }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers: { 'user-agent': 'Mozilla/5.0 (compatible; VeaveBot/1.0)', ...headers }, ...(lookup ? { lookup } : {}), timeout: timeoutMs, signal, agent: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(new BlockedDestinationError(`The response is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(key, v)); else if (value !== undefined) responseHeaders.set(key, String(value));
        }
        const status = res.statusCode || 502;
        const payload = [101, 204, 205, 304].includes(status) || method === 'HEAD' ? null : Buffer.concat(chunks);
        const response = new Response(payload, { status: status < 200 ? 502 : status, statusText: res.statusMessage || '', headers: responseHeaders });
        Object.defineProperty(response, 'url', { value: url.href });
        resolve(response);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new BlockedDestinationError('The address took too long to answer.', 'TIMEOUT')));
    req.on('error', reject);
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

// Tests replace the network with networkPolicy.testFetch = fn (never set in production code).
let testFetch = null;
/** The one fetch every server-side download of an untrusted URL goes through. */
function untrustedFetch(input, options) {
  return testFetch ? testFetch(input, options) : publicFetch(input, options);
}

module.exports = { BlockedDestinationError, isBlockedAddress, embeddedIPv4, parsePublicUrl, resolvePublic, assertPublicUrl, guardedLookup, publicFetch, untrustedFetch };
Object.defineProperty(module.exports, 'testFetch', { get: () => testFetch, set: (fn) => { testFetch = typeof fn === 'function' ? fn : null; }, enumerable: false });
