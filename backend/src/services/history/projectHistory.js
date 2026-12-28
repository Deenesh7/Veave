/**
 * The unified project history: every write to a project's files goes through commitProjectChange, which records it as one
 * transaction (models/ProjectTransaction) and writes the project with the one revision mechanism every writer shares.
 *
 * Commit protocol (MongoDB transactions are not assumed):
 *   1. the project is read and must still be at `baseRevision` (otherwise PROJECT_CONFLICT, nothing written);
 *   2. a `pending` transaction is inserted, naming the transaction the project was last written by (`prevTransactionId`);
 *   3. the project is written with a compare-and-swap on { revision: baseRevision, lastTransactionId: prev }: files, revision + 1 and
 *      lastTransactionId = this transaction, all in that one document write;
 *   4. the transaction is marked `committed` (or `failed` when the compare-and-swap matched nothing).
 * A crash between 2 and 4 leaves a pending transaction. Recovery (reconcile) decides it from the project alone: the write happened if the
 * project still names this transaction as its last one, or if a later transaction names it as its predecessor (the chain survives any
 * number of later writes); otherwise, once the project has moved past the base revision, the write can never happen and it failed.
 */
const crypto = require('crypto');
const Project = require('../../models/Project');
const ProjectTransaction = require('../../models/ProjectTransaction');
const { ConflictError, NotFoundError, ValidationError } = require('../../utils/errors');
const { dehydrateFiles } = require('../storage/s3BlobStorage');
const { historySettings } = require('../../config/aiConfig');
const logger = require('../../utils/logger');

const settings = () => historySettings();

const revisionFilter = (revision) => (revision === 0
  ? { $or: [{ revision: 0 }, { revision: null }, { revision: { $exists: false } }] }
  : { revision });

function conflict(currentRevision, baseRevision) {
  return new ConflictError(
    'This project was changed by someone else since you opened it. Reload to get the latest version before saving.',
    'PROJECT_CONFLICT',
    { currentRevision, baseRevision }
  );
}

function wholeRevision(value, name = 'baseRevision') {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isInteger(n) || n < 0) throw new ValidationError(`${name} must be the project revision the change was based on.`);
  return n;
}

const encodingOf = (file) => (file?.encoding === 'base64' ? 'base64' : 'utf8');

/** What a stored (dehydrated) file version is: its blob, hash and encoding. */
function versionOf(file) {
  if (!file?.blob?.sha256) throw new Error(`${file?.path || 'A file'} has no stored content reference.`);
  return { sha256: file.blob.sha256, blob: file.blob, encoding: encodingOf(file), language: file.language || 'plaintext', size: Number(file.blob.size) || 0 };
}

const sameVersion = (a, b) => Boolean(a && b && a.sha256 === b.sha256 && a.encoding === b.encoding);

/**
 * The file changes between two stored file lists, by path. A file that disappeared from one path and appeared at another with the same
 * content is a rename (explicit `renames` hints first, then any one-to-one match of content); every other appearance is a create, every
 * other disappearance a delete.
 */
