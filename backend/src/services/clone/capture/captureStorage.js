'use strict';

// Where persisted captures are kept (deterministic cloning, WP1.6, hardened in WP1.6.1): the two providers, the choice between them,
// and the object names.
//
// * S3, through services/storage/s3BlobStorage (its named objects: private, written with the bucket's server-side encryption setting,
//   never given a public ACL or a URL). A PUT replaces an object whole and atomically, so an object is named by its key alone.
// * MongoDB GridFS (bucket "cloneCaptures"), the fallback where S3 is not configured. GridFS writes an object's chunks first and its
//   files document last, so a crashed upload leaves chunks with no files document, and two uploads of one file name would leave two
//   files. So here every physical GridFS object has its OWN id, and objects are read, checked and deleted only BY THAT ID, never by
//   file name. The id is derived from (capture id, attempt id, object name, try number): a different id for every try of every upload,
//   unique in the files collection (MongoDB's _id) and in the chunks collection (GridFS's unique { files_id, n } index), and
//   computable again later, so a cleanup can find every object an attempt may have left, including chunks of a crashed upload
//   (GridFSBucket.delete removes the chunks of an id even when its files document was never written).
//
// Layout: captures/<captureId>/attempts/<attemptId>/{intent.json, manifest.json, parts/<part key>}. Each upload attempt writes only
// under its own prefix, so no attempt can overwrite or delete another attempt's objects.
//
// Choice (CLONE_CAPTURE_STORAGE): auto = S3 when it is configured, else GridFS when the database connection is usable; s3 and gridfs
// are used only as named and never switch to the other provider. A provider that cannot be used is a CAPTURE_STORAGE_UNAVAILABLE error.
//
// Every object name is built here from a validated capture id, attempt id and part key, and checked again before use: relative,
// under "captures/", no "." or ".." segments, no doubled or leading slashes, no characters outside [A-Za-z0-9._:-/].

const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { CAPTURE_ID, PART_KEY } = require('./captureManifest');

const ROOT = 'captures/';
const GRIDFS_BUCKET = 'cloneCaptures';
const MAX_OBJECT_KEY = 1024;
// Colons are allowed because capture ids may contain them (CAPTURE_ID in captureManifest).
const SAFE_OBJECT_KEY = /^[A-Za-z0-9._:\-/]+$/;
const ATTEMPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;

class CaptureStorageError extends Error {
  constructor(code, message, { permanent = true, details, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CaptureStorageError';
    this.code = code;
    this.permanent = permanent;
    if (details !== undefined) this.details = details;
  }
}

const unsafe = (message, details) => new CaptureStorageError('CAPTURE_KEY_UNSAFE', message, { details });

/** Throws CAPTURE_KEY_UNSAFE unless `key` is a safe object name under `prefix` (default: the capture root). */
function assertSafeObjectKey(key, prefix = ROOT) {
  if (typeof key !== 'string' || !key || key.length > MAX_OBJECT_KEY) throw unsafe('A capture object name is empty or too long.');
  if (!SAFE_OBJECT_KEY.test(key)) throw unsafe('A capture object name contains characters that are not allowed.', { key: key.slice(0, 200) });
  if (key.startsWith('/') || key.includes('//')) throw unsafe('A capture object name must be relative, without empty segments.', { key });
  if (key.split('/').some((segment) => segment === '.' || segment === '..')) throw unsafe('A capture object name must not contain "." or ".." segments.', { key });
  if (!key.startsWith(prefix)) throw unsafe(`A capture object name must be under ${prefix}.`, { key });
  return key;
}

/** "captures/<captureId>/" for a valid capture id. */
function capturePrefix(captureId) {
  if (typeof captureId !== 'string' || !CAPTURE_ID.test(captureId)) throw unsafe('The capture id is not valid.', { captureId: String(captureId).slice(0, 200) });
  return assertSafeObjectKey(`${ROOT}${captureId}/`);
}

/** "captures/<captureId>/attempts/<attemptId>/": everything one upload attempt writes. */
function attemptPrefix(captureId, attemptId) {
  const prefix = capturePrefix(captureId);
  if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) throw unsafe('The upload attempt id is not valid.', { attemptId: String(attemptId).slice(0, 80) });
  return assertSafeObjectKey(`${prefix}attempts/${attemptId}/`, prefix);
}

/** The object name of one part of a capture, written by one attempt. */
function partObjectKey(captureId, attemptId, partKey) {
  const prefix = attemptPrefix(captureId, attemptId);
  if (typeof partKey !== 'string' || !PART_KEY.test(partKey)) throw unsafe('A capture part key is not a safe relative name.', { key: String(partKey).slice(0, 200) });
  return assertSafeObjectKey(`${prefix}parts/${partKey}`, prefix);
}

/** The object name of an attempt's manifest. */
function manifestObjectKey(captureId, attemptId) {
  return assertSafeObjectKey(`${attemptPrefix(captureId, attemptId)}manifest.json`);
}

/** The object name of an attempt's intent: the list of objects it is about to write, stored before any of them (for cleanup). */
function intentObjectKey(captureId, attemptId) {
  return assertSafeObjectKey(`${attemptPrefix(captureId, attemptId)}intent.json`);
}

/**
 * The physical id of one try of one upload (GridFS), as 24 hex characters: the first 12 bytes of
 * SHA-256(captureId, attemptId, object name, try). Different for every try, attempt and object; the same when computed again.
 */
