/**
 * ImageOptimizationService: the whole pipeline for one picture and one place.
 *
 *   original bytes -> metadata -> target for the section -> subject / focal point -> resize (cover | contain | pad) -> responsive variants
 *   -> validation of the OUTPUT (dimensions, proportion, distortion, subject visible, transparency, sharpness) -> a report
 * The original is only ever read: it is decoded once, the processed pixels are encoded once per size, and nothing is saved over the source.
 */
const { extractMetadata, sharpness } = require('./metadata');
const { targetFor } = require('./dimensions');
const { detectFocalPoint } = require('./focalPoint');
const { resizeToTarget } = require('./resize');
const { generateVariants } = require('./responsive');
const { validateOutput, rate } = require('./quality');

const pct = (value) => `${Math.round(value * 100)}%`;

/**
 * @param input { buffer, id, layout, approvedFor, role, target (an explicit target overrides the calculation), strategy, focal {x,y}|null, vision, basePath, format, quality, source: 'image' }
 * @returns {Promise<object>} { ok, meta, target, strategy, reason, focal, subject, crop, scale, variants, main, srcset, sizes, quality, rating, objectPosition, warnings, issues }
 */
async function processImage({ buffer, id, layout = null, approvedFor = '', role = null, target: explicit = null, strategy = 'auto', focal = null, vision = null, basePath = '/assets/images', format = 'webp', quality = 82 }) {
  const meta = await extractMetadata(buffer);
  if (!meta.supported) throw new Error(`The image format "${meta.format}" is not supported.`);
  const originalSharpness = await sharpness(buffer).catch(() => null);
  const target = explicit || targetFor({ layout, approvedFor, role, source: meta });
  const subject = await detectFocalPoint({ buffer, manual: focal, vision });

  let attempt = await resizeToTarget({ buffer, meta, target, subject, strategy, role: target.role });
  let output = await generateVariants({ raw: attempt.raw, info: attempt.info, id, basePath, sizes: target.sizes, format, quality, keepAlpha: attempt.keepAlpha });
  let verdict = await validateOutput({ outputBuffer: output.main.buffer, expected: target, original: { ...meta, sharpness: originalSharpness }, scale: attempt.scale, needed: attempt.needed, crop: attempt.crop, subject, strategy: attempt.strategy });
  const notes = [];
  // A cover that would cut the subject is not delivered: when nobody chose the strategy, the whole picture is kept instead.
  if (!verdict.ok && strategy === 'auto' && attempt.strategy === 'cover') {
    notes.push(`a cover was rejected (${verdict.issues[0]}); the whole picture is kept instead`);
    attempt = await resizeToTarget({ buffer, meta, target, subject, strategy: 'pad', role: target.role });
    output = await generateVariants({ raw: attempt.raw, info: attempt.info, id, basePath, sizes: target.sizes, format, quality, keepAlpha: attempt.keepAlpha });
    verdict = await validateOutput({ outputBuffer: output.main.buffer, expected: target, original: { ...meta, sharpness: originalSharpness }, scale: attempt.scale, needed: attempt.needed, crop: null, subject, strategy: 'pad' });
  }
  const rating = rate(verdict);
  const objectPosition = attempt.strategy === 'cover' ? `${Math.round(subject.focal.x * 100)}% ${Math.round(subject.focal.y * 100)}%` : '50% 50%';
  return {
    ok: verdict.ok, meta, target, strategy: attempt.strategy, reason: [attempt.reason, ...notes].join('; '), focal: subject.focal, subject: { box: subject.box, method: subject.method, people: subject.people, manual: subject.manual },
    crop: attempt.crop, scale: attempt.scale, needed: attempt.needed, background: attempt.background, reducedFromTarget: attempt.reducedFromTarget, variants: output.variants, main: output.main, srcset: output.srcset, sizes: output.sizes,
    quality: verdict.metrics, rating, issues: verdict.issues, warnings: verdict.warnings, objectPosition, format,
    summary: summarize({ meta, target, attempt, subject, output, rating, verdict })
  };
}

/** What the Image Research Preview shows (small, storable, no bytes). */
function summarize({ meta, target, attempt, subject, output, rating, verdict }) {
  return {
    original: { width: meta.width, height: meta.height, format: meta.format, bytes: meta.bytes, aspect: +meta.aspect.toFixed(3), hasAlpha: meta.hasAlpha },
    target: { role: target.role, width: target.width, height: target.height, aspect: +target.aspect.toFixed(3), layout: target.layout, note: target.note },
    output: { width: output.main.width, height: output.main.height, format: output.main.format, bytes: output.main.bytes, variants: output.variants.map((variant) => ({ width: variant.width, bytes: variant.bytes })) },
    strategy: attempt.strategy, reason: attempt.reason, focal: { x: +subject.focal.x.toFixed(3), y: +subject.focal.y.toFixed(3) }, focalMethod: subject.method, manualFocal: subject.manual,
    cropped: attempt.crop ? pct(attempt.crop.lost) : '0%', subjectVisible: attempt.crop ? attempt.crop.subjectVisible : 1, scale: attempt.scale, upscaled: attempt.upscaled, reducedFromTarget: attempt.reducedFromTarget,
    quality: { level: rating.level, label: rating.label, sharpness: verdict.metrics.sharpness, issues: verdict.issues, warnings: verdict.warnings }
  };
}

module.exports = { processImage, summarize };
