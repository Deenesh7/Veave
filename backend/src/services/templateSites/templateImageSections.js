/**
 * Adds a prebuilt image section (see templateImageLayouts) to a page and moves an existing one to another layout, directly and without the
 * AI. A layout change keeps every picture (src, alt, its own settings) in order, keeps the section around the grid (id, heading, classes,
 * anything else in it), never copies a picture to fill a place, and never drops one: pictures beyond the new layout's places are kept in a
 * plain extra row and reported, missing ones are neutral placeholders and reported.
 */
const TemplateRevision = require('../../models/TemplateRevision');
const { getPage, idOf } = require('./templateSiteService');
const { assertNoRunningJob, changeFiles, undoFiles, bumpSite, extractSections, jsxElementEnd } = require('./templatePageService');
const layouts = require('./templateImageLayouts');
const { ValidationError } = require('../../utils/errors');

const indentOf = (text, index) => (/(^|\n)([ \t]*)[^\n]*$/.exec(text.slice(0, index)) || [])[2] || '';
const indented = (block, pad) => block.split('\n').map((line, i) => (i === 0 || !line ? line : pad + line)).join('\n');

function sectionEnd(source, item) {
  const end = item.end ?? jsxElementEnd(source, item.index);
  if (end === null || end === undefined) throw new ValidationError('This section could not be told apart from the rest of the page code. Use the AI instruction instead.');
  return end;
}

function addToSource(source, layoutId, { afterSectionId, placeholder, title, pictures = [] }) {
  const list = extractSections(source, { withRanges: true }).filter((entry) => entry.kind === 'section' || entry.kind === 'component');
  if (!list.length) throw new ValidationError('This page has no section to add the new one next to. Generate the page first.');
  const anchor = afterSectionId ? list.find((entry) => entry.id === afterSectionId) : list[list.length - 1];
  if (!anchor) throw new ValidationError('That section is no longer on the page. Refresh the list and try again.');
  const end = sectionEnd(source, anchor);
  const before = source.slice(0, end);
  const after = source.slice(end);
  const following = after.replace(/^\s+/, '').slice(0, 1);
  if (following !== '<' && following !== '{') throw new ValidationError('The code around this section is a condition or a list, so a new section cannot be added here. Pick another section.');
  const rendered = layouts.renderSection(layoutId, { placeholder, title, pictures });
  const pad = indentOf(source, anchor.index);
  return { content: `${before}\n\n${pad}${indented(rendered.jsx, pad)}${after}`, placeholders: rendered.placeholders };
}

function switchInSource(source, sectionId, layoutId, { placeholder }) {
  const layout = layouts.getLayout(layoutId);
  if (!layout) throw new ValidationError('Choose one of the image layouts.');
  const list = extractSections(source, { withRanges: true });
  const item = list.find((entry) => entry.id === sectionId);
  if (!item) throw new ValidationError('That section is no longer on the page. Refresh the list and try again.');
  const end = sectionEnd(source, item);
  const body = source.slice(item.index, end);
  if (!layouts.layoutOfSection(body)) throw new ValidationError('This section was not made from the image layouts, so its layout cannot be switched here.');
  const open = body.indexOf('<div data-image-grid');
  if (open < 0) throw new ValidationError('The picture grid of this section was edited by hand, so its layout cannot be switched here.');
  const gridStart = item.index + open;
  const gridEnd = jsxElementEnd(source, gridStart);
  if (gridEnd === null) throw new ValidationError('The picture grid of this section could not be read, so its layout cannot be switched here.');
  let blockEnd = gridEnd;
  const extra = /^\s*<div data-image-extra\b/.exec(source.slice(gridEnd));
  if (extra) { const extraStart = gridEnd + extra[0].length - '<div data-image-extra'.length; const extraEnd = jsxElementEnd(source, extraStart); if (extraEnd !== null) blockEnd = extraEnd; }
  const pictures = layouts.readPictures(source.slice(gridStart, blockEnd));
  const filled = layouts.fillPictures(layout, pictures, placeholder);
  const pad = indentOf(source, gridStart);
  const grid = indented(layouts.renderGrid(layout, filled.pictures), pad);
  const head = source.slice(item.index, gridStart).replace(/(\bdata-image-layout=")[a-z0-9-]+(")/, `$1${layout.id}$2`);
  // The section's label follows the layout only while it still holds the old layout's name; a label the owner wrote is theirs.
  const oldLayout = layouts.getLayout(layouts.layoutOfSection(body));
  const headLabeled = oldLayout ? head.replace(`aria-label="${oldLayout.name}"`, `aria-label="${layout.name}"`) : head;
  const label = source.slice(0, item.index).replace(/(\{\/\*\s*Images:\s*)[^*]*?(\s*\*\/\})(\s*)$/, `$1${layout.name}$2$3`);
  return { content: `${label}${headLabeled}${grid}${source.slice(blockEnd)}`, name: headLabeled.includes(`aria-label="${layout.name}"`) ? layout.name : item.name, placeholders: filled.placeholders, extra: filled.extra, kept: pictures.length };
}

