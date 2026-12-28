'use strict';

// Persists a website capture and loads it back (deterministic cloning, WP1.6; concurrency and crash safety WP1.6.1/WP1.6.2).
// Not called by the clone workflow yet.
//
// persistCapture(capture, { jobId, userId, ... }) — in this order:
//   1-2. validate and serialize the capture (captureSerializer; the manifest is validated there)
//   3-4. total uncompressed size <= CLONE_CAPTURE_MAX_BYTES and every part <= CLONE_CAPTURE_MAX_PART_BYTES, else the capture is
//        refused whole (CAPTURE_TOO_LARGE / CAPTURE_PART_TOO_LARGE); nothing is ever left out to make it fit
//   5.   compress JSON documents and text (gzip); binary content is stored as it is
//   CLAIM the job revision ATOMICALLY (one record per jobId + revision, unique index): insert a "writing" record owned by this
//        attempt (storage.attemptId) with a lease, or, when a record exists:
//          complete with the same content and owner  -> return it as it is (idempotent duplicate; nothing is written)
//          complete with other content / failed      -> CAPTURE_REVISION_EXISTS
//          writing with a live lease                 -> CAPTURE_REVISION_IN_PROGRESS
//          writing with an expired lease (a crash)   -> take it over with one conditional update; the old attempt is recorded in
//                                                       abandonedAttempts and fenced out (its later updates match nothing)
//   then the attempt writes ONLY under captures/<captureId>/attempts/<attemptId>/:
//   6.   the intent (the list of objects it is about to write), so a cleanup can find them after a crash
//   7.   every part (bounded retries with backoff for transient errors; each stored size is checked)
//   8.   the manifest, LAST, after checking that the attempt still owns the record
//   9.   complete the record with a conditional update on { status: 'writing', storage.attemptId: <this attempt> }
// A stored manifest alone never makes a capture complete; only the record's status does, and only the owning attempt sets it.
// A failure before completion removes this attempt's own objects (manifest first, intent last) and marks the record failed — only if
// this attempt still owns it and it is still writing. A complete capture is never changed, failed or cleaned up.
//
// loadCapture(captureId) loads the record, then the manifest from the provider and attempt the capture was completed by, checks the
// manifest's SHA-256 against the record, loads every part by its physical reference, decompresses it (never past its recorded size),
// checks sizes and hashes, rebuilds the capture with captureSerializer.deserializeCapture and checks the content hash.
//
// Hashes are always over the UNCOMPRESSED bytes. Nothing here logs capture content: only ids, codes, part keys and counts.

const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const manifestLib = require('./captureManifest');
const { serializeCapture, deserializeCapture } = require('./captureSerializer');
const storageLib = require('./captureStorage');

const { CaptureStorageError } = storageLib;
const COMMIT_FORMAT = 'veave.capture-commit';
const COMMIT_FORMAT_VERSION = 2;
const INTENT_FORMAT = 'veave.capture-intent';
const STORED_COMPRESSED = 'application/gzip';
const STORED_RAW = 'application/octet-stream';
const STORED_JSON = 'application/json';
// Parts uploaded at the same time, and the retry backoff (stable technical constants, not tuning settings).
const UPLOAD_CONCURRENCY = 4;
const BACKOFF_BASE_MS = 250;
const BACKOFF_MAX_MS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

const TRANSIENT_NAMES = new Set(['TimeoutError', 'RequestTimeout', 'RequestTimeoutException', 'SlowDown', 'Throttling', 'ThrottlingException', 'ServiceUnavailable', 'InternalError', 'NetworkingError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError']);
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED', 'CAPTURE_UPLOAD_UNVERIFIED', 'CAPTURE_STORAGE_UNAVAILABLE']);

