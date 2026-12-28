/**
 * Revisions of a template site's pages. A revision stores the full content of every file a change touched, so any revision can be
 * restored on its own. Saving is idempotent per job (a job id can own at most one revision) and a restore is itself a new revision,
 * so history is never rewritten.
 */
const TemplatePage = require('../../models/TemplatePage');
const TemplateRevision = require('../../models/TemplateRevision');
const TemplateSite = require('../../models/TemplateSite');
const store = require('./siteFileStore');
const { ownerRequest } = require('./instructionText');
const { getPage, idOf } = require('./templateSiteService');
const { assertNoRunningJob, bumpSite, undoFiles, extractSections } = require('./templatePageService');
const { NotFoundError, ConflictError } = require('../../utils/errors');
const { mergeText } = require('../ai/threeWayMerge');

// Routing and navigation are managed by the page operations, not by restoring one page's history.
const NOT_RESTORED = new Set(['src/App.jsx', 'src/data/site.js', 'package.json']);

async function listRevisions(user, siteId, pageId) {
  const { site, page } = await getPage(user, siteId, pageId);
  const revisions = await TemplateRevision.find({ siteId: site._id, pageId: page._id }).sort({ number: -1 }).select('-files -before').lean();
  // The studio starts an instruction for one section with "In section 06 ("Name"): " or 'In the section "Name": '.
  const sectionOf = (instruction) => {
    const text = String(instruction || '');
    const numbered = /^In section (\d+) \("([^"\n]*)"\): /.exec(text);
    if (numbered) return { number: Number(numbered[1]), name: numbered[2] };
    const named = /^In the section "([^"\n]*)": /.exec(text);
    return named ? { number: null, name: named[1] } : null;
  };
  return { page, revisions: revisions.map((revision) => ({ ...revision, section: sectionOf(revision.instruction), instruction: ownerRequest(revision.instruction), current: revision.number === page.currentRevision })) };
}

/**
 * Records a committed change of one page as the page's next revision and moves the page to it. Safe to call again for the same job.
 */
async function recordPageRevision({ site, page, userId, kind = 'regenerate', instruction = '', changed, previous, jobId = null, validation = null, restoredFrom = null }) {
  if (jobId) {
    const existing = await TemplateRevision.findOne({ siteId: site._id, jobId });
    if (existing) return { revision: existing, created: false };
  }
  const updatedPage = await TemplatePage.findOneAndUpdate({ _id: page._id }, { $inc: { revisionCount: 1 } }, { new: true });
  const number = updatedPage.revisionCount;
  let revision;
  try {
    revision = await TemplateRevision.create({
      siteId: site._id, pageId: page._id, userId, number, kind, instruction, files: changed, before: previous, validation, jobId, restoredFrom
    });
  } catch (error) {
    // The number that was taken for this revision goes back, so history has no gap where nothing was saved.
    await TemplatePage.updateOne({ _id: page._id }, { $inc: { revisionCount: -1 } }).catch(() => {});
    if (error?.code === 11000 && jobId) {
      const winner = await TemplateRevision.findOne({ siteId: site._id, jobId });
      if (winner) return { revision: winner, created: false };
    }
    throw error;
  }
  const updatedSite = await bumpSite(site._id);
  await TemplateRevision.updateOne({ _id: revision._id }, { $set: { siteRevision: updatedSite.revision } });
  await TemplatePage.updateOne({ _id: page._id }, { $set: { currentRevision: number, status: 'ready', lastInstruction: instruction.slice(0, 300), lastError: null } });
  return { revision, created: true };
}

