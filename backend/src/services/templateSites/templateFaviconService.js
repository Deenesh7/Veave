/**
 * The favicon of a template site: the small icon a browser shows on the tab, plus the icons phones and "install" prompts use.
 *
 * The owner picks a picture from the library or uploads a file. It is checked from its real bytes (never from its name), cut into every
 * size below, stored in the site's own files (public/, so the Vite build copies them into the published site and versions, branches and
 * restores carry them along) and named by tags in index.html and by public/site.webmanifest. The original of an uploaded picture goes
 * to the picture library through the normal upload pipeline. The choice is recorded on the TemplateSite (favicon).
 *
 * Every problem comes back as a message a person can act on, and nothing is changed then.
 */
const crypto = require('crypto');
const sharp = require('sharp');
const { getSite } = require('./templateSiteService');
const store = require('./siteFileStore');
const { assertNoRunningJob, changeFiles, bumpSite } = require('./templatePageService');
const { readAssetFile, findAsset } = require('./templateAssetService');
const { ValidationError, ConflictError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const SIZES = [16, 32, 48, 64, 96, 180, 192, 512];
const ICO_SIZES = [16, 32, 48];
const LINK_SIZES = [16, 32, 48];
const MIN_SIDE = 16;
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_TEXT = 'JPG, JPEG, PNG, WebP, ICO or SVG';
const FILE_FOR = (size) => (size === 180 ? 'public/apple-touch-icon.png' : size >= 192 ? `public/android-chrome-${size}x${size}.png` : `public/favicon-${size}x${size}.png`);
// Every file this feature writes. A new icon removes all of them first, so replacing never leaves stale files behind.
const FAVICON_FILES = /^public\/(?:favicon(?:-\d+x\d+)?\.(?:png|ico|svg|jpe?g|webp)|apple-touch-icon\.png|android-chrome-\d+x\d+\.png)$/;
const MANIFEST = 'public/site.webmanifest';
const HEX = /^#[0-9a-f]{6}$/i;

/** What the bytes really are: 'png' | 'jpeg' | 'webp' | 'ico' | 'svg' | null. */
function sniff(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buffer.length >= 6 && buffer.readUInt16LE(0) === 0 && buffer.readUInt16LE(2) === 1 && buffer.readUInt16LE(4) >= 1) return 'ico';
  const head = buffer.subarray(0, 1024).toString('utf8').replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'svg';
  return null;
}

function checkSvg(buffer) {
  const text = buffer.toString('utf8');
  if (/<script[\s>]|<foreignObject|\son\w+\s*=|javascript:|<iframe|<embed|<object/i.test(text)) throw new ValidationError('This SVG contains scripts or embedded content, which a favicon cannot have. Export a plain SVG and try again.');
  if (!/<svg[^>]*\b(viewBox|width)\s*=/i.test(text)) throw new ValidationError('This SVG has no size (viewBox). Export it again with a viewBox so browsers can draw it.');
}

/** The pictures inside an .ico file: [{ side, data, png }]. */
function icoEntries(buffer) {
  const count = buffer.readUInt16LE(4);
  const entries = [];
  for (let i = 0; i < count && 6 + i * 16 + 16 <= buffer.length; i += 1) {
    const at = 6 + i * 16;
    const size = buffer.readUInt32LE(at + 8);
    const offset = buffer.readUInt32LE(at + 12);
    if (offset + size > buffer.length) continue;
    const data = buffer.subarray(offset, offset + size);
    entries.push({ side: Math.max(buffer[at] || 256, buffer[at + 1] || 256), data, png: sniff(data) === 'png' });
  }
  return entries;
}