function diffChanges(current = [], next = [], renames = []) {
  const now = new Map(current.map((file) => [file.path, file]));
  const after = new Map(next.map((file) => [file.path, file]));
  const changes = [];
  const created = new Set();
  const deleted = new Set();
  for (const [path, file] of after) {
    const old = now.get(path);
    if (!old) { created.add(path); continue; }
    const before = versionOf(old); const later = versionOf(file);
    if (!sameVersion(before, later)) changes.push({ path, op: 'modify', fromPath: null, before, after: later });
  }
  for (const path of now.keys()) if (!after.has(path)) deleted.add(path);
  const pair = (from, to) => {
    changes.push({ path: to, op: 'rename', fromPath: from, before: versionOf(now.get(from)), after: versionOf(after.get(to)) });
    deleted.delete(from); created.delete(to);
  };
  for (const hint of renames || []) if (hint && deleted.has(hint.from) && created.has(hint.to)) pair(hint.from, hint.to);
  const byHash = (paths, map) => {
    const groups = new Map();
    for (const path of paths) { const key = `${map.get(path).blob.sha256}|${encodingOf(map.get(path))}`; groups.set(key, [...(groups.get(key) || []), path]); }
    return groups;
  };
  const gone = byHash(deleted, now); const came = byHash(created, after);
  for (const [key, from] of gone) { const to = came.get(key); if (from.length === 1 && to?.length === 1) pair(from[0], to[0]); }
  for (const path of created) changes.push({ path, op: 'create', fromPath: null, before: null, after: versionOf(after.get(path)) });
  for (const path of deleted) changes.push({ path, op: 'delete', fromPath: null, before: versionOf(now.get(path)), after: null });
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The stored file list a transaction's changes lead back from (`direction` 'before') or to ('after'), applied to `files`. */
function applyChanges(files, changes, direction = 'after') {
  const map = new Map(files.map((file) => [file.path, file]));
  const stored = (path, version) => ({ path, content: '', language: version.language || 'plaintext', encoding: version.encoding, blob: version.blob });
  for (const change of changes) {
    const fromPath = change.fromPath || change.path;
    if (direction === 'before') {
      map.delete(change.path);
      if (change.before) map.set(fromPath, stored(fromPath, change.before));
    } else {
      map.delete(fromPath);
      if (change.after) map.set(change.path, stored(change.path, change.after));
    }
  }
  return [...map.values()];
}

async function markCommitted(tx, extra = {}) {
  await ProjectTransaction.updateOne(
    { transactionId: tx.transactionId, status: { $in: ['pending', 'failed'] } },
    { $set: { status: 'committed', failureReason: null, resultRevision: tx.baseRevision + 1, committedAt: tx.committedAt || new Date(), rollingBack: false, ...extra } }
  );
  if (tx.revertsId) {
    // The transaction this undo/redo reversed is marked, so it is not offered again (also repaired by recovery after a crash).
    await ProjectTransaction.updateOne({ transactionId: tx.revertsId, revertedById: null }, { $set: { revertedById: tx.transactionId } });
  }
}

async function markFailed(tx, reason) {
  // A failed attempt releases its idempotency key, so the same request can be sent again.
  await ProjectTransaction.updateOne(
    { transactionId: tx.transactionId, status: 'pending' },
    { $set: { status: 'failed', failureReason: String(reason || 'not written').slice(0, 500), failedIdempotencyKey: tx.idempotencyKey || null, idempotencyKey: null, rollingBack: false } }
  );
}

/**
 * Decides one pending transaction from the state of its project (see the protocol above). Never guesses a write that may still land:
 * a transaction whose project is still exactly at its base is left pending unless `settleAtBase` (it is older than the recovery age).
 * @returns {'committed'|'failed'|'pending'}
 */
async function reconcile(tx, { settleAtBase = false } = {}) {
  if (!tx || tx.status === 'committed') return tx?.status || 'failed';
  const project = await Project.findById(tx.projectId).select('revision lastTransactionId').lean();
  const named = project && project.lastTransactionId === tx.transactionId;
  // A later transaction read this one's id from the project document, so this write happened. While a rollback of it is in progress, only
  // a committed later transaction proves it is still there (a rollback can only land while the project still names this transaction).
  const succeeded = named || await ProjectTransaction.exists({ projectId: tx.projectId, prevTransactionId: tx.transactionId, ...(tx.rollingBack ? { status: 'committed' } : {}) });
  if (succeeded) {
    // Only a write that really happened makes it committed, including one that recovery wrongly gave up on earlier.
    await markCommitted(tx);
    return 'committed';
  }
  if (tx.status === 'failed') return 'failed';
  if (!project) { await markFailed(tx, 'The project no longer exists.'); return 'failed'; }
  const atBase = (project.revision || 0) === tx.baseRevision && (project.lastTransactionId || null) === (tx.prevTransactionId || null);
  if (!atBase) { await markFailed(tx, 'The project write did not happen (the project moved on without it).'); return 'failed'; }
  if (!settleAtBase) return 'pending';
  await markFailed(tx, 'The project write did not happen (interrupted before writing).');
  return 'failed';
}

/** Recovers every pending transaction (of one project, or all) old enough that no write of it can still be in flight. */
async function recoverPending({ projectId = null, olderThanMs = settings().recoveryAgeMs } = {}) {
  const filter = { status: 'pending', updatedAt: { $lte: new Date(Date.now() - olderThanMs) }, ...(projectId ? { projectId } : {}) };
  const result = { committed: 0, failed: 0, pending: 0 };
  for await (const tx of ProjectTransaction.find(filter).sort({ createdAt: 1 }).lean().cursor()) {
    try { result[await reconcile(tx, { settleAtBase: true })] += 1; }
    catch (error) { result.pending += 1; logger.warn(`History recovery of ${tx.transactionId} failed: ${error.message}`); }
  }
  // An undo or redo that committed while its target was not yet marked (a crash in between) is marked now.
  for await (const tx of ProjectTransaction.find({ status: 'committed', revertsId: { $ne: null }, ...(projectId ? { projectId } : {}) }).select('transactionId revertsId').lean().cursor()) {
    await ProjectTransaction.updateOne({ transactionId: tx.revertsId, revertedById: null }, { $set: { revertedById: tx.transactionId } });
  }
  return result;
}

/** Decides any pending transaction of one project that would otherwise make its history ambiguous (before undo, redo or a listing). */
async function settleProject(projectId) {
  const pending = await ProjectTransaction.find({ projectId, status: 'pending' }).lean();
  const ageMs = settings().recoveryAgeMs;
  for (const tx of pending) await reconcile(tx, { settleAtBase: Date.now() - new Date(tx.updatedAt).getTime() >= ageMs });
  return ProjectTransaction.countDocuments({ projectId, status: 'pending' });
}

let pruning = Promise.resolve();
/** Applies the configured retention (HISTORY_RETENTION_DAYS, HISTORY_MAX_TRANSACTIONS) to one project; pending entries are never removed. */
async function prune(projectId, config = settings()) {
  const removed = { byAge: 0, byCount: 0 };
  if (config.retentionDays > 0) {
    const cutoff = new Date(Date.now() - config.retentionDays * 24 * 60 * 60 * 1000);
    removed.byAge = (await ProjectTransaction.deleteMany({ projectId, status: { $ne: 'pending' }, createdAt: { $lt: cutoff } })).deletedCount || 0;
  }
  if (config.maxTransactions > 0) {
    const keep = await ProjectTransaction.find({ projectId, status: { $ne: 'pending' } }).sort({ createdAt: -1 }).skip(config.maxTransactions - 1).limit(1).select('createdAt').lean();
    if (keep.length) removed.byCount = (await ProjectTransaction.deleteMany({ projectId, status: { $ne: 'pending' }, createdAt: { $lt: keep[0].createdAt } })).deletedCount || 0;
  }
  return removed;
}

function schedulePrune(projectId, config) {
  if (!(config.retentionDays > 0 || config.maxTransactions > 0)) return;
  pruning = pruning.then(() => prune(projectId, config)).catch((error) => logger.warn(`History retention for ${projectId} failed: ${error.message}`));
}

// Fields a transaction may write besides the files whose earlier value is NOT put back by an undo: bookkeeping about the write itself.
// (validation has its own rule: it is put back only by an exact undo, see undoRedo.step.)
const NOT_REVERTED = new Set(['validation', 'lastEditedBy']);
const valueAt = (doc, name) => String(name).split('.').reduce((value, key) => (value === null || value === undefined ? undefined : value[key]), doc);

async function replayOf(projectId, idempotencyKey) {
  if (!idempotencyKey) return null;
  const existing = await ProjectTransaction.findOne({ projectId, idempotencyKey }).lean();
  if (!existing) return null;
  const status = existing.status === 'pending' ? await reconcile(existing) : existing.status;
  if (status === 'committed') {
    return { replayed: true, unchanged: false, transaction: await ProjectTransaction.findOne({ transactionId: existing.transactionId }).lean(), project: await Project.findById(projectId) };
  }
  if (status === 'pending') throw new ConflictError('The same request is still being processed. Wait for it to finish.', 'REQUEST_IN_PROGRESS', { transactionId: existing.transactionId });
  return null; // failed: its key was released, so this is a fresh attempt
}

/**
 * Records and writes one change of a project's files.
 * @param {object} p
 * @param {string} p.projectId
 * @param {number} p.baseRevision   the revision the change was made from; a project at any other revision is a PROJECT_CONFLICT
 * @param {Array}  p.files          the complete file list after the change (text or stored references)
 * @param {object} [p.set]          other project fields written in the same document write (e.g. validation)
 * @param {string} p.kind           ProjectTransaction.KINDS
 * @param {Array}  [p.renames]      [{ from, to }] paths the writer renamed
 * @returns {{ transaction, project, revision, unchanged, replayed }}
 */
async function commitProjectChange({
  projectId, userId = null, kind, label = '', source = null, baseRevision, files, set = {}, renames = [], idempotencyKey = null,
  jobId = null, meta = null, revertsId = null, project: loaded = null, recordEmpty = false, writeOptions = {}
}) {
  if (!ProjectTransaction.KINDS.includes(kind)) throw new Error(`Unknown history transaction kind "${kind}".`);
  if (!Array.isArray(files)) throw new ValidationError('A project change needs the complete list of files.');
  const base = wholeRevision(baseRevision);
  const config = settings();
  const key = idempotencyKey ? String(idempotencyKey).slice(0, 200) : null;
  if (config.enabled) {
    const replay = await replayOf(projectId, key);
    if (replay) return replay;
  }

  const project = loaded && loaded.files && (loaded.revision || 0) === base ? loaded : await Project.findById(projectId).select('files revision lastTransactionId userId validation').lean();
  if (!project) throw new NotFoundError('Project');
  if ((project.revision || 0) !== base) throw conflict(project.revision || 0, base);
  const prev = project.lastTransactionId || null;
  const [current, next] = await Promise.all([dehydrateFiles(project.files || []), dehydrateFiles(files)]);
  const seen = new Set();
  for (const file of next) {
    if (!file?.path || typeof file.path !== 'string') throw new ValidationError('Every file needs a path.');
    if (seen.has(file.path)) throw new ValidationError(`${file.path} appears twice in the change.`);
    seen.add(file.path);
  }
  const changes = diffChanges(current, next, renames);
  const fieldNames = Object.keys(set || {});
  // The other fields this write changes, with their value before and after it, so an undo can put them back (a restore's dependencies
  // and settings, an AI edit's page map); read at the same revision the write is made from.
  const reverted = fieldNames.filter((name) => !NOT_REVERTED.has(name));
  let values = [];
  if (reverted.length) {
    const prior = await Project.findById(projectId).select([...reverted, 'revision'].join(' ')).lean();
    if (!prior) throw new NotFoundError('Project');
    if ((prior.revision || 0) !== base) throw conflict(prior.revision || 0, base);
    values = reverted.map((name) => ({ name, before: valueAt(prior, name) ?? null, after: set[name] ?? null }));
  }
  if (!changes.length && !(recordEmpty && fieldNames.length)) {
    return { unchanged: true, replayed: false, transaction: null, project: await Project.findById(projectId), revision: base };
  }

  let tx = null;
  if (config.enabled) {
    try {
      tx = (await ProjectTransaction.create({
        transactionId: crypto.randomUUID(), projectId, userId: userId || null, kind, label: String(label || '').slice(0, 300), source,
        status: 'pending', baseRevision: base, prevTransactionId: prev, changes,
        // The build report the write replaced, so an exact undo can put it back (the files are then exactly the ones it describes).
        fields: fieldNames.length ? { names: fieldNames, ...(fieldNames.includes('validation') ? { before: { validation: project.validation ?? null } } : {}), ...(values.length ? { values } : {}) } : null,
        revertsId, idempotencyKey: key, jobId: jobId ? String(jobId) : null, meta
      })).toObject();
    } catch (error) {
      if (error?.code === 11000 && key) {
        const replay = await replayOf(projectId, key);
        if (replay) return replay;
      }
      throw error;
    }
  }

  const filter = { _id: projectId, ...revisionFilter(base), ...(config.enabled ? { lastTransactionId: prev } : {}) };
  const update = { $set: { ...set, files: next, ...(config.enabled ? { lastTransactionId: tx.transactionId } : {}), ...(userId ? { lastEditedBy: userId } : {}) }, $inc: { revision: 1 } };
  let saved;
  try {
    saved = await Project.findOneAndUpdate(filter, update, { ...writeOptions, new: true });
  } catch (error) {
    // The write may or may not have reached the database: the project itself says which.
    if (tx) await reconcile(tx).catch(() => {});
    throw error;
  }
  if (!saved) {
    if (tx) await markFailed(tx, 'Revision conflict: the project changed before this write.');
    const now = await Project.findById(projectId).select('revision').lean();
    if (!now) throw new NotFoundError('Project');
    throw conflict(now.revision || 0, base);
  }
  if (tx) {
    await markCommitted(tx);
    tx = { ...tx, status: 'committed', resultRevision: base + 1 };
    schedulePrune(projectId, config);
  }
  return { unchanged: false, replayed: false, transaction: tx, project: saved, revision: saved.revision };
}

/**
 * Takes back a committed transaction whose follow-up work failed (for example an AI job whose bookkeeping failed after its write), so a
 * failed operation leaves no successful transaction. Only exactly the state that transaction wrote is put back: when anything wrote the
 * project since, nothing is changed and false is returned (the newer work stays).
 */
async function rollbackTransaction(transactionId, { set = {} } = {}) {
  const tx = await ProjectTransaction.findOne({ transactionId }).lean();
  if (!tx || tx.status !== 'committed') return false;
  // Back to pending first: if this process stops half way, recovery decides from the project whether the rollback happened.
  await ProjectTransaction.updateOne({ transactionId, status: 'committed' }, { $set: { status: 'pending', rollingBack: true } });
  const keepCommitted = () => ProjectTransaction.updateOne({ transactionId, status: 'pending' }, { $set: { status: 'committed', rollingBack: false } });
  const project = await Project.findById(tx.projectId).select('files revision lastTransactionId').lean();
  if (!project || project.revision !== tx.resultRevision || project.lastTransactionId !== transactionId) { await keepCommitted(); return false; }
  const files = applyChanges(await dehydrateFiles(project.files || []), tx.changes, 'before');
  let saved = null;
  try {
    saved = await Project.findOneAndUpdate(
      { _id: tx.projectId, revision: tx.resultRevision, lastTransactionId: transactionId },
      { $set: { ...set, files, lastTransactionId: tx.prevTransactionId || null }, $inc: { revision: 1 } },
      { new: true }
    );
  } catch (error) {
    await reconcile({ ...tx, status: 'pending', rollingBack: true }).catch(() => {});
    throw error;
  }
  if (!saved) { await keepCommitted(); return false; }
  await ProjectTransaction.updateOne({ transactionId, status: { $in: ['pending', 'committed'] } }, {
    $set: { status: 'failed', failureReason: 'Rolled back: the operation failed after writing.', failedIdempotencyKey: tx.idempotencyKey || null, idempotencyKey: null, rollingBack: false }
  });
  return true;
}

let timer = null;
/** Recovers interrupted transactions now and then every HISTORY_RECOVERY_INTERVAL_MS (0: only now). */
function startRecovery() {
  const config = settings();
  const run = () => recoverPending({ olderThanMs: config.recoveryAgeMs })
    .then((result) => { if (result.committed || result.failed) logger.info(`History recovery: ${result.committed} committed, ${result.failed} failed, ${result.pending} still pending.`); })
    .catch((error) => logger.warn(`History recovery failed: ${error.message}`));
  const first = run();
  if (config.recoveryIntervalMs > 0 && !timer) {
    timer = setInterval(run, config.recoveryIntervalMs);
    timer.unref?.();
  }
  return first;
}

function stopRecovery() { if (timer) clearInterval(timer); timer = null; }

module.exports = {
  commitProjectChange, rollbackTransaction, reconcile, recoverPending, settleProject, prune, startRecovery, stopRecovery,
  diffChanges, applyChanges, versionOf, sameVersion, revisionFilter, conflict, wholeRevision, settings, valueAt,
  _waitForPruning: () => pruning
};