/** Puts the page back as it was at revision `number` (only the files that revision recorded; shared routing/navigation files excluded). */
async function restoreRevision({ user, siteId, pageId, number }) {
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const revision = await TemplateRevision.findOne({ siteId: site._id, pageId: page._id, number: Number(number) });
  if (!revision) throw new NotFoundError('Revision');
  const wanted = revision.files.filter((file) => !file.deleted && !NOT_RESTORED.has(file.path) && /^src\//.test(file.path) && file.content);
  if (!wanted.length) throw new ConflictError('This revision has no page files to restore.');

  const { files: current, projectRevision } = await store.readSite(site);
  const byPath = new Map(current.map((file) => [file.path, file]));
  // What this page's own history last wrote to each file (a later revision of this page, else the restored revision itself). Only the
  // difference between that and the restored content belongs to this restore: a file someone else changed since (another page through
  // a shared component, a visual text edit) keeps those changes, merged line by line, and when both touched the same lines nothing is
  // written and the restore is refused.
  const later = await TemplateRevision.find({ siteId: site._id, pageId: page._id, number: { $gt: revision.number } }).sort({ number: -1 }).select('number files.path files.content files.deleted').lean();
  const lastWritten = (path, fallback) => {
    for (const entry of later) {
      const hit = (entry.files || []).find((file) => file.path === path);
      if (hit) return hit.deleted ? null : String(hit.content ?? '');
    }
    return fallback;
  };
  const conflicts = [];
  let next = current;
  for (const file of wanted) {
    const existing = byPath.get(file.path);
    const now = existing && typeof existing.content === 'string' ? existing.content : null;
    const base = lastWritten(file.path, file.content);
    let content;
    if (now === base) content = file.content; // nobody changed it after this page did: put it back
    else if (now === null && base === file.content) content = file.content; // the file was deleted since: restoring the page brings it back
    else if (now === file.content || base === file.content) continue; // already as wanted, or this page never changed it since: keep what is there
    else if (now !== null && base !== null) {
      content = mergeText(base, now, file.content);
      if (content === null) { conflicts.push(file.path); continue; }
    } else { conflicts.push(file.path); continue; }
    next = existing ? next.map((item) => (item.path === file.path ? { ...item, content } : item)) : [...next, { path: file.path, content, language: file.language, encoding: 'utf8' }];
  }
  if (conflicts.length) {
    throw Object.assign(new ConflictError(`Revision ${revision.number} cannot be restored safely: ${conflicts.join(', ')} ${conflicts.length === 1 ? 'was' : 'were'} changed afterwards on the same lines (by another page, a shared component or a text edit). Nothing was changed. Restore one section instead, or a whole website version from the version history.`, 'RESTORE_CONFLICT'), { conflicts });
  }
  const { changed, previous } = store.diffFiles(current, next);
  if (!changed.length) return { unchanged: true, page, revision };
  store.assertNoNewProblems(current, next);
  const written = await store.writeSite(site, next, projectRevision, { kind: 'restore', userId: idOf(user), label: `Restored revision ${revision.number} of ${page.name}`, meta: { pageId: String(page._id) } });
  try {
    const recorded = await recordPageRevision({ site, page, userId: idOf(user), kind: 'restore', instruction: `Restored revision ${revision.number}`, changed, previous, restoredFrom: revision.number });
    return { unchanged: false, page: await TemplatePage.findById(page._id), revision: recorded.revision };
  } catch (error) {
    await undoFiles(site, { before: current, written });
    throw error;
  }
}

/** The text of one inline <section> block, with where it sits in the source; refuses what cannot be cut out whole. */
function inlineSection(source, pick) {
  const list = extractSections(source, { withRanges: true });
  const item = pick(list);
  if (!item) return null;
  if (item.kind !== 'section' || item.end == null || !/<\/(?:section|Section)>\s*$/.test(source.slice(item.index, item.end))) return { unsupported: true, item };
  return { item, start: item.index, end: item.end };
}

/**
 * Puts ONE section of a page back as it was at an earlier revision (`which` 'after': the section as that revision left it; 'before':
 * as it was just before that revision changed it). The rest of the page stays as it is now. Saved as a new revision, so nothing is lost.
 */
async function restoreSectionRevision({ user, siteId, pageId, number, which = 'after', sectionId, sectionName = '' }) {
  if (!sectionId || typeof sectionId !== 'string') throw new ConflictError('Choose the section to restore.');
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const revision = await TemplateRevision.findOne({ siteId: site._id, pageId: page._id, number: Number(number) });
  if (!revision) throw new NotFoundError('Revision');
  const oldFile = (which === 'before' ? revision.before : revision.files).find((file) => file.path === page.componentPath && !file.deleted && file.content);
  if (!oldFile) throw new ConflictError('That version did not record this page, so the section cannot be brought back from it.');

  const { files: current, projectRevision } = await store.readSite(site);
  const currentFile = current.find((file) => file.path === page.componentPath);
  if (!currentFile || typeof currentFile.content !== 'string') throw new ConflictError('The page file could not be read.');
  const nowList = extractSections(currentFile.content, { withRanges: true });
  const now = nowList.find((entry) => entry.id === sectionId);
  if (!now) throw new ConflictError('That section is no longer on the page. Refresh and try again.');
  const nowBlock = inlineSection(currentFile.content, (list) => list.find((entry) => entry.id === sectionId));
  const oldList = extractSections(oldFile.content, { withRanges: true });
  const wanted = String(sectionName || now.name).trim().toLowerCase();
  const oldBlock = inlineSection(oldFile.content, (list) => list.find((entry) => entry.id === sectionId) || list.find((entry) => entry.name.toLowerCase() === wanted) || (list.length === nowList.length ? list[now.order] : null));
  if (!oldBlock) throw new ConflictError('This section was not on the page in that version.');
  if (oldBlock.unsupported || nowBlock.unsupported) throw new ConflictError('This section is built from its own component file or contains other sections, so it cannot be brought back on its own. Restore the whole page instead.');

  const text = `${currentFile.content.slice(0, nowBlock.start)}${oldFile.content.slice(oldBlock.start, oldBlock.end)}${currentFile.content.slice(nowBlock.end)}`;
  if (text === currentFile.content) return { unchanged: true, page, revision };
  const next = current.map((file) => (file.path === currentFile.path ? { ...file, content: text } : file));
  const { changed, previous } = store.diffFiles(current, next);
  store.assertNoNewProblems(current, next);
  const written = await store.writeSite(site, next, projectRevision, { kind: 'restore', userId: idOf(user), label: `Restored a section of ${page.name}`, meta: { pageId: String(page._id), sectionId } });
  const label = `${which === 'before' ? 'before' : 'after'} change ${revision.number}`;
  try {
    const recorded = await recordPageRevision({ site, page, userId: idOf(user), kind: 'restore', instruction: `In the section "${String(now.name).replace(/"/g, "'")}": Restored the section to how it was ${label}`, changed, previous, restoredFrom: revision.number });
    return { unchanged: false, page: await TemplatePage.findById(page._id), revision: recorded.revision };
  } catch (error) {
    await undoFiles(site, { before: current, written });
    throw error;
  }
}

const CHANGE_KINDS = new Set(['changed', 'added', 'removed', 'look', 'link', 'moved']);
/**
 * Keeps what an AI change made different, in words, with its revision (the studio compares the section before and after). It is written
 * once and only describes: the files of the revision are not touched.
 */
async function describeRevision({ user, siteId, pageId, number, changes, notes }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const list = (Array.isArray(changes) ? changes : []).filter((item) => item && CHANGE_KINDS.has(item.kind)).slice(0, 60)
    .map((item) => ({ kind: item.kind, what: text(item.what, 40), ...Object.fromEntries(['name', 'from', 'to'].map((key) => [key, text(item[key], 300)]).filter(([, value]) => value)) }));
  const remarks = (Array.isArray(notes) ? notes : []).map((note) => text(note, 400)).filter(Boolean).slice(0, 8);
  const revision = await TemplateRevision.findOne({ siteId: site._id, pageId: page._id, number: Number(number) || 0 }).select('_id jobId');
  if (!revision?.jobId) throw new NotFoundError('Revision');
  const written = await TemplateRevision.updateOne({ _id: revision._id, 'changes.0': { $exists: false }, 'changeNotes.0': { $exists: false } }, { $set: { changes: list, changeNotes: remarks } });
  return { recorded: written.modifiedCount > 0 };
}

module.exports = { describeRevision, listRevisions, recordPageRevision, restoreRevision, restoreSectionRevision, NOT_RESTORED };
