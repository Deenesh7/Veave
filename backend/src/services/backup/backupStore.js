// Off-host storage of database backups in S3.
//
// Layout under BACKUP_S3_PREFIX:   <prefix>/<YYYY>/<MM>/<DD>/<backupId>/archive.gz   and   .../manifest.json
// The manifest is written last, and only after the archive was uploaded and verified, so a manifest's presence marks a complete backup;
// an archive without a manifest is an interrupted upload (pruned later by retention, never restored).
//
// Integrity: every part (or the single object) is sent with its SHA-256, which S3 checks on arrival and refuses on mismatch; afterwards the
// object's size and its S3 checksum (full or composite) are read back and compared. Writes are conditional (If-None-Match: *), so an
// existing backup is never overwritten. A failed multipart upload is aborted. Objects are always written with server-side encryption.
// Credentials come from the AWS SDK's default chain (an EC2 instance role in production); this module never reads access keys itself.
const fs = require('fs');
const crypto = require('crypto');
const {
  S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand, ListMultipartUploadsCommand
} = require('@aws-sdk/client-s3');

class StoreError extends Error {
  constructor(message, { recoverable = true, code = 'BACKUP_STORE_FAILED', cause } = {}) {
    super(message); this.name = 'StoreError'; this.code = code; this.recoverable = recoverable; if (cause) this.cause = cause;
  }
}

const BACKUP_ID = /^\d{8}T\d{6}Z-[a-z0-9]{8}$/;
const NOT_RECOVERABLE = new Set(['AccessDenied', 'NoSuchBucket', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'AllAccessDisabled', 'KMS.NotFoundException', 'InvalidArgument']);

let injectedClient = null;
/** Tests hand in a stand-in client; production uses the SDK client with the default credential chain. */
function setClientForTests(client) { injectedClient = client; }

