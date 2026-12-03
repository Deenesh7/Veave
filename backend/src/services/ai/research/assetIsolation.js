/**
 * Strict asset isolation for a website made for a researched organisation.
 *
 * The only photographs such a website may show are the ones its owner approved in the Image Research Preview (plus a neutral placeholder).
 * After the code is written, every picture reference in the project is checked: a picture of the template the site started from, a stock or
 * remote photograph, a picture left from an earlier generation or a link the model invented is replaced by a clearly labelled placeholder.
 * It is never replaced by a different photograph.
 */
const PLACEHOLDER_PATH = '/assets/images/placeholder-image.svg';
const PLACEHOLDER_FILE = 'public/assets/images/placeholder-image.svg';
const PLACEHOLDER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800" role="img" aria-label="Image to be added"><title>Image to be added</title><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#eef0f3"/><stop offset="1" stop-color="#dde1e7"/></linearGradient></defs><rect width="1200" height="800" fill="url(#g)"/><g fill="none" stroke="#9aa3af" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"><rect x="470" y="300" width="260" height="190" rx="18"/><circle cx="545" cy="365" r="24"/><path d="M480 470l75-75 55 55 40-40 70 70"/></g><text x="600" y="570" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#6b7280">Image to be added</text></svg>';

const TEXT_FILE = /\.(?:jsx?|tsx?|css|scss|html|json)$/i;
const IMAGE_EXT = '(?:png|jpe?g|webp|avif|gif|svg|bmp|tiff?)';
const PHOTO_HOSTS = /(?:images\.unsplash\.com|source\.unsplash\.com|plus\.unsplash\.com|images\.pexels\.com|cdn\.pixabay\.com|picsum\.photos|loremflickr\.com|placehold\.co|placeholder\.com|via\.placeholder\.com|dummyimage\.com|placekitten\.com|source\.boringavatars\.com|i\.pravatar\.cc|randomuser\.me|shutterstock\.com|istockphoto\.com|gettyimages\.com|adobestock\.com|freepik\.com)/i;
// Remote pictures (an image extension, or a photo host) and the project's own picture folders.
const REMOTE = new RegExp(`https?:\\/\\/[^\\s"'\`)<>\\\\]+`, 'gi');
const LOCAL = new RegExp(`(?<![\\w./-])\\/(?:assets\\/)?(?:images|img|photos|pictures|media)\\/[^\\s"'\`)<>\\\\]+?\\.${IMAGE_EXT}(?=[?#"'\`)\\s<>\\\\]|$)`, 'gi');

const isPictureUrl = (url) => PHOTO_HOSTS.test(url) || new RegExp(`\\.${IMAGE_EXT}(?:[?#]|$)`, 'i').test(url) || /\/(?:photo|image|img)s?\//i.test(url) && /unsplash|pexels|pixabay|cloudinary|imgix|squarespace-cdn|wixstatic|googleusercontent/i.test(url);

/**
 * @param files    the project's files
 * @param allowed  { paths: Set of public paths that may be shown (the approved pictures), urls: Set of exact remote addresses that may stay }
 * @returns {{ files, replaced: [{ file, was }], checked: number }}
 */
