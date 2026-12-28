'use strict';

// The manifest of a persisted website capture (deterministic cloning, WP1.1).
//
// A capture is stored as independent parts (JSON documents and binary/text blobs, see captureSerializer.js) plus this manifest. The
// manifest lists every part with its size and SHA-256, the pages, and the identity of the capture. It never contains page content:
// no HTML, CSS, screenshots or asset bytes (validateManifest refuses the field names that carry content).
//
// Everything here is pure: no I/O, no clock, no environment. Timestamps are passed in by the caller.

const { createHash } = require('node:crypto');

const MANIFEST_KIND = 'veave.clone-capture';
// Raised when the manifest's shape changes. A reader refuses a version it does not know (assertSupportedSchemaVersion).
const SCHEMA_VERSION = 1;
const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1]);

const SHA256 = /^[a-f0-9]{64}$/;
// Relative object names only: no leading slash, no "..", no backslashes or odd characters (the key becomes part of a storage path).
const PART_KEY = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._\-/]{1,300}$/;
const CAPTURE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
// Field names that carry content. None may appear anywhere in a manifest.
const CONTENT_FIELDS = new Set(['html', 'text', 'content', 'bodyBase64', 'dataUrl', 'thumb', 'body']);

class CaptureFormatError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'CaptureFormatError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** JSON with object keys sorted at every level, so the same data always gives the same text (for hashing). */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** SHA-256 of the manifest's canonical JSON: the same manifest gives the same hash whatever its key order. */
function computeManifestSha256(manifest) {
  return sha256(canonicalJson(manifest));
}

const isIsoDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);
const isHttpUrl = (value) => {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
};

function assertSupportedSchemaVersion(manifest) {
  const version = manifest?.schemaVersion;
  if (!Number.isInteger(version)) throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', 'The capture manifest has no whole-number schemaVersion.');
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    throw new CaptureFormatError('CAPTURE_SCHEMA_UNSUPPORTED', `The capture manifest has schema version ${version}; this reader supports ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}.`, { schemaVersion: version });
  }
}

function findContentFields(value, path = [], found = []) {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (!Array.isArray(value) && CONTENT_FIELDS.has(key)) found.push([...path, key].join('.'));
      findContentFields(child, [...path, key], found);
    }
  }
  return found;
}

/**
 * Every problem with a manifest, as a list of strings (empty when it is valid). The schema version is checked separately by
 * assertSupportedSchemaVersion, because an unknown version is a different failure from a broken manifest.
 */
