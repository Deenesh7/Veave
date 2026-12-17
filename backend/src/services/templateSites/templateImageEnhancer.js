/**
 * AI photo enhancement: sends the owner's ORIGINAL photo, together with the enhancement system prompt, to a real image-to-image
 * model (IMAGE_ENHANCE_MODEL, reached through OpenRouter with the same OPENROUTER_API_KEY) and returns the enhanced picture.
 *
 * This is image EDITING: the photo travels with the request as the reference image. A text-only model is never used, and nothing
 * is accepted unless the model really returned a picture that passes the checks below.
 */
const axios = require('axios');
const crypto = require('node:crypto');
const sharp = require('sharp');
const remoteImageLocalizer = require('../ai/remoteImageLocalizer');
const logger = require('../../utils/logger');
const { IMAGE_ENHANCE_SYSTEM_PROMPT, IMAGE_ENHANCE_USER_PROMPT } = require('./prompts/imageEnhancePrompt');
const finisher = require('./photoFinisher');

const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ASPECT_TOLERANCE = 0.08;     // the model may differ from the original's shape by this much; it is trimmed to match
const MIN_SIMILARITY = 0.55;       // structure correlation with the original: an unrelated picture fails
const MAX_SIDE = 2560;
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
const MAX_INPUT_PIXELS = 120 * 1000 * 1000; // a picture larger than this is refused before it is decoded (memory)

/** A failure with a code the app can act on (and a message a person can read). */
class EnhanceError extends Error {
  constructor(code, message, { retryable = true } = {}) { super(message); this.name = 'EnhanceError'; this.code = code; this.retryable = retryable; }
}

const model = () => String(process.env.IMAGE_ENHANCE_MODEL || '').trim();
const baseUrl = () => process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const timeoutMs = () => Number.parseInt(process.env.IMAGE_ENHANCE_TIMEOUT_MS, 10) || 180000;

function isEnabled() {
  if (String(process.env.IMAGE_ENHANCE_ENABLED || 'true').toLowerCase() === 'false') return false;
  const key = process.env.OPENROUTER_API_KEY;
  return Boolean(model() && key && !/^your[_-]/i.test(key) && key !== 'undefined');
}

const finishEnabled = () => String(process.env.IMAGE_ENHANCE_FINISH ?? 'true').toLowerCase() !== 'false';
// When the AI result cannot be used the owner still gets a real improvement (lighting, colour, clarity) made locally from the original.
const localFallbackEnabled = () => String(process.env.IMAGE_ENHANCE_LOCAL_FALLBACK ?? 'true').toLowerCase() !== 'false';
const FALLBACK_CODES = new Set(['CONTENT_BLOCKED', 'NO_IMAGE', 'UNCHANGED', 'SUBJECT_CHANGED', 'SHAPE_CHANGED', 'INVALID_OUTPUT']);

const autoEnabled = () => isEnabled() && String(process.env.IMAGE_ENHANCE_AUTO ?? 'false').toLowerCase() === 'true';

/** Maps an HTTP / network failure to a code the owner can act on. */
function providerError(error) {
  if (error instanceof EnhanceError) return error;
  const status = error?.response?.status;
  const detail = error?.response?.data?.error?.message || '';
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return new EnhanceError('TIMEOUT', 'The AI took too long to enhance this photo. Try again.');
  if (status === 429) return new EnhanceError('RATE_LIMIT', 'The AI service is busy right now. Try again in a minute.');
  if (status === 402) return new EnhanceError('PROVIDER_CREDITS', 'The AI service has run out of credit. Please contact support.', { retryable: false });
  if (status === 401 || status === 403) return new EnhanceError('PROVIDER_AUTH', 'The AI service is not set up correctly. Please contact support.', { retryable: false });
  if (status === 400 || status === 404) {
    logger.warn(`The AI service rejected a photo (${status}): ${String(detail).slice(0, 400)}`);
    return new EnhanceError('PROVIDER_REJECTED', 'The AI could not process this photo. Your original is untouched. Try again, or use another picture.');
  }
  if (status >= 500) return new EnhanceError('PROVIDER_ERROR', 'The AI service had a problem. Try again.');
  if (!error?.response) return new EnhanceError('NETWORK', 'The connection to the AI service was interrupted. Try again.');
  return new EnhanceError('PROVIDER_ERROR', 'The AI enhancement failed. Try again.');
}