/** True for errors worth retrying (network, throttling, server-side failures); false for validation, size, permission and unknown errors. */
function isTransientError(error) {
  if (!error) return false;
  if (error.permanent === true && !TRANSIENT_CODES.has(error.code)) return false;
  if (error.permanent === false) return true;
  if (error.$retryable) return true;
  const status = error.$metadata?.httpStatusCode;
  if (Number.isInteger(status)) return status >= 500 || status === 429;
  if (TRANSIENT_NAMES.has(error.name) || TRANSIENT_CODES.has(error.code)) return true;
  if (typeof error.hasErrorLabel === 'function' && (error.hasErrorLabel('RetryableWriteError') || error.hasErrorLabel('TransientTransactionError'))) return true;
  return false;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `operation(try)` up to `attempts` times, retrying only transient errors, with exponential backoff. The last error is thrown as is. */
async function withRetry(operation, { attempts, sleep = defaultSleep, isTransient = isTransientError }) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await operation(attempt); } catch (error) {
      lastError = error;
      if (attempt === attempts || !isTransient(error)) break;
      await sleep(Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

/** Runs `worker` over `items`, `limit` at a time. After the first failure no new item starts; running ones finish; then it throws. */
async function forEachLimited(items, limit, worker) {
  let next = 0;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try { await worker(item); } catch (error) { failure ||= error; }
    }
  }));
  if (failure) throw failure;
}

/** Documents, text and other textual types are compressed; binary content (images, fonts, video, PDF) is stored as it is. */
function isCompressible(part) {
  if (part.role === 'document') return true;
  const type = String(part.contentType || '').toLowerCase();
  return type.startsWith('text/') || /(?:^|\/|\+)(?:json|xml|svg\+xml|javascript)(?:;|$)/.test(type) || type.startsWith('image/svg+xml');
}

function encodeForStorage(part, captureId, attemptId) {
  const compression = isCompressible(part) ? 'gzip' : 'none';
  const body = compression === 'gzip' ? zlib.gzipSync(part.body) : part.body;
  return { key: part.key, objectKey: storageLib.partObjectKey(captureId, attemptId, part.key), compression, body, storedBytes: body.length, contentType: compression === 'gzip' ? STORED_COMPRESSED : STORED_RAW };
}

function decodeFromStorage(stored, part, index) {
  if (stored.length !== index.storedBytes) {
    throw new manifestLib.CaptureFormatError('CAPTURE_PART_CORRUPT', `The stored capture part "${part.key}" has ${stored.length} bytes; ${index.storedBytes} were stored.`, { key: part.key });
  }
  if (index.compression === 'none') return stored;
  if (index.compression !== 'gzip') throw new manifestLib.CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" has an unknown compression.`, { key: part.key });
  try {
    // Never inflate past the recorded size: a corrupted or hostile object cannot expand without bound.
    return zlib.gunzipSync(stored, { maxOutputLength: Math.max(1, part.bytes) });
  } catch (error) {
    throw new manifestLib.CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" could not be decompressed (${error.code || error.name}).`, { key: part.key });
  }
}

function enforceLimits(serialized, settings) {
  if (serialized.totalBytes > settings.maxBytes) {
    throw new CaptureStorageError('CAPTURE_TOO_LARGE', `The capture is ${serialized.totalBytes} bytes uncompressed; CLONE_CAPTURE_MAX_BYTES allows ${settings.maxBytes}. It is not stored.`, { details: { totalBytes: serialized.totalBytes, maxBytes: settings.maxBytes } });
  }
  const oversized = serialized.parts.filter((part) => part.bytes > settings.maxPartBytes);
  if (oversized.length) {
    throw new CaptureStorageError('CAPTURE_PART_TOO_LARGE', `${oversized.length} capture part(s) exceed CLONE_CAPTURE_MAX_PART_BYTES (${settings.maxPartBytes} bytes), the largest is ${Math.max(...oversized.map((part) => part.bytes))} bytes. The capture is not stored.`, { details: { parts: oversized.slice(0, 20).map(({ key, bytes }) => ({ key, bytes })), maxPartBytes: settings.maxPartBytes } });
  }
}

function defaultLogger() {
  try { return require('../../../utils/logger'); } catch { return { info() {}, warn() {}, error() {} }; }
}

const describe = (error) => (error?.code ? `${error.code}` : error?.name || 'Error');
const conflict = (code, message, permanent = true) => new CaptureStorageError(code, message, { permanent });

/**
 * Writes the objects of one upload attempt and remembers every physical object it may have created (for its own cleanup).
 * GridFS: each try of each upload uses its own derived object id; a failed try removes its own object (and partial chunks) at once.
 */
