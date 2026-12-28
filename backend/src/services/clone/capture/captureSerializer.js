'use strict';

// Splits a website capture (the object websiteCaptureService.captureWebsite returns) into independent parts and joins them back
// together (deterministic cloning, WP1.1). Storage is not done here: these are pure functions over plain values and Buffers.
//
// Contract
//   serializeCapture(capture, identity) -> { manifest, manifestSha256, parts: [{ key, role, contentType, bytes, sha256, body }], totalBytes }
//   deserializeCapture({ manifest, parts, expectedManifestSha256? }) -> capture
//
// * The capture is first normalized as JSON (exactly what JSON.stringify keeps: properties whose value is undefined are dropped).
//   deserializeCapture(serializeCapture(c)) deep-equals JSON.parse(JSON.stringify(c)), key order included. The input is never mutated.
// * Large content becomes blob parts ("blobs/<sha256>"): page HTML, stylesheet text, screenshots, section pictures and asset bytes.
//   Each blob is stored once per capture: an asset whose bodyBase64 and content hold the same bytes references one blob.
//   (No sharing between captures in this work package.)
// * Everything else is in JSON document parts: "capture.json" (site-level data), "assets.json", "stylesheets.json",
//   "screenshots.json" and one "pages/<index>.json" per page. A document holds the value with null where a blob was taken out, and
//   the list of those places (refs). New capture data (capture.deterministic, page.deterministic) travels inside the documents as is.
// * Part hashes are over the exact bytes. The manifest's content hash leaves out volatile values (see captureManifest.VOLATILE_PATHS).
// * Missing, resized or altered parts, unknown blob references and a content hash that does not match are errors (CaptureFormatError
//   with code CAPTURE_PART_MISSING, CAPTURE_PART_CORRUPT, CAPTURE_MANIFEST_INVALID, CAPTURE_MANIFEST_CORRUPT or CAPTURE_CONTENT_HASH_MISMATCH).

const manifestLib = require('./captureManifest');

const { CaptureFormatError, sha256 } = manifestLib;
const DOCUMENT_FORMAT = 'veave.capture-document';
const JSON_TYPE = 'application/json';
const TEXT_TYPE = 'text/plain; charset=utf-8';
// The site-level fields that are stored as their own documents (when they are present and hold an object or a list).
const SPLIT_FIELDS = Object.freeze(['screenshots', 'stylesheets', 'assets', 'pages']);

// Where large content sits in each document. `path` uses "*" for every item of a list. `encoding` is the preferred way to store the
// string: data-url and base64 are stored as their bytes when the text can be rebuilt exactly; anything else is stored as UTF-8 text.
// `onlyDataUrls` takes a value out only when it is a base64 data URL (ordinary URLs in the same field stay in the document).
const BLOB_RULES = Object.freeze({
  screenshots: [
    { path: ['desktop'], encoding: 'data-url' },
    { path: ['mobile'], encoding: 'data-url' },
    { path: ['vision'], encoding: 'data-url' },
    { path: ['routes', '*', 'dataUrl'], encoding: 'data-url' }
  ],
  stylesheets: [
    { path: ['*', 'text'], encoding: 'utf8', contentType: () => 'text/css; charset=utf-8' }
  ],
  assets: [
    { path: ['*', 'bodyBase64'], encoding: 'base64', contentType: (asset) => asset?.mimeType },
    { path: ['*', 'content'], encoding: (asset) => (asset?.encoding === 'utf8' ? 'utf8' : 'base64'), contentType: (asset) => asset?.mimeType },
    { path: ['*', 'dataUrl'], encoding: 'data-url' },
    // An inline image's identity is its data URL: the same bytes again, stored as a reference to the same blob.
    { path: ['*', 'url'], encoding: 'data-url', onlyDataUrls: true },
    { path: ['*', 'sourceUrls', '*'], encoding: 'data-url', onlyDataUrls: true }
  ],
  // The site document: extra asset bytes from detail capture (WP1.4) are blobs, not base64 inside JSON.
  capture: [
    { path: ['deterministic', 'extraAssets', 'assets', '*', 'content'], encoding: 'base64', contentType: (asset) => asset?.mimeType }
  ],
  page: [
    { path: ['extraction', 'html'], encoding: 'utf8', contentType: () => 'text/html; charset=utf-8' },
    { path: ['sectionShots', '*', 'thumb'], encoding: 'base64', contentType: () => 'image/jpeg' },
    // Inline SVG and other inline images are recorded as data URLs in the page's image references.
    { path: ['images', '*', 'src'], encoding: 'data-url', onlyDataUrls: true }
  ]
});