function isolate(files, { paths = new Set(), urls = new Set(), prune = null } = {}) {
  const allowedPaths = new Set([...paths, PLACEHOLDER_PATH]);
  const replaced = [];
  let checked = 0;
  const out = files.map((file) => {
    if (!file || file.encoding === 'base64' || typeof file.content !== 'string' || !TEXT_FILE.test(file.path) || /^(?:package(?:-lock)?\.json|public\/assets\/images\/manifest)|image-manifest\.json$/i.test(file.path)) return file;
    if (/^public\/.*\.svg$/i.test(file.path)) return file;
    let changed = false;
    let content = file.content.replace(REMOTE, (match) => {
      const url = match.replace(/[.,;]+$/, '');
      if (!isPictureUrl(url) || urls.has(url)) return match;
      if (/^https?:\/\/(?:fonts\.(?:googleapis|gstatic)\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/i.test(url)) return match;
      checked += 1;
      replaced.push({ file: file.path, was: url.slice(0, 160) });
      changed = true;
      return PLACEHOLDER_PATH + match.slice(url.length);
    });
    content = content.replace(LOCAL, (match) => {
      const path = match.split(/[?#]/)[0];
      checked += 1;
      if (allowedPaths.has(path)) return match;
      replaced.push({ file: file.path, was: match.slice(0, 160) });
      changed = true;
      return PLACEHOLDER_PATH;
    });
    return changed ? { ...file, content } : file;
  });
  // Picture files of earlier steps that nothing approved refers to any more are removed from the project.
  const pruned = [];
  let kept = out;
  if (prune) {
    const text = out.filter((file) => file && file.encoding !== 'base64' && typeof file.content === 'string').map((file) => file.content).join('\n');
    kept = out.filter((file) => {
      if (!file || !prune.test(file.path || '')) return true;
      const publicPath = `/${file.path.replace(/^public\//, '')}`;
      if (allowedPaths.has(publicPath) || text.includes(publicPath)) return true;
      pruned.push(file.path);
      return false;
    });
  }
  const needsPlaceholder = replaced.length > 0 || kept.some((file) => typeof file?.content === 'string' && file.content.includes(PLACEHOLDER_PATH));
  const hasPlaceholder = kept.some((file) => file?.path === PLACEHOLDER_FILE);
  return { files: needsPlaceholder && !hasPlaceholder ? [...kept, { path: PLACEHOLDER_FILE, content: PLACEHOLDER_SVG, language: 'svg', encoding: 'utf8' }] : kept, replaced, pruned, checked };
}

/** Prompt text: what the writer may and may not show. */
function promptBlock(assets, { organisation = '' } = {}) {
  const lines = assets.map((asset) => {
    const where = asset.sectionId ? ` in "${asset.section}" on ${asset.page}` : '';
    const frame = `${asset.width}x${asset.height} (aspect ${asset.width}/${asset.height})`;
    const how = asset.pictureKind === 'logo'
      ? 'logo: object-contain, keep its proportion, transparent background'
      : `${asset.fit === 'pad' ? 'object-contain on the background colour ' + (asset.background || 'matching') : 'object-cover'}, object-position ${asset.objectPosition || '50% 50%'}, ${asset.loading === 'eager' ? 'loading="eager" fetchPriority="high" (above the fold)' : 'loading="lazy"'}`;
    return `- ${asset.publicPath} -> ${asset.researchSection || 'gallery'}${where}; ${frame}; ${how}; srcSet="${asset.srcset || asset.publicPath}" sizes="${asset.sizes || '100vw'}"; alt: "${String(asset.alt || '').replace(/"/g, "'")}"; source: ${asset.sourcePage || asset.provider || 'owner'}`;
  });
  return `APPROVED IMAGES FOR ${organisation || 'THE ORGANISATION'} (the owner reviewed and approved exactly these; each is assigned to the website section it was approved for, and each was already resized, cropped around its main subject or padded for that section's frame, so it must be shown WITHOUT any further stretching or cropping):
${lines.length ? lines.join('\n') : '- (none were approved)'}
IMAGE RULES (strict, checked after the code is written):
- Use ONLY the pictures listed above, each in the section it is assigned to (the assignment above is the owner's decision; do not move the hero picture elsewhere or use a person's photograph where it was not assigned).
- Never use stock photographs, remote image addresses, pictures from the template the site started from, pictures of other organisations or portraits of people who are not listed. Never invent an image path or address.
- A section that has no approved picture shows none, or this neutral placeholder: ${PLACEHOLDER_PATH} (labelled "Image to be added"). Never fill it with an unrelated picture.
- Write every picture as <img src="the path" srcSet="the srcSet" sizes="the sizes" width={w} height={h} alt="..." loading=... decoding="async" className="w-full h-auto ..." /> inside a frame whose proportion is the picture's own (style={{ aspectRatio: 'w / h' }} or aspect-[w/h]); use the listed object-fit and object-position. Never set a width and a height that differ in proportion from the picture, never use CSS to stretch or squash it, and never crop it again with a different frame.
- The hero picture is the only one that loads eagerly; every other picture below the first screen is lazy.`;
}

module.exports = { isolate, promptBlock, PLACEHOLDER_PATH, PLACEHOLDER_FILE, PLACEHOLDER_SVG, isPictureUrl };
