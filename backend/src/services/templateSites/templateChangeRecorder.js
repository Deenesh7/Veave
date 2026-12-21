/**
 * Turns the edits made to a website into entries of its ONE website-level history.
 *
 * Every write to the site's files calls schedule(); when the site has been quiet for a while the edits made since the newest version are
 * recorded as ONE grouped version (so five changes to the homepage are one entry, not five, and typing or dragging never makes entries).
 * Opening the history, starting a risky operation and finishing an AI job record pending edits straight away (flush with force).
 *
 * What "since the newest version" means is read from the saved state itself, never from a counter: the site's files and pages are compared
 * with the newest version, and the page revisions made after it say what the edits were. Nothing is stored that could get out of step, a
 * crash loses nothing (the next flush finds the same difference), and a website whose history was page-by-page gets its past grouped the same way.
 */
const TemplateSite = require('../../models/TemplateSite');
const TemplatePage = require('../../models/TemplatePage');
const TemplateRevision = require('../../models/TemplateRevision');
const TemplateVersion = require('../../models/TemplateVersion');
const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
const Project = require('../../models/Project');
const { ownerRequest } = require('./instructionText');
const logger = require('../../utils/logger');

const QUIET_MS = Number.parseInt(process.env.TEMPLATE_VERSION_QUIET_MS, 10) || 60 * 1000;
const MAX_GROUP_MS = Number.parseInt(process.env.TEMPLATE_VERSION_MAX_GROUP_MS, 10) || 15 * 60 * 1000;

const LABEL = {
  'text-edit': 'Edited text', 'replace-image': 'Changed a picture', 'page-add': 'Added a page', 'page-delete': 'Deleted a page', 'page-rename': 'Renamed a page',
  'page-reorder': 'Reordered the pages', 'section-remove': 'Removed a section', 'image-section-add': 'Added an image section', 'section-add': 'Added a section from the library', 'image-section-layout': 'Changed the layout of an image section', 'section-layout': 'Changed the layout of a section', 'section-background': 'Changed a section background', restore: 'Restored an earlier page revision',
  regenerate: 'Edited with AI', create: 'Created the page'
};

const short = (text, max) => { const value = String(text || '').replace(/\s+/g, ' ').trim(); return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value; };

/** The section an instruction was about: the studio starts those with "In section 06 ("Name"): " or 'In the section "Name": '. */
function sectionOf(instruction) {
  const text = String(instruction || '');
  const numbered = /^In section (\d+) \("([^"\n]*)"\): /.exec(text);
  if (numbered) return numbered[2];
  const named = /^In the section "([^"\n]*)": /.exec(text);
  return named ? named[1] : null;
}

