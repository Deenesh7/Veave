const { createHash } = require('node:crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');

let client;

function isConfigured() {
  return Boolean(String(process.env.S3_BUCKET || '').trim());
}

function getClient() {
  if (!client) {
    client = new S3Client({
      region: process.env.S3_REGION || process.env.AWS_REGION || 'us-east-1',
      ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT } : {}),
      ...(String(process.env.S3_FORCE_PATH_STYLE || '').toLowerCase() === 'true' ? { forcePathStyle: true } : {})
    });
  }
  return client;
}

function contentTypeForPath(filePath = '') {
  const extension = String(filePath).split('.').pop()?.toLowerCase();
  return ({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif', woff: 'font/woff',
    woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf',
    js: 'text/javascript', jsx: 'text/javascript', ts: 'text/typescript', tsx: 'text/typescript',
    css: 'text/css', html: 'text/html', json: 'application/json', md: 'text/markdown', txt: 'text/plain',
    // Files attached to an edit and linked from a word: the stored object must carry its real type.
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf', epub: 'application/epub+zip', zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
    mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', csv: 'text/csv', xml: 'application/xml'
  })[extension] || 'application/octet-stream';
}

async function bodyToBuffer(body) {
  if (!body) throw new Error('S3 returned an empty object body.');
  if (typeof body.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray());
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function bufferForFile(file) {
  return file.encoding === 'base64'
    ? Buffer.from(String(file.content || ''), 'base64')
    : Buffer.from(String(file.content || ''), 'utf8');
}

async function uploadFile(file) {
  if (!isConfigured()) throw new Error('S3_BUCKET must be configured before project files can be persisted.');
  const body = bufferForFile(file);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const prefix = String(process.env.S3_PREFIX || 'veave/blobs').replace(/^\/+|\/+$/g, '');
  const key = `${prefix}/sha256/${sha256.slice(0, 2)}/${sha256}`;
  const contentType = contentTypeForPath(file.path);
  const params = {
    Bucket: process.env.S3_BUCKET,
    Key: key,
    Body: body,
    ContentType: contentType,
    Metadata: { sha256, path: encodeURIComponent(String(file.path || '').slice(0, 500)) },
    ...(process.env.S3_SERVER_SIDE_ENCRYPTION ? { ServerSideEncryption: process.env.S3_SERVER_SIDE_ENCRYPTION } : {})
  };
  const result = body.length > 5 * 1024 * 1024
    ? await new Upload({ client: getClient(), params, queueSize: 4, partSize: 5 * 1024 * 1024, leavePartsOnError: false }).done()
    : await getClient().send(new PutObjectCommand(params));
  return {
    provider: 's3',
    bucket: process.env.S3_BUCKET,
    key,
    etag: result.ETag || null,
    versionId: result.VersionId || null,
    sha256,
    size: body.length,
    contentType
  };
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

const BLOB_CONCURRENCY = Math.max(1, Number.parseInt(process.env.S3_BLOB_CONCURRENCY, 10) || 32);

async function dehydrateFiles(files = []) {
  return mapPool(files, BLOB_CONCURRENCY, async (file) => {
    const raw = file?.toObject ? file.toObject() : file;
    if (!raw?.content && raw?.blob?.provider === 's3') return { ...raw };
    if (raw?.blob?.provider === 's3' && raw.blob.sha256 === createHash('sha256').update(bufferForFile(raw)).digest('hex')) {
      return { ...raw, content: '' };
    }
    const blob = await uploadFile(raw);
    return { ...raw, content: '', blob };
  });
}

// A stored file is named by the hash of its content, so what a key holds never changes. Files that were read once are kept in memory
// (most recently used first, up to S3_BLOB_CACHE_MB, default 512), and a file asked for twice at once is fetched once. Opening a site, selecting
// an element or saving used to download every file of the site from S3 again each time (about 20 seconds for a site with large pictures).
const CACHE_LIMIT = Math.max(0, Number.parseInt(process.env.S3_BLOB_CACHE_MB, 10) >= 0 ? Number.parseInt(process.env.S3_BLOB_CACHE_MB, 10) : 512) * 1024 * 1024;
const blobCache = new Map();   // `${bucket}/${key}|${encoding}` -> content string
const blobFetches = new Map(); // the same key -> the fetch in progress
let blobCacheBytes = 0;

function remember(cacheKey, content) {
  if (!CACHE_LIMIT || content.length > CACHE_LIMIT / 4) return;
  if (blobCache.has(cacheKey)) { blobCacheBytes -= blobCache.get(cacheKey).length; blobCache.delete(cacheKey); }
  blobCache.set(cacheKey, content);
  blobCacheBytes += content.length;
  for (const oldest of blobCache.keys()) {
    if (blobCacheBytes <= CACHE_LIMIT) break;
    blobCacheBytes -= blobCache.get(oldest).length;
    blobCache.delete(oldest);
  }
}

function clearBlobCache() { blobCache.clear(); blobFetches.clear(); blobCacheBytes = 0; }

async function hydrateFile(file) {
  if (file?.content || file?.blob?.provider !== 's3') return { ...file };
  const cacheKey = `${file.blob.bucket}/${file.blob.key}|${file.encoding === 'base64' ? 'b' : 'u'}`;
  if (blobCache.has(cacheKey)) {
    const hit = blobCache.get(cacheKey);
    blobCache.delete(cacheKey); blobCache.set(cacheKey, hit); // most recently used
    return { ...file, content: hit };
  }
  if (!blobFetches.has(cacheKey)) {
    const fetching = fetchBlob(file).then((content) => { remember(cacheKey, content); return content; }).finally(() => blobFetches.delete(cacheKey));
    blobFetches.set(cacheKey, fetching);
  }
  return { ...file, content: await blobFetches.get(cacheKey) };
}

async function fetchBlob(file) {
  let result;
  try {
    result = await getClient().send(new GetObjectCommand({ Bucket: file.blob.bucket, Key: file.blob.key }));
  } catch (error) {
    // The stored copy is gone (the bucket was removed or renamed, or the object was deleted): say so, instead of a bare server error.
    if (['NoSuchBucket', 'NoSuchKey', 'NotFound'].includes(error?.name) || error?.$metadata?.httpStatusCode === 404) {
      const { AppError } = require('../../utils/errors');
      const missing = new AppError(`This project's files are no longer in storage (${error.name === 'NoSuchBucket' ? `the bucket "${file.blob.bucket}" does not exist` : `${file.path} was not found`}), so it cannot be opened or edited. Restore the files, or point S3_BUCKET at the bucket they were saved in.`, 424);
      missing.code = 'PROJECT_FILES_MISSING';
      throw missing;
    }
    throw error;
  }
  const body = await bodyToBuffer(result.Body);
  const sha256 = createHash('sha256').update(body).digest('hex');
  if (file.blob.sha256 && sha256 !== file.blob.sha256) throw new Error(`S3 asset integrity check failed for ${file.path}.`);
  return body.toString(file.encoding === 'base64' ? 'base64' : 'utf8');
}

async function hydrateFiles(files = []) {
  return mapPool(files, BLOB_CONCURRENCY, (file) => hydrateFile(file.toObject ? file.toObject() : file));
}

const objectKey = (name) => `${String(process.env.S3_PREFIX || 'veave/blobs').replace(/^\/+|\/+$/g, '').replace(/\/blobs$/, '')}/${String(name).replace(/^\/+/, '')}`;

/** Writes (or replaces) one object at a NAME the caller can compute again later (unlike uploadFile, whose key is the content's hash). */
async function putNamedObject(name, body, contentType = 'application/octet-stream') {
  if (!isConfigured()) throw new Error('S3_BUCKET must be configured.');
  await getClient().send(new PutObjectCommand({
    Bucket: process.env.S3_BUCKET, Key: objectKey(name), Body: Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'), ContentType: contentType,
    ...(process.env.S3_SERVER_SIDE_ENCRYPTION ? { ServerSideEncryption: process.env.S3_SERVER_SIDE_ENCRYPTION } : {})
  }));
}

/** Reads an object written with putNamedObject. Returns null when it does not exist; other errors are thrown. */
async function getNamedObject(name) {
  if (!isConfigured()) return null;
  try {
    const result = await getClient().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: objectKey(name) }));
    return await bodyToBuffer(result.Body);
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404 || /NoSuchKey/.test(String(error?.message))) return null;
    throw error;
  }
}