function attemptWriter({ provider, captureId, attemptId, attempts, sleep }) {
  const touched = new Map(); // object name -> Set of physical refs (null for S3)
  const remember = (key, ref) => { if (!touched.has(key)) touched.set(key, new Set()); touched.get(key).add(ref); };
  return {
    touched,
    async write(key, body, contentType) {
      return withRetry(async (attempt) => {
        const ref = provider.usesObjectIds ? storageLib.physicalObjectId({ captureId, attemptId, key, attempt }) : null;
        remember(key, ref);
        try {
          await provider.put(key, body, contentType, { ref, metadata: { captureId, attemptId } });
          const stat = await provider.stat(key, { ref });
          if (!stat || (Number.isFinite(stat.size) && stat.size !== body.length)) {
            throw new CaptureStorageError('CAPTURE_UPLOAD_UNVERIFIED', `The stored object ${key} does not have the size that was uploaded.`, { permanent: false });
          }
          return ref;
        } catch (error) {
          // This try's own object only: no other try, attempt or capture shares its id.
          if (ref) await provider.delete(key, { ref }).catch(() => {});
          throw error;
        }
      }, { attempts, sleep });
    }
  };
}

/** Removes objects of one attempt: the manifest first (so it never outlives its parts), the intent last (it lists the rest). */
async function removeAttemptObjects(provider, touched, { manifestKey, intentKey }, { attempts, sleep }) {
  const keys = [...touched.keys()];
  const ordered = [...keys.filter((key) => key === manifestKey), ...keys.filter((key) => key !== manifestKey && key !== intentKey)];
  const pendingKeys = [];
  let removed = 0;
  let lastError = null;
  const removeKey = async (key) => {
    let ok = true;
    for (const ref of touched.get(key)) {
      try { await withRetry(() => provider.delete(key, { ref }), { attempts, sleep }); } catch (error) { ok = false; lastError = error; }
    }
    if (ok) removed += 1; else pendingKeys.push(key);
  };
  for (const key of ordered) await removeKey(key);
  // The intent goes last, and only when everything it lists is gone: while anything remains, a cleanup needs it to find them.
  if (touched.has(intentKey)) {
    if (pendingKeys.length) pendingKeys.push(intentKey);
    else await removeKey(intentKey);
  }
  return { removed, pendingKeys, error: lastError ? `${pendingKeys.length} object(s) could not be removed (${describe(lastError)})` : null };
}

/**
 * Lists every physical object an attempt may have left behind (read-only), from its stored intent: for each object name, the refs to
 * delete (GridFS: the derived id of every possible try; S3: the key). Used to identify abandoned objects; it deletes nothing.
 * `attempt` is { captureId, attemptId, provider, uploadAttempts } as recorded on the capture (storage or abandonedAttempts).
 */
async function describeAttemptObjects({ captureId, attemptId, uploadAttempts }, provider) {
  const intentKey = storageLib.intentObjectKey(captureId, attemptId);
  const tries = Array.from({ length: Math.max(1, uploadAttempts || 1) }, (_, index) => index + 1);
  const refsFor = (key) => (provider.usesObjectIds ? tries.map((attempt) => storageLib.physicalObjectId({ captureId, attemptId, key, attempt })) : [null]);
  let intent = null;
  for (const ref of refsFor(intentKey)) {
    const body = await provider.get(intentKey, { ref });
    if (body) { intent = JSON.parse(body.toString('utf8')); break; }
  }
  const keys = intent && intent.format === INTENT_FORMAT && intent.captureId === captureId && intent.attemptId === attemptId ? intent.keys : [];
  const prefix = storageLib.attemptPrefix(captureId, attemptId);
  const objects = keys.map((key) => storageLib.assertSafeObjectKey(key, prefix)).map((key) => ({ key, refs: refsFor(key) }));
  objects.push({ key: intentKey, refs: refsFor(intentKey) });
  return { intentFound: Boolean(intent), objects };
}

/** The record fields that describe the capture content (set on insert, and again when a crashed attempt is taken over). */
function contentFields({ jobId, userId, projectId, revision, manifest, serialized, storedBytes, createdAt, settings }) {
  return {
    jobId, userId, projectId, revision, sourceUrl: manifest.sourceUrl, canonicalUrl: manifest.canonicalUrl, schemaVersion: manifest.schemaVersion,
    totalBytes: serialized.totalBytes, storedBytes, pageCount: manifest.pages.length, contentHash: manifest.contentHash, selection: manifest.selection,
    expiresAt: projectId ? null : new Date(createdAt.getTime() + settings.retentionDays * DAY_MS)
  };
}

