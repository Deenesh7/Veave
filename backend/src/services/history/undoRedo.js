/**
 * Undo and redo over the unified project history (services/history/projectHistory). History is linear:
 *  - undo reverses the newest committed change that is not yet reversed (an undo is itself never undone, it is redone);
 *  - redo reverses the newest undo that is not yet reversed, and only while no new change was made after that undo.
 *
 * Reversing a transaction is a three-way merge per file: base = the file as the transaction left it, current = the file now, wanted =
 * the file before the transaction. Changes made since in other files, or in other lines of the same file, are kept. When the same lines
 * were changed since, the whole step is refused with a structured conflict report (files and line regions) and nothing is written.
 * Created, deleted, renamed and binary files are put back exactly; a binary file changed since is a conflict (it cannot be merged).
 * The step is written through commitProjectChange, so it is itself an auditable transaction, checked against the expected revision.
 */
const Project = require('../../models/Project');
const ProjectTransaction = require('../../models/ProjectTransaction');
const GenerationJob = require('../../models/GenerationJob');
const { AppError, ConflictError } = require('../../utils/errors');
const { hydrateFile, dehydrateFiles } = require('../storage/s3BlobStorage');
const { mergeText, lcsHunks } = require('../ai/threeWayMerge');
const history = require('./projectHistory');

// Jobs that write the project when they finish: a step taken while one runs would be overwritten or make it fail late.
const WRITING_JOB_STATUSES = ['queued', 'processing', 'committing'];

const textOf = async (version) => (await hydrateFile({ path: '', content: '', encoding: version.encoding, blob: version.blob })).content;
const isText = (version) => version && version.encoding !== 'base64';

/** Where, in the file as the transaction left it, both the change being reversed and a later edit touched the same lines (1-based). */
function overlappingRegions(baseText, currentText, wantedText) {
  const base = baseText.split('\n');
  const later = lcsHunks(base, currentText.split('\n'));
  const reverse = lcsHunks(base, wantedText.split('\n'));
  const regions = [];
  for (const a of later) {
    for (const b of reverse) {
      const touches = a.start < b.end && b.start < a.end || (a.start === a.end || b.start === b.end) && a.start <= b.end && b.start <= a.end;
      if (!touches) continue;
      const start = Math.min(a.start, b.start) + 1;
      const end = Math.max(a.end, b.end, start);
      if (!regions.some((region) => region.startLine === start && region.endLine === end)) regions.push({ startLine: start, endLine: end });
    }
  }
  return regions;
}

/**
 * The file list after reversing `tx` on `current` (stored files), or the conflicts that prevent it. Pure apart from reading file contents.
 * @returns {{ files: Array, conflicts: Array<{ path, reason, regions? }>, changed: number }}
 */
async function reversePlan(tx, current) {
  const files = new Map(current.map((file) => [file.path, { ...file }]));
  const conflicts = [];
  let changed = 0;
  let merged = false; // a file kept later edits: the result is not exactly the state before the transaction
  const versionAt = (path) => (files.has(path) ? history.versionOf(files.get(path)) : null);
  const put = (path, version, meta) => { files.set(path, { path, content: '', language: meta?.language || version.language, encoding: version.encoding, blob: version.blob }); changed += 1; };
  const putText = (path, content, version) => { files.set(path, { path, content, language: version.language, encoding: 'utf8' }); changed += 1; };

  /** The content wanted at a path whose current version is `now`, reversing after -> before. */
  async function reverseContent(path, now, after, before) {
    if (history.sameVersion(now, after)) return { version: before };
    if (history.sameVersion(now, before)) return { same: true };
    if (!isText(now) || !isText(after) || !isText(before)) return { conflict: { path, reason: 'This file was replaced after the change, and a binary file cannot be merged.' } };
    const [baseText, currentText, wantedText] = await Promise.all([textOf(after), textOf(now), textOf(before)]);
    const combined = mergeText(baseText, currentText, wantedText);
    if (combined === null) return { conflict: { path, reason: 'The same lines were changed again after this change.', regions: overlappingRegions(baseText, currentText, wantedText) } };
    return { text: combined, version: before };
  }

  for (const change of tx.changes || []) {
    const path = change.path;
    const fromPath = change.fromPath || path;
    const now = versionAt(path);
    if (change.op === 'create') {
      if (!now) continue; // already gone
      if (history.sameVersion(now, change.after)) { files.delete(path); changed += 1; continue; }
      conflicts.push({ path, reason: 'This file was changed after it was created, so removing it would lose those changes.' });
    } else if (change.op === 'delete') {
      if (!now) { put(path, change.before); continue; }
      if (history.sameVersion(now, change.before)) continue; // already back
      conflicts.push({ path, reason: 'A different file was created at this path after it was deleted.' });
    } else if (change.op === 'modify') {
      if (!now) { conflicts.push({ path, reason: 'This file was deleted after the change.' }); continue; }
      const result = await reverseContent(path, now, change.after, change.before);
      if (result.conflict) conflicts.push(result.conflict);
      else if (result.text !== undefined) { merged = true; putText(path, result.text, result.version); }
      else if (result.version) put(path, result.version, files.get(path));
    } else if (change.op === 'rename') {
      const atFrom = versionAt(fromPath);
      if (!now) {
        if (atFrom && history.sameVersion(atFrom, change.before)) continue; // already renamed back
        conflicts.push({ path, reason: `This file was moved or deleted after it was renamed from ${fromPath}.` });
        continue;
      }
      if (atFrom) { conflicts.push({ path: fromPath, reason: `A file was created at ${fromPath} after it was renamed, so the rename cannot be reversed.` }); continue; }
      const result = await reverseContent(path, now, change.after, change.before);
      if (result.conflict) { conflicts.push(result.conflict); continue; }
      const meta = files.get(path);
      files.delete(path);
      if (result.text !== undefined) { merged = true; putText(fromPath, result.text, result.version); }
      else put(fromPath, result.same ? now : result.version, meta);
    }
  }
  return { files: [...files.values()], conflicts, changed, exact: !merged };
}

