/**
 * Reads and writes a template site's files (stored in its Project) safely:
 *  - a write only succeeds if nobody changed the project since it was read (optimistic revision check),
 *  - what a change touched is recorded as before/after pairs for the revision history,
 *  - a change that introduces a syntax, import or export error is refused before anything is written.
 */
const crypto = require('crypto');
const Project = require('../../models/Project');
const generationPipeline = require('../ai/generationPipeline');
const { loadSiteFiles } = require('./templateSiteService');
const { ConflictError, ValidationError } = require('../../utils/errors');

const BLOCKING = new Set(['syntax', 'import', 'export', 'entry']);

const keyOf = (item) => `${item.category}|${item.path}|${String(item.message).slice(0, 120)}`;

/** Problems in `after` that were not already in `before` (an existing problem is not blamed on this change). */
function newProblems(before, after) {
  const known = new Set(generationPipeline.validateGeneratedFiles(before).filter((item) => BLOCKING.has(item.category)).map(keyOf));
  return generationPipeline.validateGeneratedFiles(after).filter((item) => BLOCKING.has(item.category) && !known.has(keyOf(item)));
}

function assertNoNewProblems(before, after) {
  const added = newProblems(before, after);
  if (added.length) throw new ValidationError(`The change was not applied because it would break the site: ${added.slice(0, 3).map((item) => `${item.path}: ${String(item.message).slice(0, 160)}`).join(' | ')}`);
}

/** What changed between two file lists: files whose content differs, were added, or were removed. */
function diffFiles(before, after) {
  const beforeMap = new Map(before.map((file) => [file.path, file]));
  const afterMap = new Map(after.map((file) => [file.path, file]));
  const changed = [];
  const previous = [];
  for (const file of after) {
    const old = beforeMap.get(file.path);
    if (old && old.content === file.content && old.encoding === file.encoding) continue;
    changed.push({ path: file.path, content: file.encoding === 'base64' ? '' : file.content, language: file.language || 'plaintext', deleted: false });
    if (old) previous.push({ path: old.path, content: old.encoding === 'base64' ? '' : old.content, language: old.language || 'plaintext', deleted: false });
  }
  for (const file of before) {
    if (afterMap.has(file.path)) continue;
    changed.push({ path: file.path, content: '', language: file.language || 'plaintext', deleted: true });
    previous.push({ path: file.path, content: file.encoding === 'base64' ? '' : file.content, language: file.language || 'plaintext', deleted: false });
  }
  return { changed, previous };
}

/**
 * A fingerprint of the site's source (every file that is not binary). Uploading or enhancing a picture adds a binary file and moves the
 * project revision, but not this fingerprint: only a change to the code itself does. An editor session compares against it, so its own
 * picture uploads are not mistaken for somebody else's edit, while a real change to the code still is.
 */
function sourceRevisionOf(files) {
  const hash = crypto.createHash('sha1');
  [...files].filter((file) => file.encoding !== 'base64' && file.language !== 'binary' && typeof file.content === 'string')
    .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
    .forEach((file) => { hash.update(file.path); hash.update('\0'); hash.update(file.content); hash.update('\0'); });
  return hash.digest('hex');
}

/** Loads the files together with the project revision they were read at. */
async function readSite(site) {
  const { project, files } = await loadSiteFiles(site);
  return { files, projectRevision: project.revision || 0, project };
}

/**
 * Writes `files` as the site's new files, only if the project is still at `expectedRevision`, as one transaction of the project's unified
 * history (services/history). Returns the new project revision.
 * Throws ConflictError when something else changed the project in between (nothing is written; the caller reloads).
 * @param {object} [record] what the history entry says: { kind, label, jobId, userId, meta, idempotencyKey }
 */
async function writeSite(site, files, expectedRevision, record = {}) {
  // syncProjectFilesStrict: Project's post('findOneAndUpdate') hook keeps ProjectFile (project_files) in sync and a sync failure is
  // propagated instead of returning success for a partial write.
  let result;
  try {
    result = await require('../history/projectHistory').commitProjectChange({
    projectId: site.projectId, userId: record.userId || site.userId, kind: record.kind || 'template_edit', label: record.label || 'Template Studio change',
    source: record.source || 'templateSites', baseRevision: expectedRevision || 0, files, jobId: record.jobId || null, meta: { siteId: String(site._id), ...(record.meta || {}) },
    idempotencyKey: record.idempotencyKey || null, set: { lastEditedBy: site.userId }, writeOptions: { syncProjectFilesStrict: true }
    });
  } catch (error) {
    if (error?.code === 'PROJECT_CONFLICT') throw new ConflictError('The site was changed by another request while this one was running. Nothing was saved; try again.', 'PROJECT_CONFLICT', error.details);
    throw error;
  }
  const saved = result.project;
  if (result.unchanged) return saved?.revision ?? expectedRevision;
  if (!Array.isArray(saved?.files) || saved.files.length !== files.length) {
    throw new Error('The updated site files could not be verified after saving.');
  }
  // Edits to the site are grouped into one entry of the website's version history once it has been quiet for a while.
  try { require('./templateChangeRecorder').schedule(site._id); } catch { /* history grouping never blocks a save */ }
  return saved.revision;
}

/**
 * Takes back this request's own write after a later step failed. Only the exact state that write produced is replaced (the history
 * transaction is rolled back and marked failed); when anything wrote the project since, nothing is changed.
 */
async function rollbackSite(site, files, writtenRevision) {
  const ProjectTransaction = require('../../models/ProjectTransaction');
  const history = require('../history/projectHistory');
  const tx = await ProjectTransaction.findOne({ projectId: site.projectId, resultRevision: writtenRevision, status: 'committed' }).select('transactionId').lean();
  if (tx) return history.rollbackTransaction(tx.transactionId);
  if (history.settings().enabled) return false; // no committed write of this request at that revision: nothing of it to take back
  const saved = await Project.findOneAndUpdate(
    { _id: site.projectId, revision: writtenRevision },
    { $set: { files } },
    { new: true }
  ).select('_id userId revision files').lean();
  return Boolean(saved);
}

module.exports = { sourceRevisionOf, BLOCKING, newProblems, assertNoNewProblems, diffFiles, readSite, writeSite, rollbackSite };
