/** A picture file (a scan, a photograph of a page, a screenshot) read as one page: the picture itself, and the text in it is recognised afterwards (OCR). */
const sharp = require('sharp');
const { makeItem, oneLine } = require('../common');
const { makePictureRegistry } = require('../officeExtractors');

const image = {
  name: 'image', formats: ['image'],
  available: async () => true,
  async run({ buffer, ctx }) {
    ctx.progress('reading', 0, 1);
    let meta;
    try { meta = await sharp(buffer).metadata(); } catch { throw Object.assign(new Error('The picture could not be read.'), { code: 'DOCUMENT_UNREADABLE' }); }
    if (!meta.width || !meta.height) throw Object.assign(new Error('The picture could not be read.'), { code: 'DOCUMENT_UNREADABLE' });
    const warnings = [];
    const register = makePictureRegistry(warnings);
    const pass = ['png', 'jpeg', 'webp', 'gif', 'heif'].includes(meta.format);
    const stored = { buffer: pass ? buffer : await sharp(buffer).png().toBuffer(), mime: pass ? (meta.format === 'jpeg' ? 'image/jpeg' : meta.format === 'heif' ? 'image/avif' : `image/${meta.format}`) : 'image/png', width: meta.width, height: meta.height };
    const newImages = [];
    const record = register(stored, 1, newImages);
    const preview = { buffer: await sharp(buffer).rotate().resize({ width: 1300, height: 1800, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer(), mime: 'image/jpeg', width: Math.min(meta.width, 1300), height: meta.height };
    const items = [makeItem(1, 1, { type: 'image', imageId: record.id, width: stored.width, height: stored.height, bbox: [0, 0, 1, 1], engine: 'image', method: 'source-file', flags: ['source-picture'] })];
    ctx.progress('text', 1, 1);
    await ctx.onPage({ number: 1, kind: 'page', title: '', width: meta.width, height: meta.height, preview, items, newImages, scanned: true, needsVision: true, visionImageId: record.id, vectorOps: 0, chars: 0, hasImages: true });
    return { metadata: { width: meta.width, height: meta.height, format: meta.format, density: meta.density || null, ...(meta.exif ? {} : {}) }, pageCount: 1, warnings };
  }
};

module.exports = { image };
