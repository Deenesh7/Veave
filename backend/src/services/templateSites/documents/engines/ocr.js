/**
 * Text recognition for pictures: PaddleOCR (open source, runs here, gives a box and a confidence for every line) first. When it is not
 * installed the caller falls back to the vision model the site already uses (see understanding.js). The result is turned into the same
 * items every other engine produces, marked as read from a picture, with the recognition confidence.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const runner = require('./pythonRunner');
const { makeItem, oneLine, clean } = require('../common');

const OCR_TIMEOUT_MS = Number.parseInt(process.env.PADDLEOCR_TIMEOUT_MS, 10) || 180000;
const MIN_CONFIDENCE = 0.5;

async function available(deps = {}) {
  if (deps.ocr) return true;
  if (process.env.DOCUMENT_OCR === 'off') return false;
  return runner.has('paddleocr');
}

/** Recognises the text of one picture: { engine, width, height, lines: [{ text, bbox, confidence }] } (bbox as fractions of the picture). */
async function ocrImage(buffer, { deps = {}, signal } = {}) {
  if (deps.ocr) return { engine: 'paddleocr', ...(await deps.ocr(buffer)) };
  const file = path.join(os.tmpdir(), `veave-ocr-${crypto.randomBytes(6).toString('hex')}.png`);
  try {
    // Very large pictures are scaled down: the recogniser works on at most about 2400 px, and a smaller file is read faster.
    await sharp(buffer).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).png().toFile(file);
    const result = await runner.call('paddleocr', { path: file }, { timeoutMs: OCR_TIMEOUT_MS, signal });
    return { engine: 'paddleocr', ...result };
  } finally { await fs.rm(file, { force: true }).catch(() => {}); }
}

const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

/**
 * Recognised lines -> blocks (headings and paragraphs) by their size and spacing. `map` places a box of the picture on the page
 * (identity for a whole page, or the picture's own box when the picture is part of a page).
 */
function linesToDrafts(lines, { map = (box) => box, minConfidence = MIN_CONFIDENCE, engine = 'paddleocr' } = {}) {
  const usable = (lines || []).filter((line) => clean(line.text, 2000) && Array.isArray(line.bbox));
  if (!usable.length) return [];
  const sorted = usable.slice().sort((a, b) => (a.bbox[1] - b.bbox[1]) || (a.bbox[0] - b.bbox[0]));
  const heights = sorted.map((line) => line.bbox[3] - line.bbox[1]).sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)] || 0.02;
  const blocks = [];
  for (const line of sorted) {
    const last = blocks[blocks.length - 1];
    const lastLine = last?.lines[last.lines.length - 1];
    const h = line.bbox[3] - line.bbox[1];
    const gap = lastLine ? line.bbox[1] - lastLine.bbox[3] : Infinity;
    if (last && gap < 0.9 * Math.max(h, lastLine.bbox[3] - lastLine.bbox[1]) && Math.abs(line.bbox[0] - lastLine.bbox[0]) < 0.12 && Math.abs(h - (lastLine.bbox[3] - lastLine.bbox[1])) < 0.6 * median) last.lines.push(line);
    else blocks.push({ lines: [line] });
  }
  return blocks.map((block) => {
    const text = clean(block.lines.map((line) => line.text.trim()).join(' '), 6000);
    const box = [Math.min(...block.lines.map((l) => l.bbox[0])), Math.min(...block.lines.map((l) => l.bbox[1])), Math.max(...block.lines.map((l) => l.bbox[2])), Math.max(...block.lines.map((l) => l.bbox[3]))];
    const confidence = Math.round(average(block.lines.map((l) => Number(l.confidence) || 0)) * 1000) / 1000;
    const avgHeight = average(block.lines.map((l) => l.bbox[3] - l.bbox[1]));
    const heading = avgHeight >= 1.35 * median && text.length <= 120 && block.lines.length <= 2;
    const unsure = confidence < minConfidence;
    return {
      type: heading ? 'heading' : 'paragraph', ...(heading ? { level: avgHeight >= 1.9 * median ? 1 : 2 } : {}), text,
      bbox: map(box), confidence, method: 'ocr', engine,
      flags: ['read-from-picture', ...(unsure ? ['needs-review'] : [])],
      ...(unsure ? { reviewNote: `The text recognition was not confident (${Math.round(confidence * 100)}%). Check it against the original.` } : {})
    };
  });
}

module.exports = { available, ocrImage, linesToDrafts, MIN_CONFIDENCE };
