/**
 * Bytes of documents (the uploaded file, page pictures, extracted pictures) go to the platform's object storage (S3, the same bucket the
 * site files use) when it is configured, and to MongoDB GridFS otherwise (local development). An id says where its bytes are:
 * "s3:<key>" or a GridFS ObjectId.
 */
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const s3 = require('../../storage/s3BlobStorage');

const useS3 = () => s3.isConfigured() && process.env.DOCUMENT_STORAGE !== 'gridfs';
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'templateDocuments' });
const contentType = (name) => s3.contentTypeForPath(name);

async function save(buffer, filename, metadata = {}) {
  if (useS3()) {
    const key = `documents/${metadata.documentId || metadata.siteId || 'files'}/${crypto.randomUUID()}-${String(filename || 'file').replace(/[^\w.-]+/g, '_').slice(-80)}`;
    await s3.putNamedObject(key, buffer, contentType(filename));
    return `s3:${key}`;
  }
  return new Promise((resolve, reject) => {
    const stream = bucket().openUploadStream(String(filename || 'file').slice(0, 200), { metadata });
    stream.on('error', reject);
    stream.on('finish', () => resolve(String(stream.id)));
    stream.end(buffer);
  });
}

async function read(id) {
  if (String(id).startsWith('s3:')) {
    const body = await s3.getNamedObject(String(id).slice(3));
    if (!body) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
    return body;
  }
  return new Promise((resolve, reject) => {
    if (!mongoose.isValidObjectId(id)) return reject(Object.assign(new Error('File not found'), { code: 'ENOENT' }));
    const chunks = [];
    const stream = bucket().openDownloadStream(new mongoose.Types.ObjectId(id));
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    return undefined;
  });
}

async function remove(id) {
  if (!id) return;
  if (String(id).startsWith('s3:')) { await s3.deleteNamedObject(String(id).slice(3)).catch(() => {}); return; }
  if (!mongoose.isValidObjectId(id)) return;
  try { await bucket().delete(new mongoose.Types.ObjectId(id)); } catch { /* already gone */ }
}

module.exports = { save, read, remove, useS3 };
