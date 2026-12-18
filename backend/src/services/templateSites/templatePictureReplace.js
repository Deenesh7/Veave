/**
 * Replaces ONE picture of a page, found by the element the owner clicked (its place in the code and its identity), not by searching the
 * site for the old address. That is what makes every picture replaceable and only the intended one change:
 *   - an <img> gets its src (and the <source> variants of a <picture>);
 *   - an element drawn with a CSS background image gets a background-image of its own;
 *   - a picture that is a field of a list item's data record changes in that record only;
 *   - the same address used elsewhere is not touched (a global swap stays a separate, explicit action).
 * It is the same engine as the section window's Save (editElements), so it checks the code, writes once, records the change in the
 * history and refuses to claim a picture was saved when it was not.
 */
const TemplateAsset = require('../../models/TemplateAsset');
const { getPage } = require('./templateSiteService');
const assets = require('./templateAssetService');
const uploads = require('./templateUploadService');
const elementEditor = require('./templateElementEditor');
const { ValidationError } = require('../../utils/errors');

/** The element's own place first, then every place that used its component (the order the element editor reads `at`). */
function withPlaces(ref) {
  if (Array.isArray(ref.at) && ref.at.length) return ref;
  const trail = Array.isArray(ref.trail) ? ref.trail : [];
  const usages = [...trail].reverse().filter((part) => part?.usageFile && part?.usageLine).map((part) => ({ file: part.usageFile, line: part.usageLine, items: [], keys: [] }));
  return { ...ref, at: [{ file: ref.file, line: ref.line, items: [], keys: [] }, ...usages] };
}

/**
 * @param {object} p
 * @param {object} p.ref        what the preview reports for the clicked element (locate())
 * @param {string} p.imageId    the library picture (an enhanced copy is its own library entry)
 * @param {string} [p.kind]     'img' | 'background' | 'auto' (an <img> is a picture, anything else is drawn as a background)
 * @param {string} [p.alt]      a new alt text (never written unless asked)
 */
/** The library picture to use: the owner's picture, or (version 'enhanced') its AI-enhanced copy, which is a separate stored file. */
async function pictureAsset(site, imageId, version) {
  let asset;
  try { asset = await assets.findAsset(site, imageId); }
  catch (error) {
    // An enhanced copy named by its own id.
    asset = await TemplateAsset.findOne({ _id: imageId, siteId: site._id, source: 'enhanced' }).catch(() => null);
    if (!asset) throw error;
    return asset;
  }
  if (version !== 'enhanced' || asset.source === 'enhanced') return asset;
  const twin = asset.enhancement?.enhancedAssetId ? await TemplateAsset.findOne({ _id: asset.enhancement.enhancedAssetId, siteId: site._id, source: 'enhanced' }) : null;
  if (!twin) throw new ValidationError('The enhanced picture is not ready yet. Wait for the enhancement to finish, or use the original.');
  return twin;
}

async function replacePicture({ user, siteId, pageId, ref, imageId, version = 'original', kind = 'auto', alt = null, acceptShared = false, scope }) {
  if (!ref || typeof ref !== 'object' || !ref.file || !ref.line) throw new ValidationError('That picture could not be identified in the page.');
  const { site } = await getPage(user, siteId, pageId);
  const asset = await pictureAsset(site, imageId, version === 'enhanced' ? 'enhanced' : 'original');
  if (asset.deletedAt) throw new ValidationError('This picture was removed from the library. Choose or upload another one.');
  if ((asset.kind || 'image') !== 'image') throw new ValidationError('Choose a picture, not a video.');
  const to = uploads.toPublic(asset.projectPath);
  const tag = String(ref.tag || '').toLowerCase();
  const as = kind === 'background' ? 'background' : kind === 'img' ? 'img' : (tag === 'img' ? 'img' : 'background');
  const element = withPlaces(ref);
  const op = as === 'img'
    ? { op: 'attr', ref: element, attrs: { src: to, ...(alt ? { alt: String(alt).slice(0, 300) } : {}) } }
    : { op: 'style', ref: element, styles: { backgroundImage: `url("${to}")` } };
  const done = await elementEditor.editElements({ user, siteId, pageId, ops: [op], texts: [], links: [], scope, acceptShared });
  if (done.changed !== false) await TemplateAsset.updateOne({ _id: asset._id }, { $addToSet: { pageIds: pageId } }).catch(() => {});
  return { photo: uploads.present(await TemplateAsset.findById(asset._id).lean()), as, changed: done.changed !== false, results: done.results || [] };
}

module.exports = { replacePicture, withPlaces, pictureAsset };