const DATA_URL = /^(data:([^,;]*)(?:;[^,;=]+=[^,;]*)*;base64,)([A-Za-z0-9+/]*={0,2})$/;
const isCanonicalBase64 = (text) => Buffer.from(text, 'base64').toString('base64') === text;

/** How a string is stored: { encoding, bytes, prefix?, contentType? }. Exact: decodeField(encodeField(x)) === x for every string. */
function encodeField(text, preferred) {
  if (preferred === 'data-url') {
    const match = text.match(DATA_URL);
    if (match && isCanonicalBase64(match[3])) return { encoding: 'data-url', prefix: match[1], bytes: Buffer.from(match[3], 'base64'), contentType: match[2] || 'application/octet-stream' };
  }
  if (preferred === 'base64' && isCanonicalBase64(text)) return { encoding: 'base64', bytes: Buffer.from(text, 'base64') };
  return { encoding: 'utf8', bytes: Buffer.from(text, 'utf8'), contentType: TEXT_TYPE };
}

function decodeField(ref, bytes) {
  if (ref.encoding === 'base64') return bytes.toString('base64');
  if (ref.encoding === 'data-url') return `${ref.prefix}${bytes.toString('base64')}`;
  if (ref.encoding === 'utf8') return bytes.toString('utf8');
  throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `A capture document refers to a blob with the unknown encoding "${ref.encoding}".`);
}

/** The concrete paths a rule pattern matches in a value: [{ path, parent, value }]. "*" walks list items. */
function expand(value, pattern, prefix = []) {
  if (!pattern.length) return [];
  const [head, ...rest] = pattern;
  if (!value || typeof value !== 'object') return [];
  const keys = head === '*' ? (Array.isArray(value) ? value.map((_, index) => index) : []) : [head];
  const out = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (rest.length) out.push(...expand(value[key], rest, [...prefix, key]));
    else out.push({ path: [...prefix, key], parent: value, value: value[key] });
  }
  return out;
}

function compareKeys(a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; }

function inputError(message) { return new CaptureFormatError('CAPTURE_INPUT_INVALID', message); }

/**
 * Splits a capture into parts. `identity` is { captureId, jobId, createdAt (ISO), revision = 0, selection = [] }.
 * Deterministic: the same capture and identity always give byte-identical parts and the same manifest.
 */
