/**
 * Image inspection for the research agent. An image is only usable after it has been downloaded (public hosts only), decoded, measured,
 * checked for duplicates and scored against what it is meant to show. Nothing is ever invented or assumed to exist: a broken address,
 * a stock-photo site, a tiny or blank file or a duplicate is rejected with its reason.
 */
const { untrustedFetch } = require('../../../security/networkPolicy'); // every download of an untrusted URL: DNS-pinned, redirects re-validated (WP2 / F-SEC5)
const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { averageHash, hamming } = require('../../images/imageVerification');
const { classifyHost, hostOf } = require('./search');
const { UA } = require('./safety');
const { normalize } = require('./session');

const MAX_BYTES = 8 * 1024 * 1024;
const SECTIONS = ['logo', 'hero', 'campus', 'building', 'laboratory', 'infrastructure', 'hospital', 'classroom', 'library', 'faculty', 'people', 'event', 'research', 'product', 'service', 'food', 'team', 'general'];

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'photo', 'image', 'picture', 'jpg', 'jpeg', 'png', 'webp', 'img', 'www', 'com', 'org', 'http', 'https', 'about', 'page', 'home', 'new', 'our']);
const words = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length >= 3 && !STOP.has(word));
const fileWords = (url) => { try { return words(decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ')); } catch { return []; } };

const SECTION_SYNONYMS = {
  campus: ['campus', 'aerial', 'grounds', 'garden', 'university', 'college', 'institute'], building: ['building', 'block', 'facade', 'entrance', 'gate', 'tower', 'architecture'],
  laboratory: ['laboratory', 'lab', 'labs', 'research', 'experiment', 'microscope', 'equipment'], infrastructure: ['infrastructure', 'facility', 'facilities', 'campus', 'hostel', 'auditorium', 'sports', 'canteen', 'cafeteria'],
  hospital: ['hospital', 'clinic', 'ward', 'patient', 'surgery', 'medical', 'icu', 'theatre', 'emergency'], classroom: ['classroom', 'lecture', 'hall', 'students', 'teaching', 'class'],
  library: ['library', 'books', 'reading'], faculty: ['faculty', 'professor', 'dean', 'staff', 'doctor', 'principal', 'director', 'head'], people: ['people', 'students', 'team', 'staff'],
  event: ['event', 'ceremony', 'convocation', 'graduation', 'festival', 'celebration', 'conference', 'seminar', 'day'], research: ['research', 'study', 'laboratory', 'lab', 'innovation'],
  hero: ['campus', 'building', 'aerial', 'entrance', 'main'], logo: ['logo', 'emblem', 'crest', 'brand', 'seal'], product: ['product'], service: ['service'], food: ['food', 'dish', 'menu'], team: ['team', 'staff'], general: []
};

// What is not a photograph of the place: charts, posters, badges, screenshots, and pictures made by an image generator.
const NOT_A_PHOTO = /\b(infographic|chart|diagram|poster|brochure|flyer|screenshot|icon|badge|certificate|illustration|clip ?art|vector|wallpaper|gemini[ _-]generated|ai[ _-]generated|generated[ _-]image|midjourney|dall[ _-]?e|stable[ _-]diffusion|bevel|button)\b/i;

/**
 * Is this a photograph (many colours, no large flat areas) and not a graphic, an infographic or a badge? Measured on the pixels: a photo spreads
 * over many colours; a graphic puts most of its area in a handful of flat colours. Calibrated on the pictures of a real organisation's site.
 */
async function photographicShare(buffer, format = '') {
  const { data } = await sharp(buffer).resize(96, 96, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const bins = new Map();
  for (let i = 0; i < data.length; i += 3) { const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4); bins.set(key, (bins.get(key) || 0) + 1); }
  const counts = [...bins.values()].sort((a, b) => b - a);
  const total = data.length / 3;
  const top8 = counts.slice(0, 8).reduce((sum, count) => sum + count, 0) / total;
  const top1 = counts[0] / total;
  const lossless = ['png', 'webp', 'gif', 'svg'].includes(format);
  const graphic = top8 >= 0.8 || bins.size < 60 || (lossless && top1 >= 0.3);
  return { graphic, top8: +top8.toFixed(2), top1: +top1.toFixed(2), colors: bins.size };
}

class ImageBook {
  constructor() { this.byUrl = new Map(); this.hashes = []; this.shas = new Set(); this.selected = []; this.rejected = []; }
  get(url) { return this.byUrl.get(normalize(url)); }
  set(url, record) { this.byUrl.set(normalize(url), record); }
}

/** SSRF-safe download: every hop is re-validated, size and time limited. */
async function downloadImage(session, url, referer) {
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    await session.assertPublic(current);
    const headers = { 'user-agent': UA, accept: 'image/avif,image/webp,image/*,*/*;q=0.5' };
    if (referer) headers.referer = referer;
    const response = await untrustedFetch(current, { validate: session.injectedValidate, redirect: 'manual', headers, signal: session.signal ? AbortSignal.any([session.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) { current = new URL(response.headers.get('location'), current).href; continue; }
    if (response.status !== 200) throw new Error(`the server answered HTTP ${response.status}`);
    const declared = Number.parseInt(response.headers.get('content-length') || '0', 10);
    if (declared > MAX_BYTES) throw new Error('the image is larger than 8 MB');
    const body = Buffer.from(await response.arrayBuffer());
    if (!body.length) throw new Error('the response was empty');
    if (body.length > MAX_BYTES) throw new Error('the image is larger than 8 MB');
    return { body, contentType: response.headers.get('content-type') || '', finalUrl: current };
  }
  throw new Error('too many redirects');
}

/** The page's own record of this image (alt, caption, nearest heading, rendered size) when the page was read. */
function pageRecordOf(session, url, sourcePage) {
  const key = normalize(url);
  const pages = sourcePage && session.getPage(sourcePage) ? [session.getPage(sourcePage)] : [...session.pages.values()];
  for (const page of pages) {
    const hit = page.images?.find((image) => normalize(image.url) === key);
    if (hit) return { image: hit, page };
  }
  return { image: null, page: sourcePage ? session.getPage(sourcePage) : null };
}

function licenseOf({ imageHost, pageHost, tier, page }) {
  if (/wikimedia\.org$|wikipedia\.org$/.test(imageHost) || /wikimedia\.org$|wikipedia\.org$/.test(pageHost)) return { status: 'declared', detail: 'Wikimedia: the licence is stated on the file\'s description page and must be credited' };
  if (page?.licenseHint && /creative commons|CC[- ]BY|public domain|license/i.test(page.licenseHint)) return { status: 'declared', detail: page.licenseHint.slice(0, 160) };
  if (tier === 'official') return { status: 'owner-published', detail: 'Published on the organisation\'s own website; the copyright belongs to the organisation. Use needs the organisation\'s permission.' };
  if (tier === 'government') return { status: 'owner-published', detail: 'Published by a government source; reuse terms of that site apply.' };
  return { status: 'unknown', detail: page?.licenseHint ? `Only a general notice was found: ${page.licenseHint.slice(0, 120)}` : 'No licence or permission information was found for this image.' };
}

/**
 * Relevance of an image to what the research needs it for, from evidence only: where it came from, what its alt text / caption /
 * file name / page say, and its size. Returns { score 0-100, evidence[] }.
 */
function scoreRelevance({ tier, section, subjectTokens = [], orgTokens = [], alt, caption, nearHeading, pageTitle, url, query, width, height, kind }) {
  const evidence = [];
  let score = 0;
  const tierPoints = { official: 38, government: 30, academic: 26, reference: 14, news: 12, other: 8 }[tier] ?? 0;
  score += tierPoints;
  evidence.push(`source: ${tier}`);
  const text = new Set([...words(alt), ...words(caption), ...words(nearHeading), ...words(pageTitle), ...fileWords(url), ...words(query)]);
  const org = orgTokens.map((token) => token.toLowerCase()).filter((token) => token.length >= 3);
  const orgHits = org.filter((token) => [...text].some((word) => word.includes(token) || token.includes(word)) || String(url).toLowerCase().includes(token));
  if (orgHits.length) { score += Math.min(22, 10 + orgHits.length * 6); evidence.push(`names the organisation (${orgHits.slice(0, 2).join(', ')})`); }
  const wanted = [...new Set([...(SECTION_SYNONYMS[section] || []), ...subjectTokens.map((token) => token.toLowerCase())])];
  const topicHits = wanted.filter((word) => text.has(word) || [...text].some((found) => found.startsWith(word)));
  if (topicHits.length) { score += Math.min(28, 12 + topicHits.length * 8); evidence.push(`matches "${section}" (${topicHits.slice(0, 3).join(', ')})`); }
  if (kind === 'logo' && /logo|emblem|crest|brand|seal/.test([...text].join(' '))) { score += 10; evidence.push('described as a logo'); }
  const area = (width || 0) * (height || 0);
  if (kind !== 'logo') { if (area >= 900 * 500) { score += 10; evidence.push('large enough for a hero or banner'); } else if (area >= 500 * 350) { score += 5; evidence.push('good size'); } }
  return { score: Math.max(0, Math.min(100, Math.round(score))), evidence };
}

/**
 * Download, decode and judge one image. Never throws for a bad image: the result says why it is not usable.
 * @param ctx { orgTokens, sourcePage, section, subject, alt, title, query }
 */
async function inspectImage(session, book, url, ctx = {}) {
  const key = normalize(url);
  const known = book.get(url);
  if (known) return { ...publicView(known), cached: true };
  session.checkAlive();
  if (session.counters.imageInspections >= session.limits.maxImageInspections) return { url, valid: false, reasons: [`the image inspection budget (${session.limits.maxImageInspections}) is used up`], budget: true };
  session.counters.imageInspections += 1;

  // The kind of picture is a label chosen for THIS subject (SECTIONS lists only the ones the scorer has extra word hints for).
  const section = /^[a-z][a-z0-9_]{1,30}$/.test(String(ctx.section || '')) ? ctx.section : 'general';
  const sourcePage = ctx.sourcePage || '';
  const { image: pageImage, page } = pageRecordOf(session, url, sourcePage);
  const imageHost = hostOf(url);
  const pageHost = hostOf(sourcePage || page?.finalUrl || '');
  const orgTokens = ctx.orgTokens || [];
  const tier = classifyHost(pageHost || imageHost, orgTokens);
  const imageTier = classifyHost(imageHost, orgTokens);
  const effectiveTier = tier === 'unknown' ? imageTier : (imageTier === 'official' && tier !== 'official' ? 'official' : tier);
  const record = {
    url, key, sourcePage: sourcePage || page?.finalUrl || '', sourceHost: pageHost || imageHost, tier: effectiveTier, section, valid: false, reasons: [],
    alt: pageImage?.alt || ctx.alt || '', title: pageImage?.title || ctx.title || '', caption: pageImage?.caption || '', nearHeading: pageImage?.nearHeading || '', inspectedAt: new Date().toISOString()
  };
  const reject = (reason) => { record.reasons.push(reason); book.set(url, record); book.rejected.push({ url, reason, section }); return publicView(record); };

  if (['stock', 'social', 'aggregator'].includes(effectiveTier) || ['stock', 'social'].includes(imageTier)) return reject(`${effectiveTier === 'unknown' ? imageTier : effectiveTier} sites are not a real source of the organisation's own photographs`);
  const logo = section === 'logo';
  let downloaded;
  try { downloaded = await downloadImage(session, url, record.sourcePage || undefined); } catch (error) { return reject(`the image could not be downloaded: ${String(error.message).slice(0, 140)}`); }
  let meta;
  try { meta = await sharp(downloaded.body, { failOn: 'error', limitInputPixels: 120_000_000 }).metadata(); } catch { return reject('the file is not a decodable image'); }
  const format = meta.format || '';
  if (!['jpeg', 'png', 'webp', 'gif', 'avif', 'svg', 'heif'].includes(format)) return reject(`unsupported image format (${format || 'unknown'})`);
  if (format === 'svg' && !logo) return reject('a vector file is only accepted as a logo');
  const width = meta.width || 0;
  const height = meta.height || 0;
  Object.assign(record, { format, width, height, bytes: downloaded.body.length, contentType: downloaded.contentType.split(';')[0], finalUrl: downloaded.finalUrl });
  if (logo ? Math.max(width, height) < 64 : (Math.max(width, height) < 500 || Math.min(width, height) < 280)) return reject(`too small to use well (${width}×${height})`);
  if (!logo && Math.max(width, height) / Math.max(1, Math.min(width, height)) > 4) return reject('an extreme banner or strip shape');
  let sha256;
  let hash = '';
  try {
    const prepared = await sharp(downloaded.body, { failOn: 'error' }).rotate().resize({ width: 640, withoutEnlargement: true }).toFormat('png').toBuffer();
    const stats = await sharp(prepared).stats();
    const spread = stats.channels.slice(0, 3).reduce((sum, channel) => sum + channel.stdev, 0) / Math.max(1, Math.min(3, stats.channels.length));
    if (!logo && spread < 6) return reject('the image is blank or a flat colour');
    sha256 = createHash('sha256').update(downloaded.body).digest('hex');
    hash = await averageHash(prepared).catch(() => '');
  } catch { return reject('the image could not be decoded'); }
  if (book.shas.has(sha256) || (hash && book.hashes.some((other) => hamming(other, hash) <= 5))) return reject('a duplicate of an image already inspected');
  if (!logo) {
    const hint = `${record.alt} ${record.title} ${record.caption} ${decodeURIComponent((() => { try { return new URL(url).pathname.split('/').pop(); } catch { return ''; } })()).replace(/[-_.+]+/g, ' ')}`;
    if (NOT_A_PHOTO.test(hint)) return reject('its name or description says it is not a photograph (a graphic, badge, poster or generated picture)');
    const look = await photographicShare(downloaded.body, format).catch(() => null);
    if (look?.graphic) return reject(`it is a graphic, infographic or badge rather than a photograph (${look.colors} colours, ${Math.round(look.top8 * 100)}% of it in 8 flat colours)`);
  }
  const relevance = scoreRelevance({
    tier: effectiveTier, section, subjectTokens: words(ctx.subject), orgTokens, alt: record.alt, caption: record.caption, nearHeading: record.nearHeading,
    pageTitle: page?.title || '', url, query: ctx.query || '', width, height, kind: logo ? 'logo' : 'photo'
  });
  const license = licenseOf({ imageHost, pageHost, tier: effectiveTier, page });
  Object.assign(record, { valid: true, sha256, hash, relevance: relevance.score, relevanceEvidence: relevance.evidence, license, buffer: downloaded.body });
  book.set(url, record);
  book.shas.add(sha256);
  if (hash) book.hashes.push(hash);
  if (!logo) require('../../../storage/researchImageStore').saveImageInBackground(record);
  return publicView(record);
}

/** What the model (and the job record) sees: never the bytes. */
function publicView(record) {
  const { buffer, key, ...rest } = record;
  return rest;
}

module.exports = { photographicShare, NOT_A_PHOTO, SECTION_SYNONYMS, ImageBook, inspectImage, publicView, scoreRelevance, downloadImage, SECTIONS, words };
