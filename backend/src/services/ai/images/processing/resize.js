/**
 * ImageResizeService + SmartCropService: the pixels of a picture for a target frame, without stretching.
 *
 *   cover    the frame is filled; the crop window is placed on the subject box (never centred blindly) and the subject must stay inside it
 *   contain  the whole picture at its own proportion, no padding (the frame's background shows around it)
 *   pad      the whole picture, centred, on a background that matches it, at exactly the target size
 * `auto` chooses between them from how much a cover would cut and whether the subject survives the cut. The picture is decoded once, from
 * the ORIGINAL bytes; the result is raw pixels (no lossy encoding yet) so the variants are each encoded exactly once.
 */
const sharp = require('sharp');

const MAX_UPSCALE = 1.25;   // more than this is not an improvement the eye accepts: the output is made smaller instead
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/** The crop window (in source pixels) of a cover to targetAspect, placed to keep the subject box. */
function planCover({ width, height, aspect, focal, box }) {
  const sourceAspect = width / height;
  let cw = width; let ch = height;
  if (sourceAspect > aspect) cw = height * aspect; else ch = width / aspect;
  cw = Math.min(width, cw); ch = Math.min(height, ch);
  let x0 = clamp(focal.x * width - cw / 2, 0, width - cw);
  let y0 = clamp(focal.y * height - ch / 2, 0, height - ch);
  const bx0 = box.x0 * width; const bx1 = box.x1 * width; const by0 = box.y0 * height; const by1 = box.y1 * height;
  const fitsX = bx1 - bx0 <= cw + 0.5;
  const fitsY = by1 - by0 <= ch + 0.5;
  // Slide the window so the whole subject box is inside it, whenever the box is small enough to fit.
  if (fitsX) x0 = clamp(x0, bx1 - cw, bx0);
  if (fitsY) y0 = clamp(y0, by1 - ch, by0);
  x0 = clamp(x0, 0, width - cw); y0 = clamp(y0, 0, height - ch);
  const visibleX = Math.max(0, Math.min(bx1, x0 + cw) - Math.max(bx0, x0)) / Math.max(1, bx1 - bx0);
  const visibleY = Math.max(0, Math.min(by1, y0 + ch) - Math.max(by0, y0)) / Math.max(1, by1 - by0);
  return { x0: Math.round(x0), y0: Math.round(y0), cw: Math.round(cw), ch: Math.round(ch), protectedSubject: fitsX && fitsY, subjectVisible: +(visibleX * visibleY).toFixed(3), lost: +(1 - (cw * ch) / (width * height)).toFixed(3) };
}

/** The strategy for this picture and target. `requested` ('cover' | 'contain' | 'pad') is honoured; 'auto' decides. */
function chooseStrategy({ width, height, target, subject, requested = 'auto', role }) {
  if (requested && requested !== 'auto') return { strategy: requested, reason: 'chosen by you' };
  if (target.transparent || role === 'logo' || role === 'product' || target.fit === 'contain') return { strategy: 'contain', reason: `${role || 'this kind of picture'} is always shown whole` };
  const plan = planCover({ width, height, aspect: target.aspect, focal: subject.focal, box: subject.box });
  if (plan.lost <= 0.1) return { strategy: 'cover', reason: `the picture is close to the frame's shape (${Math.round(plan.lost * 100)}% trimmed)` };
  if (plan.protectedSubject && plan.lost <= 0.5) return { strategy: 'cover', reason: `${Math.round(plan.lost * 100)}% is trimmed around the main subject, which stays fully visible` };
  return { strategy: 'pad', reason: `a cover would cut ${Math.round(plan.lost * 100)}% and part of the main subject, so the whole picture is kept on a matching background` };
}