function completeResult(record, extra = {}) {
  return {
    captureId: record.captureId, status: 'complete', provider: record.storage.provider, attemptId: record.storage.attemptId,
    manifestRef: record.manifestRef, manifestSha256: record.manifestSha256, contentHash: record.contentHash, totalBytes: record.totalBytes,
    storedBytes: record.storedBytes, pageCount: record.pageCount, ...extra
  };
}

/**
 * Claims the job revision for this attempt, atomically. Returns { claimed: true } or { reused: <complete record> }; throws a conflict.
 * No check-then-insert: the insert relies on the unique indexes, and a takeover is one conditional update on the stale owner and lease.
 */
async function claimRevision(model, { captureId, attemptId, userId, jobId, revision, fields, ownership, contentHash, now }) {
  try {
    await model.create({ captureId, ...fields, ...ownership });
    return { claimed: true };
  } catch (error) {
    if (error?.code !== 11000) throw new CaptureStorageError('CAPTURE_METADATA_FAILED', `The capture record could not be created (${describe(error)}).`, { cause: error, permanent: !isTransientError(error) });
  }
  const existing = (await model.findOne({ jobId, revision }).lean()) || (await model.findOne({ captureId }).lean());
  if (!existing) throw conflict('CAPTURE_METADATA_CONFLICT', `The capture record for job ${jobId} revision ${revision} changed during the claim; retry.`, false);
  if (existing.jobId !== jobId || existing.revision !== revision) throw conflict('CAPTURE_ID_EXISTS', `The capture id ${captureId} already belongs to another job or revision.`);
  if (String(existing.userId) !== String(userId)) throw conflict('CAPTURE_REVISION_EXISTS', `Job ${jobId} revision ${revision} already has a capture.`);
  if (existing.status === 'complete') {
    if (existing.contentHash === contentHash) return { reused: existing };
    throw conflict('CAPTURE_REVISION_EXISTS', `Job ${jobId} revision ${revision} already has a complete capture with different content; use a new revision.`);
  }
  if (existing.status !== 'writing') throw conflict('CAPTURE_REVISION_EXISTS', `Job ${jobId} revision ${revision} has a ${existing.status} capture; use a new revision.`);
  const leaseLive = existing.leaseExpiresAt && new Date(existing.leaseExpiresAt).getTime() > now.getTime();
  if (leaseLive) throw conflict('CAPTURE_REVISION_IN_PROGRESS', `Job ${jobId} revision ${revision} is being stored by another upload.`, false);
  if (existing.captureId !== captureId) throw conflict('CAPTURE_REVISION_IN_PROGRESS', `Job ${jobId} revision ${revision} is held by capture ${existing.captureId}; retry with that capture id.`, false);
  // The owner's lease ran out (a crashed or stalled process): take the record over in one conditional update.
  const old = existing.storage || {};
  const taken = await model.findOneAndUpdate(
    { _id: existing._id, status: 'writing', 'storage.attemptId': old.attemptId ?? null, leaseExpiresAt: existing.leaseExpiresAt },
    {
      $set: { ...fields, ...ownership },
      $push: { abandonedAttempts: { attemptId: old.attemptId ?? null, prefix: old.prefix ?? null, provider: old.provider ?? null, uploadAttempts: old.uploadAttempts ?? null, at: now } }
    },
    { new: true }
  );
  if (!taken) throw conflict('CAPTURE_REVISION_IN_PROGRESS', `Job ${jobId} revision ${revision} was claimed by another upload.`, false);
  return { claimed: true, tookOver: old.attemptId ?? null, attemptId };
}

/**
 * Stores a capture. Options: { jobId, userId (required), projectId, revision = 0, selection = [], captureId (default: a new id),
 * settings (default: aiConfig.cloneCaptureSettings()), model (default: CloneCapture), storage (a provider; default: chosen from
 * settings), now, sleep, logger }. Returns { captureId, status: 'complete', provider, attemptId, manifestRef, manifestSha256,
 * contentHash, totalBytes, storedBytes, pageCount, partCount?, reused? }. Throws CaptureFormatError / CaptureStorageError (with `code`).
 */
