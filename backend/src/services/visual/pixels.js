/**
 * Pixel comparison for the backend: the one implementation (runner/visualComparison.cjs, which the validator image runs too) with the
 * thresholds of config/aiConfig. Every pixel comparison of Veave goes through here: the screenshot comparison of a corrected gap
 * (layout/browserVisualVerifier), the section pictures of a clone (clone/cloneVisualDiff) and the regions of the visual validation of
 * an edit (services/visual). Pixels are secondary evidence: they say THAT a region looks different, the measured layout says what changed.
 */
const { normalizePixels, pixelDelta, scorePixels, compareScreenshot } = require('../../../runner/visualComparison.cjs');

const pixelSettings = (env = process.env) => require('../../config/aiConfig').visualSettings(env).pixels;

/**
 * The share of pixels that changed between two images, over the same region of both (`extract`: { left, top, width, height }, cut to
 * what both images hold). A pixel changed when one colour channel differs by more than `channelThreshold` (VISUAL_PIXEL_CHANNEL_THRESHOLD
 * unless given). Returns { changedFraction, mean, width, height, beforeSize, afterSize }.
 */
async function changedPixels(beforePng, afterPng, { extract = null, channelThreshold = pixelSettings().channelThreshold, grid = 0 } = {}) {
  const sharp = require('sharp');
  const [before, after] = await Promise.all([sharp(beforePng).metadata(), sharp(afterPng).metadata()]);
  const region = {
    left: Math.max(0, Math.floor(extract?.left || 0)),
    top: Math.max(0, Math.floor(extract?.top || 0))
  };
  region.width = Math.max(1, Math.min(Math.floor(extract?.width ?? Infinity), before.width - region.left, after.width - region.left));
  region.height = Math.max(1, Math.min(Math.floor(extract?.height ?? Infinity), before.height - region.top, after.height - region.top));
  if (region.left >= before.width || region.left >= after.width || region.top >= before.height || region.top >= after.height) {
    throw new Error('The region to compare lies outside one of the pictures.');
  }
  const [a, b] = await Promise.all([normalizePixels(beforePng, { extract: region }), normalizePixels(afterPng, { extract: region })]);
  const delta = pixelDelta(a, b, { channelThreshold, grid });
  return { changedFraction: delta.changedFraction, mean: delta.mean, cells: delta.cells, width: region.width, height: region.height, beforeSize: { width: before.width, height: before.height }, afterSize: { width: after.width, height: after.height } };
}

/** 0..1, how alike two pictures look on a small greyscale copy of both (`size` x `size`): 1 - mean brightness difference / `scale`. */
async function greySimilarity(aInput, bInput, { size, scale }) {
  const [a, b] = await Promise.all([normalizePixels(aInput, { width: size, height: size, fit: 'fill', greyscale: true }), normalizePixels(bInput, { width: size, height: size, fit: 'fill', greyscale: true })]);
  return Math.max(0, 1 - pixelDelta(a, b).mean / scale);
}

module.exports = { changedPixels, greySimilarity, normalizePixels, pixelDelta, scorePixels, compareScreenshot, pixelSettings };
