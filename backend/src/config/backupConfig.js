// Settings for database backups and restores (Work Package 1). Everything environment-specific comes from the environment; the policy
// numbers have documented defaults (deploy/ops/BACKUP_AND_RECOVERY.md). Required settings that are missing raise a BackupConfigError
// naming the variable: nothing silently falls back to a guessed bucket, prefix or database.
const os = require('os');

class BackupConfigError extends Error {
  constructor(message) { super(message); this.name = 'BackupConfigError'; this.code = 'BACKUP_CONFIG'; this.recoverable = false; }
}

const text = (env, name) => String(env[name] ?? '').trim();

function integer(env, name, fallback, { min = 0 } = {}) {
  const raw = text(env, name);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min) throw new BackupConfigError(`${name} is "${raw}": it must be a whole number of at least ${min}.`);
  return Number(raw);
}

function flag(env, name, fallback = false) {
  const raw = text(env, name).toLowerCase();
  if (!raw) return fallback;
  if (/^(1|true|yes|on)$/.test(raw)) return true;
  if (/^(0|false|no|off)$/.test(raw)) return false;
  throw new BackupConfigError(`${name} is "${raw}": use true or false.`);
}

function required(env, name, hint) {
  const value = text(env, name);
  if (!value) throw new BackupConfigError(`${name} is not set. ${hint}`);
  return value;
}

const cleanPrefix = (value) => value.replace(/^\/+|\/+$/g, '');

/** The database named in a MongoDB connection string (its path), or null. Never returns credentials. */
function databaseFromUri(uri) {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(String(uri || ''));
  const name = match ? decodeURIComponent(match[1]) : '';
  return name || null;
}

/** host[:port] list of a connection string without user name or password, for manifests and reports. */
function hostsFromUri(uri) {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(String(uri || ''));
  return match ? match[1] : 'unknown';
}

