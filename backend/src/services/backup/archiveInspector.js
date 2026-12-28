// Reads a gzip-compressed mongodump archive from start to end without holding it in memory, and proves it is whole.
//
// `mongorestore --dryRun` is no integrity check: it reads only the archive's prelude, and exits 0 for archives that are truncated or
// corrupted. This reader walks the real format of the MongoDB Database Tools archive (common/archive in mongo-tools):
//   magic 0x8199e26d | prelude: a header document, one metadata document per collection, then the terminator 0xffffffff |
//   body: blocks of { namespace header document, BSON documents..., terminator }, where the last header of a collection has EOF=true and
//   carries the CRC-64 (ECMA, as Go's hash/crc64 computes it) of every document of that collection.
// It checks the magic number, that every document is complete BSON, that every collection ends with its EOF block, and that each CRC
// matches; it counts the documents of each collection and keeps the index definitions from the prelude. Optionally it hands back a few
// documents of each collection as raw BSON (for the restore check to compare byte for byte); those never leave the process.
const fs = require('fs');
const zlib = require('zlib');
const { BSON } = require('mongoose').mongo; // mongoose is a direct dependency; its driver's BSON is the one the app already uses

const MAGIC = 0x8199e26d;
const TERMINATOR = -1;
const MAX_BSON = 48 * 1024 * 1024; // a document is at most 16 MiB; anything far larger is corruption, not data

class ArchiveError extends Error {
  constructor(message) { super(message); this.name = 'ArchiveError'; this.code = 'BACKUP_ARCHIVE_INVALID'; this.recoverable = true; }
}

/* CRC-64/ECMA-182, reflected, as Go's hash/crc64 with crc64.ECMA: two 32-bit halves keep it fast without BigInt. */
const TABLE_HI = new Uint32Array(256);
const TABLE_LO = new Uint32Array(256);
(() => {
  const POLY_HI = 0xc96c5795; const POLY_LO = 0xd7870f42;
  for (let i = 0; i < 256; i += 1) {
    let hi = 0; let lo = i;
    for (let bit = 0; bit < 8; bit += 1) {
      const carry = lo & 1;
      lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0;
      hi >>>= 1;
      if (carry) { hi = (hi ^ POLY_HI) >>> 0; lo = (lo ^ POLY_LO) >>> 0; }
    }
    TABLE_HI[i] = hi; TABLE_LO[i] = lo;
  }
})();

class Crc64 {
  constructor() { this.hi = 0; this.lo = 0; }
  update(buffer) {
    let hi = ~this.hi >>> 0; let lo = ~this.lo >>> 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const index = (lo ^ buffer[i]) & 0xff;
      lo = (((lo >>> 8) | ((hi & 0xff) << 24)) ^ TABLE_LO[index]) >>> 0;
      hi = ((hi >>> 8) ^ TABLE_HI[index]) >>> 0;
    }
    this.hi = ~hi >>> 0; this.lo = ~lo >>> 0;
    return this;
  }
  hex() { return this.hi.toString(16).padStart(8, '0') + this.lo.toString(16).padStart(8, '0'); }
}

const longToHex = (value) => {
  if (value === null || value === undefined) return '0000000000000000';
  if (typeof value === 'number') return BigInt.asUintN(64, BigInt(value)).toString(16).padStart(16, '0');
  if (typeof value === 'bigint') return BigInt.asUintN(64, value).toString(16).padStart(16, '0');
  // bson Long
  return ((value.high >>> 0).toString(16).padStart(8, '0') + (value.low >>> 0).toString(16).padStart(8, '0'));
};

