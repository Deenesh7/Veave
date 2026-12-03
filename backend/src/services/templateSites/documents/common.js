/** What every document reader shares: limits, format detection from the bytes, text cleaning, and the shape of an extracted item. */
const MAX_BYTES = Number.parseInt(process.env.DOCUMENT_MAX_BYTES, 10) || 60 * 1024 * 1024;
const MAX_PAGES = Number.parseInt(process.env.DOCUMENT_MAX_PAGES, 10) || 300;
const MAX_TEXT = 8000;
const MIN_IMAGE_SIDE = 40;
const MAX_IMAGES = Number.parseInt(process.env.DOCUMENT_MAX_IMAGES, 10) || 400;

/** The format comes from the bytes, never from the file name: 'pdf', 'pptx' (a zip with slides), 'ppt' (the old binary format) or null. */
function sniffFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  if (buffer.subarray(0, 1024).toString('latin1').includes('%PDF-')) return 'pdf';
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) return 'zip';
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) return 'ppt';
  return null;
}

const clean = (value, max = MAX_TEXT) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').trim().slice(0, max);
const oneLine = (value, max = MAX_TEXT) => clean(value, max).replace(/\s+/g, ' ');

/** One extracted piece of the document. `bbox` is [x0, y0, x1, y1] as fractions of the page (top-left origin). */
function makeItem(page, seq, fields) {
  return { id: `p${page}-${seq}`, page, selected: false, flags: [], ...fields };
}

/** A short line made of a number and a label, or the other way round ("1,200+ students", "Placement 95%"): a statistic. */
function detectStat(text) {
  const value = oneLine(text, 200);
  if (!value || value.length > 70) return null;
  const words = value.split(' ');
  if (words.length > 8) return null;
  const numeric = words.filter((word) => /\d/.test(word));
  if (numeric.length !== 1) return null;
  const token = numeric[0];
  if (!/^[^\d]{0,3}\d[\d,.]*\s?(?:%|\+|[kKmMbB]|x)?[^\d\s]{0,2}$/.test(token)) return null;
  const label = words.filter((word) => word !== token).join(' ').replace(/[:\-–—]+$/g, '').trim();
  if (!label || !/[\p{L}]{2}/u.test(label)) return null;
  return { value: token, label };
}

const isYearLike = (token) => /^(1[89]|20)\d{2}$/.test(token);

/** Is the number in a "stat" only a year or a list number? Those are not statistics. */
function plausibleStat(stat) {
  if (!stat) return null;
  if (isYearLike(stat.value) || /^\d{1,2}[.)]$/.test(stat.value)) return null;
  return stat;
}

// Web addresses and e-mail addresses written out in text (a hyperlink that is only typed, not clickable).
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"')\]}]+[^\s<>"')\]}.,;:!?]|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
function findUrls(text) {
  const seen = new Set();
  const out = [];
  for (const match of String(text || '').matchAll(URL_PATTERN)) {
    const raw = match[0];
    const url = raw.includes('@') && !/^https?:/i.test(raw) ? `mailto:${raw}` : (/^www\./i.test(raw) ? `https://${raw}` : raw);
    if (!seen.has(url)) { seen.add(url); out.push({ url, text: raw }); }
  }
  return out;
}

/** A hyperlink is only kept when it points somewhere a browser can open (never javascript: or data:). */
function safeLink(value) {
  const url = String(value || '').trim();
  if (!url || url.length > 2000) return '';
  if (/^(https?:\/\/|mailto:|tel:)/i.test(url)) return url;
  return '';
}

module.exports = { findUrls, safeLink, MAX_BYTES, MAX_PAGES, MAX_TEXT, MIN_IMAGE_SIDE, MAX_IMAGES, sniffFormat, clean, oneLine, makeItem, detectStat, plausibleStat };
