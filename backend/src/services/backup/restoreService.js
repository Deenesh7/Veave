// Restores a backup into a NEW, empty database and proves the result, without ever dropping, emptying or overwriting anything.
//
// Mode A, isolated (default): restore into a database that must not exist yet (or be empty), on the server BACKUP_RESTORE_MONGODB_URI names.
// Mode B, production-recovery: the same restore, with extra gates for an operator who is recovering production: the backup must be
//   VERIFIED, the target must be typed twice, an approver and a maintenance window must be named, and a fresh verified backup of the current
//   live database is taken first. It still writes only to a new database: switching the application over (and back) is the separate,
//   documented operator step in deploy/ops/BACKUP_AND_RECOVERY.md. No HTTP route reaches this module.
//
// Before restoring: manifest valid, archive size and SHA-256 equal to the manifest, archive whole (end markers, CRC-64) and equal to the
// manifest's collections, server and tools compatible, target not protected and empty. After restoring: verifyRestore compares collections,
// exact document counts, index definitions (including unique and TTL), and a sample of documents byte for byte against the archive, which
// proves the BSON types (ObjectId, Date, Binary, Decimal128, Int64, nested arrays and documents) came back unchanged.
const fs = require('fs');
const { MongoClient, BSON } = require('mongoose').mongo;
const { restoreSettings, redact } = require('../../config/backupConfig');
const tools = require('./mongoTools');
const { inspectArchive } = require('./archiveInspector');
const { createStore } = require('./backupStore');
const { validateManifest } = require('./manifest');
const { verifyStoredBackup } = require('./backupService');

const DATABASE_NAME = /^[A-Za-z0-9_-]{1,63}$/;

class RestoreError extends Error {
  constructor(message, code = 'RESTORE_REFUSED') { super(message); this.name = 'RestoreError'; this.code = code; this.recoverable = false; }
}

const major = (version) => Number(String(version || '').split('.')[0]);

function checkTargetName(targetDb, settings, manifest) {
  if (!targetDb || !DATABASE_NAME.test(targetDb)) throw new RestoreError(`--target-db "${targetDb || ''}" is not a valid database name (letters, digits, _ and -, at most 63).`, 'RESTORE_TARGET_INVALID');
  if (settings.protectedDatabases.includes(targetDb)) throw new RestoreError(`"${targetDb}" is a protected database (the live application database, a MongoDB system database, or listed in BACKUP_PROTECTED_DATABASES). A restore always goes into a new database.`, 'RESTORE_TARGET_PROTECTED');
  if (manifest && targetDb === manifest.database.name) throw new RestoreError(`"${targetDb}" is the database this backup was taken from. Restore into a new database and switch over deliberately.`, 'RESTORE_TARGET_PROTECTED');
}

async function connect(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  return client;
}

async function assertEmptyTarget(client, targetDb) {
  const existing = await client.db(targetDb).listCollections({}, { nameOnly: true }).toArray();
  if (existing.length) throw new RestoreError(`The target database "${targetDb}" already exists and holds ${existing.length} collection(s). A restore never writes into an existing database; choose a new name.`, 'RESTORE_TARGET_NOT_EMPTY');
}

function indexSummary(index) {
  return JSON.stringify({
    name: index.name, key: index.key,
    unique: Boolean(index.unique), sparse: Boolean(index.sparse),
    partialFilterExpression: index.partialFilterExpression || null,
    expireAfterSeconds: index.expireAfterSeconds === undefined ? null : Number(index.expireAfterSeconds)
  });
}

/**
 * Checks a restored database against its backup. `archiveFile` is the verified local archive. Returns a report; status is VERIFIED only
 * when every check passed.
 */