async function persistCapture(capture, options = {}) {
  const settings = options.settings || require('../../../config/aiConfig').cloneCaptureSettings();
  const model = options.model || require('../../../models/CloneCapture');
  const now = options.now || (() => new Date());
  const sleep = options.sleep || defaultSleep;
  const logger = options.logger || defaultLogger();
  const { jobId, userId, projectId = null, revision = 0, selection = [] } = options;
  const attempts = settings.uploadAttempts;
  const leaseMs = settings.writeLeaseSeconds * 1000;
  const attemptId = randomUUID().replace(/-/g, '');

  if (settings.persistence === 'off') throw new CaptureStorageError('CAPTURE_PERSISTENCE_DISABLED', 'Capture persistence is off (CLONE_CAPTURE_PERSISTENCE).');
  if (!userId) throw new CaptureStorageError('CAPTURE_METADATA_FAILED', 'A capture needs the id of the user it belongs to.');
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new CaptureStorageError('CAPTURE_METADATA_FAILED', 'CLONE_CAPTURE_WRITE_LEASE_SECONDS is missing from the capture settings.');
  // A retry of a revision that already has a record keeps that record's capture id (the claim below is what decides ownership).
  let captureId = options.captureId;
  if (!captureId) {
    const prior = await model.findOne({ jobId, revision }).select('captureId').lean();
    captureId = prior?.captureId || `cap_${randomUUID()}`;
  }
  const prefix = storageLib.attemptPrefix(captureId, attemptId);

  // 1-2. Validate and serialize (the serializer validates the capture and builds a validated manifest).
  const createdAt = now();
  const serialized = serializeCapture(capture, { captureId, jobId, revision, selection, createdAt: createdAt.toISOString() });
  const { manifest, manifestSha256 } = serialized;
  // 3-4. Size limits on the uncompressed content: refused whole, before anything is stored.
  enforceLimits(serialized, settings);
  const provider = options.storage || storageLib.selectStorage(settings);
  // 5. Compression.
  const stored = serialized.parts.map((part) => encodeForStorage(part, captureId, attemptId));
  const storedBytes = stored.reduce((sum, item) => sum + item.storedBytes, 0);

  const fields = contentFields({ jobId, userId, projectId, revision, manifest, serialized, storedBytes, createdAt, settings });
  const lease = () => new Date(now().getTime() + leaseMs);
  const ownership = {
    status: 'writing', manifestRef: null, manifestSha256: null, completedAt: null, error: null, cleanup: null, leaseExpiresAt: lease(),
    storage: { provider: provider.name, prefix, attemptId, uploadAttempts: attempts, manifestObjectId: null }
  };
  const claim = await claimRevision(model, { captureId, attemptId, userId, jobId, revision, fields, ownership, contentHash: manifest.contentHash, now: createdAt });
  if (claim.reused) {
    logger.info?.(`[capture] ${claim.reused.captureId} already complete for job ${jobId} revision ${revision}; nothing stored again.`);
    return completeResult(claim.reused, { reused: true });
  }
  if (claim.tookOver !== undefined) logger.warn?.(`[capture] ${captureId}: took over from attempt ${claim.tookOver}, whose lease had expired.`);

  const owner = { captureId, status: 'writing', 'storage.attemptId': attemptId };
  const superseded = () => conflict('CAPTURE_ATTEMPT_SUPERSEDED', `Upload attempt ${attemptId} no longer owns capture ${captureId}.`);
  let renewedAt = Date.now();
  const holdLease = async (force = false) => {
    if (!force && Date.now() - renewedAt < leaseMs / 3) return;
    const result = await withRetry(() => model.updateOne(owner, { $set: { leaseExpiresAt: lease() } }), { attempts, sleep });
    if (!result.matchedCount) throw superseded();
    renewedAt = Date.now();
  };

  const writer = attemptWriter({ provider, captureId, attemptId, attempts, sleep });
  const manifestKey = storageLib.manifestObjectKey(captureId, attemptId);
  const intentKey = storageLib.intentObjectKey(captureId, attemptId);
  const manifestRef = `${provider.name}:${manifestKey}`;
  try {
    // 6. The intent: what this attempt is about to write, before any of it.
    const intent = { format: INTENT_FORMAT, captureId, attemptId, provider: provider.name, uploadAttempts: attempts, keys: [...stored.map((item) => item.objectKey), manifestKey] };
    await writer.write(intentKey, Buffer.from(JSON.stringify(intent), 'utf8'), STORED_JSON);
    // 7. Every part, checked.
    const refs = new Map();
    await forEachLimited(stored, UPLOAD_CONCURRENCY, async (item) => {
      refs.set(item.key, await writer.write(item.objectKey, item.body, item.contentType));
      await holdLease();
    });
    // 8. The manifest last, only while this attempt still owns the record.
    await holdLease(true);
    const commit = {
      format: COMMIT_FORMAT,
      formatVersion: COMMIT_FORMAT_VERSION,
      captureId,
      attemptId,
      manifestSha256,
      manifest,
      storage: { provider: provider.name, prefix, storedBytes, parts: stored.map(({ key, compression, storedBytes: bytes }) => ({ key, compression, storedBytes: bytes, ref: refs.get(key) })) }
    };
    const manifestObjectId = await writer.write(manifestKey, Buffer.from(JSON.stringify(commit), 'utf8'), STORED_JSON);
    // 9. Complete: only this attempt, only from "writing". A lost reply is resolved by reading the record back.
    const completedAt = now();
    const updated = await withRetry(() => model.findOneAndUpdate(
      owner,
      { $set: { status: 'complete', manifestRef, manifestSha256, completedAt, leaseExpiresAt: null, 'storage.manifestObjectId': manifestObjectId } },
      { new: true }
    ), { attempts, sleep });
    if (!updated) {
      const current = await model.findOne({ captureId }).lean();
      if (!(current?.status === 'complete' && current.storage?.attemptId === attemptId)) throw superseded();
    }
    logger.info?.(`[capture] ${captureId} stored in ${provider.name}: ${stored.length} parts, ${serialized.totalBytes} bytes (${storedBytes} stored)`);
    return { captureId, status: 'complete', provider: provider.name, attemptId, manifestRef, manifestSha256, contentHash: manifest.contentHash, totalBytes: serialized.totalBytes, storedBytes, pageCount: manifest.pages.length, partCount: stored.length };
  } catch (error) {
    // The completion may have been written even though its reply was lost: a capture this attempt completed is kept as it is.
    const current = await withRetry(() => model.findOne({ captureId }).lean(), { attempts, sleep }).catch(() => undefined);
    if (current?.status === 'complete' && current.storage?.attemptId === attemptId) {
      logger.warn?.(`[capture] ${captureId} completed although a step reported ${describe(error)}; it is kept.`);
      return completeResult(current, { partCount: stored.length });
    }
    const code = error?.code && String(error.code).startsWith('CAPTURE_') ? error.code : 'CAPTURE_UPLOAD_FAILED';
    // Only this attempt's own objects are removed (they are under its own prefix and ids). If the record cannot be read, nothing is
    // removed: this attempt might have completed.
    const cleanup = current === undefined
      ? { removed: 0, pendingKeys: [...writer.touched.keys()], error: 'the capture record could not be read, so nothing was removed' }
      : await removeAttemptObjects(provider, writer.touched, { manifestKey, intentKey }, { attempts, sleep });
    // writing -> failed, only while this attempt owns it. A late handler cannot change a complete capture or another attempt's record.
    const marked = await withRetry(() => model.updateOne(owner, {
      $set: {
        status: 'failed',
        leaseExpiresAt: null,
        error: { code, message: String(error?.message || code).slice(0, 2000), cause: error?.cause ? describe(error.cause) : (code === error?.code ? null : describe(error)) },
        cleanup: { pendingKeys: cleanup.pendingKeys, error: cleanup.error, attemptedAt: now() }
      }
    }), { attempts, sleep }).catch((markError) => { logger.warn?.(`[capture] ${captureId} could not be marked failed (${describe(markError)}).`); return null; });
    logger.warn?.(`[capture] ${captureId} attempt ${attemptId} not stored (${code}); removed ${cleanup.removed} object(s), ${cleanup.pendingKeys.length} left for cleanup${marked?.matchedCount === 0 ? '; the record belongs to another attempt and was not changed' : ''}.`);
    throw new CaptureStorageError(code, `The capture ${captureId} was not stored: ${error?.message || code}`, {
      permanent: !isTransientError(error), cause: error, details: { captureId, attemptId, cleanupPending: cleanup.pendingKeys.length }
    });
  }
}

