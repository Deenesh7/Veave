/**
 * ImageMetadataExtractor: what an image really is, read once from its bytes (never from its file name or the page it came from).
 * Orientation (EXIF) is applied: the width and height returned are what a person sees.
 */
const sharp = require('sharp');

const SUPPORTED = new Set(['jpeg', 'png', 'webp', 'avif', 'gif', 'heif', 'tiff', 'svg']);

async function extractMetadata(buffer) {
  const meta = await sharp(buffer, { failOn: 'error', limitInputPixels: 160_000_000 }).metadata();
  if (!meta.width || !meta.height) throw new Error('The file has no readable dimensions.');
  const turned = meta.orientation && meta.orientation >= 5;
  const width = turned ? meta.height : meta.width;
  const height = turned ? meta.width : meta.height;
  return {
    format: meta.format, supported: SUPPORTED.has(meta.format), width, height, aspect: width / height, megapixels: +((width * height) / 1e6).toFixed(2),
    hasAlpha: Boolean(meta.hasAlpha), channels: meta.channels, space: meta.space, density: meta.density || null, animated: (meta.pages || 1) > 1, bytes: buffer.length, orientation: meta.orientation || 1
  };
}

/** Sharpness: variance of the Laplacian of a normalised greyscale copy (higher = sharper). Comparable between an image and its resized version. */
async function sharpness(input, { size = 640 } = {}) {
  const { data, info } = await sharp(input).rotate().flatten({ background: '#808080' }).greyscale().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: false }).raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  if (width < 3 || height < 3) return 0;
  let sum = 0; let sumSq = 0; let count = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const value = 4 * data[i] - data[i - 1] - data[i + 1] - data[i - width] - data[i + width];
      sum += value; sumSq += value * value; count += 1;
    }
  }
  const mean = sum / count;
  return +(sumSq / count - mean * mean).toFixed(1);
}

module.exports = { extractMetadata, sharpness, SUPPORTED };