async function verifyRestore({ client, targetDb, manifest, archiveFile, samplesPerCollection = 25, requiredCollections = [], modelCollections = [] }) {
  const db = client.db(targetDb);
  const problems = [];
  const sourceDb = manifest.database.name;
  const expected = manifest.contents.collections.filter((c) => c.namespace.startsWith(`${sourceDb}.`) && !c.name.startsWith('system.'));
  const present = new Map((await db.listCollections().toArray()).filter((c) => !c.name.startsWith('system.')).map((c) => [c.name, c]));
  const collections = [];

  const counts = Object.fromEntries(expected.map((c) => [c.namespace, c.documents]));
  const archive = await inspectArchive(archiveFile, { samples: samplesPerCollection, expectedCounts: counts });

  for (const want of expected) {
    const row = { name: want.name, type: want.type, expectedDocuments: want.documents, restoredDocuments: null, indexes: 'not checked', samplesChecked: 0, samplesMatched: 0 };
    collections.push(row);
    if (!present.has(want.name)) { problems.push(`collection ${want.name} is missing`); continue; }
    if (want.type === 'view') { row.indexes = 'view'; continue; }
    const collection = db.collection(want.name);
    row.restoredDocuments = await collection.countDocuments({});
    if (row.restoredDocuments !== want.documents) problems.push(`${want.name}: ${row.restoredDocuments} documents restored, the backup holds ${want.documents}`);

    const restoredIndexes = new Map((await collection.indexes()).map((index) => [index.name, indexSummary(index)]));
    const missing = []; const different = [];
    for (const index of want.indexes) {
      if (!restoredIndexes.has(index.name)) missing.push(index.name);
      else if (restoredIndexes.get(index.name) !== indexSummary(index)) different.push(index.name);
    }
    row.indexes = missing.length || different.length ? `missing: ${missing.join(', ') || 'none'}; different: ${different.join(', ') || 'none'}` : `${want.indexes.length} match`;
    if (missing.length) problems.push(`${want.name}: index(es) not restored: ${missing.join(', ')}`);
    if (different.length) problems.push(`${want.name}: index(es) restored differently: ${different.join(', ')}`);
    const uniqueWanted = want.indexes.filter((index) => index.unique).map((index) => index.name);
    row.uniqueIndexes = uniqueWanted;

    for (const raw of archive.samples.get(want.namespace) || []) {
      row.samplesChecked += 1;
      const { _id } = BSON.deserialize(raw, { promoteValues: false, promoteLongs: false });
      const restored = await collection.findOne({ _id }, { raw: true });
      if (restored && Buffer.compare(Buffer.from(restored), raw) === 0) row.samplesMatched += 1;
    }
    if (row.samplesMatched !== row.samplesChecked) problems.push(`${want.name}: ${row.samplesChecked - row.samplesMatched} of ${row.samplesChecked} sampled documents differ from the backup byte for byte`);
  }
  for (const name of present.keys()) if (!expected.some((c) => c.name === name)) problems.push(`unexpected collection ${name} in the restored database`);
  for (const name of requiredCollections) if (!present.has(name)) problems.push(`required collection ${name} is not in the restored database`);
  const absentModels = modelCollections.filter((name) => !expected.some((c) => c.name === name));

  return {
    status: problems.length ? 'FAILED' : 'VERIFIED',
    backupId: manifest.backupId,
    sourceDatabase: sourceDb,
    targetDatabase: targetDb,
    checks: {
      connection: true,
      collectionList: !problems.some((p) => /missing$|unexpected collection|required collection/.test(p)),
      documentCounts: !problems.some((p) => /documents restored/.test(p)),
      indexes: !problems.some((p) => /index\(es\)/.test(p)),
      bsonTypes: !problems.some((p) => /byte for byte/.test(p)),
      requiredCollections: !problems.some((p) => /required collection/.test(p))
    },
    totals: { collections: expected.length, expectedDocuments: expected.reduce((s, c) => s + c.documents, 0), restoredDocuments: collections.reduce((s, c) => s + (c.restoredDocuments || 0), 0), samplesChecked: collections.reduce((s, c) => s + c.samplesChecked, 0), samplesMatched: collections.reduce((s, c) => s + c.samplesMatched, 0) },
    collections,
    // Collections the application defines that the backup does not hold: normal for collections that were never written; listed for review.
    applicationCollectionsNotInBackup: absentModels,
    problems
  };
}

/**
 * Restores `backupId` into `targetDb`. Options:
 *   mode: 'isolated' (default) | 'production-recovery'
 *   allowUnverified: isolated mode only, for forensic restores of an UNVERIFIED manifest (still checksum-checked)
 *   confirmTarget, approvedBy, maintenanceWindow: required for production-recovery
 *   takePreRestoreBackup: async () => manifest, required for production-recovery (a verified backup of the live database)
 * Returns the verification report (status VERIFIED); throws RestoreError / ToolError / BackupError otherwise.
 */