/** The stored size and type of an object written with putNamedObject, or null when it does not exist (used to verify an upload). */
async function headNamedObject(name) {
  if (!isConfigured()) return null;
  try {
    const result = await getClient().send(new HeadObjectCommand({ Bucket: process.env.S3_BUCKET, Key: objectKey(name) }));
    return { size: Number.isFinite(result.ContentLength) ? result.ContentLength : null, contentType: result.ContentType || null };
  } catch (error) {
    if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/** Stores a JSON value as one content-addressed object and returns the blob reference to keep in the database. */
async function putJson(name, value) {
  return uploadFile({ path: `${name}.json`, encoding: 'utf8', content: JSON.stringify(value) });
}

/** Reads back a value stored with putJson. */
async function getJson(blob) {
  const file = await hydrateFile({ blob, content: '', encoding: 'utf8' });
  return JSON.parse(file.content);
}

function setClientForTests(value) {
  client = value;
  clearBlobCache();
}

/** Removes an object written with putNamedObject (nothing happens when it is already gone). */
async function deleteNamedObject(name) {
  if (!isConfigured()) return;
  try { await getClient().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: objectKey(name) })); } catch (error) { if (!/NoSuchKey|NotFound/i.test(String(error?.name || error?.message))) throw error; }
}

module.exports = { putNamedObject, getNamedObject, headNamedObject, deleteNamedObject, isConfigured, putJson, getJson, uploadFile, dehydrateFiles, hydrateFile, hydrateFiles, contentTypeForPath, setClientForTests };
