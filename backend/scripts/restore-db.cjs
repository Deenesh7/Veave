// LEGACY, DESTRUCTIVE: loads the old JSON export (scripts/dump-db.cjs) by EMPTYING each collection (deleteMany) and inserting the JSON,
// guessing ObjectIds and Dates from field names. It is not a backup restore and must never be used to recover production.
// The safe tool is `npm run backup -- restore` (BSON-exact mongorestore into a NEW database, verified): deploy/ops/BACKUP_AND_RECOVERY.md.
// This script now refuses to run unless the target database is named on the command line, and never with NODE_ENV=production.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const mongoose = require('mongoose');
require('../src/config/loadEnv');
const { databaseFromUri, redact } = require('../src/config/backupConfig');

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/veave';

(function refuseUnlessAcknowledged() {
  const target = databaseFromUri(uri) || 'test';
  const ack = (process.argv.find((arg) => arg.startsWith('--i-understand-this-deletes-data=')) || '').split('=')[1];
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing: the legacy JSON restore never runs with NODE_ENV=production. Use `npm run backup -- restore` (see deploy/ops/BACKUP_AND_RECOVERY.md).');
    process.exit(1);
  }
  if (ack !== target) {
    console.error([
      `Refusing: this legacy script deletes every document in each collection of "${target}" before loading old JSON files,`,
      'and it guesses data types from field names. It is NOT a backup restore.',
      'For a real restore use: npm run backup -- restore --backup-id <id> --target-db <new database>',
      `To load an old JSON export into a disposable development database anyway, run it with --i-understand-this-deletes-data=${target}`
    ].join('\n'));
    process.exit(1);
  }
})();

function convertTypes(val, key = '') {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map((item) => convertTypes(item));
  }
  if (typeof val === 'object') {
    const res = {};
    for (const [k, v] of Object.entries(val)) {
      res[k] = convertTypes(v, k);
    }
    return res;
  }
  if (typeof val === 'string') {
    if (
      (key === '_id' || (key.endsWith('Id') && key !== 'googleId' && key !== 'appleId' && key !== 'sessionId')) &&
      /^[0-9a-fA-F]{24}$/.test(val)
    ) {
      return new mongoose.Types.ObjectId(val);
    }
    if (
      (key.endsWith('At') || key === 'date' || key === 'createdAt' || key === 'updatedAt' || key === 'timestamp') &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(val)
    ) {
      const d = new Date(val);
      if (!isNaN(d.getTime())) return d;
    }
  }
  return val;
}

async function restoreDatabase() {
  const dumpBaseDir = path.resolve(__dirname, '../../dump');
  const latestDir = path.join(dumpBaseDir, 'latest');
  const zipFile = path.join(dumpBaseDir, 'veave_mongo_dump.zip');

  if (!fs.existsSync(latestDir) && fs.existsSync(zipFile)) {
    console.log(`Extracting ${zipFile} into ${latestDir}...`);
    fs.mkdirSync(latestDir, { recursive: true });
    try {
      execSync(`unzip -o "${zipFile}" -d "${latestDir}"`, { stdio: 'inherit' });
    } catch (e) {
      console.warn('Could not extract using unzip command:', e.message);
    }
  }

  if (!fs.existsSync(latestDir)) {
    console.error(`Error: Dump folder not found at ${latestDir}. Please extract veave_mongo_dump.zip first.`);
    process.exit(1);
  }

  console.log(`Connecting to MongoDB at: ${redact(uri)}`);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  const db = mongoose.connection.db;
  console.log(`Connected to database: "${db.databaseName}"`);

  const files = fs.readdirSync(latestDir).filter((f) => f.endsWith('.json') && f !== 'summary.json' && f !== 'all_collections.json');

  let totalRestored = 0;
  for (const file of files) {
    const collName = path.basename(file, '.json');
    const content = fs.readFileSync(path.join(latestDir, file), 'utf-8');
    const rawDocs = JSON.parse(content);

    if (!Array.isArray(rawDocs) || rawDocs.length === 0) {
      console.log(`[SKIP] ${collName}: 0 documents.`);
      continue;
    }

    const docs = rawDocs.map((doc) => convertTypes(doc));
    const collection = db.collection(collName);

    try {
      // Clear existing seed or empty data for a clean restore
      await collection.deleteMany({});
      const result = await collection.insertMany(docs, { ordered: false });
      console.log(`[RESTORED] ${collName}: inserted ${result.insertedCount} documents`);
      totalRestored += result.insertedCount;
    } catch (insertErr) {
      const inserted = insertErr.result ? insertErr.result.nInserted : 0;
      console.log(`[PARTIAL] ${collName}: inserted ${inserted} documents`);
      totalRestored += inserted;
    }
  }

  console.log(`\n=== Restore Complete ===`);
  console.log(`Total documents inserted: ${totalRestored}`);
  await mongoose.disconnect();
}

restoreDatabase().catch((err) => {
  console.error('Failed to restore database:', err);
  process.exit(1);
});