// What the model receives; larger photos are scaled down (image models answer at about 1-1.5 megapixels anyway, so more only slows the request).
const SEND_MAX_SIDE = Number.parseInt(process.env.IMAGE_ENHANCE_SEND_SIDE, 10) || 1280;

/**
 * The photo as the model should see it: upright (EXIF rotation applied, so "portrait" really is portrait and the shape check is
 * made against the picture people see), and no larger than SEND_MAX_SIDE. Small, already upright photos are sent unchanged.
 */
async function prepareOriginal(original) {
  let meta;
  try { meta = await sharp(original.buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata(); } catch (error) {
    logger.warn(`The photo could not be read for enhancement: ${error.message}`);
    throw new EnhanceError('UNREADABLE', 'This picture could not be read, so it cannot be enhanced. Your original is untouched. Try another picture.', { retryable: false });
  }
  const turned = meta.orientation && meta.orientation !== 1;
  const width = meta.orientation >= 5 ? meta.height : meta.width;
  const height = meta.orientation >= 5 ? meta.width : meta.height;
  const family = meta.format === 'png' ? 'png' : 'jpeg';
  const encode = (image) => (family === 'png' ? image.png() : image.jpeg({ quality: 95 }));
  let oriented = original.buffer;
  try { if (turned) oriented = await encode(sharp(original.buffer, { limitInputPixels: MAX_INPUT_PIXELS }).rotate()).toBuffer(); } catch (error) {
    logger.warn(`The photo could not be turned upright for enhancement: ${error.message}`);
    throw new EnhanceError('UNREADABLE', 'This picture could not be read, so it cannot be enhanced. Your original is untouched. Try another picture.', { retryable: false });
  }
  // What the model receives is always an ordinary 8-bit sRGB picture, whatever the file was. Image services refuse grayscale, CMYK,
  // 16-bit, palette (indexed) PNGs, animated and other special files ("only RGB, RGBA and palette-based GIF images are supported").
  // A picture with see-through parts stays a PNG with its transparency; everything else is a JPEG. The original is never touched:
  // this is a temporary copy, and its type is the type of the bytes in it (not what the upload was called).
  const longest = Math.max(width, height);
  const plain = ['jpeg', 'png'].includes(meta.format) && meta.space === 'srgb' && meta.depth === 'uchar' && [3, 4].includes(meta.channels)
    && !meta.paletteBitDepth && !turned && !(meta.pages > 1) && longest <= SEND_MAX_SIDE;
  if (plain) return { sent: original.buffer, sentMime: `image/${meta.format}`, oriented, width, height };
  try {
    let pipeline = sharp(original.buffer, { animated: false, limitInputPixels: MAX_INPUT_PIXELS }).rotate().toColourspace('srgb');
    if (longest > SEND_MAX_SIDE) pipeline = pipeline.resize({ width: width >= height ? SEND_MAX_SIDE : undefined, height: height > width ? SEND_MAX_SIDE : undefined, fit: 'inside' });
    const keepsAlpha = Boolean(meta.hasAlpha);
    const sent = await (keepsAlpha ? pipeline.ensureAlpha().png({ palette: false }) : pipeline.removeAlpha().jpeg({ quality: 95 })).toBuffer();
    // Checked before it is sent: a real 8-bit RGB / RGBA picture whose type matches its bytes.
    const check = await sharp(sent).metadata();
    if (!['jpeg', 'png'].includes(check.format) || check.space !== 'srgb' || check.depth !== 'uchar' || ![3, 4].includes(check.channels) || check.paletteBitDepth) throw new Error(`the converted picture is ${check.format} ${check.space} ${check.channels} channels`);
    return { sent, sentMime: `image/${check.format}`, oriented, width, height };
  } catch (error) {
    logger.warn(`The photo could not be converted for enhancement: ${error.message}`);
    throw new EnhanceError('UNREADABLE', 'This picture could not be prepared for the AI. Your original is untouched. Try another picture.', { retryable: false });
  }
}

const fallbackModel = () => { const value = String(process.env.IMAGE_ENHANCE_FALLBACK_MODEL ?? 'openai/gpt-image-2.6-flare').trim(); return value && value !== model() ? value : ''; };
/** The provider's safety filter refused the photo (it says nothing about the photo being bad). */
const isModeration = (error) => /moderation|content[ _-]?(?:policy|filter)|safety|blocked|violat|responsible ai/i.test(`${error?.response?.data?.error?.message || ''} ${error?.response?.data?.error?.code || ''} ${error?.message || ''}`);

/** One request to ONE image model. Retries once on a busy / network failure. */
async function requestOne({ modelName, buffer, mime, signal }) {
  const body = {
    model: modelName,
    modalities: ['image', 'text'],
    messages: [
      { role: 'system', content: IMAGE_ENHANCE_SYSTEM_PROMPT },
      { role: 'user', content: [
        { type: 'text', text: IMAGE_ENHANCE_USER_PROMPT },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } }
      ] }
    ]
  };
  let last;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // A dedicated image model is served by /images: the same instruction goes there with the photo as its reference picture.
      return await require('./openrouterImages').requestPicture({ model: modelName, chatBody: body, prompt: `${IMAGE_ENHANCE_SYSTEM_PROMPT}\n\n${IMAGE_ENHANCE_USER_PROMPT}`, references: [`data:${mime};base64,${buffer.toString('base64')}`], signal, timeout: timeoutMs() });
    } catch (error) {
      if (isModeration(error)) throw Object.assign(new EnhanceError('CONTENT_BLOCKED', 'The AI model blocked this photo with its safety filter.'), { moderation: true });
      last = providerError(error);
      if (signal?.aborted || !['RATE_LIMIT', 'NETWORK', 'PROVIDER_ERROR'].includes(last.code) || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw last;
}

/** Asks the configured model; when its safety filter refuses the photo, the fallback model (IMAGE_ENHANCE_FALLBACK_MODEL) is asked instead. */
async function requestModel({ buffer, mime, signal }) {
  try {
    return await requestOne({ modelName: model(), buffer, mime, signal });
  } catch (error) {
    if (!error?.moderation || !fallbackModel()) throw error;
    logger.warn(`${model()} blocked the photo with its safety filter; trying ${fallbackModel()}`);
    return requestOne({ modelName: fallbackModel(), buffer, mime, signal });
  }
}

/** Finds the picture in a provider answer: base64 data URL (the usual case), a plain https URL, or raw base64. */
async function pictureFrom(data) {
  const message = data?.choices?.[0]?.message || {};
  const candidates = [];
  // POST /images answers with { data: [{ b64_json | url }] }.
  for (const item of Array.isArray(data?.data) ? data.data : []) candidates.push(item?.b64_json ? `data:${item.media_type || 'image/png'};base64,${item.b64_json}` : item?.url);
  for (const item of message.images || []) candidates.push(item?.image_url?.url || item?.url || item?.b64_json || item);
  if (Array.isArray(message.content)) for (const part of message.content) if (part?.type === 'image_url' || part?.type === 'output_image' || part?.type === 'image') candidates.push(part.image_url?.url || part.url || part.b64_json);
  if (typeof message.content === 'string') { const found = message.content.match(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/); if (found) candidates.push(found[0]); }
  for (const candidate of candidates.filter((value) => typeof value === 'string' && value)) {
    if (candidate.startsWith('data:')) { const encoded = candidate.slice(candidate.indexOf(',') + 1); return Buffer.from(encoded, 'base64'); }
    if (/^https:\/\//i.test(candidate)) return remoteImageLocalizer.downloadPublicImage(candidate);
    if (/^[A-Za-z0-9+/=\s]{200,}$/.test(candidate)) return Buffer.from(candidate, 'base64');
  }
  throw new EnhanceError('NO_IMAGE', 'The AI answered without returning a picture. Try again.');
}

/** A 24x24 greyscale fingerprint used to tell "the same scene, better" from "something else". */
async function fingerprint(buffer) {
  return sharp(buffer).rotate().resize(24, 24, { fit: 'fill' }).greyscale().raw().toBuffer();
}

function correlation(a, b) {
  const n = a.length;
  let meanA = 0; let meanB = 0;
  for (let i = 0; i < n; i += 1) { meanA += a[i]; meanB += b[i]; }
  meanA /= n; meanB /= n;
  let num = 0; let varA = 0; let varB = 0;
  for (let i = 0; i < n; i += 1) { const x = a[i] - meanA; const y = b[i] - meanB; num += x * y; varA += x * x; varB += y * y; }
  if (!varA || !varB) return 0;
  return num / Math.sqrt(varA * varB);
}

/**
 * Checks what the model returned and turns it into the picture that will be stored: a real image of an allowed type, not flat or
 * identical to the original, the same shape and the same scene as the original, at a sensible size.
 */
async function validateAndNormalize(output, original, { local = false } = {}) {
  if (!Buffer.isBuffer(output) || !output.length) throw new EnhanceError('INVALID_OUTPUT', 'The AI returned an empty picture. Try again.');
  if (output.length > MAX_OUTPUT_BYTES) throw new EnhanceError('INVALID_OUTPUT', 'The AI returned a picture that is too large. Try again.');
  const sniffed = remoteImageLocalizer.sniffImage(output);
  if (!sniffed || !ALLOWED.has(sniffed.mime)) throw new EnhanceError('INVALID_OUTPUT', 'The AI returned a file that is not a usable picture. Try again.');
  let meta;
  try { meta = await sharp(output).metadata(); } catch { throw new EnhanceError('INVALID_OUTPUT', 'The AI returned a damaged picture. Try again.'); }
  if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < 64) throw new EnhanceError('INVALID_OUTPUT', 'The AI returned a picture that is too small. Try again.');
  if (!local && crypto.createHash('sha256').update(output).digest('hex') === original.sha256) throw new EnhanceError('UNCHANGED', 'The AI returned the photo unchanged. Try again.');

  const stats = await sharp(output).stats();
  if (stats.channels.every((channel) => channel.stdev < 2)) throw new EnhanceError('INVALID_OUTPUT', 'The AI returned a blank picture. Try again.');

  const originalAspect = original.width / original.height;
  const outputAspect = meta.width / meta.height;
  if (!local && Math.abs(outputAspect - originalAspect) / originalAspect > ASPECT_TOLERANCE) throw new EnhanceError('SHAPE_CHANGED', 'The AI changed the shape of the photo, so the result was rejected. Try again.');

  // The same scene, not a replacement: coarse structure must still match the original.
  const similarity = local ? 1 : correlation(await fingerprint(original.buffer), await fingerprint(output));
  if (similarity < MIN_SIMILARITY) throw new EnhanceError('SUBJECT_CHANGED', 'The AI changed the photo too much, so the result was rejected. Your original is untouched. Try again.');

  // Trim the (small) difference in shape so the enhanced photo fits exactly where the original did.
  let pipeline = sharp(output).rotate();
  let width = meta.width; let height = meta.height;
  if (Math.abs(outputAspect - originalAspect) / originalAspect > 0.004) {
    if (outputAspect > originalAspect) width = Math.round(height * originalAspect); else height = Math.round(width / originalAspect);
    pipeline = pipeline.extract({ left: Math.floor((meta.width - width) / 2), top: Math.floor((meta.height - height) / 2), width, height });
  }
  const long = Math.max(width, height);
  const wanted = Math.min(MAX_SIDE, Math.max(original.width, original.height));
  if (long > MAX_SIDE) pipeline = pipeline.resize({ width: width >= height ? MAX_SIDE : undefined, height: height > width ? MAX_SIDE : undefined, fit: 'inside' });
  // Image models answer at about 1-1.5 megapixels. A larger original must not come back smaller or softer than it went in:
  // bring the result back to the original's resolution (the sharpening in the finishing step restores the crispness).
  else if (long < wanted * 0.98) pipeline = pipeline.resize({ width: width >= height ? wanted : undefined, height: height > width ? wanted : undefined, fit: 'inside', kernel: 'lanczos3' });

  // Keep the original's family of format: photos stay compact JPEG/WebP; PNG (and anything else) stays lossless PNG.
  let target = { mime: 'image/png', extension: 'png', encode: (image) => image.png({ compressionLevel: 6 }) };
  if (original.mime === 'image/jpeg') target = { mime: 'image/jpeg', extension: 'jpg', encode: (image) => image.jpeg({ quality: 92 }) };
  else if (original.mime === 'image/webp') target = { mime: 'image/webp', extension: 'webp', encode: (image) => image.webp({ quality: 92 }) };

  // Finishing: measure the picture and correct its lighting, colour cast and clarity (bounded; a good photo is barely touched).
  let image = pipeline;
  let finishReport = null;
  if (finishEnabled()) {
    const { data, info } = await pipeline.clone().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    // The AI's result is judged against the photographer's own colours (not against itself): see photoFinisher.
    let referenceSat = null;
    let referenceMeans = null;
    if (!local) {
      const ref = await sharp(original.buffer).rotate().resize({ width: 480, height: 480, fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const measured = finisher.analyze(ref.data, ref.info);
      referenceSat = measured.sat;
      referenceMeans = measured.means;
    }
    const done = finisher.finishPixels(data, info, { referenceSat, referenceMeans });
    image = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
      .sharpen({ sigma: done.plan.sharpenSigma, m1: 0.7, m2: done.plan.sharpenAmount });
    finishReport = { brightness: [Number(done.before.mean.toFixed(3)), Number(done.after.mean.toFixed(3))], shadows: [Number(done.before.shadowShare.toFixed(3)), Number(done.after.shadowShare.toFixed(3))], detail: [Number(done.before.detail.toFixed(4)), Number(done.after.detail.toFixed(4))] };
  }
  const finalBuffer = await target.encode(image).toBuffer();
  if (local && crypto.createHash('sha256').update(finalBuffer).digest('hex') === original.sha256) throw new EnhanceError('UNCHANGED', 'This photo is already well exposed and sharp, so there was nothing to improve.', { retryable: false });
  const final = await sharp(finalBuffer).metadata();
  return { buffer: finalBuffer, mime: target.mime, extension: target.extension, width: final.width, height: final.height, similarity: Number(similarity.toFixed(3)), finish: finishReport };
}

/**
 * Enhances one photo. `original` is { buffer, mime, sha256, width, height }.
 * Returns { buffer, mime, extension, width, height, similarity, model, usage: { promptTokens, completionTokens, totalTokens, cost } }.
 * `deps.requestModel` exists so tests can stand in for the network call; production always uses the real model.
 */
async function enhance(original, { signal, deps = {} } = {}) {
  if (!isEnabled()) throw new EnhanceError('DISABLED', 'AI photo enhancement is not available right now.', { retryable: false });
  const call = deps.requestModel || requestModel;
  const startedAt = Date.now();
  const prepared = await prepareOriginal(original);
  // From here on `original` is the upright photo: shape and scene checks compare against what people actually see.
  const upright = { ...original, buffer: prepared.oriented, width: prepared.width, height: prepared.height };
  const modelStartedAt = Date.now();
  let answer = await call({ buffer: prepared.sent, mime: prepared.sentMime, signal, systemPrompt: IMAGE_ENHANCE_SYSTEM_PROMPT });
  const modelMs = Date.now() - modelStartedAt;
  let checked;
  let method = 'ai';
  try {
    let output;
    try { output = await pictureFrom(answer); } catch (error) {
      // Image models now and then answer with words only. Asking once more usually returns the picture.
      if (!(error instanceof EnhanceError) || error.code !== 'NO_IMAGE') throw error;
      logger.warn('The image model answered without a picture; asking once more');
      answer = await call({ buffer: prepared.sent, mime: prepared.sentMime, signal, systemPrompt: IMAGE_ENHANCE_SYSTEM_PROMPT });
      output = await pictureFrom(answer);
    }
    checked = await validateAndNormalize(output, upright);
  } catch (error) {
    if (!(error instanceof EnhanceError) || !FALLBACK_CODES.has(error.code) || !localFallbackEnabled() || !finishEnabled()) throw error;
    logger.warn(`AI enhancement result unusable (${error.code}); finishing the original photo locally instead`);
    checked = await validateAndNormalize(upright.buffer, upright, { local: true });
    method = 'local';
  }
  const usage = method === 'local' ? {} : (answer?.usage || {});
  logger.info(`Enhanced a photo (${method}) with ${model()}: ${original.width}x${original.height} -> ${checked.width}x${checked.height}, similarity ${checked.similarity}; took ${Date.now() - startedAt} ms (sent ${prepared.sent.length} bytes, model ${modelMs} ms, checks and finishing ${Date.now() - startedAt - modelMs} ms)`);
  return { ...checked, method, model: method === 'local' ? 'veave-photo-finisher' : model(), usage: { promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0, cost: Number(usage.cost) || 0 } };
}

module.exports = { prepareOriginal, enhance, isEnabled, autoEnabled, EnhanceError, providerError, validateAndNormalize, pictureFrom, requestModel, MIN_SIMILARITY, ASPECT_TOLERANCE };
