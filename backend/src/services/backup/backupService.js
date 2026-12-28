// Takes, verifies, catalogues and prunes database backups. Used by scripts/backup.cjs (run by a systemd timer in production); it is not an
// application API and no HTTP route reaches it.
//
// One backup, in order (any failure stops it, and nothing partial is ever marked VERIFIED):
//   1. take the lease lock (only one backup at a time, on any host); for a scheduled run, skip if today's scheduled backup is already VERIFIED
//   2. mongodump --archive --gzip streams into an owner-only temporary file, hashed (SHA-256) on the way
//   3. the archive is read from start to end: magic number, complete BSON, every collection's end marker and CRC-64 (archiveInspector)
//   4. the archive is uploaded to S3 (encrypted, per-part SHA-256 checked by S3, never overwriting) and read back to compare size and checksum
//   5. only then is the manifest written, with status VERIFIED; the temporary file is removed
// Recoverable failures (network, S3 throttling, a dump that came out damaged) are retried; the final failure is recorded and alerted.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const mongoose = require('mongoose');
const { backupSettings, hostsFromUri, redact } = require('../../config/backupConfig');
const tools = require('./mongoTools');
const { inspectArchive } = require('./archiveInspector');
const { createStore } = require('./backupStore');
const { FORMAT_VERSION, SUPPORTED_ARCHIVE_VERSIONS, validateManifest, manifestProblems } = require('./manifest');
const { planRetention } = require('./retention');
const lock = require('./backupLock');
const BackupRun = require('../../models/BackupRun');

const LOCK_NAME = 'database-backup';
const DAY = 24 * 60 * 60 * 1000;
const quietLog = { info() {}, warn() {}, error() {} };

class BackupError extends Error {
  constructor(message, { recoverable = true, code = 'BACKUP_FAILED' } = {}) { super(message); this.name = 'BackupError'; this.code = code; this.recoverable = recoverable; }
}

const stamp = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const newBackupId = (date) => `${stamp(date)}-${crypto.randomBytes(8).toString('base64').replace(/[^a-z0-9]/gi, '').toLowerCase().padEnd(8, '0').slice(0, 8)}`;
const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function notify(event) {
  try { await require('../admin/notificationService').create(event); } catch { /* alerts never break a backup */ }
}

async function serverVersion() {
  const info = await mongoose.connection.db.admin().serverInfo();
  return String(info.version || '');
}

/** Removes temporary backup folders left behind by a run that was killed (only ours, only old ones). */
function removeStaleWorkDirs(workDir, olderThanMs) {
  let removed = 0;
  for (const name of fs.existsSync(workDir) ? fs.readdirSync(workDir) : []) {
    if (!/^veave-(backup|restore|tools)-/.test(name)) continue;
    const full = path.join(workDir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isDirectory() && Date.now() - stat.mtimeMs > olderThanMs) { fs.rmSync(full, { recursive: true, force: true }); removed += 1; }
    } catch { /* already gone */ }
  }
  return removed;
}

