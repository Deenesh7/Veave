// The manifest that describes one backup. It never holds credentials or document contents: only names, counts, sizes, checksums, index
// definitions and versions. A restore refuses any manifest that does not pass validateManifest.
const FORMAT_VERSION = 1;
const SUPPORTED_FORMAT_VERSIONS = [1];
const SUPPORTED_ARCHIVE_VERSIONS = ['0.1']; // the mongodump archive format version written by Database Tools 100.x
const TYPES = ['scheduled', 'manual', 'pre-restore'];

class ManifestError extends Error {
  constructor(message) { super(message); this.name = 'ManifestError'; this.code = 'BACKUP_MANIFEST_INVALID'; this.recoverable = false; }
}

const isDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.endsWith('Z');
const isHex = (value, length) => typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`).test(value);

/** Lists what is wrong with a manifest (empty when it is valid). */
function manifestProblems(manifest) {
  const problems = [];
  const need = (condition, message) => { if (!condition) problems.push(message); };
  if (!manifest || typeof manifest !== 'object') return ['the manifest is not an object'];
  need(SUPPORTED_FORMAT_VERSIONS.includes(manifest.formatVersion), `unsupported manifest format version ${manifest.formatVersion} (this tool reads ${SUPPORTED_FORMAT_VERSIONS.join(', ')})`);
  need(/^\d{8}T\d{6}Z-[a-z0-9]{8}$/.test(manifest.backupId || ''), 'backupId is missing or malformed');
  need(TYPES.includes(manifest.type), `type must be one of ${TYPES.join(', ')}`);
  need(isDate(manifest.createdAt), 'createdAt must be a UTC timestamp');
  need(isDate(manifest.completedAt), 'completedAt must be a UTC timestamp');
  need(isDate(manifest.retainUntil), 'retainUntil must be a UTC timestamp');
  need(typeof manifest.database?.name === 'string' && manifest.database.name.length > 0, 'database.name is missing');
  need(!/@|:\/\//.test(JSON.stringify(manifest.database || {})), 'database must not contain a connection string or credentials');
  need(manifest.format?.tool === 'mongodump' && manifest.format?.compression === 'gzip', 'format must be a gzip mongodump archive');
  need(SUPPORTED_ARCHIVE_VERSIONS.includes(manifest.format?.archiveVersion), `unsupported archive version ${manifest.format?.archiveVersion}`);
  need(typeof manifest.mongo?.serverVersion === 'string' && /^\d+\.\d+/.test(manifest.mongo.serverVersion), 'mongo.serverVersion is missing');
  need(typeof manifest.mongo?.toolsVersion === 'string' && /^\d+\.\d+/.test(manifest.mongo.toolsVersion), 'mongo.toolsVersion is missing');
  const artifact = manifest.artifact || {};
  need(typeof artifact.bucket === 'string' && artifact.bucket && typeof artifact.key === 'string' && artifact.key.endsWith('/archive.gz'), 'artifact location is missing');
  need(Number.isInteger(artifact.size) && artifact.size > 0, 'artifact.size must be a positive number of bytes');
  need(isHex(artifact.sha256, 64), 'artifact.sha256 must be a SHA-256 hex digest');
  need(typeof artifact.s3Checksum === 'string' && artifact.s3Checksum.length > 0, 'artifact.s3Checksum is missing');
  const contents = manifest.contents || {};
  need(Array.isArray(contents.collections), 'contents.collections must be a list');
  for (const collection of contents.collections || []) {
    need(typeof collection.namespace === 'string' && collection.namespace.includes('.'), 'a collection has no namespace');
    need(Number.isInteger(collection.documents) && collection.documents >= 0, `${collection.namespace}: documents must be a count`);
    need(isHex(collection.crc64, 16), `${collection.namespace}: crc64 is missing`);
    need(Array.isArray(collection.indexes), `${collection.namespace}: indexes must be a list`);
  }
  need(Number.isInteger(contents.totalDocuments) && contents.totalDocuments === (contents.collections || []).reduce((sum, c) => sum + (c.documents || 0), 0), 'contents.totalDocuments does not add up');
  need(['VERIFIED', 'UNVERIFIED'].includes(manifest.status), 'status must be VERIFIED or UNVERIFIED');
  need(manifest.verification && typeof manifest.verification.status === 'string', 'verification is missing');
  if (manifest.status === 'VERIFIED') {
    const checks = manifest.verification?.checks || {};
    for (const check of ['artifactExists', 'artifactNonEmpty', 'checksumGenerated', 'archiveIntegrity', 'metadataValid', 'uploadVerified']) {
      need(checks[check] === true, `a VERIFIED backup must have passed ${check}`);
    }
  }
  return problems;
}

function validateManifest(manifest) {
  const problems = manifestProblems(manifest);
  if (problems.length) throw new ManifestError(`The backup manifest is not valid: ${problems.join('; ')}.`);
  return manifest;
}

module.exports = { FORMAT_VERSION, SUPPORTED_ARCHIVE_VERSIONS, TYPES, manifestProblems, validateManifest, ManifestError };