/** Pulls exact byte counts out of a stream of chunks. */
class ByteReader {
  constructor(iterator) { this.iterator = iterator; this.chunks = []; this.length = 0; this.offset = 0; this.done = false; }
  async fill(count) {
    while (this.length < count && !this.done) {
      const next = await this.iterator.next();
      if (next.done) { this.done = true; break; }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (chunk.length) { this.chunks.push(chunk); this.length += chunk.length; }
    }
    return this.length >= count;
  }
  take(count) {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const head = this.chunks[0];
      const n = Math.min(head.length, count - written);
      head.copy(out, written, 0, n);
      written += n;
      if (n === head.length) this.chunks.shift(); else this.chunks[0] = head.subarray(n);
    }
    this.length -= count; this.offset += count;
    return out;
  }
  async read(count) { if (!(await this.fill(count))) return null; return this.take(count); }
  async atEnd() { return !(await this.fill(1)); }
}

async function readItem(reader, where) {
  const sizeBytes = await reader.read(4);
  if (!sizeBytes) throw new ArchiveError(`The archive ends early (${where}, at byte ${reader.offset} of the uncompressed archive).`);
  const size = sizeBytes.readInt32LE(0);
  if (size === TERMINATOR) return null;
  if (size < 5 || size > MAX_BSON) throw new ArchiveError(`The archive is corrupt: a document claims ${size} bytes (${where}, at byte ${reader.offset - 4}).`);
  const rest = await reader.read(size - 4);
  if (!rest) throw new ArchiveError(`The archive ends inside a document (${where}, at byte ${reader.offset}).`);
  const raw = Buffer.concat([sizeBytes, rest]);
  if (raw[size - 1] !== 0) throw new ArchiveError(`The archive is corrupt: a document does not end where its size says (${where}, at byte ${reader.offset - size}).`);
  return raw;
}

function parseDocument(raw, where) {
  try { return BSON.deserialize(raw, { promoteLongs: false, promoteValues: true }); } catch (error) {
    throw new ArchiveError(`The archive is corrupt: a document is not valid BSON (${where}): ${error.message}`);
  }
}

function indexSummary(index) {
  return {
    name: index.name,
    key: index.key,
    ...(index.unique ? { unique: true } : {}),
    ...(index.sparse ? { sparse: true } : {}),
    ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
    ...(index.expireAfterSeconds !== undefined ? { expireAfterSeconds: Number(index.expireAfterSeconds) } : {})
  };
}

/**
 * Reads a gzip mongodump archive. `source` is a file path or a readable stream. Returns
 *   { header, collections: [{ namespace, db, name, type, documents, crc64, indexes, options }], totalDocuments, uncompressedBytes }
 * and, when `samples` > 0, `samples: Map(namespace -> [raw BSON Buffer])` holding up to that many evenly spread documents per collection.
 * Throws ArchiveError for anything incomplete or corrupt.
 */