/**
 * Turns a section that is NOT from the image library (an AI-written or hand-written section) into one of the image layouts, using the
 * pictures it already shows: every picture with a plain src, in order, with its alt text and settings. Its heading becomes the gallery's
 * title and its id is kept (so links to it still work). Other text and buttons are not part of a gallery: their size is reported.
 */
function convertInSource(source, sectionId, layoutId) {
  const layout = layouts.getLayout(layoutId);
  if (!layout) throw new ValidationError('Choose one of the image layouts.');
  const item = extractSections(source, { withRanges: true }).find((entry) => entry.id === sectionId);
  if (!item) throw new ValidationError('That section is no longer on the page. Refresh the list and try again.');
  if (item.kind !== 'section') throw new ValidationError('This section is a separate component, so its pictures cannot be turned into a gallery here.');
  const end = sectionEnd(source, item);
  const body = source.slice(item.index, end);
  if (/\b(?:map|forEach)\s*\(/.test(body) && !/<img\b[^>]*\bsrc="/.test(body)) throw new ValidationError('The pictures of this section come from a list in the page code, so they cannot be turned into a gallery here.');
  const pictures = layouts.readPictures(body).filter((p) => p.src);
  if (pictures.length < 2) throw new ValidationError('This section has fewer than two pictures to make a gallery from.');
  const heading = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(body);
  const title = heading ? heading[1].replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const words = body.replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).length - title.split(' ').filter(Boolean).length;
  const rendered = layouts.renderSection(layoutId, { pictures, title, domId: item.domId || '' });
  const pad = indentOf(source, item.index);
  const label = /\{\s*\/\*[^*]*\*\/\s*\}\s*$/.exec(source.slice(0, item.index));
  const from = label && !/\S/.test(source.slice(0, label.index).split('\n').pop()) ? label.index : item.index;
  return { content: `${source.slice(0, from)}${from === item.index ? '' : ''}${indented(rendered.jsx, pad)}${source.slice(end)}`, name: item.name, kept: pictures.length, droppedWords: Math.max(0, words), placeholders: 0, extra: 0 };
}

async function record({ site, change, user, kind, text }) {
  if (!change.changed.length) return;
  try {
    const updated = await bumpSite(site._id);
    await TemplateRevision.create({ siteId: site._id, pageId: null, userId: idOf(user), number: updated.revision, kind, instruction: text, files: change.changed, before: change.previous, siteRevision: updated.revision });
  } catch (error) {
    await undoFiles(site, change);
    throw error;
  }
}

async function edit({ user, siteId, pageId, compute, kind, describe }) {
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const change = await changeFiles(site, (files) => {
    const file = files.find((entry) => entry.path === page.componentPath);
    if (!file || typeof file.content !== 'string') throw new ValidationError('The page file could not be read.');
    const result = compute(file.content, files);
    return { files: files.map((entry) => (entry.path === file.path ? { ...entry, content: result.content } : entry)), result };
  });
  const result = change.extra.result;
  await record({ site, change, user, kind, text: describe(result, page) });
  return { changed: change.changed.length > 0, ...result, content: undefined };
}

/** The owner's library pictures that no page uses yet, oldest upload first: they fill a new section before any painted scene does. */
async function unusedLibraryPictures(user, siteId, limit) {
  try {
    const assets = await require('./templateAssetService').listAssets(user, siteId);
    return assets.filter((a) => a.kind === 'image' && !a.deleted && !(a.usedOn || []).length && a.path)
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(0, limit)
      .map((a) => ({ src: a.path.startsWith('/') ? a.path : `/${a.path}`, alt: a.alt || a.caption || String(a.name || '').replace(/\.[a-z0-9]+$/i, '') }));
  } catch { return []; }
}

const SUBJECTS = ['a wide, welcoming view of the place itself', 'people working or learning together, candid and natural', 'a close-up of hands-on activity', 'the buildings and surroundings in good light',
  'a small group in conversation outdoors', 'a quiet detail that shows the character of the place'];
const aspectOf = (slotClass) => { const m = /aspect-\[(\d+)\/(\d+)\]/.exec(slotClass || ''); const r = m ? Number(m[1]) / Number(m[2]) : 1.33; return r >= 1.6 ? '16:9' : r >= 1.2 ? '4:3' : '1:1'; };

/** AI pictures for the places the library could not fill, made in parallel and stored in the library. A picture that cannot be made (no credits, the model refused) is left for a painted scene. */
async function aiPictures(user, siteId, site, layout, count, offset) {
  if (!count || !require('./templateImageGenerator').isEnabled()) return { pictures: [], failed: count, reason: count ? 'AI picture generation is not available right now.' : '' };
  const about = [site?.name, String(site?.description || site?.brief || '').replace(/\s+/g, ' ').slice(0, 220)].filter(Boolean).join(': ');
  const { generateFromPrompt } = require('./templateImagePromptService');
  const jobs = Array.from({ length: count }, (_, i) => generateFromPrompt({ user, siteId, aspect: aspectOf(layouts.slotClassOf(layout, offset + i)),
    prompt: `${about}. ${SUBJECTS[(offset + i) % SUBJECTS.length]}. Picture ${offset + i + 1} of ${layouts.sizeOf(layout)} of one gallery, so each shows something different.` }));
  const results = await Promise.allSettled(jobs);
  const pictures = []; let reason = '';
  results.forEach((r) => { if (r.status === 'fulfilled') pictures.push({ src: r.value.path.startsWith('/') ? r.value.path : `/${r.value.path}`, alt: r.value.alt || '' }); else reason = reason || r.reason?.message || 'A picture could not be made.'; });
  return { pictures, failed: count - pictures.length, reason };
}

const addImageSection = async ({ user, siteId, pageId, layoutId, afterSectionId = null, title = '', ai = true }) => {
  const layout = layouts.getLayout(layoutId);
  if (!layout) throw new ValidationError('Choose one of the image layouts.');
  const size = layouts.sizeOf(layout);
  const library = await unusedLibraryPictures(user, siteId, size);
  const { site } = await getPage(user, siteId, pageId);
  const made = ai ? await aiPictures(user, siteId, site, layout, size - library.length, library.length) : { pictures: [], failed: size - library.length, reason: '' };
  const pictures = [...library, ...made.pictures];
  return edit({ user, siteId, pageId, kind: 'image-section-add',
    compute: (source) => addToSource(source, layoutId, { afterSectionId, title: String(title || '').slice(0, 120), pictures }),
    describe: (_r, page) => `Added an image section (${layouts.getLayout(layoutId).name}) to ${page.name}` }).then((out) => ({ ...out, fromLibrary: library.length, generated: made.pictures.length, failed: made.failed, reason: made.reason }));
};

const changeImageLayout = ({ user, siteId, pageId, sectionId, layoutId, convert = false }) => edit({ user, siteId, pageId, kind: 'image-section-layout',
  compute: (source) => (convert ? convertInSource(source, String(sectionId || ''), layoutId) : switchInSource(source, String(sectionId || ''), layoutId, {})),
  describe: (r, page) => `Changed the layout of "${r.name}" on ${page.name} to ${layouts.getLayout(layoutId).name}` });

module.exports = { addImageSection, changeImageLayout, addToSource, switchInSource, convertInSource, __aiPictures: aiPictures, edit, indentOf, indented, sectionEnd, unusedLibraryPictures };
