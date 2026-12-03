/**
 * FocalPointDetector: where the important subject of a picture is, as fractions of its width and height (0..1).
 *
 *   1. a person's own setting wins: a point the owner chose (manual) is used as it is
 *   2. a vision model, when one is configured, names the subject's box (faces, the building, the key object)
 *   3. otherwise the picture's own pixels decide: edges (buildings, objects), colour saturation, and skin-tone regions (people) are
 *      combined into a saliency map; the subject box is the area holding most of it. This finds the main subject of ordinary photographs;
 *      it is not a face recogniser, and `method` always says what was used.
 */
const sharp = require('sharp');

const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));

async function saliency(buffer) {
  const { data, info } = await sharp(buffer).rotate().flatten({ background: '#808080' }).resize({ width: 72, height: 72, fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const lum = new Float32Array(w * h);
  const sat = new Float32Array(w * h);
  const skin = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const r = data[i * 3]; const g = data[i * 3 + 1]; const b = data[i * 3 + 2];
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    sat[i] = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    skin[i] = cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173 && lum[i] > 45 && sat[i] < 0.75 ? 1 : 0;
  }
  const map = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const edge = (Math.abs(lum[i + 1] - lum[i - 1]) + Math.abs(lum[i + w] - lum[i - w])) / 255;
      const centre = 1 - 0.3 * Math.hypot((x / w - 0.5) * 2, (y / h - 0.5) * 2) / Math.SQRT2;
      map[i] = (edge + 0.5 * sat[i] + 1.1 * skin[i]) * centre;
    }
  }
  // Smooth (box blur) so the subject is a region, not a scatter of edge pixels.
  const smooth = new Float32Array(w * h);
  const radius = 3;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0; let n = 0;
      for (let dy = -radius; dy <= radius; dy += 1) for (let dx = -radius; dx <= radius; dx += 1) { const xx = x + dx; const yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h) { sum += map[yy * w + xx]; n += 1; } }
      smooth[y * w + x] = sum / n;
    }
  }
  return { w, h, smooth, skin };
}

const percentile = (values, p) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]; };

async function fromPixels(buffer) {
  const { w, h, smooth, skin } = await saliency(buffer);
  // The subject is what stands out: pixels near the strongest response, not a fixed share of the picture (a small building on a big sky is 6% of it).
  const cutoff = Math.max(percentile(smooth, 0.78), percentile(smooth, 0.995) * 0.4);
  let mass = 0; let cx = 0; let cy = 0;
  const xs = []; const ys = [];
  let skinCount = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (skin[i]) skinCount += 1;
      if (smooth[i] < cutoff) continue;
      const weight = smooth[i];
      mass += weight; cx += weight * x; cy += weight * y;
      xs.push(x); ys.push(y);
    }
  }
  if (!mass) return { focal: { x: 0.5, y: 0.5 }, box: { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.9 }, method: 'centre', people: false };
  xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
  const at = (list, p) => list[Math.min(list.length - 1, Math.floor(p * list.length))];
  const pad = 0.05;
  const box = { x0: clamp(at(xs, 0.04) / w - pad), y0: clamp(at(ys, 0.04) / h - pad), x1: clamp((at(xs, 0.96) + 1) / w + pad), y1: clamp((at(ys, 0.96) + 1) / h + pad) };
  const skinShare = skinCount / (w * h);
  // A picture with a clear skin-tone region (people) is framed on that region: a portrait keeps the head, not the clothes.
  let focal = { x: clamp(cx / mass / w), y: clamp(cy / mass / h) };
  let people = false;
  if (skinShare > 0.035 && skinShare < 0.5) {
    let sx = 0; let sy = 0; let sn = 0;
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) if (skin[y * w + x]) { sx += x; sy += y; sn += 1; }
    focal = { x: clamp((0.65 * (sx / sn) + 0.35 * (cx / mass)) / w), y: clamp((0.65 * (sy / sn) + 0.35 * (cy / mass)) / h) };
    people = true;
  }
  return { focal, box, method: people ? 'saliency+skin-tone' : 'saliency', people };
}

/**
 * @param input { buffer, manual: { x, y } | null, vision: async ({ system, user, image }) => text | null }
 * @returns {{ focal: {x,y}, box: {x0,y0,x1,y1}, method, people, manual }}
 */
async function detectFocalPoint({ buffer, manual = null, vision = null }) {
  const found = await fromVision(buffer, vision).catch(() => null) || await fromPixels(buffer);
  if (manual && Number.isFinite(manual.x) && Number.isFinite(manual.y)) {
    const focal = { x: clamp(manual.x), y: clamp(manual.y) };
    // The owner's point replaces the detected one; the subject box is centred on it with the detected size.
    const bw = Math.min(1, found.box.x1 - found.box.x0); const bh = Math.min(1, found.box.y1 - found.box.y0);
    const box = { x0: clamp(focal.x - bw / 2), y0: clamp(focal.y - bh / 2), x1: clamp(focal.x + bw / 2), y1: clamp(focal.y + bh / 2) };
    return { focal, box, method: 'manual', people: found.people, manual: true };
  }
  return { ...found, manual: false };
}

async function fromVision(buffer, vision) {
  if (!vision) return null;
  const preview = await sharp(buffer).rotate().resize({ width: 640, height: 640, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  const raw = await vision({ system: 'You locate the main subject of a photograph for cropping. Answer JSON only: {"x":number,"y":number,"w":number,"h":number,"people":boolean}. x,y,w,h are fractions (0..1) of the picture for the box around the subject that must stay visible: people\'s faces and heads, or the main building or object.', user: 'Where is the main subject?', image: `data:image/jpeg;base64,${preview.toString('base64')}` });
  const parsed = JSON.parse((String(raw).match(/\{[\s\S]*\}/) || ['{}'])[0]);
  if (![parsed.x, parsed.y, parsed.w, parsed.h].every((value) => Number.isFinite(value)) || parsed.w <= 0.02 || parsed.h <= 0.02) return null;
  const box = { x0: clamp(parsed.x), y0: clamp(parsed.y), x1: clamp(parsed.x + parsed.w), y1: clamp(parsed.y + parsed.h) };
  return { focal: { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 }, box, method: 'vision', people: Boolean(parsed.people) };
}

module.exports = { detectFocalPoint, fromPixels };