async function assertNoWritingJob(projectId, { exceptJobId = null } = {}) {
  if (await GenerationJob.exists({ projectId, status: { $in: WRITING_JOB_STATUSES }, ...(exceptJobId ? { jobId: { $ne: exceptJobId } } : {}) })) {
    throw new ConflictError('An AI change is running on this project. Wait for it to finish, or cancel it, before using undo or redo.', 'JOB_RUNNING');
  }
  const TemplateSite = require('../../models/TemplateSite');
  const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
  const sites = await TemplateSite.find({ projectId }).select('_id').lean();
  if (sites.length && await TemplateGenerationJob.exists({ siteId: { $in: sites.map((site) => site._id) }, status: { $in: TemplateGenerationJob.ACTIVE_STATUSES } })) {
    throw new ConflictError('A Template Studio change is running on this website. Wait for it to finish before using undo or redo.', 'JOB_RUNNING');
  }
}

/** True when a committed transaction already reverses `tx` (repairs the marker a crash may have left unset). */
async function isReversed(tx) {
  if (tx.revertedById) return true;
  const by = await ProjectTransaction.findOne({ projectId: tx.projectId, revertsId: tx.transactionId, status: 'committed' }).select('transactionId').lean();
  if (!by) return false;
  await ProjectTransaction.updateOne({ transactionId: tx.transactionId, revertedById: null }, { $set: { revertedById: by.transactionId } });
  return true;
}

const LIGHT = '-changes';

// Changes an AI made (a job, possibly approved after a visual review): what the conversation's "undo" takes back.
const AI_KINDS = ['ai_edit', 'visual_review'];

/** The change a transaction stands for: itself, or for a redo the change it re-applied (kept in meta.original). */
const originalOf = (tx) => (tx ? (tx.meta?.original || { transactionId: tx.transactionId, kind: tx.kind, label: tx.label }) : null);

/**
 * The change an undo reverses: the newest committed change not yet reversed (an undo itself is never undone, it is redone), optionally
 * only among changes of some kinds (`kinds`, by the change they stand for), or exactly one change (`transactionId`). History stays
 * linear: reversing a change that later changes were made on top of keeps those later changes (three-way merge) or is refused.
 */
async function undoCandidate(projectId, { kinds = null, transactionId = null, resultRevision = null } = {}) {
  if (transactionId || Number.isInteger(resultRevision)) {
    // One named change: by id, or by the project revision its write produced (what a save response reports).
    const tx = await ProjectTransaction.findOne({ projectId, status: 'committed', ...(transactionId ? { transactionId: String(transactionId) } : { resultRevision }) }).lean();
    return !tx || tx.kind === 'undo' || await isReversed(tx) ? null : tx;
  }
  const cursor = ProjectTransaction.find({ projectId, status: 'committed', kind: { $ne: 'undo' }, revertedById: null }).sort({ resultRevision: -1 }).lean().cursor();
  for await (const tx of cursor) {
    if (kinds && !kinds.includes(originalOf(tx).kind)) continue;
    if (!(await isReversed(tx))) { await cursor.close(); return tx; }
  }
  return null;
}