function physicalObjectId({ captureId, attemptId, key, attempt }) {
  assertSafeObjectKey(key, attemptPrefix(captureId, attemptId));
  if (!Number.isInteger(attempt) || attempt < 1) throw unsafe('An upload try number must be a positive whole number.');
  return createHash('sha256').update(`veave.capture-object\n${captureId}\n${attemptId}\n${key}\n${attempt}`).digest('hex').slice(0, 24);
}

/** S3 provider over services/storage/s3BlobStorage's named objects. `ref` is unused: an S3 object is its key. */
function s3Storage({ s3 = require('../../storage/s3BlobStorage') } = {}) {
  return {
    name: 's3',
    usesObjectIds: false,
    usable: () => s3.isConfigured(),
    async put(key, body, contentType) { assertSafeObjectKey(key); await s3.putNamedObject(key, body, contentType); return { ref: null }; },
    async get(key) { assertSafeObjectKey(key); return s3.getNamedObject(key); },
    async stat(key) { assertSafeObjectKey(key); return s3.headNamedObject(key); },
    async delete(key) { assertSafeObjectKey(key); await s3.deleteNamedObject(key); }
  };
}

/**
 * GridFS provider. `db` returns the database handle (default: the app's mongoose connection). Every call names the physical object
 * by `ref` (its id, required); the stored file must also carry the expected object name, or it is treated as absent.
 */
function gridfsStorage({ db = () => (mongoose.connection.readyState === 1 ? mongoose.connection.db : null), bucketName = GRIDFS_BUCKET } = {}) {
  const bucket = () => {
    const handle = db();
    if (!handle) throw new CaptureStorageError('CAPTURE_STORAGE_UNAVAILABLE', 'GridFS capture storage needs a connected database.', { permanent: false });
    return new mongoose.mongo.GridFSBucket(handle, { bucketName });
  };
  const idOf = (ref) => {
    if (typeof ref !== 'string' || !OBJECT_ID.test(ref)) throw unsafe('A GridFS capture object needs its object id.', { ref: String(ref).slice(0, 40) });
    return new mongoose.Types.ObjectId(ref);
  };
  const fileFor = async (store, key, ref) => {
    const [file] = await store.find({ _id: idOf(ref) }).limit(1).toArray();
    return file && file.filename === key ? file : null;
  };
  return {
    name: 'gridfs',
    usesObjectIds: true,
    usable: () => Boolean(db()),
    async put(key, body, contentType, { ref, metadata = {} } = {}) {
      assertSafeObjectKey(key);
      const id = idOf(ref);
      const store = bucket();
      await new Promise((resolve, reject) => {
        const stream = store.openUploadStreamWithId(id, key, { metadata: { ...metadata, contentType } });
        stream.once('error', reject);
        stream.once('finish', resolve);
        stream.end(body);
      });
      return { ref };
    },
    async get(key, { ref } = {}) {
      assertSafeObjectKey(key);
      const store = bucket();
      const file = await fileFor(store, key, ref);
      if (!file) return null;
      const chunks = [];
      for await (const chunk of store.openDownloadStream(file._id)) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
    async stat(key, { ref } = {}) {
      assertSafeObjectKey(key);
      const file = await fileFor(bucket(), key, ref);
      return file ? { size: file.length, contentType: file.metadata?.contentType || null } : null;
    },
    /** Removes one physical object (and any chunks of it, even with no files document). Nothing happens when it is already gone. */
    async delete(key, { ref } = {}) {
      assertSafeObjectKey(key);
      try { await bucket().delete(idOf(ref)); } catch (error) { if (!/File not found|FileNotFound/i.test(String(error?.message))) throw error; }
    }
  };
}

/**
 * The provider for a capture setting (settings.storage: auto, s3 or gridfs). Explicit choices never switch provider.
 * `providers` replaces the default S3 and GridFS providers (tests).
 */
function selectStorage(settings, providers = {}) {
  const s3 = providers.s3 || s3Storage();
  const gridfs = providers.gridfs || gridfsStorage();
  const choice = settings?.storage;
  const unavailable = (message) => new CaptureStorageError('CAPTURE_STORAGE_UNAVAILABLE', message);
  if (choice === 's3') { if (s3.usable()) return s3; throw unavailable('CLONE_CAPTURE_STORAGE is s3 but S3 is not configured.'); }
  if (choice === 'gridfs') { if (gridfs.usable()) return gridfs; throw unavailable('CLONE_CAPTURE_STORAGE is gridfs but the database is not connected.'); }
  if (choice === 'auto') {
    if (s3.usable()) return s3;
    if (gridfs.usable()) return gridfs;
    throw unavailable('No capture storage is usable: S3 is not configured and the database is not connected.');
  }
  throw unavailable(`Unknown capture storage "${String(choice)}".`);
}

/** The provider a stored capture was written to (by its record's provider name). Never another one. */
function storageFor(providerName, providers = {}) {
  const provider = providerName === 's3' ? (providers.s3 || s3Storage()) : providerName === 'gridfs' ? (providers.gridfs || gridfsStorage()) : null;
  if (!provider) throw new CaptureStorageError('CAPTURE_STORAGE_UNAVAILABLE', `The capture was stored with an unknown provider "${String(providerName)}".`);
  if (!provider.usable()) throw new CaptureStorageError('CAPTURE_STORAGE_UNAVAILABLE', `The capture is stored in ${providerName}, which is not available now.`, { permanent: false });
  return provider;
}

module.exports = {
  CaptureStorageError, ROOT, GRIDFS_BUCKET, ATTEMPT_ID,
  assertSafeObjectKey, capturePrefix, attemptPrefix, partObjectKey, manifestObjectKey, intentObjectKey, physicalObjectId,
  s3Storage, gridfsStorage, selectStorage, storageFor
};
