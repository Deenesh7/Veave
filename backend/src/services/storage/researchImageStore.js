/**
 * Pictures the research browser downloads and validates are written to S3 as soon as they are accepted, and each organisation keeps a small
 * manifest of them. The next research of the same organisation (after a restart, on another server, or after the in-memory cache expired)
 * reads them back from here FIRST, before any new browsing, stock photo search or AI image generation.
 *
 * Every function is a no-op when S3 is not configured and never throws: storing is an optimisation of the research, not a requirement of it.
 */
const s3 = require('./s3BlobStorage');
const logger = require('../../utils/logger');

const EXTENSIONS = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', avif: 'avif', svg: 'svg', heif: 'heif' };
const KEPT = ['url', 'sourcePage', 'sourceHost', 'tier', 'section', 'alt', 'title', 'caption', 'nearHeading', 'note', 'format', 'width', 'height', 'bytes', 'contentType', 'sha256', 'hash', 'relevance', 'relevanceEvidence', 'license', 'ownership'];

const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'unknown';
const bytesName = (image) => `research-images/files/${image.sha256}.${EXTENSIONS[image.format] || 'bin'}`;
const manifestName = (organisation) => `research-images/orgs/${slug(organisation)}.json`;
const pending = new Set();

/** Stores one validated picture's bytes. Returns the S3 name, or null when nothing was stored. */
async function saveImage(image) {
  if (!s3.isConfigured() || !image?.buffer || !image.sha256) return null;
  try {
    await s3.putNamedObject(bytesName(image), image.buffer, image.contentType || `image/${image.format || 'jpeg'}`);
    return bytesName(image);
  } catch (error) {
    logger.warn(`Researched picture was not stored in S3: ${error.message}`);
    return null;
  }
}

/** Starts storing a picture without making the research wait for it. */
function saveImageInBackground(image) {
  if (!s3.isConfigured() || !image?.buffer) return;
  const job = saveImage(image).finally(() => pending.delete(job));
  pending.add(job);
}

const settle = () => Promise.allSettled([...pending]);

async function readManifest(organisation) {
  const raw = await s3.getNamedObject(manifestName(organisation));
  if (!raw) return [];
  try { return JSON.parse(raw.toString('utf8')).images || []; } catch { return []; }
}

/** Records which pictures belong to an organisation (merged with what is already recorded). */
async function saveManifest(organisation, images) {
  if (!s3.isConfigured() || !organisation || !images?.length) return;
  try {
    await settle();
    const bySha = new Map((await readManifest(organisation)).map((entry) => [entry.sha256, entry]));
    for (const image of images) {
      if (!image?.sha256 || !image.buffer) continue;
      if (!(await saveImage(image))) continue;
      bySha.set(image.sha256, Object.fromEntries(KEPT.filter((key) => image[key] !== undefined).map((key) => [key, image[key]])));
    }
    await s3.putNamedObject(manifestName(organisation), JSON.stringify({ organisation, updatedAt: new Date().toISOString(), images: [...bySha.values()] }), 'application/json');
  } catch (error) {
    logger.warn(`Picture list of ${organisation} was not stored in S3: ${error.message}`);
  }
}

/** The pictures stored for an organisation, with their bytes, in the shape the research produced them. */
async function loadImages(organisation) {
  if (!s3.isConfigured() || !organisation) return [];
  try {
    const out = [];
    for (const entry of await readManifest(organisation)) {
      const buffer = await s3.getNamedObject(bytesName(entry));
      if (buffer) out.push({ ...entry, buffer, valid: true, fromStorage: true });
    }
    return out;
  } catch (error) {
    logger.warn(`Stored pictures of ${organisation} could not be read from S3: ${error.message}`);
    return [];
  }
}

module.exports = { saveImage, saveImageInBackground, saveManifest, loadImages, settle };