/** A background that matches the picture: the average colour of its outer edge (white-ish pictures get white, a dark sky gets dark). */
async function edgeColour(image) {
  const { data, info } = await image.clone().flatten({ background: '#ffffff' }).resize({ width: 48, height: 48, fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const channels = [[], [], []];
  for (let y = 0; y < info.height; y += 1) for (let x = 0; x < info.width; x += 1) {
    if (x > 1 && y > 1 && x < info.width - 2 && y < info.height - 2) continue;
    const i = (y * info.width + x) * 3; channels[0].push(data[i]); channels[1].push(data[i + 1]); channels[2].push(data[i + 2]);
  }
  // The median of the border, so a subject touching one edge does not tint the whole background.
  const median = (list) => { list.sort((a, b) => a - b); return list[Math.floor(list.length / 2)]; };
  const [r, g, b] = channels.map(median);
  return { r, g, b };
}

/**
 * @param input { buffer (original bytes), meta, target {width,height,aspect,transparent}, subject, strategy: 'auto'|'cover'|'contain'|'pad', role }
 * @returns {{ raw (Buffer), info {width,height,channels}, strategy, reason, crop, scale, reducedFromTarget, background }}
 */
async function resizeToTarget({ buffer, meta, target, subject, strategy: requested = 'auto', role }) {
  const decoded = sharp(buffer, { failOn: 'error', limitInputPixels: 160_000_000 }).rotate();
  const { width, height } = meta;
  const picked = chooseStrategy({ width, height, target, subject, requested, role });
  const keepAlpha = Boolean(meta.hasAlpha) && (target.transparent || picked.strategy === 'contain');
  let pipeline = decoded.clone();
  let crop = null; let scale; let background = null; let needed;
  let outW; let outH;

  if (picked.strategy === 'cover') {
    crop = planCover({ width, height, aspect: target.aspect, focal: subject.focal, box: subject.box });
    needed = Math.max(target.width / crop.cw, target.height / crop.ch);
    scale = Math.min(needed, MAX_UPSCALE);
    outW = Math.max(1, Math.round(crop.cw * scale)); outH = Math.max(1, Math.round(outW / target.aspect));
    pipeline = pipeline.extract({ left: crop.x0, top: crop.y0, width: crop.cw, height: crop.ch }).resize({ width: outW, height: outH, fit: 'fill', kernel: 'lanczos3' });
    if (!keepAlpha) pipeline = pipeline.flatten({ background: '#ffffff' });
  } else if (picked.strategy === 'contain') {
    needed = Math.min(target.width / width, target.height / height);
    scale = Math.min(needed, MAX_UPSCALE);
    outW = Math.max(1, Math.round(width * scale)); outH = Math.max(1, Math.round(height * scale));
    pipeline = pipeline.resize({ width: outW, height: outH, fit: 'fill', kernel: 'lanczos3' });
    if (!keepAlpha) pipeline = pipeline.flatten({ background: '#ffffff' });
  } else {
    // pad: the whole picture, centred, on a matching background, at the frame's own proportion.
    needed = Math.min(target.width / width, target.height / height);
    scale = Math.min(needed, MAX_UPSCALE);
    const innerW = Math.max(1, Math.round(width * scale)); const innerH = Math.max(1, Math.round(height * scale));
    // The frame has the target's proportion and is the smallest such rectangle that holds the whole picture (the target size itself unless the picture is small).
    outW = Math.max(innerW, Math.round(innerH * target.aspect)); outH = Math.max(innerH, Math.round(outW / target.aspect));
    outW = Math.round(outH * target.aspect);
    background = keepAlpha ? { r: 0, g: 0, b: 0, alpha: 0 } : { ...(await edgeColour(decoded)), alpha: 1 };
    const inner = await decoded.clone().resize({ width: innerW, height: innerH, fit: 'fill', kernel: 'lanczos3' }).toBuffer();
    pipeline = sharp({ create: { width: outW, height: outH, channels: 4, background } }).composite([{ input: inner, left: Math.round((outW - innerW) / 2), top: Math.round((outH - innerH) / 2) }]);
    if (!keepAlpha) pipeline = pipeline.flatten({ background: '#ffffff' });
  }
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return {
    raw: data, info: { width: info.width, height: info.height, channels: info.channels }, strategy: picked.strategy, reason: picked.reason, crop, scale: +scale.toFixed(3), needed: +needed.toFixed(3), upscaled: scale > 1.0001,
    reducedFromTarget: info.width < target.width - 1 && picked.strategy !== 'contain', background: background && !keepAlpha ? `rgb(${background.r}, ${background.g}, ${background.b})` : (keepAlpha ? 'transparent' : null), keepAlpha
  };
}

module.exports = { planCover, chooseStrategy, resizeToTarget, MAX_UPSCALE };