/**
 * Loads a complete capture. Options: { model, storage (a provider; default: the one the capture was written to), userId (when given,
 * the capture must belong to this user) }. Returns { capture, manifest, record }.
 */
async function loadCapture(captureId, options = {}) {
  const model = options.model || require('../../../models/CloneCapture');
  storageLib.capturePrefix(captureId);
  const record = await model.findOne({ captureId }).lean();
  if (!record || (options.userId && String(record.userId) !== String(options.userId))) throw new CaptureStorageError('CAPTURE_NOT_FOUND', `No capture ${captureId}.`);
  if (record.status !== 'complete') throw new CaptureStorageError('CAPTURE_NOT_COMPLETE', `The capture ${captureId} is ${record.status}, not complete.`);
  const provider = options.storage || storageLib.storageFor(record.storage?.provider);
  if (provider.name !== record.storage?.provider) throw new CaptureStorageError('CAPTURE_STORAGE_UNAVAILABLE', `The capture is stored in ${record.storage?.provider}, not ${provider.name}.`);
  const attemptId = record.storage.attemptId;
  let manifestKey;
  try { manifestKey = storageLib.manifestObjectKey(captureId, attemptId); } catch { throw new CaptureStorageError('CAPTURE_KEY_UNSAFE', `The capture record of ${captureId} has no valid upload attempt.`); }
  if (record.storage.prefix !== storageLib.attemptPrefix(captureId, attemptId) || record.manifestRef !== `${provider.name}:${manifestKey}`) {
    throw new CaptureStorageError('CAPTURE_KEY_UNSAFE', `The capture record of ${captureId} points outside its own storage location.`);
  }

  const committed = await provider.get(manifestKey, { ref: record.storage.manifestObjectId });
  if (!committed) throw new CaptureStorageError('CAPTURE_MANIFEST_MISSING', `The manifest of capture ${captureId} is missing.`);
  let commit;
  try { commit = JSON.parse(committed.toString('utf8')); } catch { throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The manifest of capture ${captureId} is not valid JSON.`); }
  if (!commit || commit.format !== COMMIT_FORMAT || commit.formatVersion !== COMMIT_FORMAT_VERSION || !commit.manifest || !commit.storage) {
    throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The manifest of capture ${captureId} is not a capture commit.`);
  }
  if (commit.captureId !== captureId || commit.attemptId !== attemptId) throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The manifest stored for ${captureId} belongs to another capture or attempt.`);
  const { manifest } = commit;
  if (manifestLib.computeManifestSha256(manifest) !== record.manifestSha256) throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The manifest of capture ${captureId} does not match its recorded SHA-256.`);
  manifestLib.assertValidManifest(manifest);
  if (manifest.captureId !== captureId) throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The manifest stored for ${captureId} is for another capture.`);
  if (manifest.contentHash !== record.contentHash) throw new manifestLib.CaptureFormatError('CAPTURE_CONTENT_HASH_MISMATCH', `The manifest of capture ${captureId} has a different content hash from its record.`);
  const index = new Map((Array.isArray(commit.storage.parts) ? commit.storage.parts : []).map((item) => [item?.key, item]));
  if (index.size !== manifest.parts.length || manifest.parts.some((part) => !index.has(part.key))) {
    throw new CaptureStorageError('CAPTURE_MANIFEST_CORRUPT', `The storage index of capture ${captureId} does not list exactly the manifest's parts.`);
  }

  const parts = new Map();
  await forEachLimited(manifest.parts, UPLOAD_CONCURRENCY, async (part) => {
    const entry = index.get(part.key);
    const stored = await provider.get(storageLib.partObjectKey(captureId, attemptId, part.key), { ref: entry.ref });
    if (!stored) throw new manifestLib.CaptureFormatError('CAPTURE_PART_MISSING', `The capture part "${part.key}" is missing.`, { key: part.key });
    const body = decodeFromStorage(stored, part, entry);
    if (body.length !== part.bytes || manifestLib.sha256(body) !== part.sha256) {
      throw new manifestLib.CaptureFormatError('CAPTURE_PART_CORRUPT', `The capture part "${part.key}" does not match its recorded size and SHA-256.`, { key: part.key });
    }
    parts.set(part.key, body);
  });
  const capture = deserializeCapture({ manifest, parts, expectedManifestSha256: record.manifestSha256 });
  return { capture, manifest, record };
}

module.exports = { persistCapture, loadCapture, describeAttemptObjects, removeAttemptObjects, isTransientError, withRetry, isCompressible, COMMIT_FORMAT, INTENT_FORMAT };