async function restoreBackup({ backupId, targetDb, mode = 'isolated', allowUnverified = false, confirmTarget, approvedBy, maintenanceWindow, takePreRestoreBackup, modelCollections = [], settings = restoreSettings(), log = { info() {}, warn() {} }, signal } = {}) {
  if (!['isolated', 'production-recovery'].includes(mode)) throw new RestoreError(`Unknown restore mode "${mode}".`);
  checkTargetName(targetDb, settings, null);
  if (mode === 'production-recovery') {
    if (allowUnverified) throw new RestoreError('Production recovery never uses an unverified backup.', 'RESTORE_UNVERIFIED');
    if (confirmTarget !== targetDb) throw new RestoreError('Production recovery needs --confirm-target with exactly the same name as --target-db.', 'RESTORE_CONFIRMATION_REQUIRED');
    if (!String(approvedBy || '').trim() || !String(maintenanceWindow || '').trim()) throw new RestoreError('Production recovery needs --approved-by and --maintenance-window (see BACKUP_AND_RECOVERY.md).', 'RESTORE_CONFIRMATION_REQUIRED');
    if (typeof takePreRestoreBackup !== 'function') throw new RestoreError('Production recovery needs a pre-restore backup of the current database.', 'RESTORE_PRE_BACKUP_REQUIRED');
  }

  const store = createStore(settings.storage);
  const manifest = validateManifest(await store.getManifest(backupId));
  checkTargetName(targetDb, settings, manifest);
  if (manifest.status !== 'VERIFIED' && !(mode === 'isolated' && allowUnverified)) throw new RestoreError(`Backup ${backupId} is ${manifest.status}, not VERIFIED; it cannot be restored${mode === 'isolated' ? ' without --allow-unverified' : ''}.`, 'RESTORE_UNVERIFIED');

  const toolsVersion = await tools.toolsVersion(settings.tools);
  if (major(toolsVersion) !== major(manifest.mongo.toolsVersion)) throw new RestoreError(`mongorestore ${toolsVersion} cannot be trusted with an archive written by mongodump ${manifest.mongo.toolsVersion} (different major version).`, 'RESTORE_INCOMPATIBLE');

  const client = await connect(settings.targetUri);
  let verified;
  try {
    const targetVersion = String((await client.db('admin').admin().serverInfo()).version || '');
    if (major(targetVersion) < major(manifest.mongo.serverVersion)) throw new RestoreError(`The target server runs MongoDB ${targetVersion}, older than the ${manifest.mongo.serverVersion} the backup came from. Restore onto ${major(manifest.mongo.serverVersion)}.x or newer.`, 'RESTORE_INCOMPATIBLE');
    await assertEmptyTarget(client, targetDb);

    let preRestore = null;
    if (mode === 'production-recovery') {
      log.info('Production recovery: taking a verified backup of the current live database first.');
      preRestore = await takePreRestoreBackup();
      if (!preRestore || preRestore.status !== 'VERIFIED') throw new RestoreError('The pre-restore backup of the current database did not complete; nothing was restored.', 'RESTORE_PRE_BACKUP_REQUIRED');
    }

    log.info(`Downloading and verifying backup ${backupId}.`);
    verified = await verifyStoredBackup({ backupId, settings, store, workDir: settings.workDir });
    await assertEmptyTarget(client, targetDb); // again, right before writing: nothing may have appeared meanwhile

    log.info(`Restoring ${manifest.contents.totalDocuments} documents into the new database "${targetDb}".`);
    const startedAt = new Date();
    try {
      await tools.restore({ tools: settings.tools, uri: settings.toolsTargetUri, input: fs.createReadStream(verified.file), sourceDatabase: manifest.database.name, targetDatabase: targetDb, timeoutMs: settings.restoreTimeoutMs, workDir: settings.workDir, signal });
    } catch (error) {
      throw Object.assign(new RestoreError(`The restore into "${targetDb}" did not finish: ${redact(error.message)} The database "${targetDb}" is incomplete and must not be used; review it, then drop it by hand. No other database was touched.`, 'RESTORE_FAILED'), { cause: error });
    }

    const report = await verifyRestore({ client, targetDb, manifest, archiveFile: verified.file, samplesPerCollection: settings.samplesPerCollection, requiredCollections: settings.requiredCollections, modelCollections });
    Object.assign(report, { mode, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), ...(preRestore ? { preRestoreBackupId: preRestore.manifest.backupId, approvedBy, maintenanceWindow } : {}) });
    if (report.status !== 'VERIFIED') {
      throw Object.assign(new RestoreError(`The restored database "${targetDb}" failed verification: ${report.problems.join('; ')}. Do not use it.`, 'RESTORE_VERIFICATION_FAILED'), { report });
    }
    return report;
  } finally {
    if (verified) fs.rmSync(verified.dir, { recursive: true, force: true });
    await client.close();
  }
}

/** Independent check of an earlier restore (the second operator's step in production recovery). */
async function verifyExistingRestore({ backupId, targetDb, modelCollections = [], settings = restoreSettings() }) {
  // Read-only: it may check any database, including one that has since become live; it only needs a well-formed name.
  if (!targetDb || !DATABASE_NAME.test(targetDb)) throw new RestoreError(`--target-db "${targetDb || ''}" is not a valid database name.`, 'RESTORE_TARGET_INVALID');
  const store = createStore(settings.storage);
  const client = await connect(settings.targetUri);
  let verified;
  try {
    verified = await verifyStoredBackup({ backupId, settings, store, workDir: settings.workDir });
    return await verifyRestore({ client, targetDb, manifest: verified.manifest, archiveFile: verified.file, samplesPerCollection: settings.samplesPerCollection, requiredCollections: settings.requiredCollections, modelCollections });
  } finally {
    if (verified) fs.rmSync(verified.dir, { recursive: true, force: true });
    await client.close();
  }
}

module.exports = { restoreBackup, verifyExistingRestore, verifyRestore, RestoreError };