/** Replaces the user and password of every connection string in a text (for logs and error messages). */
function redact(value) {
  return String(value ?? '').replace(/(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/gi, '$1***:***@');
}

function storage(env) {
  const bucket = required(env, 'BACKUP_S3_BUCKET', 'Name the S3 bucket that holds database backups (a dedicated, private bucket is recommended).');
  const prefix = cleanPrefix(required(env, 'BACKUP_S3_PREFIX', 'Name the key prefix for database backups inside BACKUP_S3_BUCKET, for example "database-backups".'));
  if (!prefix || /\.\.|\/\//.test(prefix)) throw new BackupConfigError(`BACKUP_S3_PREFIX "${prefix}" is not a usable key prefix.`);
  // The backups must be clearly apart from the website files: in the asset bucket they need a prefix of their own.
  const assetBucket = text(env, 'S3_BUCKET');
  const assetPrefix = cleanPrefix(text(env, 'S3_PREFIX') || 'veave/blobs');
  if (assetBucket && assetBucket === bucket && (prefix === assetPrefix || prefix.startsWith(`${assetPrefix}/`) || assetPrefix.startsWith(`${prefix}/`))) {
    throw new BackupConfigError(`BACKUP_S3_PREFIX "${prefix}" overlaps the website file prefix "${assetPrefix}" in the same bucket. Use a dedicated bucket or a separate prefix.`);
  }
  const sse = required(env, 'BACKUP_S3_SSE', 'Set it to AES256 or aws:kms: backups are always stored encrypted.');
  if (!['AES256', 'aws:kms'].includes(sse)) throw new BackupConfigError(`BACKUP_S3_SSE is "${sse}": use AES256 or aws:kms.`);
  const partMb = integer(env, 'BACKUP_MULTIPART_PART_MB', 64, { min: 5 }); // S3 refuses parts under 5 MiB (except the last)
  return {
    bucket,
    prefix,
    region: text(env, 'BACKUP_S3_REGION') || text(env, 'S3_REGION') || text(env, 'AWS_REGION') || null,
    endpoint: text(env, 'BACKUP_S3_ENDPOINT') || null,
    forcePathStyle: flag(env, 'BACKUP_S3_FORCE_PATH_STYLE', false),
    sse,
    kmsKeyId: text(env, 'BACKUP_S3_KMS_KEY_ID') || null,
    partSize: partMb * 1024 * 1024
  };
}

function tools(env, prefix) {
  const dir = text(env, `${prefix}TOOLS_DIR`) || text(env, 'BACKUP_TOOLS_DIR') || null;
  const container = text(env, 'BACKUP_TOOLS_CONTAINER') || null;
  if (dir && container) throw new BackupConfigError('Set BACKUP_TOOLS_DIR or BACKUP_TOOLS_CONTAINER, not both.');
  return { dir, container };
}

/** Settings for taking backups. */
function backupSettings(env = process.env) {
  const sourceUri = text(env, 'BACKUP_MONGODB_URI') || required(env, 'MONGODB_URI', 'Set MONGODB_URI (or BACKUP_MONGODB_URI) to the database to back up.');
  const database = databaseFromUri(sourceUri);
  if (!database) throw new BackupConfigError('The backup connection string names no database. Add the database name to its path (mongodb://host:port/<database>).');
  const daily = integer(env, 'BACKUP_RETENTION_DAILY', 14, { min: 1 });
  return {
    sourceUri,
    toolsUri: text(env, 'BACKUP_TOOLS_MONGODB_URI') || sourceUri,
    database,
    storage: storage(env),
    tools: tools(env, 'BACKUP_'),
    workDir: text(env, 'BACKUP_WORK_DIR') || os.tmpdir(),
    oplog: flag(env, 'BACKUP_OPLOG', false),
    retention: {
      daily,
      weekly: integer(env, 'BACKUP_RETENTION_WEEKLY', 8),
      monthly: integer(env, 'BACKUP_RETENTION_MONTHLY', 6),
      manualDays: integer(env, 'BACKUP_RETENTION_MANUAL_DAYS', 30, { min: 1 }),
      orphanHours: integer(env, 'BACKUP_ORPHAN_HOURS', 24, { min: 1 }),
      enforceAfterBackup: flag(env, 'BACKUP_RETENTION_ENFORCE', true)
    },
    maxAgeHours: integer(env, 'BACKUP_MAX_AGE_HOURS', 26, { min: 1 }),
    retryAttempts: integer(env, 'BACKUP_RETRY_ATTEMPTS', 3, { min: 1 }),
    retryDelayMs: integer(env, 'BACKUP_RETRY_DELAY_MS', 30000),
    lockLeaseMs: integer(env, 'BACKUP_LOCK_LEASE_MS', 10 * 60 * 1000, { min: 1000 }),
    dumpTimeoutMs: integer(env, 'BACKUP_DUMP_TIMEOUT_MS', 6 * 60 * 60 * 1000, { min: 1000 }),
    samplesPerCollection: integer(env, 'BACKUP_SAMPLE_PER_COLLECTION', 25)
  };
}

/** Settings for restoring a backup. The target server is never assumed: it must be named. */
function restoreSettings(env = process.env) {
  const targetUri = required(env, 'BACKUP_RESTORE_MONGODB_URI', 'Name the MongoDB server to restore into (the target database itself is chosen per restore with --target-db).');
  const sourceUri = text(env, 'BACKUP_MONGODB_URI') || text(env, 'MONGODB_URI');
  const protectedNames = new Set(text(env, 'BACKUP_PROTECTED_DATABASES').split(',').map((name) => name.trim()).filter(Boolean));
  // The live application database is always protected, whatever the list says, and so are MongoDB's own databases.
  const live = databaseFromUri(sourceUri);
  if (live) protectedNames.add(live);
  for (const name of ['admin', 'local', 'config']) protectedNames.add(name);
  return {
    targetUri,
    toolsTargetUri: text(env, 'BACKUP_RESTORE_TOOLS_MONGODB_URI') || targetUri,
    liveDatabase: live,
    protectedDatabases: [...protectedNames],
    storage: storage(env),
    tools: tools(env, 'BACKUP_RESTORE_'),
    workDir: text(env, 'BACKUP_WORK_DIR') || os.tmpdir(),
    samplesPerCollection: integer(env, 'BACKUP_SAMPLE_PER_COLLECTION', 25),
    requiredCollections: text(env, 'BACKUP_REQUIRED_COLLECTIONS').split(',').map((name) => name.trim()).filter(Boolean),
    restoreTimeoutMs: integer(env, 'BACKUP_RESTORE_TIMEOUT_MS', 6 * 60 * 60 * 1000, { min: 1000 })
  };
}

module.exports = { backupSettings, restoreSettings, BackupConfigError, databaseFromUri, hostsFromUri, redact };