/** The undo a redo would reverse, or why there is none ({ invalidatedBy } when a newer change replaced the redo). */
async function redoCandidate(projectId) {
  const seen = new Set();
  for (;;) {
    const undo = await ProjectTransaction.findOne({ projectId, status: 'committed', kind: 'undo', revertedById: null, transactionId: { $nin: [...seen] } }).sort({ resultRevision: -1 }).lean();
    if (!undo) return { tx: null };
    if (await isReversed(undo)) { seen.add(undo.transactionId); continue; }
    const newer = await ProjectTransaction.findOne({ projectId, status: 'committed', kind: { $nin: ['undo', 'redo'] }, resultRevision: { $gt: undo.resultRevision } }).select('transactionId label kind').lean();
    return newer ? { tx: null, invalidatedBy: newer } : { tx: undo };
  }
}

const describe = (tx) => (tx ? { transactionId: tx.transactionId, kind: tx.kind, label: tx.label, createdAt: tx.createdAt, revision: tx.resultRevision } : null);

/** What undo and redo would do now: { canUndo, canRedo, undo, redo, revision, enabled, redoInvalidatedBy }. */
async function status(projectId) {
  const config = history.settings();
  const project = await Project.findById(projectId).select('revision').lean();
  if (!config.enabled || !project) return { enabled: config.enabled, canUndo: false, canRedo: false, undo: null, redo: null, revision: project?.revision ?? null };
  await history.settleProject(projectId);
  const undo = await undoCandidate(projectId);
  const undoAi = await undoCandidate(projectId, { kinds: AI_KINDS });
  const redo = await redoCandidate(projectId);
  const job = Boolean(await GenerationJob.exists({ projectId, status: { $in: WRITING_JOB_STATUSES } }));
  return {
    enabled: true, revision: project.revision || 0, jobRunning: job,
    canUndo: Boolean(undo) && !job, canRedo: Boolean(redo.tx) && !job,
    canUndoAi: Boolean(undoAi) && !job, undoAi: describe(undoAi),
    undo: describe(undo), redo: redo.tx ? describe(redo.tx.meta?.original ? { ...redo.tx.meta.original, resultRevision: redo.tx.resultRevision } : await ProjectTransaction.findOne({ transactionId: redo.tx.revertsId }).select(LIGHT).lean()) : null,
    redoInvalidatedBy: describe(redo.invalidatedBy)
  };
}

/**
 * One undo or redo step.
 * @param {object} p
 * @param {'undo'|'redo'} p.direction
 * @param {number} [p.expectedRevision]  the revision the client saw; any other revision is a PROJECT_CONFLICT (nothing written)
 * @param {string} [p.idempotencyKey]    the same key sent again returns the first result instead of stepping again
 * @returns {{ transaction, project, reversed, replayed }}
 */
