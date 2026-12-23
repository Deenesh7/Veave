/**
 * Everything that decides what a preview frame may do and what the studio believes of it.
 *
 *  - previewSandbox(): the `sandbox` attribute of a preview frame. A frame that shows a document written by the studio (srcDoc) gets an
 *    opaque origin: it must NEVER be given allow-same-origin, because a srcDoc frame with allow-scripts + allow-same-origin runs as the
 *    studio itself (its code could read the studio's storage and call its API). Only a frame that loads a built preview from ANOTHER
 *    origin keeps allow-same-origin (the browser's own origin rules then keep it away from the studio).
 *  - relayExternalLink(): the studio opens a link to another website on behalf of a frame that has no permission to open windows.
 *  - openFrameChannel(): the private MessageChannel between the studio and one editing frame (see frameShimScript for the frame's end).
 *    Everything the frame says is treated as untrusted input: session, order, size, frequency, type and shape are all checked.
 */

// ---- the sandbox attribute -----------------------------------------------------------------------------------------------------------

/** The address of a built preview when it really is another origin than the studio's (http or https), else null. */
export function foreignPreviewUrl(url) {
  try {
    const parsed = new URL(String(url || ''), window.location.href);
    if (!/^https?:$/.test(parsed.protocol) || parsed.origin === window.location.origin) return null;
    return parsed;
  } catch { return null; }
}

/**
 * @param {string} url   the address of a built preview, or '' for a document written by the studio (srcDoc)
 * @param {{ modals?: boolean }} options
 */
export function previewSandbox(url = '', { modals = true } = {}) {
  const flags = ['allow-scripts', 'allow-forms'];
  if (modals) flags.push('allow-modals');
  // A built preview comes from its own origin: it needs that origin for its own storage and routing, and may open links in new tabs.
  if (foreignPreviewUrl(url)) flags.push('allow-same-origin', 'allow-popups', 'allow-popups-to-escape-sandbox');
  return flags.join(' ');
}

// ---- links to other websites -----------------------------------------------------------------------------------------------------------

let lastOpened = 0;
/** Opens an ordinary web address in a new tab that has no hold on the studio, at most a few times a second. */
export function openExternalAddress(raw) {
  const now = Date.now();
  if (now - lastOpened < 400) return false;
  try {
    const url = new URL(String(raw || ''));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 2048) return false;
    lastOpened = now;
    window.open(url.href, '_blank', 'noopener,noreferrer');
    return true;
  } catch { return false; }
}