/** An .ico file holding one PNG picture per size (browsers and Windows read PNG-in-ICO). */
function writeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const entries = Buffer.alloc(16 * pngs.length);
  let offset = 6 + entries.length;
  pngs.forEach(({ size, data }, i) => {
    const at = i * 16;
    entries[at] = size >= 256 ? 0 : size; entries[at + 1] = size >= 256 ? 0 : size;
    entries.writeUInt16LE(1, at + 4); entries.writeUInt16LE(32, at + 6);
    entries.writeUInt32LE(data.length, at + 8); entries.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([header, entries, ...pngs.map((item) => item.data)]);
}

const tag = (attrs) => `    <link ${attrs} />`;

/** The tags a site's <head> gets. `v` changes with every new icon, so browsers fetch the new files instead of a cached old one. */
function headTags({ kind, v, themeColor }) {
  const query = `?v=${v}`;
  const tags = [];
  if (kind === 'svg') tags.push(tag(`rel="icon" type="image/svg+xml" href="/favicon.svg${query}"`));
  if (kind !== 'ico-only') LINK_SIZES.slice().reverse().forEach((size) => tags.push(tag(`rel="icon" type="image/png" sizes="${size}x${size}" href="/favicon-${size}x${size}.png${query}"`)));
  tags.push(tag(`rel="icon" href="/favicon.ico${query}" sizes="${kind === 'ico-only' ? 'any' : '16x16 32x32 48x48'}"`));
  if (kind !== 'ico-only') {
    tags.push(tag(`rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png${query}"`));
    tags.push(tag(`rel="manifest" href="/site.webmanifest${query}"`));
  }
  if (themeColor) tags.push(`    <meta name="theme-color" content="${themeColor}" />`);
  return tags;
}

/** index.html with the old icon, manifest and (when one is written) theme-colour tags removed and the new ones placed just before </head>. */
function withTags(html, options) {
  let without = html.replace(/[ \t]*<link\b[^>]*\brel=["'](?:shortcut icon|icon|apple-touch-icon(?:-precomposed)?|manifest)["'][^>]*>[ \t]*\r?\n?/gi, '');
  if (options.themeColor) without = without.replace(/[ \t]*<meta\b[^>]*\bname=["']theme-color["'][^>]*>[ \t]*\r?\n?/gi, '');
  if (!/<\/head>/i.test(without)) throw new ValidationError('The site\'s index.html has no <head>, so the icon cannot be added. Ask the AI to repair index.html first.');
  return without.replace(/<\/head>/i, `${headTags(options).join('\n')}\n  </head>`);
}

/** The manifest: the site's own entries are kept when one already exists; only its icons (and colours, when configured) are set. */
function manifestFor(existing, { name, v, themeColor }) {
  let base = {};
  try { const parsed = JSON.parse(existing || '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed; } catch { base = {}; }
  const icon = (size) => ({ src: `android-chrome-${size}x${size}.png?v=${v}`, sizes: `${size}x${size}`, type: 'image/png' });
  const manifest = {
    ...base,
    name: base.name || name,
    short_name: base.short_name || String(name).slice(0, 12),
    icons: [icon(192), icon(512), { ...icon(512), purpose: 'maskable' }],
    start_url: base.start_url || './', // relative: the manifest works on a custom domain and under a sub-path alike
    display: base.display || 'standalone',
    ...(themeColor ? { theme_color: themeColor, background_color: base.background_color || '#FFFFFF' } : {})
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const binary = (path, buffer) => ({ path, content: buffer.toString('base64'), language: 'binary', encoding: 'base64' });

/** One square PNG of `side` pixels: the whole picture fitted inside (never stretched or cut), transparent where the picture does not reach. */
async function renderSize(source, side, { opaque = false } = {}) {
  let image = sharp(source).rotate().resize(side, side, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 }, kernel: 'lanczos3' });
  if (side <= 48) image = image.sharpen({ sigma: 0.4 });
  if (opaque) image = image.flatten({ background: '#ffffff' }); // iOS paints transparent areas black
  return image.png({ compressionLevel: 9 }).toBuffer();
}

/** Reads the picture and builds every file to store: [{ path, buffer }] and what to write into index.html. */
async function build(input, { maxBytes = MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw new ValidationError('Choose an icon file to use as the favicon.');
  if (input.length > maxBytes) throw new ValidationError(`The icon is larger than ${Math.round(maxBytes / 1048576)} MB. A favicon should be a small file; export it at 512 × 512 pixels or smaller.`);
  let buffer = input;
  let kind = sniff(buffer);
  if (!kind) throw new ValidationError(`This file is not a favicon the browser can use. Use a ${ALLOWED_TEXT} file.`);
  const version = crypto.createHash('sha256').update(input).digest('hex').slice(0, 10);
  const source = { kind, bytes: input.length };

  if (kind === 'svg') checkSvg(buffer);
  if (kind === 'ico') {
    const entries = icoEntries(buffer);
    if (!entries.length) throw new ValidationError('The .ico file is empty or damaged.');
    const best = entries.filter((entry) => entry.png).sort((a, b) => b.side - a.side)[0];
    if (Math.max(...entries.map((entry) => entry.side)) < MIN_SIDE) throw new ValidationError(`The .ico file is too small (${Math.max(...entries.map((entry) => entry.side))} px). It needs at least a ${MIN_SIDE} × ${MIN_SIDE} icon; 48 × 48 is best.`);
    // An old-style .ico (bitmaps) cannot be cut into sizes; it is stored as it is and is the only icon named.
    if (!best) return { kind: 'ico-only', version, source: { ...source, width: Math.max(...entries.map((entry) => entry.side)), height: Math.max(...entries.map((entry) => entry.side)), square: true }, files: [{ path: 'public/favicon.ico', buffer }] };
    buffer = best.data; // the biggest picture inside the .ico is cut again like any PNG
  }

  let meta;
  try { meta = await sharp(buffer, kind === 'svg' ? { density: 300 } : {}).metadata(); } catch { throw new ValidationError('The picture could not be read. It may be damaged; export it again as a PNG.'); }
  if (!meta.width || !meta.height) throw new ValidationError('The picture could not be read. Export it again as a PNG.');
  if (kind !== 'svg' && Math.min(meta.width, meta.height) < MIN_SIDE) throw new ValidationError(`The picture is too small (${meta.width} × ${meta.height}). A favicon needs at least ${MIN_SIDE} × ${MIN_SIDE} pixels; 512 × 512 is best.`);
  if (meta.pages > 1 && kind === 'webp') buffer = await sharp(buffer, { pages: 1 }).png().toBuffer(); // an animated WebP: its first frame

  // An SVG is drawn once at a large size; every size is cut from that.
  let master = buffer;
  if (kind === 'svg') {
    const longest = Math.max(meta.width, meta.height);
    try { master = await sharp(buffer, { density: Math.min(2400, Math.max(72, Math.ceil((72 * 1024) / longest))) }).resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer(); }
    catch { throw new ValidationError('This SVG could not be drawn. Export it again as a plain SVG or a PNG.'); }
  }

  const rendered = new Map();
  try {
    for (const size of SIZES) rendered.set(size, await renderSize(master, size, { opaque: size === 180 && meta.hasAlpha !== false }));
  } catch (error) {
    logger.error(`Favicon processing failed: ${error.message}`);
    throw new ValidationError('The picture could not be turned into icons. Export it again as a PNG and try again.');
  }
  const files = SIZES.map((size) => ({ path: FILE_FOR(size), buffer: rendered.get(size) }));
  files.push({ path: 'public/favicon.ico', buffer: writeIco(ICO_SIZES.map((size) => ({ size, data: rendered.get(size) }))) });
  if (kind === 'svg') files.push({ path: 'public/favicon.svg', buffer: input });
  const side = kind === 'svg' ? null : { width: meta.width, height: meta.height };
  return {
    kind: kind === 'svg' ? 'svg' : 'png', version, files,
    source: { ...source, ...(side || {}), square: side ? side.width === side.height : true, smallerThanBiggest: side ? Math.max(side.width, side.height) < 512 : false }
  };
}

const themeColorOf = (site) => (HEX.test(site.theme?.colors?.primary || '') ? site.theme.colors.primary.toUpperCase() : null);

async function apply({ user, siteId, buffer, original = null, maxBytes }) {
  const site = await getSite(user, siteId);
  await assertNoRunningJob(site._id);
  const built = await build(buffer, { maxBytes });
  const themeColor = themeColorOf(site);
  await require('./templateVersionService').snapshotBefore(site, user, 'Before changing the favicon', { operation: 'favicon' });
  const change = await changeFiles(site, (files) => {
    const index = files.find((file) => file.path === 'index.html');
    if (!index) throw new ValidationError('The site has no index.html, so the favicon cannot be added.');
    const keep = files.filter((file) => !FAVICON_FILES.test(file.path) && file.path !== 'index.html' && file.path !== MANIFEST);
    const generated = built.files.map((item) => binary(item.path, item.buffer));
    const old = files.find((file) => file.path === MANIFEST);
    let manifest = [];
    if (built.kind !== 'ico-only') {
      const existing = old && old.encoding !== 'base64' ? old.content : '';
      manifest = [{ path: MANIFEST, content: manifestFor(existing, { name: site.name, v: built.version, themeColor }), language: 'json', encoding: 'utf8' }];
    } else if (old) manifest = [old];
    return { files: [...keep, { ...index, content: withTags(index.content, { kind: built.kind, v: built.version, themeColor }) }, ...generated, ...manifest] };
  }).catch((error) => {
    if (error instanceof ConflictError) throw new ConflictError('The site was saved at the same moment. Please try again.');
    throw error;
  });
  const favicon = {
    kind: built.kind, version: built.version, updatedAt: new Date().toISOString(),
    source: { ...built.source, name: original?.name || null, assetId: original?.assetId || null },
    sizes: built.kind === 'ico-only' ? [] : SIZES, themeColor
  };
  await bumpSite(site._id, { favicon });
  return { ...favicon, files: built.files.map((item) => item.path), changed: change.changed.length > 0 };
}

/** Uses a picture of the site's library as the favicon. */
async function setFromLibrary({ user, siteId, imageId }) {
  const site = await getSite(user, siteId);
  const asset = await findAsset(site, imageId);
  if (asset.deletedAt) throw new ConflictError('This picture was removed from the library. Choose or upload another one.');
  if ((asset.kind || 'image') !== 'image') throw new ValidationError('A favicon must be a picture, not a video.');
  const { buffer } = await readAssetFile(user, siteId, imageId);
  return apply({ user, siteId, buffer, maxBytes: 64 * 1024 * 1024, original: { name: asset.originalName || asset.name || null, assetId: String(asset._id) } });
}

/** Uploads a file: the original of a picture is kept in the library (same pipeline as every upload), then it is made into the icons. */
async function setFromUpload({ user, siteId, buffer, originalName = 'favicon' }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ValidationError('Choose an icon file to use as the favicon.');
  const kind = sniff(buffer);
  let original = { name: originalName, assetId: null };
  if (kind === 'png' || kind === 'jpeg' || kind === 'webp') {
    if (buffer.length > MAX_BYTES) throw new ValidationError(`The icon is larger than ${MAX_BYTES / 1048576} MB. A favicon should be a small file; export it at 512 × 512 pixels or smaller.`);
    const stored = await require('./templateUploadService').addUpload({ user, siteId, buffer, originalName });
    original = { name: originalName, assetId: stored.photo?.id || null };
  }
  return apply({ user, siteId, buffer, original });
}

/** The favicon a site has now, read from its files (so it is right after a restore or a branch too), with a small picture to show. */
async function describe({ user, siteId }) {
  const site = await getSite(user, siteId);
  const { files } = await store.readSite(site);
  const has = (path) => files.some((file) => file.path === path);
  const index = files.find((file) => file.path === 'index.html');
  const named = Boolean(index && /<link\b[^>]*\brel=["'](?:shortcut icon|icon)["']/i.test(index.content || ''));
  const previewPath = [`public/favicon-96x96.png`, 'public/favicon.svg', 'public/favicon-48x48.png', 'public/favicon.ico'].find(has);
  if (!named || !previewPath) return { favicon: null, preview: null };
  const file = await require('../storage/s3BlobStorage').hydrateFile(files.find((item) => item.path === previewPath));
  const mime = previewPath.endsWith('.svg') ? 'image/svg+xml' : previewPath.endsWith('.ico') ? 'image/x-icon' : 'image/png';
  const saved = site.favicon || null;
  const present = (path) => has(path);
  return { favicon: saved ? { ...saved, complete: SIZES.every((size) => present(FILE_FOR(size))) } : { kind: previewPath.endsWith('.svg') ? 'svg' : previewPath.endsWith('.ico') ? 'ico-only' : 'png', version: null, source: null, sizes: [], themeColor: null }, preview: `data:${mime};base64,${file.content || ''}` };
}

module.exports = { setFromLibrary, setFromUpload, apply, describe, build, sniff, withTags, SIZES, FILE_FOR };