function serializeCapture(capture, identity = {}) {
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) throw inputError('The capture must be an object.');
  if (!Array.isArray(capture.pages)) throw inputError('The capture has no pages list.');
  let source;
  try { source = JSON.parse(JSON.stringify(capture)); } catch (error) { throw inputError(`The capture cannot be represented as JSON: ${error.message}`); }

  const blobs = new Map();
  const addBlob = (bytes, contentType) => {
    const hash = sha256(bytes);
    const key = `blobs/${hash}`;
    if (!blobs.has(key)) blobs.set(key, { key, role: 'blob', contentType: contentType || 'application/octet-stream', bytes: bytes.length, sha256: hash, body: bytes });
    return key;
  };
  const documents = [];
  const buildDocument = (key, kind, value, rules) => {
    const refs = [];
    for (const rule of rules) {
      for (const match of expand(value, rule.path)) {
        if (typeof match.value !== 'string' || match.value === '') continue;
        if (rule.onlyDataUrls && !DATA_URL.test(match.value)) continue;
        const preferred = typeof rule.encoding === 'function' ? rule.encoding(match.parent) : rule.encoding;
        const encoded = encodeField(match.value, preferred);
        const contentType = (rule.contentType && rule.contentType(match.parent)) || encoded.contentType;
        const blobKey = addBlob(encoded.bytes, contentType);
        refs.push({ path: match.path, key: blobKey, encoding: encoded.encoding, ...(encoded.prefix ? { prefix: encoded.prefix } : {}) });
        match.parent[match.path[match.path.length - 1]] = null;
      }
    }
    const doc = { format: DOCUMENT_FORMAT, kind, value, refs };
    documents.push({ key, kind, doc });
    return doc;
  };

  const split = SPLIT_FIELDS.filter((name) => source[name] && typeof source[name] === 'object');
  const siteValue = { ...source };
  for (const name of split) siteValue[name] = null;

  const documentKeys = { capture: 'capture.json' };
  const pageEntries = [];
  if (split.includes('pages')) {
    source.pages.forEach((page, index) => {
      if (!page || typeof page !== 'object') throw inputError(`Page ${index} is not an object.`);
      if (typeof page.path !== 'string' || !page.path.startsWith('/')) throw inputError(`Page ${index} has no path starting with /.`);
      const key = `pages/${String(index).padStart(5, '0')}.json`;
      buildDocument(key, 'page', page, BLOB_RULES.page);
      pageEntries.push({ index, path: page.path, url: typeof page.url === 'string' ? page.url : null, captureStatus: String(page.captureStatus || 'unknown'), part: key });
    });
  }
  for (const name of split.filter((item) => item !== 'pages')) {
    documentKeys[name] = `${name}.json`;
    buildDocument(documentKeys[name], 'other', source[name], BLOB_RULES[name] || []);
  }
  const siteDoc = buildDocument('capture.json', 'capture', siteValue, BLOB_RULES.capture);
  siteDoc.split = split;

  const parts = [
    ...documents.map(({ key, doc }) => {
      const body = Buffer.from(JSON.stringify(doc), 'utf8');
      return { key, role: 'document', contentType: JSON_TYPE, bytes: body.length, sha256: sha256(body), body };
    }),
    ...blobs.values()
  ].sort(compareKeys);

  const contentHash = manifestLib.computeContentHash({
    documents: documents.map(({ key, kind, doc }) => ({ key, kind, value: doc.value, refs: doc.refs })),
    blobs: [...blobs.values()]
  });
  const manifest = manifestLib.createManifest({
    captureId: identity.captureId,
    jobId: identity.jobId,
    revision: identity.revision ?? 0,
    selection: identity.selection ?? [],
    createdAt: identity.createdAt,
    sourceUrl: source.sourceUrl,
    canonicalUrl: source.canonicalUrl ?? null,
    capturedAt: source.capturedAt ?? null,
    pages: pageEntries,
    documents: documentKeys,
    parts,
    contentHash
  });
  return { manifest, manifestSha256: manifestLib.computeManifestSha256(manifest), parts, totalBytes: manifest.totals.bytes };
}

function partGetter(parts) {
  if (parts instanceof Map) return (key) => parts.get(key);
  if (Array.isArray(parts)) {
    const byKey = new Map(parts.map((part) => [part?.key, part?.body]));
    return (key) => byKey.get(key);
  }
  if (parts && typeof parts === 'object') return (key) => (Object.prototype.hasOwnProperty.call(parts, key) ? parts[key] : undefined);
  throw inputError('The capture parts must be a Map, a list of { key, body } or an object keyed by part name.');
}

/**
 * Joins parts back into the capture object. Every part the manifest lists must be present with its exact size and SHA-256;
 * `expectedManifestSha256` (the hash kept with the capture's record) is checked when given.
 */
