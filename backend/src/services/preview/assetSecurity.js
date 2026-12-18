/**
 * What a preview asset is allowed to be when it is served: a safe path, the type its bytes really have, and (for SVG) a copy with
 * everything active taken out. Nothing here changes what is stored.
 */
const { XMLParser, XMLBuilder } = require('fast-xml-parser');

// ---- the path ---------------------------------------------------------------------------------------------------------------------------

/** The path under public/ a URL names, or null when it is anything but a plain relative path. */
function safeAssetPath(raw) {
  const value = String(raw || '').replace(/^\/+/, '');
  if (!value || value.length > 512) return null;
  if (/[\\\0-\x1f\x7f]/.test(value)) return null;
  const parts = value.split('/');
  // No empty part, no part made only of dots and spaces ('.', '..', '. .'), and none that is absurdly long.
  if (parts.some((part) => !part || /^[. ]+$/.test(part) || part.length > 200)) return null;
  // A path that still holds an encoded dot or slash after the server decoded it once was encoded twice: not a path a person would write.
  if (/%(?:2e|2f|5c|00)/i.test(value)) return null;
  return parts.join('/');
}

// ---- the type ---------------------------------------------------------------------------------------------------------------------------

const MAGIC = {
  png: (b) => b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG',
  jpg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => /^GIF8[79]a/.test(b.toString('latin1', 0, 6)),
  webp: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  avif: (b) => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^(avif|avis|mif1)$/.test(b.toString('latin1', 8, 12)),
  ico: (b) => b.length > 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
  bmp: (b) => b.toString('latin1', 0, 2) === 'BM',
  pdf: (b) => b.toString('latin1', 0, 5) === '%PDF-',
  woff: (b) => b.toString('latin1', 0, 4) === 'wOFF',
  woff2: (b) => b.toString('latin1', 0, 4) === 'wOF2',
  mp4: (b) => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp',
  webm: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3
};
MAGIC.jpeg = MAGIC.jpg;

/**
 * The content type to serve a file under: the type of its extension when its bytes really are that kind of file, else a plain
 * "download" type that no browser will run or render. (A script or a web page called photo.png is not shown as a picture.)
 */
function verifiedContentType(buffer, extension, declared) {
  const check = MAGIC[String(extension || '').toLowerCase()];
  if (check && !check(buffer)) return 'application/octet-stream';
  return declared;
}

// ---- SVG --------------------------------------------------------------------------------------------------------------------------------

const SVG_ELEMENTS = new Set(['svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textPath', 'title', 'desc', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'stop', 'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feFlood', 'feGaussianBlur', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'feDropShadow', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feTurbulence', 'feDisplacementMap', 'feImage', 'image', 'marker', 'style', 'switch', 'metadata']);
const SAFE_URL = /^(#[\w.:-]+|data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+)$/i;
const FORBIDDEN_STYLE = /(?:expression\s*\(|javascript:|@import|behaviou?r\s*:|-moz-binding|url\(\s*['"]?\s*(?!#|data:image\/(?:png|jpe?g|gif|webp|avif);base64,))/i;

function cleanAttributes(attributes) {
  const out = {};
  for (const [name, value] of Object.entries(attributes || {})) {
    const bare = name.replace(/^@_/, '');
    const lower = bare.toLowerCase();
    if (lower.startsWith('on')) continue;                              // onload, onclick, onerror …
    const text = String(value);
    if (/^(?:xlink:)?href$/.test(lower)) { if (SAFE_URL.test(text.trim())) out[name] = text; continue; } // only this file's own parts and inline pictures
    if (lower === 'style' && FORBIDDEN_STYLE.test(text)) continue;
    if (/javascript:|vbscript:|data:text\/html/i.test(text)) continue;
    if (lower.startsWith('xmlns') && !/^(?:http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)|)$/.test(text)) continue;
    out[name] = value;
  }
  return out;
}

function cleanNode(node) {
  const out = [];
  for (const item of node) {
    const tag = Object.keys(item).find((key) => key !== ':@' && key !== '#text');
    if (tag === undefined) { if (typeof item['#text'] !== 'undefined') out.push({ '#text': item['#text'] }); continue; }
    const name = tag.replace(/^svg:/, '');
    // A link around a shape stays a shape (its address is dropped); other unknown elements go with everything inside them.
    if (name === 'a' && Array.isArray(item[tag])) { out.push(...cleanNode(item[tag])); continue; }
    if (!SVG_ELEMENTS.has(name)) continue;                              // script, foreignObject, iframe, a, animate, set …
    let children = Array.isArray(item[tag]) ? cleanNode(item[tag]) : item[tag];
    if (name === 'style') children = (children || []).map((child) => (child['#text'] !== undefined && FORBIDDEN_STYLE.test(String(child['#text'])) ? { '#text': '' } : child));
    const next = { [tag]: children };
    if (item[':@']) next[':@'] = cleanAttributes(item[':@']);
    out.push(next);
  }
  return out;
}

/**
 * A copy of an SVG that cannot run anything: no script, no event attributes, no foreignObject / iframe / animation / link elements, no
 * addresses except the file's own parts (#id) and small inline pictures, no external styles, no DOCTYPE or entity tricks. Returns null
 * when the file is not a readable SVG (it is then not served as a picture).
 */
function sanitizeSvg(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
  if (!text || text.length > 4 * 1024 * 1024) return null;
  if (/<!ENTITY|<!DOCTYPE[^>]*\[/i.test(text)) return null;           // entity expansion tricks
  try {
    const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', allowBooleanAttributes: true, processEntities: false, trimValues: false, parseTagValue: false, parseAttributeValue: false, stopNodes: [] });
    const tree = parser.parse(text);
    const rooted = tree.filter((item) => Object.keys(item).some((key) => key !== ':@' && key !== '?xml' && key !== '#text'));
    const root = rooted.find((item) => Object.keys(item).some((key) => key.replace(/^svg:/, '') === 'svg'));
    if (!root || rooted.length !== 1) return null;
    const cleaned = cleanNode([root]);
    if (!cleaned.length) return null;
    const builder = new XMLBuilder({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', suppressBooleanAttributes: false, processEntities: false, format: false });
    return Buffer.from(builder.build(cleaned), 'utf8');
  } catch { return null; }
}

// ---- headers ----------------------------------------------------------------------------------------------------------------------------

const INLINE_TYPES = /^(?:image\/(?:png|jpeg|gif|webp|avif|x-icon|bmp|svg\+xml)|video\/(?:mp4|webm)|audio\/mpeg|font\/(?:woff2?|ttf|otf)|application\/pdf|text\/css|text\/plain|application\/json)\b/i;

/**
 * The response headers of a file the studio serves from its own origin. Whatever the file is, opened on its own it cannot run anything on
 * the studio's origin (CSP sandbox with no script rights), is never sniffed into another type, and types that are not plain media or
 * data are offered as a download instead of being shown.
 *   crossOrigin: pictures of a preview are loaded by frames with an opaque origin, so they must be loadable from anywhere (a capability
 *   URL); files of the owner's library are for the studio itself.
 */
function assetHeaders(contentType, { crossOrigin = false } = {}) {
  const inline = INLINE_TYPES.test(String(contentType || ''));
  return {
    'Content-Type': inline ? contentType : 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': crossOrigin ? 'cross-origin' : 'same-site',
    'Content-Disposition': inline ? 'inline' : 'attachment',
    ...(crossOrigin ? { 'Access-Control-Allow-Origin': '*' } : {})
  };
}

module.exports = { safeAssetPath, verifiedContentType, sanitizeSvg, assetHeaders };
