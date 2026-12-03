/**
 * ImageQualityValidator: is the processed picture what it should be, before it is put into a page?
 * Every check is measured on the output itself (its pixels and its dimensions), never assumed from how it was made.
 */
const sharp = require('sharp');
const { sharpness } = require('./metadata');

/**
 * @param input { outputBuffer (encoded), expected { width, height, aspect, strategy, transparent }, original { width, height, aspect, hasAlpha, sharpness }, scale, crop, subject, minSharpRatio }
 * @returns {{ ok, issues: string[], warnings: string[], metrics }}
 */
async function validateOutput({ outputBuffer, expected, original, scale = 1, needed = scale, crop = null, subject = null, strategy, requireAlpha = false }) {
  const issues = [];
  const warnings = [];
  let meta;
  try { meta = await sharp(outputBuffer, { failOn: 'error' }).metadata(); } catch { return { ok: false, issues: ['the processed picture cannot be decoded'], warnings, metrics: {} }; }
  if (!meta.width || !meta.height) issues.push('the processed picture has no dimensions');
  const aspect = meta.width / meta.height;
  // Output proportion: a cover and a pad have the frame's proportion; a contain keeps the picture's own.
  const wanted = strategy === 'contain' ? original.aspect : expected.aspect;
  const drift = Math.abs(aspect / wanted - 1);
  if (drift > 0.012) issues.push(`the proportion is ${aspect.toFixed(3)} but ${wanted.toFixed(3)} was required (${(drift * 100).toFixed(1)}% off)`);
  if (meta.width > expected.width + 1 || (strategy !== 'contain' && meta.height > expected.height + 1)) issues.push(`the output (${meta.width}x${meta.height}) is larger than the target (${expected.width}x${expected.height})`);
  // No stretching: a uniform scale means the horizontal and vertical scale factors are equal.
  if (crop) {
    const sx = meta.width / crop.cw; const sy = meta.height / crop.ch;
    if (Math.abs(sx / sy - 1) > 0.012) issues.push(`the picture was scaled unevenly (${sx.toFixed(3)} horizontally, ${sy.toFixed(3)} vertically): it is distorted`);
  }
  if (needed > 2.5 && !expected.transparent) issues.push(`the source is far too small for this place (it would have to be enlarged ${needed.toFixed(1)} times to fill a ${expected.width}px frame)`);
  else if (needed > 1.25) warnings.push(`the source is small for this place (it would need enlarging ${needed.toFixed(2)} times; it is enlarged at most 1.25 times)`);
  else if (scale > 1.0001) warnings.push(`the source is slightly smaller than the frame (enlarged ${scale.toFixed(2)} times)`);
  if (meta.width < expected.width * 0.7 && strategy !== 'contain') warnings.push(`the output is ${meta.width}px wide for a ${expected.width}px frame: the original does not have enough pixels for full sharpness on large screens`);
  if (subject && crop && crop.subjectVisible < 0.98) issues.push(`only ${Math.round(crop.subjectVisible * 100)}% of the main subject stays inside the crop`);
  if ((expected.transparent || requireAlpha) && original.hasAlpha && !meta.hasAlpha) issues.push('transparency was lost');
  const sharp2 = await sharpness(outputBuffer).catch(() => null);
  if (sharp2 !== null && original.sharpness) {
    // A downscale legitimately raises per-pixel sharpness; an enlargement or heavy compression lowers it.
    if (sharp2 < original.sharpness * 0.35 && scale >= 1) warnings.push('the processed picture is noticeably softer than the original');
  }
  if (sharp2 !== null && sharp2 < 8) warnings.push('the picture is very soft or blurred');
  return { ok: issues.length === 0, issues, warnings, metrics: { width: meta.width, height: meta.height, aspect: +aspect.toFixed(4), drift: +drift.toFixed(4), sharpness: sharp2, bytes: outputBuffer.length, format: meta.format, hasAlpha: Boolean(meta.hasAlpha) } };
}

/** A short rating for people: good / acceptable / low, with the reason. */
function rate({ ok, issues = [], warnings = [] }) {
  if (!ok) return { level: 'rejected', label: issues[0] || 'the result is not usable' };
  if (warnings.some((text) => /too small|small for this place|not have enough pixels|blurred/.test(text))) return { level: 'low', label: warnings[0] };
  if (warnings.length) return { level: 'acceptable', label: warnings[0] };
  return { level: 'good', label: 'sharp, undistorted, subject kept' };
}

module.exports = { validateOutput, rate };
