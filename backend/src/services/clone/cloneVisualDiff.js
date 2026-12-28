'use strict';

/**
 * Picture comparison of a clone with its source, section by section.
 *
 * At capture time every outermost section of a page is photographed (a small picture, with the section's place and heading). When the clone is
 * rendered, the same sections are photographed in the same way and each pair is compared. The result says WHICH sections differ and by how
 * much, so a repair can be aimed at those sections only. Tablet and phone sizes are compared by their measured layout (height, menu, overflow).
 */

const sharp = require('sharp');

const THUMB_WIDTH = 240;
const COMPARE_SIZE = 64;
const MAX_SECTIONS = 12;
const MAX_SECTION_HEIGHT = 2400;
// The mean brightness difference that counts as "nothing alike" (similarity 0): the scale of the similarity score, not a threshold.
const SIMILARITY_SCALE = 0.25;
// CLONE_SECTION_WEAK_SIMILARITY (config/aiConfig): a section less alike than this to its source is reported as different.
const weakBelow = () => require('../visual/pixels').pixelSettings().cloneWeakSimilarity;

/** Runs inside the page: the outermost visible sections (the same rule on the source and on the clone), top to bottom. */
function listTopSections({ max, minHeight }) {
  const visible = (element) => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
  const boxes = [...document.querySelectorAll('section')]
    .filter((element) => visible(element) && !element.classList.contains('veave-fallback') && element.getBoundingClientRect().height >= minHeight)
    .map((element) => { const r = element.getBoundingClientRect(); return { element, x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), width: Math.round(r.width), height: Math.round(r.height) }; });
  const contains = (a, b) => a !== b && a.y <= b.y + 1 && a.y + a.height >= b.y + b.height - 1 && a.x <= b.x + 1 && a.x + a.width >= b.x + b.width - 1 && (a.height > b.height || a.width > b.width);
  return boxes.filter((item) => !boxes.some((other) => contains(other, item))).sort((a, b) => a.y - b.y || a.x - b.x).slice(0, max)
    .map((item, index) => ({ index, x: item.x, y: item.y, width: item.width, height: item.height, heading: (item.element.querySelector('h1,h2,h3,h4')?.textContent || item.element.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80) }));
}

/** Photographs the outermost sections of the page in front of `page`. Never throws; returns [] when nothing could be photographed. */
async function captureSectionShots(page, { max = MAX_SECTIONS, minHeight = 80 } = {}) {
  const shots = [];
  try {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    const sections = await page.evaluate(listTopSections, { max, minHeight });
    for (const section of sections) {
      const height = Math.min(section.height, MAX_SECTION_HEIGHT);
      try {
        const full = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: true, animations: 'disabled', clip: { x: Math.max(0, section.x), y: section.y, width: Math.max(1, section.width), height }, timeout: 15000 });
        const thumb = await sharp(full).resize({ width: THUMB_WIDTH }).jpeg({ quality: 60 }).toBuffer();
        shots.push({ index: section.index, heading: section.heading, rect: { x: section.x, y: section.y, width: section.width, height: section.height }, thumb: thumb.toString('base64') });
      } catch { /* a section that cannot be photographed is simply not compared */ }
    }
  } catch { /* optional */ }
  return shots;
}

/** 0..1, how alike two section pictures look (1 = identical). Mean brightness difference over a small greyscale copy (services/visual/pixels). */
async function similarity(sourceBase64, cloneBase64) {
  return require('../visual/pixels').greySimilarity(Buffer.from(sourceBase64, 'base64'), Buffer.from(cloneBase64, 'base64'), { size: COMPARE_SIZE, scale: SIMILARITY_SCALE });
}

/**
 * Compares the source's section pictures with the clone's, by position in the page (outermost sections, top to bottom).
 * Returns [{ index, heading, score, heightRatio, weak }]; a section that is missing in the clone scores 0.
 */
async function compareSections(sourceShots = [], cloneShots = []) {
  const results = [];
  const threshold = weakBelow();
  const norm = (text) => String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const used = new Set();
  // Sections are matched by their heading first (side-by-side sections have no reliable order), then by position.
  const pair = (source) => {
    const heading = norm(source.heading);
    let found = heading ? cloneShots.find((item) => !used.has(item) && norm(item.heading) === heading) : null;
    if (!found) found = cloneShots.find((item) => !used.has(item) && item.index === source.index && (!heading || !norm(item.heading) || norm(item.heading) === heading));
    if (found) used.add(found);
    return found || null;
  };
  for (const source of sourceShots) {
    const clone = pair(source);
    if (!clone) { results.push({ index: source.index, heading: source.heading, score: 0, heightRatio: 0, weak: true, missing: true }); continue; }
    let score = 0;
    try { score = await similarity(source.thumb, clone.thumb); } catch { score = 0; }
    const heightRatio = source.rect.height > 0 && clone.rect.height > 0 ? Math.min(source.rect.height, clone.rect.height) / Math.max(source.rect.height, clone.rect.height) : 0;
    const combined = score * 0.75 + heightRatio * 0.25;
    results.push({ index: source.index, heading: source.heading, score: Math.round(combined * 100) / 100, heightRatio: Math.round(heightRatio * 100) / 100, weak: combined < threshold });
  }
  return results;
}

/** Phone and tablet: the clone's measured layout against the one captured from the source. Returns { tablet, mobile } each { score, problems }. */
function compareResponsive(expected = {}, rendered = {}) {
  const out = {};
  for (const name of ['tablet', 'mobile']) {
    const want = expected[name];
    const got = rendered[name];
    if (!want || !got) continue;
    const parts = [];
    const problems = [];
    const add = (label, value, weight, a, b) => { if (value === null) return; parts.push({ value, weight }); if (value < 0.85) problems.push({ part: label, expected: a, rendered: b }); };
    const ratio = (a, b) => (a > 0 && b > 0 ? Math.min(a, b) / Math.max(a, b) : null);
    add('page height', ratio(want.document?.height, got.document?.height), 2, want.document?.height, got.document?.height);
    add('menu button', Boolean(want.menuToggleVisible) === Boolean(got.menuToggleVisible) ? 1 : 0, 1.5, want.menuToggleVisible, got.menuToggleVisible);
    add('visible menu links', want.visibleNavLinks || got.visibleNavLinks ? ratio((want.visibleNavLinks || 0) + 1, (got.visibleNavLinks || 0) + 1) : null, 1, want.visibleNavLinks, got.visibleNavLinks);
    add('sideways scrolling', Boolean(want.horizontalOverflow) === Boolean(got.horizontalOverflow) ? 1 : 0, 1, want.horizontalOverflow, got.horizontalOverflow);
    const weight = parts.reduce((total, item) => total + item.weight, 0);
    if (weight) out[name] = { score: Math.round((parts.reduce((total, item) => total + item.value * item.weight, 0) / weight) * 100) / 100, problems };
  }
  return out;
}

/** Runs inside the page (given the sizes): measures the clone at the tablet and phone widths the same way the capture did. */
async function measureResponsive(page, desktop = { width: 1440, height: 900 }) {
  const { captureResponsiveLayouts } = require('./websiteCaptureService');
  return captureResponsiveLayouts(page, desktop);
}

module.exports = { captureSectionShots, compareSections, compareResponsive, measureResponsive, similarity, listTopSections, weakBelow };
