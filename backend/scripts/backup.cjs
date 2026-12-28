#!/usr/bin/env node
// Database backups and restores for operators (npm run backup -- <command>). See deploy/ops/BACKUP_AND_RECOVERY.md.
//
//   run [--scheduled]                       take a backup now (--scheduled: the timer's run; skipped if today's is already verified)
//   list                                    list the backups in S3 with their status
//   verify <backupId>                       download a backup and prove it again (checksum, archive, manifest)
//   restore --backup-id <id> --target-db <new database> [--allow-unverified]
//                                           isolated restore into a NEW database, then full verification (never drops anything)
//   recover-production --backup-id <id> --target-db <new database> --confirm-target <same name>
//                      --approved-by <name> --maintenance-window <text>
//                                           the restricted production-recovery restore (still into a new database; cutover is manual)
//   verify-restore --backup-id <id> --target-db <database>
//                                           independent read-only verification of a restored database
//   prune [--apply]                         apply the retention policy (without --apply: report only)
//   check                                   alert and exit 2 when the newest verified backup is too old
//
// Exit codes: 0 success (including a scheduled run skipped because today's backup exists), 1 failure, 2 backup out of date (check),
// 3 skipped because another backup holds the lock.
const fs = require('fs');
const path = require('path');
require('../src/config/loadEnv');
const mongoose = require('mongoose');
const { backupSettings, restoreSettings, redact } = require('../src/config/backupConfig');

const log = {
  info: (message) => console.log(`[${new Date().toISOString()}] ${redact(message)}`),
  warn: (message) => console.warn(`[${new Date().toISOString()}] WARNING ${redact(message)}`),
  error: (message) => console.error(`[${new Date().toISOString()}] ERROR ${redact(message)}`)
};

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) { options._.push(arg); continue; }
    const [key, inline] = arg.slice(2).split(/=(.*)/s);
    if (inline !== undefined) options[key] = inline;
    else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) { options[key] = rest[i + 1]; i += 1; } else options[key] = true;
  }
  return { command, options };
}

/** Collection names of every model the application defines (for the restore report). */
function modelCollections() {
  const dir = path.join(__dirname, '../src/models');
  for (const file of fs.readdirSync(dir)) if (file.endsWith('.js')) { try { require(path.join(dir, file)); } catch { /* a model that fails to load is reported by the app itself */ } }
  return [...new Set(Object.values(mongoose.models).map((model) => model.collection.collectionName))].sort();
}

async function withLiveConnection(settings, work) {
  await mongoose.connect(settings.sourceUri, { serverSelectionTimeoutMS: 10000 });
  try { return await work(); } finally { await mongoose.disconnect(); }
}

async function main() {
  const { command, options } = parse(process.argv.slice(2));
  const backups = () => require('../src/services/backup/backupService');
  const restores = () => require('../src/services/backup/restoreService');
  switch (command) {
    case 'run': {
      const settings = backupSettings();
      const result = await withLiveConnection(settings, () => backups().runBackup({ type: options.scheduled ? 'scheduled' : 'manual', settings, log }));
      if (result.status === 'SKIPPED') { log.info(`Skipped: ${result.reason}`); return result.code === 'BACKUP_LOCKED' ? 3 : 0; }
      console.log(JSON.stringify({ backupId: result.manifest.backupId, status: result.manifest.status, size: result.manifest.artifact.size, documents: result.manifest.contents.totalDocuments, location: `s3://${result.manifest.artifact.bucket}/${result.manifest.artifact.key}`, retention: result.retention && { deleted: result.retention.deleted, orphans: result.retention.orphans } }, null, 2));
      return 0;
    }
    case 'list': {
      const settings = backupSettings();
      const { createStore } = require('../src/services/backup/backupStore');
      const result = await backups().catalog({ settings, store: createStore(settings.storage) });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    case 'verify': {
      const settings = restoreSettings();
      const backupId = options._[0] || options['backup-id'];
      const { createStore } = require('../src/services/backup/backupStore');
      const verified = await backups().verifyStoredBackup({ backupId, settings, store: createStore(settings.storage), workDir: settings.workDir });
      fs.rmSync(verified.dir, { recursive: true, force: true });
      console.log(JSON.stringify({ backupId, status: 'VERIFIED', collections: verified.archive.collections.length, documents: verified.archive.totalDocuments }, null, 2));
      return 0;
    }
    case 'restore':
    case 'recover-production': {
      const settings = restoreSettings();
      const production = command === 'recover-production';
      const run = (takePreRestoreBackup) => restores().restoreBackup({
        backupId: options['backup-id'], targetDb: options['target-db'], mode: production ? 'production-recovery' : 'isolated',
        allowUnverified: Boolean(options['allow-unverified']), confirmTarget: options['confirm-target'], approvedBy: options['approved-by'],
        maintenanceWindow: options['maintenance-window'], takePreRestoreBackup, modelCollections: modelCollections(), settings, log
      });
      let report;
      try {
        if (production) {
          const live = backupSettings();
          report = await withLiveConnection(live, () => run(() => backups().runBackup({ type: 'pre-restore', settings: live, log })));
        } else report = await run();
      } catch (error) {
        if (error.report) console.log(JSON.stringify(error.report, null, 2));
        throw error;
      }
      console.log(JSON.stringify(report, null, 2));
      if (production) log.info(`Restored and verified into "${report.targetDatabase}". Nothing was switched over: follow the cutover steps in BACKUP_AND_RECOVERY.md after the independent verification (verify-restore).`);
      return 0;
    }
    case 'verify-restore': {
      const report = await restores().verifyExistingRestore({ backupId: options['backup-id'], targetDb: options['target-db'], modelCollections: modelCollections(), settings: restoreSettings() });
      console.log(JSON.stringify(report, null, 2));
      return report.status === 'VERIFIED' ? 0 : 1;
    }
    case 'prune': {
      const settings = backupSettings();
      const result = await backups().enforceRetention({ settings, apply: Boolean(options.apply), log });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    case 'check': {
      const settings = backupSettings();
      const result = await withLiveConnection(settings, () => backups().checkFreshness({ settings }));
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 2;
    }
    default:
      console.error('Usage: npm run backup -- <run [--scheduled] | list | verify <id> | restore ... | recover-production ... | verify-restore ... | prune [--apply] | check>');
      return 1;
  }
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  log.error(`${error.code ? `${error.code}: ` : ''}${error.message}`);
  process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(process.exitCode), 100).unref());