async function inspectArchive(source, { samples = 0, expectedCounts = null } = {}) {
  const input = typeof source === 'string' ? fs.createReadStream(source) : source;
  const gunzip = zlib.createGunzip();
  const stream = input.pipe(gunzip);
  input.on('error', (error) => gunzip.destroy(error));
  let gzipError = null;
  stream.on('error', (error) => { gzipError = error; });
  const reader = new ByteReader(stream[Symbol.asyncIterator]());
  try {
    const magic = await reader.read(4);
    if (!magic) throw new ArchiveError('The archive is empty.');
    if (magic.readUInt32LE(0) !== MAGIC) throw new ArchiveError('This is not a mongodump archive (wrong magic number).');

    const headerRaw = await readItem(reader, 'archive header');
    if (!headerRaw) throw new ArchiveError('The archive has no header.');
    const header = parseDocument(headerRaw, 'archive header');
    const collections = new Map();
    for (;;) {
      const raw = await readItem(reader, 'collection list');
      if (!raw) break;
      const meta = parseDocument(raw, 'collection list');
      const namespace = `${meta.db}.${meta.collection}`;
      let parsed = {};
      try { parsed = meta.metadata ? JSON.parse(meta.metadata) : {}; } catch { throw new ArchiveError(`The archive is corrupt: the metadata of ${namespace} is not readable.`); }
      // The metadata is extended JSON; turn {"$numberInt":"1"} and friends into plain values for the index summary.
      const plain = parsed.indexes ? BSON.EJSON.parse(JSON.stringify(parsed.indexes), { relaxed: true }) : [];
      const options = parsed.options ? BSON.EJSON.parse(JSON.stringify(parsed.options), { relaxed: true }) : {};
      collections.set(namespace, {
        namespace, db: meta.db, name: meta.collection, type: meta.type || 'collection',
        documents: 0, crc: new Crc64(), crc64: null, ended: false, indexes: plain.map(indexSummary), options, seen: 0, sample: []
      });
    }

    let totalDocuments = 0;
    while (!(await reader.atEnd())) {
      const raw = await readItem(reader, 'collection data');
      if (!raw) throw new ArchiveError('The archive is corrupt: an empty block where a collection header belongs.');
      const block = parseDocument(raw, 'block header');
      const namespace = `${block.db}.${block.collection}`;
      let entry = collections.get(namespace);
      if (!entry) { // data for a namespace the prelude did not list (mongodump lists them all; be strict)
        throw new ArchiveError(`The archive is corrupt: data for ${namespace}, which its collection list does not name.`);
      }
      if (entry.ended) throw new ArchiveError(`The archive is corrupt: data for ${namespace} after its end marker.`);
      if (block.EOF) {
        const end = await readItem(reader, `end of ${namespace}`);
        if (end) throw new ArchiveError(`The archive is corrupt: documents after the end marker of ${namespace}.`);
        const stored = longToHex(block.CRC);
        const computed = entry.documents ? entry.crc.hex() : '0000000000000000';
        if (stored !== computed) throw new ArchiveError(`The archive is corrupt: the checksum of ${namespace} does not match its documents (CRC-64 ${computed}, archive says ${stored}).`);
        entry.crc64 = computed;
        entry.ended = true;
        continue;
      }
      for (;;) {
        const doc = await readItem(reader, `documents of ${namespace}`);
        if (!doc) break;
        entry.crc.update(doc);
        entry.documents += 1;
        totalDocuments += 1;
        if (samples > 0) keepSample(entry, doc, samples, expectedCounts?.[namespace]);
      }
    }
    if (gzipError) throw new ArchiveError(`The archive is not valid gzip: ${gzipError.message}`);
    const unfinished = [...collections.values()].filter((entry) => !entry.ended && entry.type !== 'view' && entry.type !== 'timeseries');
    if (unfinished.length) throw new ArchiveError(`The archive is incomplete: ${unfinished.map((entry) => entry.namespace).join(', ')} never reached its end marker.`);

    const result = {
      header: { version: String(header.version || ''), serverVersion: String(header.server_version || ''), toolVersion: String(header.tool_version || '') },
      collections: [...collections.values()].map(({ namespace, db, name, type, documents, crc64, indexes, options }) => ({ namespace, db, name, type, documents, crc64: crc64 || '0000000000000000', indexes, options })),
      totalDocuments,
      uncompressedBytes: reader.offset
    };
    if (samples > 0) result.samples = new Map([...collections.values()].map((entry) => [entry.namespace, entry.sample]));
    return result;
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    if (gzipError || /incorrect header|unexpected end|invalid|zlib|unknown compression/i.test(error.message)) {
      throw new ArchiveError(`The archive is not valid gzip: ${(gzipError || error).message}`);
    }
    throw error;
  } finally {
    input.destroy?.();
    stream.destroy?.();
  }
}

// Evenly spread samples when the count is known (restore check); otherwise the first ones (backup check).
function keepSample(entry, doc, limit, expected) {
  entry.seen += 1;
  if (expected && expected > limit) {
    const stride = expected / limit;
    if (entry.sample.length < limit && entry.seen - 1 >= Math.floor(entry.sample.length * stride)) entry.sample.push(doc);
  } else if (entry.sample.length < limit) {
    entry.sample.push(doc);
  }
}

module.exports = { inspectArchive, ArchiveError, Crc64 };