/** The handler for `studio-open-external` messages of the given frames (and no one else's). Returns the cleanup. */
export function relayExternalLinks(getFrames) {
  const onMessage = (event) => {
    if (event.data?.type !== 'studio-open-external') return;
    const frames = getFrames().filter(Boolean);
    if (!frames.some((frame) => frame.contentWindow && frame.contentWindow === event.source)) return;
    openExternalAddress(event.data.url);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

// ---- what a frame says is checked before it is believed --------------------------------------------------------------------------------

const MAX_DEPTH = 10;
const MAX_STRING = 200000;
const MAX_ITEMS = 5000;

/** A copy of plain data with the keys that can poison objects removed, and limits on depth, length and number of items. null when over a limit. */
export function cleanData(value, depth = 0) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  if (typeof value === 'string') return value.length > MAX_STRING ? undefined : value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    if (value.length > MAX_ITEMS) return undefined;
    const out = [];
    for (const item of value) { const clean = cleanData(item, depth + 1); if (clean === undefined && item !== undefined) return undefined; out.push(clean); }
    return out;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 3000) return undefined;
    const out = {};
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const clean = cleanData(value[key], depth + 1);
      if (clean === undefined && value[key] !== undefined) return undefined;
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

/** Small checks for the shape of one message type. */
export const T = {
  str: (max = 2000) => (v) => typeof v === 'string' && v.length <= max,
  num: () => (v) => typeof v === 'number' && Number.isFinite(v),
  bool: () => (v) => typeof v === 'boolean' || v === 0 || v === 1,
  obj: () => (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  arr: (max = 500) => (v) => Array.isArray(v) && v.length <= max,
  oneOf: (...values) => (v) => values.includes(v),
  opt: (check) => { const wrapped = (v) => v === undefined || v === null || check(v); if (check.large) wrapped.large = true; return wrapped; },
  // A long text field (the HTML or stylesheets of a whole section) that may go past the usual length limit of cleanData, up to `max`.
  large: (max = 8 * 1024 * 1024) => { const check = (v) => typeof v === 'string' && v.length <= max; check.large = true; return check; }
};

/**
 * schemas: { [type]: { field: check, … } }. A message of an unknown type, or one that misses a field or has a field of the wrong kind, is
 * refused. Fields that the schema does not name are kept (after cleanData) so a new, harmless field never breaks the editor.
 */
export function validateMessage(schemas, message) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return null;
  const rules = Object.prototype.hasOwnProperty.call(schemas, message.type) ? schemas[message.type] : null;
  if (!rules) return null;
  // Fields the schema marks as large are checked by their own rule and kept out of cleanData's usual length limit; every other field is
  // cleaned as before. (A section with many cards and photos is far more than 200,000 characters of HTML: it used to be refused silently.)
  const large = Object.entries(rules).filter(([, check]) => check.large).map(([field]) => field);
  const rest = large.length ? Object.fromEntries(Object.entries(message).filter(([key]) => !large.includes(key))) : message;
  const clean = cleanData(rest);
  if (!clean || typeof clean !== 'object') return null;
  for (const field of large) if (message[field] !== undefined) clean[field] = message[field];
  for (const [field, check] of Object.entries(rules)) if (!check(clean[field])) return null;
  return clean;
}

// ---- messages that arrive at the studio's window ------------------------------------------------------------------------------------------

/** Every iframe of this page (for a listener that is not tied to one frame element). */
export const framesOfThisPage = () => Array.from(document.querySelectorAll('iframe'));

/**
 * A `message` listener for window messages from frames of this page: a message from any other window is ignored, a frame cannot flood
 * the studio (a limit per second), an oversized one is dropped, and with `schemas` only the listed types of the listed shape get through.
 * `handler(event)` receives { data (cleaned), source, origin }. Returns the cleanup.
 */
export function guardWindowMessages(getFrames, handler, { schemas = null, maxBytes = 2 * 1024 * 1024, perSecond = 300, burst = 600, onRefused = null } = {}) {
  // A message of the frame that is dropped (too large, wrong shape) is reported, so the studio can say so instead of doing nothing.
  const refuse = (type, reason) => { try { onRefused?.(type, reason); } catch { /* the report is optional */ } };
  let tokens = burst;
  let at = performance.now();
  const onMessage = (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
    if (!event.source || !getFrames().some((frame) => frame && frame.contentWindow === event.source)) return;
    const now = performance.now();
    tokens = Math.min(burst, tokens + ((now - at) / 1000) * perSecond);
    at = now;
    if (tokens < 1) return;
    tokens -= 1;
    let size = 0;
    try { size = JSON.stringify(data).length; } catch { refuse(data.type, 'unreadable'); return; }
    if (size > maxBytes) { refuse(data.type, 'size'); return; }
    const clean = schemas ? validateMessage(schemas, data) : cleanData(data);
    if (!clean) { refuse(data.type, 'schema'); return; }
    handler({ data: clean, source: event.source, origin: event.origin });
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

// ---- the private channel to one editing frame -------------------------------------------------------------------------------------------

/**
 * Opens a MessageChannel to the frame (call it when the frame has loaded). The frame's end is frameShimScript. Every packet is
 * { s: session, n: number in order, m: message }: a packet of another session, out of order, replayed, too large, too frequent, of a
 * type that is not allowed or of the wrong shape never reaches `onMessage`.
 */
export function openFrameChannel(iframe, { schemas, onMessage, maxBytes = 512 * 1024, perSecond = 400, burst = 800, onViolation = null } = {}) {
  const target = iframe?.contentWindow;
  if (!target || typeof MessageChannel === 'undefined') return null;
  const channel = new MessageChannel();
  const port = channel.port1;
  const session = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}-${Math.random()}`).replace(/[^a-z0-9-]/gi, '');
  const stats = { accepted: 0, dropped: 0, reasons: {} };
  let inSeq = 0;
  let outSeq = 0;
  let closed = false;
  let tokens = burst;
  let at = performance.now();
  let floods = 0;
  const drop = (reason) => {
    stats.dropped += 1; stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
    onViolation?.(reason, stats);
  };
  const close = () => { if (closed) return; closed = true; try { port.onmessage = null; port.close(); } catch { /* already closed */ } };
  port.onmessage = (event) => {
    if (closed) return;
    const packet = event.data;
    if (!packet || typeof packet !== 'object' || packet.s !== session || !Number.isInteger(packet.n)) { drop('session'); return; }
    // The next packet in order, exactly: a replayed or skipped one is a sign that something else is writing to the channel.
    if (packet.n !== inSeq + 1) { drop('sequence'); return; }
    inSeq = packet.n;
    const now = performance.now();
    tokens = Math.min(burst, tokens + ((now - at) / 1000) * perSecond);
    at = now;
    if (tokens < 1) { floods += 1; drop('rate'); if (floods > 2000) close(); return; }
    tokens -= 1;
    let size = 0;
    try { size = JSON.stringify(packet.m).length; } catch { drop('unreadable'); return; }
    if (size > maxBytes) { drop('size'); return; }
    const clean = validateMessage(schemas, packet.m);
    if (!clean) { drop('schema'); return; }
    stats.accepted += 1;
    onMessage(clean);
  };
  target.postMessage({ __veave: 'init', session }, '*', [channel.port2]);
  return {
    session,
    stats,
    send(message) { if (closed) return false; try { port.postMessage({ s: session, n: ++outSeq, m: message }); return true; } catch { return false; } },
    close
  };
}

// ---- the frame's end of the channel -------------------------------------------------------------------------------------------------------

/**
 * Runs FIRST in the frame (it is turned into text with toString(), so it uses nothing from outside). It takes the studio's channel,
 * keeps the page's own scripts from ever seeing a raw window message, and gives the editing scripts two functions (made unreachable by
 * name from the page's own code, see below): __veaveSend(message) towards the studio and __veaveSelf(message) inside the frame.
 * Messages that arrive through the channel are handed to the editing scripts as ordinary `message` events.
 */
export function frameShimScript() {
  var parentWin = window.parent;
  var port = null;
  var session = '';
  var inSeq = 0;
  var outSeq = 0;
  var queue = [];
  function deliver(data) { try { window.dispatchEvent(new MessageEvent('message', { data: data })); } catch (e) { /* ignore */ } }
  function flush() {
    while (queue.length && port) {
      var next = queue.shift();
      try { port.postMessage({ s: session, n: ++outSeq, m: next }); } catch (e) { /* not sendable: dropped */ }
    }
  }
  window.addEventListener('message', function (e) {
    if (!e.isTrusted) return; // the deliveries below
    var d = e.data;
    if (!port && e.source === parentWin && d && d.__veave === 'init' && typeof d.session === 'string' && d.session.length >= 16 && e.ports && e.ports.length === 1) {
      port = e.ports[0];
      session = d.session;
      port.onmessage = function (m) {
        var p = m.data;
        if (!p || p.s !== session || p.n !== inSeq + 1) return;
        inSeq = p.n;
        if (p.m && typeof p.m.type === 'string') deliver(p.m);
      };
      flush();
    }
    // Nothing that is sent to this window with postMessage reaches the editing scripts: only the channel does.
    e.stopImmediatePropagation();
  }, true);
  function define(name, value) { try { Object.defineProperty(window, name, { value: value, writable: false, configurable: false, enumerable: false }); } catch (e) { /* ignore */ } }
  define('__veaveSend', function (message) { if (queue.length < 500) queue.push(message); flush(); });
  define('__veaveSelf', function (message) { setTimeout(function () { deliver(message); }, 0); });
}

/** The editing scripts talk to the studio and to themselves through the shim instead of window.parent / window. */
export function throughShim(scriptText) {
  return String(scriptText)
    .replace(/window\.parent\.postMessage\(/g, 'window.__veaveSend(')
    .replace(/window\.postMessage\(/g, 'window.__veaveSelf(');
}