function deserializeCapture({ manifest, parts, expectedManifestSha256 = null } = {}) {
  manifestLib.assertValidManifest(manifest);
  if (expectedManifestSha256 && manifestLib.computeManifestSha256(manifest) !== expectedManifestSha256) {
    throw new CaptureFormatError('CAPTURE_MANIFEST_CORRUPT', 'The capture manifest does not match its recorded SHA-256.');
  }
  const get = partGetter(parts);
  const listed = new Map(manifest.parts.map((part) => [part.key, part]));
  const verified = new Map();
  for (const part of manifest.parts) {
    const raw = get(part.key);
    if (raw === undefined || raw === null) throw new CaptureFormatError('CAPTURE_PART_MISSING', `The capture part "${part.key}" is missing.`, { key: part.key });
    if (!(raw instanceof Uint8Array)) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" is not binary data.`, { key: part.key });
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (body.length !== part.bytes) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" has ${body.length} bytes; the manifest lists ${part.bytes}.`, { key: part.key });
    if (sha256(body) !== part.sha256) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" does not match its SHA-256.`, { key: part.key });
    verified.set(part.key, body);
  }

  const loaded = [];
  const readDocument = (key, kind) => {
    const entry = listed.get(key);
    if (!entry || entry.role !== 'document') throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', `"${key}" is not a document part of this capture.`, { key });
    let doc;
    try { doc = JSON.parse(verified.get(key).toString('utf8')); } catch (error) { throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture document "${key}" is not valid JSON: ${error.message}`, { key }); }
    if (!doc || doc.format !== DOCUMENT_FORMAT || doc.kind !== kind || !Array.isArray(doc.refs)) {
      throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture document "${key}" is not a ${kind} document.`, { key });
    }
    loaded.push({ key, kind, value: JSON.parse(JSON.stringify(doc.value)), refs: doc.refs });
    for (const ref of doc.refs) {
      const blob = listed.get(ref?.key);
      if (!blob || blob.role !== 'blob') throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', `The capture document "${key}" refers to "${ref?.key}", which is not a blob part of this capture.`, { key, ref: ref?.key });
      if (!Array.isArray(ref.path) || !ref.path.length) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture document "${key}" has a reference without a path.`, { key });
      let node = doc.value;
      for (const step of ref.path.slice(0, -1)) node = node && typeof node === 'object' ? node[step] : undefined;
      const last = ref.path[ref.path.length - 1];
      if (!node || typeof node !== 'object' || node[last] !== null) {
        throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture document "${key}" has no empty place at ${ref.path.join('.')} for its blob.`, { key, path: ref.path });
      }
      node[last] = decodeField(ref, verified.get(ref.key));
    }
    return doc;
  };

  const siteDoc = readDocument(manifest.documents.capture, 'capture');
  const capture = siteDoc.value;
  const split = Array.isArray(siteDoc.split) ? siteDoc.split : [];
  for (const name of split) {
    if (!SPLIT_FIELDS.includes(name) || capture[name] !== null) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture document lists "${name}" as stored separately but has no empty place for it.`);
    if (name === 'pages') {
      capture.pages = manifest.pages.map((entry) => {
        const page = readDocument(entry.part, 'page').value;
        if (page?.path !== entry.path) throw new CaptureFormatError('CAPTURE_PART_CORRUPT', `The page document "${entry.part}" is for ${page?.path}, the manifest lists ${entry.path}.`, { key: entry.part });
        return page;
      });
    } else {
      const key = manifest.documents[name];
      if (!key) throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', `The capture stores "${name}" separately but the manifest lists no document for it.`);
      capture[name] = readDocument(key, 'other').value;
    }
  }
  if (!split.includes('pages') && manifest.pages.length) throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', 'The manifest lists pages but the capture document has none.');

  const contentHash = manifestLib.computeContentHash({
    schemaVersion: manifest.schemaVersion,
    documents: loaded,
    blobs: manifest.parts.filter((part) => part.role === 'blob')
  });
  if (contentHash !== manifest.contentHash) throw new CaptureFormatError('CAPTURE_CONTENT_HASH_MISMATCH', 'The capture content does not match the manifest content hash.');
  return capture;
}

module.exports = { serializeCapture, deserializeCapture, encodeField, decodeField, BLOB_RULES, SPLIT_FIELDS, DOCUMENT_FORMAT };
