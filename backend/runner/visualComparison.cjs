'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');

const REGION_NAMES = [
  'top-left', 'top-center', 'top-right',
  'middle-left', 'center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right'
];

function clampThreshold(value) {
  const threshold = Number(value ?? 0.82);
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 0.99) {
    throw new Error('Visual similarity threshold must be between 0.5 and 0.99.');
  }
  return threshold;
}

async function inspectReference(referencePath) {
  const sharp = require('sharp');
  const input = await fs.readFile(referencePath);
  if (input.length > 5 * 1024 * 1024) throw new Error('Reference screenshot exceeds 5 MiB.');
  const metadata = await sharp(input, { limitInputPixels: 16_000_000 }).metadata();
  if (!['png', 'jpeg', 'webp'].includes(metadata.format)) throw new Error('Reference screenshot must be PNG, JPEG, or WebP.');
  if (!metadata.width || !metadata.height || metadata.width < 240 || metadata.height < 240 ||
      metadata.width > 3840 || metadata.height > 4096 || metadata.width * metadata.height > 16_000_000) {
    throw new Error('Reference screenshot dimensions must be 240-3840px wide, 240-4096px high, and at most 16 megapixels.');
  }
  return { input, width: metadata.width, height: metadata.height, format: metadata.format };
}

/**
 * THE pixel comparison of Veave (one implementation, used here by the runner and in the backend through services/visual/pixels.js).
 *
 * normalizePixels turns an image into raw pixels the same way for both sides of a comparison: an optional crop (`extract`), flattening
 * on white, a resize (`width`/`height`/`fit`), a blur, greyscale, and the alpha channel removed. pixelDelta compares two such images of
 * the same size: the mean absolute difference (0 = identical, 1 = opposite), the share of pixels whose largest channel difference is
 * above `channelThreshold`, and the same numbers per cell of a `grid` x `grid` split.
 */
async function normalizePixels(input, { extract = null, width = null, height = null, fit = 'fill', flatten = null, blur = 0, greyscale = false, limitInputPixels = 16_000_000 } = {}) {
  const sharp = require('sharp');
  let image = sharp(input, { limitInputPixels });
  if (extract) image = image.extract(extract);
  if (flatten) image = image.flatten({ background: flatten });
  if (width || height) image = image.resize(width || null, height || null, { fit });
  if (blur) image = image.blur(blur);
  if (greyscale) image = image.greyscale();
  const { data, info } = await image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function pixelDelta(a, b, { channelThreshold = null, grid = 0 } = {}) {
  if (a.width !== b.width || a.height !== b.height || a.channels !== b.channels || a.data.length !== b.data.length) throw new Error('Normalized screenshot sizes do not match.');
  const cells = grid > 0 ? grid * grid : 0;
  const cellError = cells ? new Float64Array(cells) : null;
  const cellSamples = cells ? new Float64Array(cells) : null;
  const cellChanged = cells ? new Float64Array(cells) : null;
  const cellPixels = cells ? new Float64Array(cells) : null;
  const colour = Math.min(a.channels, 3);
  let error = 0;
  let changed = 0;
  for (let y = 0; y < a.height; y += 1) {
    const row = cells ? Math.min(grid - 1, Math.floor(y * grid / a.height)) * grid : 0;
    for (let x = 0; x < a.width; x += 1) {
      const offset = (y * a.width + x) * a.channels;
      let largest = 0;
      let sum = 0;
      for (let channel = 0; channel < colour; channel += 1) {
        const delta = Math.abs(a.data[offset + channel] - b.data[offset + channel]);
        sum += delta;
        if (delta > largest) largest = delta;
      }
      error += sum;
      const isChanged = channelThreshold !== null && largest > channelThreshold;
      if (isChanged) changed += 1;
      if (cells) {
        const cell = row + Math.min(grid - 1, Math.floor(x * grid / a.width));
        cellError[cell] += sum;
        cellSamples[cell] += colour;
        cellPixels[cell] += 1;
        if (isChanged) cellChanged[cell] += 1;
      }
    }
  }
  const pixels = a.width * a.height;
  return {
    mean: pixels ? error / (pixels * colour * 255) : 0,
    changedFraction: channelThreshold === null || !pixels ? null : changed / pixels,
    cells: cells ? Array.from({ length: cells }, (_, index) => ({ index, mean: cellSamples[index] ? cellError[index] / (cellSamples[index] * 255) : 0, changedFraction: channelThreshold === null || !cellPixels[index] ? null : cellChanged[index] / cellPixels[index] })) : []
  };
}

async function normalizedPixels(input, width, height) {
  const compareWidth = Math.min(width, 360);
  const compareHeight = Math.max(1, Math.round(height * compareWidth / width));
  return normalizePixels(input, { flatten: '#ffffff', width: compareWidth, height: compareHeight, fit: 'fill', blur: 0.5 });
}

function scorePixels(reference, rendered) {
  if (reference.data.length !== rendered.data.length) throw new Error('Normalized screenshot sizes do not match.');
  const delta = pixelDelta(reference, rendered, { grid: 3 });
  const regions = delta.cells.map((cell) => ({ name: REGION_NAMES[cell.index], score: 1 - cell.mean })).sort((a, b) => a.score - b.score);
  return { score: 1 - delta.mean, regions };
}

async function compareScreenshot(reference, renderedBuffer, thresholdValue) {
  const threshold = clampThreshold(thresholdValue);
  const [expected, actual] = await Promise.all([
    normalizedPixels(reference.input, reference.width, reference.height),
    normalizedPixels(renderedBuffer, reference.width, reference.height)
  ]);
  const comparison = scorePixels(expected, actual);
  const score = Number(comparison.score.toFixed(4));
  return {
    passed: score >= threshold,
    score,
    threshold,
    viewport: { width: reference.width, height: reference.height },
    referenceFormat: reference.format,
    referenceHash: createHash('sha256').update(reference.input).digest('hex'),
    renderedHash: createHash('sha256').update(renderedBuffer).digest('hex'),
    lowestScoringRegions: comparison.regions.slice(0, 3).map((region) => ({
      name: region.name,
      score: Number(region.score.toFixed(4))
    }))
  };
}

module.exports = { inspectReference, compareScreenshot, clampThreshold, scorePixels, normalizePixels, pixelDelta };