async function step({ projectId, userId = null, direction, expectedRevision = null, idempotencyKey = null, source = 'history', exceptJobId = null, undoTarget = {} }) {
  if (direction !== 'undo' && direction !== 'redo') throw new AppError('Say whether to undo or redo.', 400);
  if (!history.settings().enabled) throw new ConflictError('Project history is turned off (HISTORY_TRANSACTIONS), so undo and redo are unavailable.', 'HISTORY_DISABLED');
  const key = idempotencyKey ? String(idempotencyKey).slice(0, 200) : null;
  if (key) {
    const earlier = await ProjectTransaction.findOne({ projectId, idempotencyKey: key }).lean();
    if (earlier) {
      const state = earlier.status === 'pending' ? await history.reconcile(earlier) : earlier.status;
      if (state === 'committed') {
        if (earlier.kind !== direction) throw new ConflictError('This request id was already used for a different change.', 'IDEMPOTENCY_KEY_REUSED');
        return { replayed: true, transaction: earlier, project: await Project.findById(projectId), reversed: describe(earlier.meta?.original || await ProjectTransaction.findOne({ transactionId: earlier.revertsId }).select(LIGHT).lean()) };
      }
      if (state === 'pending') throw new ConflictError('The same request is still being processed. Wait for it to finish.', 'REQUEST_IN_PROGRESS');
    }
  }
  if (await history.settleProject(projectId)) throw new ConflictError('Another change to this project is still being saved. Try again in a moment.', 'HISTORY_BUSY');
  await assertNoWritingJob(projectId, { exceptJobId });
  const project = await Project.findById(projectId).select('files revision lastTransactionId userId validation').lean();
  if (!project) throw new AppError('Project not found', 404);
  const revision = project.revision || 0;
  if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== '') {
    const expected = history.wholeRevision(expectedRevision, 'expectedRevision');
    if (expected !== revision) throw history.conflict(revision, expected);
  }

  let target;
  if (direction === 'undo') {
    target = await undoCandidate(projectId, undoTarget || {});
    if (!target) throw Object.assign(new AppError(undoTarget?.transactionId || Number.isInteger(undoTarget?.resultRevision) ? 'That change cannot be undone (it was already undone, or it is not in the history).' : undoTarget?.kinds ? 'There is no AI change to undo.' : 'There is nothing to undo.', 409), { code: 'NOTHING_TO_UNDO' });
  } else {
    const found = await redoCandidate(projectId);
    if (!found.tx) {
      if (found.invalidatedBy) throw new ConflictError('Redo is no longer available because the project was changed after the undo.', 'REDO_INVALIDATED', { invalidatedBy: describe(found.invalidatedBy) });
      throw Object.assign(new AppError('There is nothing to redo.', 409), { code: 'NOTHING_TO_REDO' });
    }
    target = found.tx;
  }

  const current = await dehydrateFiles(project.files || []);
  const plan = await reversePlan(target, current);
  if (plan.conflicts.length) {
    const names = plan.conflicts.map((item) => item.path);
    throw Object.assign(new ConflictError(
      `${direction === 'undo' ? 'Undo' : 'Redo'} would overwrite later changes in ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}. Nothing was changed.`,
      'HISTORY_CONFLICT',
      { direction, transactionId: target.transactionId, conflicts: plan.conflicts }
    ), { conflicts: names });
  }
  // The change this step is about (for a redo: the change its undo had reversed; for an undo of a redo: the change that redo re-applied).
  const original = direction === 'redo' ? (target.meta?.original || originalOf(await ProjectTransaction.findOne({ transactionId: target.revertsId }).select(LIGHT).lean())) : originalOf(target);
  const label = `${direction === 'undo' ? 'Undo' : 'Redo'}: ${original?.label || original?.kind || 'change'}`;
  // When the step brings the project back exactly to the state before that change (it was the last write and nothing had to be merged),
  // the build report that state had is put back; otherwise the files match no validated build and the preview is rebuilt from them.
  const exact = plan.exact && project.lastTransactionId === target.transactionId;
  const validation = exact ? (target.fields?.before?.validation ?? null) : null;
  // The other fields that change wrote (a restore's dependencies, for example) go back too, each only while it still holds the value
  // that change gave it: a field changed again since keeps the newer value, as a file changed since does.
  const fieldValues = target.fields?.values || [];
  const restored = {};
  if (fieldValues.length) {
    const now = await Project.findById(projectId).select(fieldValues.map((item) => item.name).join(' ')).lean();
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    for (const item of fieldValues) if (same(history.valueAt(now, item.name), item.after)) restored[item.name] = item.before ?? null;
  }
  const result = await history.commitProjectChange({
    projectId, userId, kind: direction, label, source, baseRevision: revision, files: plan.files, project,
    set: { validation, ...restored }, recordEmpty: true, revertsId: target.transactionId, idempotencyKey: key,
    meta: { reverses: { transactionId: target.transactionId, kind: target.kind }, original }
  });
  return { replayed: Boolean(result.replayed), transaction: result.transaction, project: result.project, reversed: describe(original) };
}

/** A page of a project's history, newest first: what each transaction did, without file contents. */
async function list(projectId, { limit, before = null } = {}) {
  const config = history.settings();
  const size = Math.min(Math.max(Number(limit) || config.listLimit, 1), config.listLimit);
  await history.settleProject(projectId);
  const filter = { projectId, status: { $ne: 'failed' }, ...(before ? { createdAt: { $lt: new Date(before) } } : {}) };
  const items = await ProjectTransaction.find(filter).sort({ createdAt: -1 }).limit(size + 1).lean();
  return {
    items: items.slice(0, size).map((tx) => ({
      ...describe(tx), status: tx.status, userId: tx.userId, baseRevision: tx.baseRevision, revertsId: tx.revertsId, revertedById: tx.revertedById, jobId: tx.jobId, source: tx.source,
      changes: (tx.changes || []).map((change) => ({ path: change.path, op: change.op, fromPath: change.fromPath, binary: (change.after || change.before)?.encoding === 'base64' }))
    })),
    next: items.length > size ? items[size - 1].createdAt : null
  };
}

module.exports = { step, status, list, reversePlan, overlappingRegions, undoCandidate, redoCandidate, assertNoWritingJob, WRITING_JOB_STATUSES, AI_KINDS };
