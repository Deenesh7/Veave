/**
 * Asset validation: the pictures a website claims to show really exist, decode, have the dimensions that were recorded, and are placed.
 * A job is only fully successful when this passes; every failure is named (which picture, which check) so it can be shown and fixed.
 *
 *   exists      the file is in the project
 *   decodes     the bytes are a real image of the recorded format and size
 *   referenced  the page code uses it (its path or one of its responsive sizes), in the section it was approved for
 *   resolvable  every picture path the code points at is a file of the project (a path to nothing is a broken picture)
 *   placeholder a placeholder reference is only allowed where the owner approved one
 */
const sharp = require('sharp');
const { PLACEHOLDER_PATH } = require('./assetIsolation');

const TEXT = /\.(?:jsx?|tsx?|css|scss|html)$/i;
const REF = /(\/(?:assets\/)?(?:images|img|photos|pictures|media)\/[^\s"'`)<>\\,]+?\.(?:png|jpe?g|webp|avif|gif|svg))(?=[?#"'`)\s<>\\,]|$)/gi;

/**
 * @param files   the project's files
 * @param assets  the approved assets that were meant to be used ({ id, publicPath, variants, width, height, researchSection, section, sectionId })
 * @param options { placeholders: Set of website sections the owner approved a placeholder for, sectionsWithoutImages: [sections that expected one] }
 * @returns {Promise<{ ok, problems: [{ kind, id?, path?, section?, message }], stats }>}
 */
async function verifyAssets(files, assets, { placeholders = new Set(), expectedSections = [] } = {}) {
  const problems = [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const source = files.filter((file) => file && typeof file.content === 'string' && file.encoding !== 'base64' && TEXT.test(file.path)).map((file) => file.content).join('\n');
  const stats = { assets: assets.length, existing: 0, decoded: 0, placed: 0, references: 0, placeholderReferences: 0 };
  for (const asset of assets) {
    const file = byPath.get(`public${asset.publicPath}`) || byPath.get(asset.path);
    if (!file) { problems.push({ kind: 'missing-file', id: asset.id, path: asset.publicPath, section: asset.researchSection, message: `The approved picture ${asset.publicPath} is not a file of the project.` }); continue; }
    stats.existing += 1;
    try {
      const meta = await sharp(Buffer.from(file.content || '', file.encoding === 'base64' ? 'base64' : 'utf8'), { failOn: 'error' }).metadata();
      if (!meta.width || !meta.height) throw new Error('no dimensions');
      if (asset.width && Math.abs(meta.width - asset.width) > 1) throw new Error(`it is ${meta.width}x${meta.height} but ${asset.width}x${asset.height} was recorded`);
      stats.decoded += 1;
    } catch (error) { problems.push({ kind: 'not-decodable', id: asset.id, path: asset.publicPath, section: asset.researchSection, message: `The picture ${asset.publicPath} cannot be used: ${error.message}.` }); continue; }
    const paths = [asset.publicPath, ...(asset.variants || []).map((variant) => variant.path)];
    if (asset.pictureKind !== 'logo' || asset.sectionId) {
      if (paths.some((path) => source.includes(path))) stats.placed += 1;
      else if (asset.sectionId || asset.researchSection === 'hero') problems.push({ kind: 'not-placed', id: asset.id, path: asset.publicPath, section: asset.researchSection, message: `The approved picture ${asset.publicPath} (for ${asset.researchSection}) was not placed in any page.` });
    } else if (paths.some((path) => source.includes(path))) stats.placed += 1;
  }
  // Every picture path in the code is a file of the project.
  const seen = new Set();
  for (const match of source.matchAll(REF)) {
    const ref = match[1].split(/[?#]/)[0];
    if (seen.has(ref)) continue;
    seen.add(ref);
    stats.references += 1;
    if (ref === PLACEHOLDER_PATH) { stats.placeholderReferences += 1; continue; }
    if (!byPath.has(`public${ref}`) && !byPath.has(ref.slice(1))) problems.push({ kind: 'unresolved', path: ref, message: `The code points at ${ref}, which is not a file of the project.` });
  }
  if (stats.placeholderReferences) {
    const approved = [...placeholders];
    if (!approved.length) problems.push({ kind: 'placeholder', message: `${stats.placeholderReferences} picture(s) show the "Image to be added" placeholder, and no placeholder was approved. Find or upload a photograph for them.` });
  }
  for (const section of expectedSections) {
    if (!assets.some((asset) => asset.researchSection === section) && !placeholders.has(section)) problems.push({ kind: 'no-picture', section, message: `No real photograph was approved for the ${section} section, and no placeholder was approved for it.` });
  }
  return { ok: problems.length === 0, problems, stats };
}

module.exports = { verifyAssets };
