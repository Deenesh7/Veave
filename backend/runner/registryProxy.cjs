'use strict';
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns');

// The install container is on an internal Docker network with no internet route.
// Its only egress is this CONNECT proxy, which permits the public npm registry and nothing else:
//  - the destination must be exactly registry.npmjs.org:443;
//  - the name is resolved HERE and every address it has must be a public one (a name that points, or is made to point, at a private,
//    loopback, link-local or metadata address is refused: no SSRF, and no DNS rebinding, because the connection is made to the address
//    that was checked, not to the name again);
//  - a limit on open tunnels, on how long one may be idle and on how much one may carry.
const ALLOWED_TARGET = /^registry\.npmjs\.org:443$/i;
const HOST = 'registry.npmjs.org';

function ipv4Parts(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.map(Number);
}

/** True only for an address on the public internet. */
function isPublicAddress(ip) {
  const value = String(ip || '').trim().toLowerCase();
  const v4 = ipv4Parts(value);
  if (v4) {
    const [a, b, c] = v4;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;       // carrier-grade NAT
    if (a === 169 && b === 254) return false;                 // link-local, cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;   // benchmarking
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (!net.isIPv6(value)) return false;
  const mapped = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return isPublicAddress(mapped[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hex) { const hi = parseInt(hex[1], 16); const lo = parseInt(hex[2], 16); return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
  if (value === '::' || value === '::1') return false;
  const first = parseInt(value.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return false;             // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false;             // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false;             // multicast
  if (first === 0x2001 && /^2001:(?:0?db8|0?0?0?0?)(?::|$)/.test(value)) return false; // documentation, Teredo
  if (first === 0x2002 || first === 0x0064) return false;   // 6to4, NAT64: they can carry any IPv4 address
  return true;
}

/** The address to connect to for `host`, or throws. Every address of the name has to be public. */
async function resolvePublic(host, lookup = dns.promises.lookup) {
  const answers = await lookup(host, { all: true, verbatim: true });
  const list = (Array.isArray(answers) ? answers : [answers]).map((item) => item.address).filter(Boolean);
  if (!list.length) throw new Error('no address');
  if (!list.every(isPublicAddress)) throw new Error('not a public address');
  return list[0];
}

function createProxy({ lookup = dns.promises.lookup, connect = net.connect, maxTunnels = 16, idleMs = 60000, maxBytes = 768 * 1024 * 1024 } = {}) {
  let open = 0;
  const server = http.createServer((req, res) => { res.writeHead(403); res.end('Registry HTTPS only'); });
  server.on('connect', async (req, socket, head) => {
    const refuse = () => { try { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch { /* gone */ } };
    if (!ALLOWED_TARGET.test(String(req.url || ''))) return refuse();
    if (open >= maxTunnels) { try { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); } catch { /* gone */ } return; }
    open += 1;
    let counted = true;
    const done = () => { if (counted) { counted = false; open -= 1; } };
    let address;
    try { address = await resolvePublic(HOST, lookup); } catch { done(); return refuse(); }
    const upstream = connect({ host: address, port: 443 });
    let carried = 0;
    const limit = (chunk) => { carried += chunk.length; if (carried > maxBytes) { upstream.destroy(); socket.destroy(); } };
    upstream.setTimeout(idleMs, () => upstream.destroy());
    socket.setTimeout(idleMs, () => socket.destroy());
    upstream.on('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) { limit(head); upstream.write(head); }
      upstream.on('data', limit); socket.on('data', limit);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => { socket.destroy(); done(); });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => { upstream.destroy(); done(); });
    upstream.on('close', done);
  });
  return server;
}

module.exports = { isPublicAddress, resolvePublic, createProxy, ALLOWED_TARGET };

if (require.main === module) createProxy().listen(8080, '0.0.0.0');
