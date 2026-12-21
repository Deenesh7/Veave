/**
 * "Change layout" for any existing section of a page: what the section holds and which layouts suit it (inspect), and moving it to
 * another layout (apply). No AI and no credits: the section's own cards are read from the page code and written again with the
 * chosen template (templateSectionTransform). The change is one site revision, so version history, undo and restore see it like any other.
 */
const TemplateRevision = require('../../models/TemplateRevision');
const { getPage, idOf } = require('./templateSiteService');
const { assertNoRunningJob, changeFiles, undoFiles, bumpSite, extractSections } = require('./templatePageService');
const store = require('./siteFileStore');
const layouts = require('./templateSectionLayouts');
const transform = require('./templateSectionTransform');
const imageSections = require('./templateImageSections');
const { ValidationError, ConflictError } = require('../../utils/errors');

const MIME = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
const MAX_INLINE = 350 * 1024;

function findItem(files, page, sectionId) {
  const file = files.find((entry) => entry.path === page.componentPath);
  if (!file || typeof file.content !== 'string') throw new ValidationError('The page file could not be read.');
  const item = extractSections(file.content, { withRanges: true }).find((entry) => entry.id === sectionId);
  if (!item) throw new ValidationError('That section is no longer on the page. Refresh the list and try again.');
  return { ...item, end: item.end ?? undefined };
}

/** An address the studio can show: remote and data addresses as they are, the owner's library thumbnail, or a small file of the site inlined. */
async function displayable(user, siteId, files, records) {
  let library = [];
  try { library = await require('./templateAssetService').listAssets(user, siteId); } catch { library = []; }
  const byPath = new Map(library.map((asset) => [String(asset.path || '').replace(/^\/+/, ''), asset]));
  return records.map((record) => {
    const src = String(record.image || '');
    if (!src) return { ...record, thumb: '' };
    if (/^(?:https?:)?\/\//i.test(src) || src.startsWith('data:')) return { ...record, thumb: src };
    const clean = src.split(/[?#]/)[0].replace(/^\/+/, '');
    const asset = byPath.get(clean);
    if (asset?.thumbnail) return { ...record, thumb: asset.thumbnail };
    const file = files.find((entry) => [clean, `public/${clean}`, `src/${clean}`].includes(entry.path));
    const ext = (clean.split('.').pop() || '').toLowerCase();
    if (!file || !MIME[ext] || typeof file.content !== 'string') return { ...record, thumb: '' };
    if (file.encoding === 'base64') return { ...record, thumb: file.content.length * 0.75 <= MAX_INLINE ? `data:${MIME[ext]};base64,${file.content}` : '' };
    return { ...record, thumb: file.content.length <= MAX_INLINE ? `data:${MIME[ext]};charset=utf-8,${encodeURIComponent(file.content)}` : '' };
  });
}

const familyInfo = (family) => ({ id: family, label: layouts.FAMILIES[family].label });

/**
 * What the layout picker needs for one section: whether it can be rearranged (and why not), the family of layouts that suits it,
 * the content it holds (to preview every template with it), the layout it has now and whether other pages share its file.
 */
async function inspectSection({ user, siteId, pageId, sectionId, family = null }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const { files } = await store.readSite(site);
  const item = findItem(files, page, String(sectionId || ''));
  if (family && !layouts.FAMILIES[family]) throw new ValidationError('Choose one of the layout families.');
  const analysis = transform.analyse(files, page, item, { family });
  const classicHead = (() => { const text = files.find((entry) => entry.path === page.componentPath).content; return /\bdata-image-layout="([a-z0-9-]+)"/.exec(text.slice(item.index, item.index + 600)); })();
  if (!analysis.ok) return { supported: false, reason: analysis.reason, section: { id: item.id, name: item.name } };
  const detected = family || analysis.family;
  const families = [...new Set([analysis.family, ...transform.ALTERNATIVES[analysis.family]])].map(familyInfo);
  const records = await displayable(user, siteId, files, transform.previewRecords(analysis));
  return {
    supported: true, section: { id: item.id, name: item.name }, family: detected, detected: analysis.family, families,
    count: records.length, mode: analysis.mode, records,
    current: analysis.marker || (classicHead ? `classic:${classicHead[1]}` : null),
    classic: Boolean(classicHead), shared: analysis.shared || [], sharedFile: analysis.shared?.length ? analysis.file.path : null
  };
}

async function record({ site, change, user, text }) {
  if (!change.changed.length) return;
  try {
    const updated = await bumpSite(site._id);
    await TemplateRevision.create({ siteId: site._id, pageId: null, userId: idOf(user), number: updated.revision, kind: 'section-layout', instruction: text, files: change.changed, before: change.previous, siteRevision: updated.revision });
  } catch (error) {
    await undoFiles(site, change);
    throw error;
  }
}

/** Moves the section to the chosen layout, keeping its pictures, texts, links and data. */
async function applyLayout({ user, siteId, pageId, sectionId, layoutId, acceptShared = false }) {
  const template = layouts.getTemplate(layoutId);
  if (!template) throw new ValidationError('Choose one of the layouts offered for this section.');
  if (template.engine === 'classic') {
    const result = await imageSections.changeImageLayout({ user, siteId, pageId, sectionId, layoutId: template.classicId });
    return { ...result, layoutId };
  }
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const change = await changeFiles(site, (files) => {
    const item = findItem(files, page, String(sectionId || ''));
    const analysis = transform.analyse(files, page, item, { family: template.family });
    if (!analysis.ok) throw new ValidationError(analysis.reason);
    if (analysis.shared?.length && !acceptShared) {
      throw new ConflictError(`This section is a component that ${analysis.shared.length} other file${analysis.shared.length === 1 ? ' also uses' : 's also use'}. Changing its layout changes it everywhere.`, 'SHARED_COMPONENT', { files: analysis.shared });
    }
    const result = transform.transform(analysis, layoutId);
    return { files: files.map((entry) => (entry.path === analysis.file.path ? { ...entry, content: result.content } : entry)), result: { name: item.name, kept: result.kept, file: analysis.file.path } };
  });
  const result = change.extra.result;
  await record({ site, change, user, text: `Changed the layout of "${result.name}" on ${page.name} to ${template.name}` });
  return { changed: change.changed.length > 0, layoutId, name: result.name, kept: result.kept, file: result.file };
}

module.exports = { inspectSection, applyLayout, findItem };
