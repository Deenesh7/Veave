/**
 * Fetching web addresses safely (the addresses come from users and from pages they point at):
 *  - only http and https, no credentials in the address;
 *  - the name is resolved here and EVERY answer must be a public address (loopback, private, link-local, cloud-metadata, carrier-grade NAT,
 *    multicast and IPv4-in-IPv6 forms of those are refused), checked again at connect time so a name cannot change its answer in between;
 *  - redirects are followed by hand (limited), and each hop is checked in full;
 *  - the size and the time are capped, and the body is cut off while it is read.
 */
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const capture = require('../../../clone/websiteCaptureService');

const USER_AGENT = 'Mozilla/5.0 (compatible; VeaveDocumentBot/1.0; +https://veave.ai/bot)';
const MAX_BYTES = Number.parseInt(process.env.DOCUMENT_URL_MAX_BYTES, 10) || 60 * 1024 * 1024;
const TIMEOUT_MS = Number.parseInt(process.env.DOCUMENT_URL_TIMEOUT_MS, 10) || 30000;

class FetchError extends Error {
  constructor(message, code = 'FETCH_FAILED', status = null) { super(message); this.code = code; this.status = status; }
}

/** The public-address test: the existing check plus the IPv6 forms that carry an IPv4 address. */
function isBlockedAddress(address) {
  if (!net.isIP(address)) return true;
  if (capture.isPrivateAddress(address)) return true;
  if (address.includes(':')) {
    const value = address.toLowerCase().split('%')[0];
    const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(value);
    if (dotted) return capture.isPrivateAddress(dotted[1]);
    const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
    if (hex) { const hi = parseInt(hex[1], 16); const lo = parseInt(hex[2], 16); return capture.isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
    if (value.startsWith('2002:')) return true; // 6to4 can embed any IPv4 address
  }
  return false;
}

function guardedLookup(hostname, options, callback) {
  const wantAll = options && options.all;
  dns.lookup(hostname, { all: true, verbatim: true }, (error, records) => {
    if (error) return callback(error);
    if (!records.length || records.some((record) => isBlockedAddress(record.address))) return callback(new FetchError('The address points to a private or reserved network.', 'BLOCKED_ADDRESS'));
    return wantAll ? callback(null, records) : callback(null, records[0].address, records[0].family);
  });
}

/** Throws a FetchError unless the address may be fetched (the check done before any request, and for browser requests). */
async function assertPublicUrl(value, { allowHosts = [] } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new FetchError('That is not a valid web address.', 'INVALID_URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new FetchError('Only http and https addresses can be used.', 'INVALID_URL');
  if (url.username || url.password) throw new FetchError('Addresses with a user name or password are not allowed.', 'INVALID_URL');
  // Tests serve pages from this machine: only the exact host:port they name is let through, every other address (and every redirect) is checked.
  if (allowHosts.includes(url.host)) return url;
  if (!url.hostname || url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.internal') || url.hostname.endsWith('.local')) throw new FetchError('Local and private addresses are not allowed.', 'BLOCKED_ADDRESS');
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal)) { if (isBlockedAddress(literal)) throw new FetchError('Local and private addresses are not allowed.', 'BLOCKED_ADDRESS'); return url; }
  try { await capture.validatePublicUrl(url.href); } catch (error) { throw new FetchError(error.message.replace(/^Website URL/, 'The address'), /resolve/.test(error.message) ? 'UNRESOLVED' : 'BLOCKED_ADDRESS'); }
  return url;
}

/** One request, no redirects. Resolves { status, headers, buffer, url }. */
function requestOnce(url, { maxBytes, timeoutMs, signal, headers, allowHosts = [], method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
    const request = client.request(url, { method, headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity', ...headers }, ...(allowHosts.includes(url.host) ? {} : { lookup: guardedLookup }) }, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) { response.resume(); return done(resolve, { status, headers: response.headers, buffer: null, url }); }
      const declared = Number(response.headers['content-length']);
      if (declared > maxBytes) { response.destroy(); return done(reject, new FetchError(`The file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE')); }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { response.destroy(); return done(reject, new FetchError(`The file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE')); }
        chunks.push(chunk);
        return undefined;
      });
      response.on('end', () => done(resolve, { status, headers: response.headers, buffer: Buffer.concat(chunks), url }));
      response.on('error', (error) => done(reject, new FetchError(error.message)));
    });
    const timer = setTimeout(() => { request.destroy(); done(reject, new FetchError('The site took too long to answer.', 'TIMEOUT')); }, timeoutMs);
    request.on('error', (error) => done(reject, error instanceof FetchError ? error : new FetchError(error.code === 'ENOTFOUND' ? 'The address could not be found.' : (error.message || 'The site could not be reached.'), error.code === 'ENOTFOUND' ? 'UNRESOLVED' : 'FETCH_FAILED')));
    signal?.addEventListener('abort', () => { request.destroy(); done(reject, Object.assign(new Error('Cancelled'), { code: 'CANCELLED' })); }, { once: true });
    request.end();
  });
}

/**
 * Downloads an address with every safety check at every redirect. Resolves { url, status, contentType, headers, buffer, redirects }.
 * `allowHosts` (exact host:port values) exists only for tests that serve from this machine.
 */
async function fetchPublic(value, { maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, maxRedirects = 5, signal, headers = {}, allowHosts = [] } = {}) {
  let url = await assertPublicUrl(value, { allowHosts });
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const result = await requestOnce(url, { maxBytes, timeoutMs, signal, headers, allowHosts });
    if (result.buffer === null) {
      const location = result.headers.location;
      if (!location) throw new FetchError('The site redirected without saying where.', 'FETCH_FAILED', result.status);
      url = await assertPublicUrl(new URL(location, url).href, { allowHosts });
      continue;
    }
    if (result.status >= 400) throw new FetchError(result.status === 404 ? 'That page was not found (404).' : result.status === 403 || result.status === 401 ? `The site did not allow access (HTTP ${result.status}).` : `The site answered with an error (HTTP ${result.status}).`, 'HTTP_ERROR', result.status);
    return { url: url.href, status: result.status, headers: result.headers, contentType: String(result.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), buffer: result.buffer, redirects: hop };
  }
  throw new FetchError('The address redirected too many times.', 'TOO_MANY_REDIRECTS');
}

module.exports = { fetchPublic, assertPublicUrl, isBlockedAddress, FetchError, USER_AGENT };