function validateManifest(manifest) {
  const problems = [];
  const need = (condition, message) => { if (!condition) problems.push(message); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['the manifest is not an object'];

  need(manifest.kind === MANIFEST_KIND, `kind must be "${MANIFEST_KIND}"`);
  need(Number.isInteger(manifest.schemaVersion) && manifest.schemaVersion >= 1, 'schemaVersion must be a whole number of at least 1');
  need(typeof manifest.captureId === 'string' && CAPTURE_ID.test(manifest.captureId), 'captureId must be 1-128 characters of letters, digits, _ . : -');
  need(typeof manifest.jobId === 'string' && manifest.jobId.trim().length > 0, 'jobId is required');
  need(Number.isInteger(manifest.revision) && manifest.revision >= 0, 'revision must be a whole number of at least 0');
  need(isHttpUrl(manifest.sourceUrl), 'sourceUrl must be an http(s) URL');
  need(manifest.canonicalUrl === null || isHttpUrl(manifest.canonicalUrl), 'canonicalUrl must be an http(s) URL or null');
  need(manifest.capturedAt === null || isIsoDate(manifest.capturedAt), 'capturedAt must be an ISO date or null');
  need(isIsoDate(manifest.createdAt), 'createdAt must be an ISO date');
  need(Array.isArray(manifest.selection) && manifest.selection.every((item) => typeof item === 'string'), 'selection must be a list of route paths');
  need(typeof manifest.contentHash === 'string' && SHA256.test(manifest.contentHash), 'contentHash must be a SHA-256 hex string');

  const parts = Array.isArray(manifest.parts) ? manifest.parts : null;
  need(parts !== null, 'parts must be a list');
  const keys = new Set();
  let total = 0;
  for (const [index, part] of (parts || []).entries()) {
    const where = `parts[${index}]`;
    if (!part || typeof part !== 'object') { problems.push(`${where} is not an object`); continue; }
    need(typeof part.key === 'string' && PART_KEY.test(part.key), `${where}.key must be a safe relative name`);
    need(!keys.has(part.key), `${where}.key "${part.key}" is listed twice`);
    keys.add(part.key);
    need(typeof part.sha256 === 'string' && SHA256.test(part.sha256), `${where}.sha256 must be a SHA-256 hex string`);
    need(Number.isInteger(part.bytes) && part.bytes >= 0, `${where}.bytes must be a whole number of at least 0`);
    need(typeof part.contentType === 'string' && part.contentType.length > 0, `${where}.contentType is required`);
    need(['document', 'blob'].includes(part.role), `${where}.role must be document or blob`);
    if (Number.isInteger(part.bytes)) total += part.bytes;
  }
  if (parts) {
    const sorted = [...parts].map((part) => part?.key).sort();
    need(parts.every((part, index) => part?.key === sorted[index]), 'parts must be sorted by key');
  }

  const documents = manifest.documents;
  need(documents && typeof documents === 'object' && !Array.isArray(documents), 'documents must be an object');
  for (const [role, key] of Object.entries(documents || {})) {
    need(keys.has(key), `documents.${role} refers to "${key}", which is not a listed part`);
  }
  need(documents && typeof documents.capture === 'string', 'documents.capture is required');

  const pages = Array.isArray(manifest.pages) ? manifest.pages : null;
  need(pages !== null, 'pages must be a list');
  for (const [index, page] of (pages || []).entries()) {
    const where = `pages[${index}]`;
    if (!page || typeof page !== 'object') { problems.push(`${where} is not an object`); continue; }
    need(page.index === index, `${where}.index must be ${index}`);
    need(typeof page.path === 'string' && page.path.startsWith('/'), `${where}.path must start with /`);
    need(typeof page.captureStatus === 'string' && page.captureStatus.length > 0, `${where}.captureStatus is required`);
    need(typeof page.part === 'string' && keys.has(page.part), `${where}.part must refer to a listed part`);
  }

  const totals = manifest.totals;
  need(totals && totals.parts === (parts || []).length, 'totals.parts must equal the number of parts');
  need(totals && totals.bytes === total, 'totals.bytes must equal the sum of the part sizes');

  for (const field of findContentFields(manifest)) problems.push(`${field}: the manifest must not contain content`);
  return problems;
}

/** Throws a CaptureFormatError when the manifest has an unsupported version or any problem; returns the manifest otherwise. */
function assertValidManifest(manifest) {
  if (manifest && typeof manifest === 'object' && Number.isInteger(manifest.schemaVersion)) assertSupportedSchemaVersion(manifest);
  const problems = validateManifest(manifest);
  if (problems.length) throw new CaptureFormatError('CAPTURE_MANIFEST_INVALID', `The capture manifest is invalid: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? ` (and ${problems.length - 10} more)` : ''}.`, { problems });
  return manifest;
}

/**
 * Builds a manifest from capture identity, the page list and the part list, and validates it (throws CaptureFormatError).
 * Part order is normalized (sorted by key) so the same parts always give the same manifest.
 */
function createManifest({ captureId, jobId, revision = 0, selection = [], createdAt, sourceUrl, canonicalUrl = null, capturedAt = null, pages = [], documents = {}, parts = [], contentHash }) {
  const sortedParts = [...parts]
    .map(({ key, contentType, bytes, sha256: hash, role }) => ({ key, role, contentType, bytes, sha256: hash }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const manifest = {
    kind: MANIFEST_KIND,
    schemaVersion: SCHEMA_VERSION,
    captureId,
    jobId,
    revision,
    sourceUrl,
    canonicalUrl,
    capturedAt,
    createdAt,
    selection: [...selection],
    pages: pages.map(({ index, path, url = null, captureStatus, part }) => ({ index, path, url, captureStatus, part })),
    documents: { ...documents },
    parts: sortedParts,
    totals: { parts: sortedParts.length, bytes: sortedParts.reduce((sum, part) => sum + part.bytes, 0) },
    contentHash
  };
  return assertValidManifest(manifest);
}

// ---- Content hash -------------------------------------------------------------------------------------------------------------------
// Volatile values do not change what was captured: when it was captured, how long the crawl took, when an animation was measured.
// They are removed before hashing so the same capture data always has the same content hash. Paths are relative to the document.
const VOLATILE_PATHS = Object.freeze({
  capture: Object.freeze([['capturedAt'], ['coverage', 'durationMs']]),
  page: Object.freeze([['animations', 'capturedAt']])
});

function withoutPaths(value, paths) {
  const copy = JSON.parse(JSON.stringify(value ?? null));
  for (const path of paths) {
    let node = copy;
    for (let index = 0; index < path.length - 1 && node && typeof node === 'object'; index += 1) node = node[path[index]];
    if (node && typeof node === 'object') delete node[path[path.length - 1]];
  }
  return copy;
}

/**
 * The stable content hash of a capture: SHA-256 over its documents (with volatile values removed) and the hashes of its blobs.
 * `documents` is [{ key, kind: 'capture'|'page'|'other', value, refs }]: the document value (with null where a blob was taken out) and
 * its references, so which blob sits where is part of the hash. `blobs` is [{ key, sha256 }].
 * Identity (captureId, jobId, revision, selection) and the manifest's own timestamps are not part of it.
 */
function computeContentHash({ schemaVersion = SCHEMA_VERSION, documents = [], blobs = [] }) {
  const digest = (item) => sha256(canonicalJson({ value: withoutPaths(item.value, VOLATILE_PATHS[item.kind] || []), refs: item.refs || [] }));
  const sortByKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return sha256(canonicalJson({
    schemaVersion,
    documents: documents.map((item) => ({ key: item.key, digest: digest(item) })).sort(sortByKey),
    blobs: blobs.map(({ key, sha256: hash }) => ({ key, sha256: hash })).sort(sortByKey)
  }));
}

module.exports = {
  MANIFEST_KIND,
  SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSIONS,
  VOLATILE_PATHS,
  CONTENT_FIELDS,
  PART_KEY,
  CAPTURE_ID,
  CaptureFormatError,
  canonicalJson,
  sha256,
  computeManifestSha256,
  computeContentHash,
  assertSupportedSchemaVersion,
  validateManifest,
  assertValidManifest,
  createManifest
};