function wrap(error, what) {
  if (error instanceof StoreError) return error;
  const name = error?.name || error?.Code || 'Error';
  const status = error?.$metadata?.httpStatusCode;
  return new StoreError(`${what} failed: ${name}${error?.message && error.message !== name ? ` (${error.message})` : ''}`, {
    recoverable: !NOT_RECOVERABLE.has(name) && status !== 403, code: name === 'PreconditionFailed' || status === 412 ? 'BACKUP_EXISTS' : 'BACKUP_STORE_FAILED', cause: error
  });
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest();

function createStore(storage) {
  const client = injectedClient || new S3Client({
    ...(storage.region ? { region: storage.region } : {}),
    ...(storage.endpoint ? { endpoint: storage.endpoint } : {}),
    ...(storage.forcePathStyle ? { forcePathStyle: true } : {})
  });
  const encryption = { ServerSideEncryption: storage.sse, ...(storage.sse === 'aws:kms' && storage.kmsKeyId ? { SSEKMSKeyId: storage.kmsKeyId } : {}) };
  const send = async (command, what) => { try { return await client.send(command); } catch (error) { throw wrap(error, what); } };

  const folderFor = (backupId) => {
    if (!BACKUP_ID.test(backupId)) throw new StoreError(`"${backupId}" is not a backup ID (expected e.g. 20260101T020000Z-ab12cd34).`, { recoverable: false, code: 'BACKUP_ID_INVALID' });
    return `${storage.prefix}/${backupId.slice(0, 4)}/${backupId.slice(4, 6)}/${backupId.slice(6, 8)}/${backupId}`;
  };
  const keys = (backupId) => { const folder = folderFor(backupId); return { folder, archive: `${folder}/archive.gz`, manifest: `${folder}/manifest.json` }; };

  async function exists(key) {
    try { await client.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: key })); return true; } catch (error) {
      if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return false;
      throw wrap(error, `Checking s3://${storage.bucket}/${key}`);
    }
  }

  /** Uploads a local file to `key` without overwriting anything; returns { key, size, versionId, etag, checksum, partCount }. */
  async function uploadFile(file, key, { sha256Hex, signal } = {}) {
    if (await exists(key)) throw new StoreError(`s3://${storage.bucket}/${key} already exists; a backup is never overwritten.`, { recoverable: false, code: 'BACKUP_EXISTS' });
    const size = fs.statSync(file).size;
    const metadata = sha256Hex ? { sha256: sha256Hex } : {};
    if (size <= storage.partSize) {
      const body = fs.readFileSync(file);
      const digest = sha256(body).toString('base64');
      const result = await send(new PutObjectCommand({
        Bucket: storage.bucket, Key: key, Body: body, ContentLength: size, ContentType: 'application/gzip', Metadata: metadata,
        ChecksumAlgorithm: 'SHA256', ChecksumSHA256: digest, IfNoneMatch: '*', ...encryption
      }), `Uploading s3://${storage.bucket}/${key}`);
      return { key, size, versionId: result.VersionId || null, etag: result.ETag || null, checksum: digest, partCount: 1 };
    }
    const created = await send(new CreateMultipartUploadCommand({
      Bucket: storage.bucket, Key: key, ContentType: 'application/gzip', Metadata: metadata, ChecksumAlgorithm: 'SHA256', ...encryption
    }), `Starting the upload of s3://${storage.bucket}/${key}`);
    const uploadId = created.UploadId;
    try {
      const parts = [];
      const digests = [];
      const handle = fs.openSync(file, 'r');
      try {
        for (let offset = 0, number = 1; offset < size; offset += storage.partSize, number += 1) {
          if (signal?.aborted) throw new StoreError('The upload was cancelled.');
          const length = Math.min(storage.partSize, size - offset);
          const body = Buffer.allocUnsafe(length);
          fs.readSync(handle, body, 0, length, offset);
          const digest = sha256(body);
          const result = await send(new UploadPartCommand({
            Bucket: storage.bucket, Key: key, UploadId: uploadId, PartNumber: number, Body: body, ContentLength: length,
            ChecksumAlgorithm: 'SHA256', ChecksumSHA256: digest.toString('base64')
          }), `Uploading part ${number} of s3://${storage.bucket}/${key}`);
          parts.push({ PartNumber: number, ETag: result.ETag, ChecksumSHA256: digest.toString('base64') });
          digests.push(digest);
        }
      } finally { fs.closeSync(handle); }
      const result = await send(new CompleteMultipartUploadCommand({
        Bucket: storage.bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts }, IfNoneMatch: '*'
      }), `Finishing the upload of s3://${storage.bucket}/${key}`);
      // S3's composite checksum of a multipart object: SHA-256 of the parts' binary digests, then "-<number of parts>".
      const checksum = `${sha256(Buffer.concat(digests)).toString('base64')}-${parts.length}`;
      return { key, size, versionId: result.VersionId || null, etag: result.ETag || null, checksum, partCount: parts.length };
    } catch (error) {
      await client.send(new AbortMultipartUploadCommand({ Bucket: storage.bucket, Key: key, UploadId: uploadId })).catch(() => {});
      throw error;
    }
  }

  /** Reads the object back (metadata only) and proves it is the one uploaded. */
  async function verifyUpload(upload, sha256Hex) {
    const head = await send(new HeadObjectCommand({ Bucket: storage.bucket, Key: upload.key, ChecksumMode: 'ENABLED', ...(upload.versionId ? { VersionId: upload.versionId } : {}) }), `Checking s3://${storage.bucket}/${upload.key}`);
    const problems = [];
    if (Number(head.ContentLength) !== upload.size) problems.push(`size ${head.ContentLength} instead of ${upload.size}`);
    if (head.ChecksumSHA256 && head.ChecksumSHA256 !== upload.checksum) problems.push('the S3 checksum differs from the uploaded one');
    if (!head.ChecksumSHA256) problems.push('S3 reports no SHA-256 checksum for the object');
    if (sha256Hex && head.Metadata?.sha256 && head.Metadata.sha256 !== sha256Hex) problems.push('the stored SHA-256 differs');
    if (!head.ServerSideEncryption) problems.push('the object is not encrypted at rest');
    if (problems.length) throw new StoreError(`The uploaded backup s3://${storage.bucket}/${upload.key} does not match: ${problems.join('; ')}.`, { code: 'BACKUP_UPLOAD_MISMATCH' });
    return { size: Number(head.ContentLength), checksum: head.ChecksumSHA256, encryption: head.ServerSideEncryption, versionId: head.VersionId || upload.versionId || null };
  }

  async function putManifest(manifest) {
    const { manifest: key } = keys(manifest.backupId);
    const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const result = await send(new PutObjectCommand({
      Bucket: storage.bucket, Key: key, Body: body, ContentLength: body.length, ContentType: 'application/json',
      ChecksumAlgorithm: 'SHA256', ChecksumSHA256: sha256(body).toString('base64'), IfNoneMatch: '*', ...encryption
    }), `Writing the manifest s3://${storage.bucket}/${key}`);
    return { key, versionId: result.VersionId || null };
  }

  async function bodyBuffer(body) {
    if (typeof body?.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray());
    const chunks = []; for await (const chunk of body) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks);
  }

  async function getManifest(backupId) {
    const { manifest: key } = keys(backupId);
    let result;
    try { result = await client.send(new GetObjectCommand({ Bucket: storage.bucket, Key: key })); } catch (error) {
      if (error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) {
        throw new StoreError(`There is no manifest for backup ${backupId}: it does not exist, or its upload never finished.`, { recoverable: false, code: 'BACKUP_NOT_FOUND' });
      }
      throw wrap(error, `Reading the manifest of ${backupId}`);
    }
    const text = (await bodyBuffer(result.Body)).toString('utf8');
    try { return JSON.parse(text); } catch { throw new StoreError(`The manifest of backup ${backupId} is not valid JSON.`, { recoverable: false, code: 'BACKUP_MANIFEST_INVALID' }); }
  }

  /** Streams the archive into a local file (owner-only) while hashing it; returns { size, sha256 }. */
  async function downloadArchive(manifest, file) {
    const result = await send(new GetObjectCommand({ Bucket: storage.bucket, Key: manifest.artifact.key, ...(manifest.artifact.versionId ? { VersionId: manifest.artifact.versionId } : {}) }), `Downloading backup ${manifest.backupId}`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    const out = fs.createWriteStream(file, { mode: 0o600 });
    try {
      for await (const chunk of result.Body) { const buffer = Buffer.from(chunk); hash.update(buffer); size += buffer.length; if (!out.write(buffer)) await new Promise((resolve) => out.once('drain', resolve)); }
    } catch (error) { out.destroy(); throw wrap(error, `Downloading backup ${manifest.backupId}`); }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    return { size, sha256: hash.digest('hex') };
  }

  async function listKeys(prefix) {
    const found = [];
    let token;
    do {
      const page = await send(new ListObjectsV2Command({ Bucket: storage.bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }), `Listing s3://${storage.bucket}/${prefix}`);
      for (const item of page.Contents || []) found.push({ key: item.Key, size: Number(item.Size || 0), lastModified: item.LastModified ? new Date(item.LastModified) : null });
      token = page.IsTruncated ? page.NextContinuationToken : null;
    } while (token);
    return found;
  }

  /** Every backup folder: { backupId, manifestKey|null, archiveKey|null, lastModified }. `day` (YYYY-MM-DD) narrows the listing. */
  async function listBackups({ day } = {}) {
    const prefix = day ? `${storage.prefix}/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}/` : `${storage.prefix}/`;
    const byId = new Map();
    for (const item of await listKeys(prefix)) {
      const match = /\/(\d{8}T\d{6}Z-[a-z0-9]{8})\/(archive\.gz|manifest\.json)$/.exec(item.key);
      if (!match) continue;
      const entry = byId.get(match[1]) || { backupId: match[1], manifestKey: null, archiveKey: null, lastModified: null };
      if (match[2] === 'manifest.json') entry.manifestKey = item.key; else entry.archiveKey = item.key;
      if (!entry.lastModified || (item.lastModified && item.lastModified > entry.lastModified)) entry.lastModified = item.lastModified;
      byId.set(match[1], entry);
    }
    return [...byId.values()].sort((a, b) => a.backupId.localeCompare(b.backupId));
  }

  /** Removes a backup: the manifest first (it stops being a backup at once), then the archive. */
  async function deleteBackup(backupId) {
    const { archive, manifest } = keys(backupId);
    await send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: manifest }), `Deleting the manifest of ${backupId}`);
    await send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: archive }), `Deleting the archive of ${backupId}`);
  }

  async function deleteArchiveOnly(backupId) {
    await send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: keys(backupId).archive }), `Deleting the incomplete archive of ${backupId}`);
  }

  /** Aborts multipart uploads under the prefix that were started before `olderThan` (left behind by a killed process). */
  async function abortStaleUploads(olderThan) {
    let aborted = 0;
    const listed = await send(new ListMultipartUploadsCommand({ Bucket: storage.bucket, Prefix: `${storage.prefix}/` }), 'Listing unfinished uploads');
    for (const upload of listed.Uploads || []) {
      if (upload.Initiated && new Date(upload.Initiated) < olderThan) {
        await send(new AbortMultipartUploadCommand({ Bucket: storage.bucket, Key: upload.Key, UploadId: upload.UploadId }), 'Aborting an unfinished upload');
        aborted += 1;
      }
    }
    return aborted;
  }

  return { keys, exists, uploadFile, verifyUpload, putManifest, getManifest, downloadArchive, listBackups, deleteBackup, deleteArchiveOnly, abortStaleUploads, bucket: storage.bucket };
}

module.exports = { createStore, setClientForTests, StoreError, BACKUP_ID };
