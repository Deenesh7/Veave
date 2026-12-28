const http = require('node:http');
const net = require('node:net');
const { parsePublicUrl, guardedLookup, BlockedDestinationError } = require('./networkPolicy');

/**
 * Headless Chromium and the network policy (WP2 / F-SEC5).
 *
 * A route handler sees only the first request of a redirect chain and never sees WebSockets, and the browser resolves DNS itself, so
 * checks in route handlers can be walked around (redirect to an internal address, DNS rebinding, `new WebSocket('ws://10.0.0.5')`).
 * newGuardedContext() therefore sends every connection of a context that loads untrusted web content through a small proxy on
 * 127.0.0.1 that applies networkPolicy at connect time: each redirect hop, sub-resource, fetch/XHR, WebSocket and service-worker request
 * is a new connection, resolved by guardedLookup, so the address checked is the address used. Loopback is not bypassed (`<-loopback>`).
 * WebRTC UDP is turned off at launch (launchChromium), since it does not use the proxy.
 *
 * blockWebSockets() is for contexts that render Veave's own preview content and already refuse every other request in their route.
 */

/**
 * One proxy per context. `allowHosts` (exact "host:port") and `validate` (a caller-injected check that replaces the policy) exist only for
 * tests that stand in for a public server; production callers pass neither.
 */
function startGuardProxy({ allowHosts = [], validate = null } = {}) {
  const allowed = new Set(allowHosts.map((h) => String(h).toLowerCase()));
  const lookupFor = (host, port) => (validate || allowed.has(`${host}:${port}`) ? undefined : guardedLookup);
  const check = async (host, port) => {
    const url = `${port === 443 ? 'https' : 'http'}://${net.isIPv6(host) ? `[${host}]` : host}:${port}/`;
    if (validate) { await validate(url); return; }
    if (allowed.has(`${host}:${port}`)) return;
    parsePublicUrl(url);
  };
  const blocked = (error) => error instanceof BlockedDestinationError || error?.code === 'BLOCKED_ADDRESS';
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    let target;
    try {
      target = new URL(req.url);
      if (target.protocol !== 'http:') throw new BlockedDestinationError('Only http requests are proxied.', 'INVALID_URL');
      await check(target.hostname.replace(/^\[|\]$/g, ''), Number(target.port || 80));
    } catch { res.writeHead(403, { 'content-type': 'text/plain' }).end('Blocked by the network policy.'); return; }
    const headers = { ...req.headers };
    delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const upstream = http.request({ host: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || 80, method: req.method, path: `${target.pathname}${target.search}`, headers, lookup: lookupFor(target.hostname.replace(/^\[|\]$/g, ''), Number(target.port || 80)), agent: false }, (upstreamRes) => {
      // A redirect is passed back to the browser, whose next request comes through here again and is checked again.
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.rawHeaders);
      upstreamRes.pipe(res);
    });
    upstream.on('error', (error) => { if (!res.headersSent) res.writeHead(blocked(error) ? 403 : 502).end(); else res.destroy(); });
    req.pipe(upstream);
  });

  // https:// and wss:// (and ws:// when Chromium tunnels it): CONNECT host:port, checked, then connected through guardedLookup.
  server.on('connect', async (req, clientSocket, head) => {
    sockets.add(clientSocket); clientSocket.on('close', () => sockets.delete(clientSocket)); clientSocket.on('error', () => {});
    const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url || '');
    const refuse = () => { clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); };
    if (!match) return refuse();
    const [, host, port] = match;
    try { await check(host.toLowerCase(), Number(port)); } catch { return refuse(); }
    const upstream = net.connect({ host, port: Number(port), lookup: lookupFor(host.toLowerCase(), Number(port)) });
    sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream));
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket); clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { if (!clientSocket.destroyed) refuse(); });
    clientSocket.on('error', () => upstream.destroy());
  });

  // ws:// sent to the proxy as an absolute-URI upgrade.
  server.on('upgrade', async (req, clientSocket, head) => {
    sockets.add(clientSocket); clientSocket.on('close', () => sockets.delete(clientSocket)); clientSocket.on('error', () => {});
    let target;
    try { target = new URL(req.url); await check(target.hostname.replace(/^\[|\]$/g, ''), Number(target.port || 80)); } catch { clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const upstream = net.connect({ host, port: Number(target.port || 80), lookup: lookupFor(host, Number(target.port || 80)) });
    sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream));
    upstream.once('connect', () => {
      const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^proxy-/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket); clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); })
      });
    });
  });
}

/**
 * browser.newContext() for untrusted web content: every connection goes through a guard proxy, service workers are blocked, downloads
 * are refused. Closing the context stops its proxy.
 */
async function newGuardedContext(browser, contextOptions = {}, { allowHosts, validate } = {}) {
  const proxy = await startGuardProxy({ allowHosts, validate });
  let context;
  try {
    context = await browser.newContext({ ...contextOptions, serviceWorkers: 'block', acceptDownloads: false, proxy: { server: proxy.server, bypass: '<-loopback>' } });
  } catch (error) { await proxy.close(); throw error; }
  context.once?.('close', () => { proxy.close().catch(() => {}); });
  const close = typeof context.close === 'function' ? context.close.bind(context) : async () => {};
  context.close = async (...args) => { try { return await close(...args); } finally { await proxy.close().catch(() => {}); } };
  return context;
}

/** Refuses every WebSocket a context's pages open (context.route never sees them). */
async function blockWebSockets(context) {
  if (typeof context.routeWebSocket === 'function') await context.routeWebSocket(/.*/, (ws) => ws.close({ code: 1008, reason: 'blocked' }));
}

module.exports = { newGuardedContext, startGuardProxy, blockWebSockets };