/** What kind of files a list of changed paths is made of. */
function groupPaths(files = []) {
  const groups = { pages: 0, pictures: 0, design: 0, navigation: 0, components: 0, other: 0 };
  for (const { path } of files) {
    if (/^public\//.test(path)) groups.pictures += 1;
    else if (/^(src\/index\.css|tailwind\.config\.js|src\/tokens\.json|index\.html)$/.test(path)) groups.design += 1;
    else if (/^src\/(data\/site\.js|App\.jsx)$/.test(path)) groups.navigation += 1;
    else if (/^src\/pages\//.test(path)) groups.pages += 1;
    else if (/^src\/components\//.test(path)) groups.components += 1;
    else groups.other += 1;
  }
  return groups;
}

/**
 * Names and describes a group of edits. Pure: { revisions (without file bodies), pages (docs), files ([{ path, status }]) } in,
 * { name, description, origin, affectedPages, affectedSections, changes } out.
 */
function describeChanges({ revisions = [], pages = [], files = [] }) {
  const pageById = new Map(pages.map((page) => [String(page._id || page.pageId), page]));
  const changes = revisions.map((revision) => {
    const pageKey = revision.pageId || revision.affectedPageId || null;
    const page = pageKey ? pageById.get(String(pageKey)) : null;
    const request = ownerRequest(revision.instruction);
    const section = sectionOf(revision.instruction);
    const cleaned = request.replace(/^In (?:section [^:\n]*|the section "[^"\n]*"): /, '');
    const ai = revision.kind === 'regenerate';
    const label = LABEL[revision.kind] || 'Changed the website';
    return {
      kind: revision.kind, source: ai ? 'ai' : 'user', pageId: pageKey ? String(pageKey) : null, pageName: page?.name || null, section,
      summary: short(ai ? cleaned || label : (cleaned && revision.kind !== 'restore' ? `${label}: ${cleaned}` : label), 160), at: revision.createdAt
    };
  });

  const groups = groupPaths(files);
  const extras = [];
  if (groups.pictures) extras.push(`${groups.pictures} picture${groups.pictures === 1 ? '' : 's'}`);
  if (groups.design) extras.push('design and theme');
  if (groups.navigation) extras.push('navigation and site settings');

  const sources = new Set(changes.map((change) => change.source));
  const origin = !sources.size ? 'user' : sources.size > 1 ? 'mixed' : (sources.has('ai') ? 'ai' : 'user');
  const pageNames = [...new Set(changes.map((change) => change.pageName).filter(Boolean))];
  const affectedPages = [...new Set(changes.map((change) => change.pageId).filter(Boolean))];
  const affectedSections = [...new Map(changes.filter((change) => change.section).map((change) => [`${change.pageId}:${change.section}`, { pageId: change.pageId, pageName: change.pageName, name: change.section }])).values()];

  let name;
  let description;
  if (!changes.length) {
    name = groups.pictures && !groups.design && !groups.navigation && !groups.pages ? 'Updated pictures'
      : groups.design && !groups.pictures && !groups.pages ? 'Changed the design and theme'
        : groups.navigation && !groups.pictures && !groups.pages && !groups.design ? 'Updated navigation and site settings'
          : 'Updated the website';
    description = extras.length ? `Changed ${extras.join(', ')}${groups.pages ? ` and ${groups.pages} page file${groups.pages === 1 ? '' : 's'}` : ''}.` : 'The website files changed.';
  } else if (changes.length === 1) {
    const only = changes[0];
    name = short(only.source === 'ai' ? `${only.pageName ? `${only.pageName}: ` : ''}${only.summary}` : `${LABEL[only.kind] || 'Changed the website'}${only.pageName ? ` · ${only.pageName}` : ''}`, 110);
    description = only.summary;
  } else {
    const kinds = [...new Set(changes.map((change) => change.kind))];
    const where = pageNames.length ? pageNames.slice(0, 3).join(', ') + (pageNames.length > 3 ? ` and ${pageNames.length - 3} more` : '') : 'the website';
    name = short(kinds.length === 1 && kinds[0] !== 'regenerate' ? `${LABEL[kinds[0]]} · ${where}` : `${changes.length} changes · ${where}`, 110);
    description = short(changes.slice(0, 5).map((change) => change.summary).join('; ') + (changes.length > 5 ? `; and ${changes.length - 5} more` : ''), 580);
  }
  if (changes.length && extras.length) description = short(`${description} Also changed: ${extras.join(', ')}.`, 600);
  return { name: short(name, 118), description, origin, affectedPages, affectedSections, changes: changes.slice(0, 50) };
}

const locks = new Map();
/** One recording at a time per site (in this process): two requests asking at once make one entry. */
function inLock(key, task) {
  const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(task);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

/**
 * Records the edits made since the newest version as one new version. Returns { created, version, skipped }.
 * force: do not wait for the quiet period. ignoreRunning: record even though a generation is running (the caller is that generation).
 */
async function flush(siteOrId, { force = false, ignoreRunning = false, user = null, origin = null, jobId = null } = {}) {
  const versions = require('./templateVersionService');
  const site = siteOrId?._id && siteOrId.projectId ? siteOrId : await TemplateSite.findById(siteOrId);
  if (!site || site.status === 'archived') return { created: false, skipped: 'no-site' };
  return inLock(String(site._id), async () => {
    if (!ignoreRunning && await TemplateGenerationJob.exists({ siteId: site._id, status: { $in: TemplateGenerationJob.ACTIVE_STATUSES } })) return { created: false, skipped: 'running' };
    const head = await TemplateVersion.findOne({ siteId: site._id, status: 'complete' }).sort({ number: -1 });
    const state = await versions.currentState(site);
    if (head && head.treeHash === state.treeHash && head.pagesHash === state.pagesHash) return { created: false, skipped: 'unchanged' };
    if (!force) {
      const project = await Project.findById(site.projectId).select('updatedAt').lean();
      if (project?.updatedAt && Date.now() - new Date(project.updatedAt).getTime() < QUIET_MS) return { created: false, skipped: 'busy' };
    }

    const owner = user || site.userId;
    if (!head) {
      // A website from before website versions existed: its history starts here, with everything it already has.
      const made = await versions.createVersion({ site, user: owner, kind: 'snapshot', name: 'Website before version history', description: 'The website as it was when website-level history started. Earlier page revisions are kept under "Page revisions".', origin: 'system', operation: 'baseline', dedupe: 'head', state });
      return { created: made.created, version: made.version };
    }

    const [revisions, pages, base] = await Promise.all([
      TemplateRevision.find({ siteId: site._id, createdAt: { $gt: head.createdAt } }).sort({ createdAt: 1 }).limit(200).select('-files -before').lean(),
      TemplatePage.find({ siteId: site._id }).select('name route').lean(),
      versions.snapshotFiles(head).catch(() => null)
    ]);
    const diff = base ? versions.diffFileLists(base, state.files) : { list: [], total: 0 };
    // Pages deleted since then are no longer in the page list: their names come from the newest version that had them.
    const known = [...pages, ...head.pages.map((page) => ({ _id: page.pageId, name: page.name, route: page.route }))];
    const described = describeChanges({ revisions, pages: known, files: diff.list });
    const made = await versions.createVersion({
      site, user: owner, kind: 'edit', name: described.name, description: described.description, origin: origin || described.origin, operation: 'auto-group', jobId,
      affectedPages: described.affectedPages, dedupe: 'head', state, extra: { changes: described.changes, affectedSections: described.affectedSections, filesChanged: { files: diff.list, total: diff.total } }
    });
    return { created: made.created, version: made.version };
  });
}

const timers = new Map();
/** Called after every write to a site's files: records the edits once the site has been quiet (or at the latest after a maximum group length). */
function schedule(siteId) {
  if (process.env.NODE_ENV === 'test') return;
  const key = String(siteId);
  const entry = timers.get(key) || { firstAt: Date.now(), timer: null };
  clearTimeout(entry.timer);
  const delay = Date.now() - entry.firstAt >= MAX_GROUP_MS ? 2000 : QUIET_MS;
  entry.timer = setTimeout(async () => {
    timers.delete(key);
    try {
      const result = await flush(key);
      if (result?.skipped === 'running' || result?.skipped === 'busy') schedule(key);
    } catch (error) { logger.warn(`Edits of site ${key} were not grouped into a version: ${error.message}`); }
  }, delay);
  entry.timer.unref?.();
  timers.set(key, entry);
}

module.exports = { flush, schedule, describeChanges, groupPaths, sectionOf, QUIET_MS };