/** One attempt: dump, check, upload, check the upload, write the manifest. Returns the manifest. */
async function attemptBackup({ settings, store, type, now, log, signal }) {
  const createdAt = now();
  const backupId = newBackupId(createdAt);
  fs.mkdirSync(settings.workDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(settings.workDir, 'veave-backup-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'archive.gz');
  try {
    const [mongoServer, toolsVersion] = await Promise.all([serverVersion(), tools.toolsVersion(settings.tools)]);
    log.info(`Backup ${backupId}: dumping database "${settings.database}" (server ${mongoServer}, tools ${toolsVersion}).`);

    // 2. Dump into an owner-only file, hashing as the bytes arrive.
    const hash = crypto.createHash('sha256');
    let size = 0;
    const sink = fs.createWriteStream(file, { mode: 0o600 });
    const hasher = new Transform({ transform(chunk, encoding, done) { hash.update(chunk); size += chunk.length; done(null, chunk); } });
    hasher.pipe(sink);
    const sinkDone = new Promise((resolve, reject) => { sink.on('finish', resolve); sink.on('error', reject); });
    try {
      await tools.dump({ tools: settings.tools, uri: settings.toolsUri, database: settings.database, output: hasher, oplog: settings.oplog, timeoutMs: settings.dumpTimeoutMs, workDir: settings.workDir, signal });
    } finally {
      hasher.end();
      await sinkDone.catch(() => {});
    }
    const sha256 = hash.digest('hex');

    // 3. The artifact must exist, have bytes, and be a whole archive.
    if (!fs.existsSync(file)) throw new BackupError('The backup file was not created.');
    const onDisk = fs.statSync(file).size;
    if (onDisk === 0) throw new BackupError('The backup file is empty.');
    if (onDisk !== size) throw new BackupError(`The backup file has ${onDisk} bytes but ${size} were written.`);
    const archive = await inspectArchive(file);
    if (!SUPPORTED_ARCHIVE_VERSIONS.includes(archive.header.version)) throw new BackupError(`mongodump wrote archive version ${archive.header.version}, which this tool cannot verify.`, { recoverable: false });
    const collections = archive.collections.filter((c) => settings.oplog || c.db === settings.database);
    log.info(`Backup ${backupId}: archive verified (${collections.length} collections, ${archive.totalDocuments} documents, ${size} bytes).`);

    // 4. Upload and prove the stored object is the one uploaded.
    const keys = store.keys(backupId);
    const upload = await store.uploadFile(file, keys.archive, { sha256Hex: sha256, signal });
    const stored = await store.verifyUpload(upload, sha256);

    // 5. The manifest, VERIFIED only now.
    const retainDays = type === 'scheduled' ? settings.retention.daily : settings.retention.manualDays;
    const manifest = {
      formatVersion: FORMAT_VERSION,
      backupId,
      type,
      createdAt: createdAt.toISOString(),
      completedAt: now().toISOString(),
      retainUntil: new Date(createdAt.getTime() + retainDays * DAY).toISOString(),
      database: { name: settings.database, hosts: hostsFromUri(settings.sourceUri) },
      format: { tool: 'mongodump', archive: 'mongodump-archive', archiveVersion: archive.header.version, compression: 'gzip', oplog: settings.oplog },
      mongo: { serverVersion: mongoServer, toolsVersion, archiveServerVersion: archive.header.serverVersion, archiveToolVersion: archive.header.toolVersion },
      artifact: {
        bucket: store.bucket, key: upload.key, versionId: stored.versionId, size, sha256, s3Checksum: stored.checksum,
        partCount: upload.partCount, encryption: stored.encryption, uncompressedBytes: archive.uncompressedBytes
      },
      contents: {
        collections: collections.map(({ namespace, name, type: kind, documents, crc64, indexes, options }) => ({ namespace, name, type: kind, documents, crc64, indexes, options })),
        totalDocuments: collections.reduce((sum, c) => sum + c.documents, 0)
      },
      status: 'VERIFIED',
      verification: {
        status: 'VERIFIED',
        verifiedAt: now().toISOString(),
        checks: { artifactExists: true, artifactNonEmpty: true, checksumGenerated: true, archiveIntegrity: true, metadataValid: true, uploadVerified: true }
      },
      host: os.hostname()
    };
    const problems = manifestProblems(manifest);
    if (problems.length) throw new BackupError(`The manifest did not validate: ${problems.join('; ')}`, { recoverable: false });
    await store.putManifest(manifest);
    return manifest;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scheduledBackupDoneToday(store, now) {
  const day = now().toISOString().slice(0, 10);
  for (const entry of await store.listBackups({ day })) {
    if (!entry.manifestKey) continue;
    try {
      const manifest = await store.getManifest(entry.backupId);
      if (manifest.type === 'scheduled' && manifest.status === 'VERIFIED' && !manifestProblems(manifest).length) return manifest.backupId;
    } catch { /* an unreadable manifest does not count */ }
  }
  return null;
}

/**
 * Takes one backup. Options: type ('scheduled' | 'manual' | 'pre-restore'), settings (default: from the environment), now, sleep, log.
 * Resolves { status: 'VERIFIED', manifest } or { status: 'SKIPPED', reason }; throws on failure (after recording and alerting it).
 * Needs mongoose connected to the database being backed up (the lock and the run history live there).
 */
async function runBackup({ type = 'manual', settings = backupSettings(), now = () => new Date(), sleep = sleepFor, log = quietLog, signal } = {}) {
  if (!['scheduled', 'manual', 'pre-restore'].includes(type)) throw new BackupError(`Unknown backup type "${type}".`, { recoverable: false });
  const store = createStore(settings.storage);
  const runId = crypto.randomUUID();
  const started = Date.now();
  let held;
  try {
    held = await lock.acquire(LOCK_NAME, { leaseMs: settings.lockLeaseMs, now });
  } catch (error) {
    if (error.code === 'BACKUP_LOCKED') {
      await BackupRun.create({ runId, type, status: 'SKIPPED', reason: error.message, host: os.hostname(), finishedAt: new Date() }).catch(() => {});
      return { status: 'SKIPPED', reason: error.message, code: 'BACKUP_LOCKED' };
    }
    throw error;
  }
  const run = await BackupRun.create({ runId, type, status: 'RUNNING', host: os.hostname() });
  try {
    const removed = removeStaleWorkDirs(settings.workDir, settings.lockLeaseMs * 2);
    if (removed) log.warn(`Removed ${removed} temporary backup folder(s) left by an interrupted run.`);
    if (type === 'scheduled') {
      const done = await scheduledBackupDoneToday(store, now);
      if (done) {
        const reason = `Today's scheduled backup ${done} is already verified.`;
        await BackupRun.updateOne({ _id: run._id }, { $set: { status: 'SKIPPED', reason, finishedAt: new Date(), durationMs: Date.now() - started } });
        return { status: 'SKIPPED', reason, code: 'BACKUP_ALREADY_DONE', backupId: done };
      }
    }
    let lastError;
    for (let attempt = 1; attempt <= settings.retryAttempts; attempt += 1) {
      await BackupRun.updateOne({ _id: run._id }, { $set: { attempts: attempt } });
      try {
        if (held.lost()) throw new BackupError('The backup lock was lost (another run took it over).', { recoverable: false, code: 'BACKUP_LOCK_LOST' });
        const manifest = await attemptBackup({ settings, store, type, now, log, signal });
        if (held.lost()) log.warn(`Backup ${manifest.backupId} finished after its lock lease was lost; it is complete and verified.`);
        let retention;
        if (settings.retention.enforceAfterBackup) {
          try { retention = await enforceRetention({ settings, store, apply: true, now, log }); } catch (error) { log.error(`Retention after backup failed: ${redact(error.message)}`); retention = { error: redact(error.message) }; }
        }
        await BackupRun.updateOne({ _id: run._id }, { $set: {
          status: 'VERIFIED', backupId: manifest.backupId, size: manifest.artifact.size, totalDocuments: manifest.contents.totalDocuments,
          finishedAt: new Date(), durationMs: Date.now() - started, ...(retention ? { retention } : {})
        } });
        log.info(`Backup ${manifest.backupId} VERIFIED and stored at s3://${manifest.artifact.bucket}/${manifest.artifact.key}.`);
        return { status: 'VERIFIED', manifest, retention };
      } catch (error) {
        lastError = error;
        log.warn(`Backup attempt ${attempt} of ${settings.retryAttempts} failed: ${redact(error.message)}`);
        if (error.recoverable === false || attempt === settings.retryAttempts || signal?.aborted) break;
        await sleep(settings.retryDelayMs * attempt);
      }
    }
    const message = redact(lastError?.message || 'unknown error');
    await BackupRun.updateOne({ _id: run._id }, { $set: { status: 'FAILED', error: message, errorCode: lastError?.code || 'BACKUP_FAILED', finishedAt: new Date(), durationMs: Date.now() - started } });
    await notify({
      type: 'SYSTEM_ERROR', severity: 'critical', title: 'Database backup failed',
      message: `The ${type} database backup failed: ${message}`, data: { runId, code: lastError?.code || 'BACKUP_FAILED' },
      dedupeKey: `backup-failed-${now().toISOString().slice(0, 10)}-${type}`
    });
    throw Object.assign(new BackupError(`The backup failed: ${message}`, { recoverable: false, code: lastError?.code || 'BACKUP_FAILED' }), { runId });
  } finally {
    await held.release();
  }
}

/** Reads every manifest in the store: { backups: [manifest summary], invalid: [{ backupId, problem }], orphans: [entry] }. */
async function catalog({ store }) {
  const backups = []; const invalid = []; const orphans = [];
  for (const entry of await store.listBackups()) {
    if (!entry.manifestKey) { orphans.push(entry); continue; }
    try {
      const manifest = await store.getManifest(entry.backupId);
      const problems = manifestProblems(manifest);
      if (problems.length) invalid.push({ backupId: entry.backupId, problem: problems.join('; ') });
      else backups.push({ backupId: manifest.backupId, type: manifest.type, status: manifest.status, createdAt: manifest.createdAt, retainUntil: manifest.retainUntil, size: manifest.artifact.size, totalDocuments: manifest.contents.totalDocuments, database: manifest.database.name, archiveMissing: !entry.archiveKey });
    } catch (error) { invalid.push({ backupId: entry.backupId, problem: redact(error.message) }); }
  }
  return { backups, invalid, orphans };
}

/**
 * Applies the retention policy. With apply=false it only reports. Never deletes the newest verified backup, a backup within its
 * retainUntil, or any backup when no newer verified one exists. Also removes archives whose upload never finished (no manifest, older than
 * BACKUP_ORPHAN_HOURS) and aborts multipart uploads left by killed runs.
 */
async function enforceRetention({ settings = backupSettings(), store = createStore(settings.storage), apply = false, now = () => new Date(), log = quietLog } = {}) {
  const { backups, invalid, orphans } = await catalog({ settings, store });
  const plan = planRetention(backups, settings.retention, now());
  const orphanCutoff = now().getTime() - settings.retention.orphanHours * 60 * 60 * 1000;
  const staleOrphans = orphans.filter((entry) => entry.lastModified && entry.lastModified.getTime() < orphanCutoff);
  const result = { keep: plan.keep, remove: plan.remove, orphans: staleOrphans.map((entry) => entry.backupId), invalid, applied: apply, deleted: [], abortedUploads: 0 };
  if (!apply) return result;
  for (const backupId of plan.remove) { await store.deleteBackup(backupId); result.deleted.push(backupId); log.info(`Retention removed backup ${backupId}.`); }
  for (const entry of staleOrphans) { await store.deleteArchiveOnly(entry.backupId); log.info(`Removed the incomplete upload ${entry.backupId}.`); }
  result.abortedUploads = await store.abortStaleUploads(new Date(orphanCutoff));
  return result;
}

/**
 * Alerting check, run on its own timer: fails (and raises an admin alert) when the newest verified backup is older than
 * BACKUP_MAX_AGE_HOURS, or when there is none. Returns { ok, latest, ageHours }.
 */
async function checkFreshness({ settings = backupSettings(), store = createStore(settings.storage), now = () => new Date() } = {}) {
  const { backups } = await catalog({ settings, store });
  const latest = backups.filter((b) => b.status === 'VERIFIED' && !b.archiveMissing).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
  const ageHours = latest ? (now().getTime() - Date.parse(latest.createdAt)) / 3600000 : null;
  const ok = Boolean(latest) && ageHours <= settings.maxAgeHours;
  if (!ok) {
    await notify({
      type: 'SYSTEM_ERROR', severity: 'critical', title: 'Database backup is out of date',
      message: latest ? `The newest verified database backup (${latest.backupId}) is ${ageHours.toFixed(1)} hours old; the limit is ${settings.maxAgeHours}.` : 'There is no verified database backup.',
      data: { latest: latest?.backupId || null, ageHours }, dedupeKey: `backup-stale-${now().toISOString().slice(0, 10)}`
    });
  }
  return { ok, latest, ageHours, maxAgeHours: settings.maxAgeHours };
}

/** Downloads a stored backup and proves it again: manifest, size, SHA-256, archive integrity and contents. */
async function verifyStoredBackup({ backupId, store, workDir }) {
  const manifest = validateManifest(await store.getManifest(backupId));
  fs.mkdirSync(workDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(workDir, 'veave-restore-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'archive.gz');
  try {
    const download = await store.downloadArchive(manifest, file);
    if (download.size !== manifest.artifact.size) throw new BackupError(`Backup ${backupId} is ${download.size} bytes in storage; its manifest says ${manifest.artifact.size}.`, { recoverable: false, code: 'BACKUP_CHECKSUM_MISMATCH' });
    if (download.sha256 !== manifest.artifact.sha256) throw new BackupError(`Backup ${backupId} does not match its SHA-256 checksum: it is corrupt or was altered.`, { recoverable: false, code: 'BACKUP_CHECKSUM_MISMATCH' });
    const archive = await inspectArchive(file);
    const expected = new Map(manifest.contents.collections.map((c) => [c.namespace, c]));
    for (const collection of archive.collections) {
      const listed = expected.get(collection.namespace);
      if (!listed && (manifest.format.oplog || collection.db === manifest.database.name)) throw new BackupError(`Backup ${backupId} contains ${collection.namespace}, which its manifest does not list.`, { recoverable: false, code: 'BACKUP_MANIFEST_MISMATCH' });
      if (listed && (listed.documents !== collection.documents || listed.crc64 !== collection.crc64)) throw new BackupError(`Backup ${backupId}: ${collection.namespace} does not match its manifest.`, { recoverable: false, code: 'BACKUP_MANIFEST_MISMATCH' });
      expected.delete(collection.namespace);
    }
    if (expected.size) throw new BackupError(`Backup ${backupId} is missing ${[...expected.keys()].join(', ')}.`, { recoverable: false, code: 'BACKUP_MANIFEST_MISMATCH' });
    return { manifest, file, dir, archive };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { runBackup, enforceRetention, checkFreshness, catalog, verifyStoredBackup, removeStaleWorkDirs, BackupError, LOCK_NAME };
