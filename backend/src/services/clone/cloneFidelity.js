'use strict';

/**
 * How much of the real website a finished clone shows. Compares, per captured page, what the original page contained
 * (its words and its distinct images) with what the clone actually renders for the same route:
 *   text   = share of the original's distinct words that appear on the clone's page;
 *   images = share of the original's distinct visible images (variants of one picture count once) that the clone shows
 *            from a local file.
 * Both are measured on a real render, so an image that is referenced but missing or broken does not count.
 */

const MIN_IMAGE_EDGE = 40; // smaller things are icons, spacers and tracking pixels
const MIN_WORD_LENGTH = 3;
const COLOUR_TOLERANCE = 24; // per-channel distance below which two colours look the same

function canonicalIdentity(value) {
  const text = String(value || '');
  if (text.startsWith('data:')) return text;
  try {
    const url = new URL(text);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:format|width|height|w|h|quality|q|dpr|fit|crop)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    url.hash = '';
    return url.href;
  } catch {
    return text;
  }
}

function wordsOf(text) {
  const words = String(text || '').toLowerCase().normalize('NFKD').match(/[a-z0-9]+/g) || [];
  return new Set(words.filter((word) => word.length >= MIN_WORD_LENGTH));
}

function parseColour(value) {
  const match = String(value || '').match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,/\s]+([\d.]+%?))?\s*\)/i);
  if (!match) return null;
  const alpha = match[4] === undefined ? 1 : (match[4].endsWith('%') ? parseFloat(match[4]) / 100 : parseFloat(match[4]));
  if (!(alpha >= 0.5)) return null; // transparent colours say nothing about the look
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function uniqueColours(values) {
  const seen = new Map();
  for (const value of values || []) {
    const rgb = parseColour(value);
    if (rgb) seen.set(rgb.join(','), rgb);
  }
  return [...seen.values()];
}

function colourPresent(rgb, pool) {
  return pool.some((other) => Math.abs(rgb[0] - other[0]) <= COLOUR_TOLERANCE && Math.abs(rgb[1] - other[1]) <= COLOUR_TOLERANCE && Math.abs(rgb[2] - other[2]) <= COLOUR_TOLERANCE);
}

/** What the original page contained: its distinct words and the canonical identities of its visible images. */
function expectedFromPage(page) {
  const words = wordsOf(page?.data?.fullText || '');
  const images = new Set();
  for (const image of page?.images || []) {
    const rect = image?.rect;
    if (!rect || rect.width < MIN_IMAGE_EDGE || rect.height < MIN_IMAGE_EDGE) continue;
    if (!image.src || /^data:image\/(?:gif|svg)/.test(image.src)) continue;
    images.add(canonicalIdentity(image.src));
  }
  const colours = uniqueColours([...(page?.design?.palette || []), page?.design?.color, page?.design?.background]);
  return { words, images, colours, layout: expectedLayout(page) };
}

const px = (value) => { const n = Number.parseFloat(value); return Number.isFinite(n) ? n : null; };
const firstFont = (value) => String(value || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase();

/** The measurable layout of the original page (desktop): its height, header, section heights, main heading size and font. */
function expectedLayout(page) {
  const sections = page?.sections || [];
  const header = sections.find((item) => item.tag === 'header' && item.rect && item.rect.y <= 20) || null;
  // Only the outermost sections count (a wrapper section around all the others, or a section inside another, would shift the order).
  const all = sections.filter((item) => item.tag === 'section' && item.rect && item.rect.height >= 80);
  const contains = (outer, inner) => outer !== inner && outer.rect.documentY <= inner.rect.documentY + 1 && outer.rect.documentY + outer.rect.height >= inner.rect.documentY + inner.rect.height - 1 && outer.rect.x <= inner.rect.x + 1 && outer.rect.x + outer.rect.width >= inner.rect.x + inner.rect.width - 1 && (outer.rect.height > inner.rect.height || outer.rect.width > inner.rect.width);
  const bodySections = all.filter((item) => !all.some((other) => contains(other, item))).sort((a, b) => a.rect.documentY - b.rect.documentY).slice(0, 12);
  const h1 = (page?.headings || []).find((item) => item.level === 'H1');
  const layout = {
    documentHeight: page?.document?.height || null,
    headerHeight: header ? header.rect.height : null,
    sectionHeights: bodySections.map((item) => item.rect.height),
    h1Size: h1 ? px(h1.style?.fontSize) : null,
    font: firstFont(h1?.style?.fontFamily || page?.design?.fontFamily)
  };
  return layout.documentHeight ? layout : null;
}

const closeness = (a, b) => (a > 0 && b > 0 ? Math.min(a, b) / Math.max(a, b) : null);

/** How close the clone's layout is to the original's: 0..1, with the figures that differ (so a repair knows where to look). */
function scoreLayout(expected, rendered) {
  if (!expected || !rendered) return null;
  const parts = [];
  const problems = [];
  const add = (name, value, weight, a, b) => {
    if (value === null || value === undefined) return;
    parts.push({ value, weight });
    if (value < 0.85) problems.push({ part: name, expected: a, rendered: b, closeness: Math.round(value * 100) / 100 });
  };
  add('page height', closeness(expected.documentHeight, rendered.documentHeight), 2, expected.documentHeight, rendered.documentHeight);
  add('header height', closeness(expected.headerHeight, rendered.headerHeight), 1, expected.headerHeight, rendered.headerHeight);
  add('main heading size', closeness(expected.h1Size, rendered.h1Size), 1, expected.h1Size, rendered.h1Size);
  if (expected.font) add('font', expected.font === rendered.font ? 1 : 0.4, 1, expected.font, rendered.font);
  const n = Math.min(expected.sectionHeights.length, rendered.sectionHeights?.length || 0);
  for (let i = 0; i < Math.min(n, 8); i += 1) add(`section ${i + 1} height`, closeness(expected.sectionHeights[i], rendered.sectionHeights[i]), 0.5, expected.sectionHeights[i], rendered.sectionHeights[i]);
  if (expected.sectionHeights.length >= 2) add('section count', closeness(expected.sectionHeights.length, rendered.sectionHeights?.length || 0), 1, expected.sectionHeights.length, rendered.sectionHeights?.length || 0);
  const weight = parts.reduce((total, item) => total + item.weight, 0);
  if (!weight) return null;
  return { score: parts.reduce((total, item) => total + item.value * item.weight, 0) / weight, problems };
}

/** Maps the local path of each downloaded asset back to the canonical identity(ies) of the original URL(s). */
function identitiesByLocalPath(assets = []) {
  const map = new Map();
  for (const asset of assets) {
    const publicPath = asset.publicPath || (asset.localPath ? `/${String(asset.localPath).replace(/^public\//, '')}` : null);
    if (!publicPath) continue;
    const ids = new Set([canonicalIdentity(asset.url), ...(asset.sourceUrls || []).map(canonicalIdentity)]);
    map.set(publicPath, ids);
  }
  return map;
}

/** Runs inside the rendered page: its visible text and the local files its pictures come from. */
function inspectRenderedPage() {
  // The same layout figures as expectedLayout.
  function measureRenderedLayout() {
    const visible = (element) => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const header = [...document.querySelectorAll('header')].find((element) => visible(element) && element.getBoundingClientRect().top + scrollY <= 20) || null;
    const boxOf = (element) => { const r = element.getBoundingClientRect(); return { element, x: r.x, documentY: r.y + scrollY, width: r.width, height: r.height }; };
    const all = [...document.querySelectorAll('section')].filter((element) => visible(element) && !element.classList.contains('veave-fallback') && element.getBoundingClientRect().height >= 80).map(boxOf);
    const contains = (outer, inner) => outer !== inner && outer.documentY <= inner.documentY + 1 && outer.documentY + outer.height >= inner.documentY + inner.height - 1 && outer.x <= inner.x + 1 && outer.x + outer.width >= inner.x + inner.width - 1 && (outer.height > inner.height || outer.width > inner.width);
    const sections = all.filter((item) => !all.some((other) => contains(other, item))).sort((x, y) => x.documentY - y.documentY).slice(0, 12).map((item) => item.element);
    const h1 = [...document.querySelectorAll('h1')].find(visible) || null;
    return {
      documentHeight: document.documentElement.scrollHeight,
      headerHeight: header ? Math.round(header.getBoundingClientRect().height) : null,
      sectionHeights: sections.map((element) => Math.round(element.getBoundingClientRect().height)),
      h1Size: h1 ? Number.parseFloat(getComputedStyle(h1).fontSize) : null,
      font: String(getComputedStyle(h1 || document.body).fontFamily || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase()
    };
  }
  const local = new Set();
  const toPath = (value) => {
    try { const url = new URL(value, location.href); return url.hostname === location.hostname ? decodeURIComponent(url.pathname) : null; } catch { return null; }
  };
  for (const img of document.images) {
    const rect = img.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40 || !img.complete || img.naturalWidth === 0) continue;
    const found = toPath(img.currentSrc || img.src);
    if (found) local.add(found);
  }
  for (const element of document.querySelectorAll('*')) {
    const background = getComputedStyle(element).backgroundImage;
    if (!background || background === 'none') continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) continue;
    for (const match of background.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
      const found = toPath(match[1]);
      if (found) local.add(found);
    }
  }
  const colours = new Set();
  let inspected = 0;
  for (const element of document.querySelectorAll('body, body *')) {
    if (inspected++ > 5000) break;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    colours.add(style.color); colours.add(style.backgroundColor); colours.add(style.borderTopColor);
  }
  // Page text, never page code: <script>, <style>, <noscript> and <template> hold source, CSS or markup that is not shown as text (the
  // preview's own runtime scripts are tens of thousands of characters of code that would otherwise count as words on the page).
  const CODE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  // visibleText: what a visitor can read. innerText already leaves out display:none and visibility:hidden; for the read, code elements,
  // [hidden] elements and fully transparent ones (with all they contain) are also taken out of the layout, then put back.
  let visibleText = '';
  if (document.body) {
    const marked = [];
    for (const element of document.body.querySelectorAll('*')) {
      if (!CODE_TAGS.has(element.tagName.toUpperCase()) && getComputedStyle(element).opacity === '0') { element.setAttribute('data-veave-text-hidden', ''); marked.push(element); }
    }
    const probe = document.createElement('style');
    probe.textContent = 'script,style,noscript,template,[hidden],[data-veave-text-hidden]{display:none!important}';
    document.head.appendChild(probe);
    try { visibleText = document.body.innerText || ''; } finally {
      probe.remove();
      for (const element of marked) element.removeAttribute('data-veave-text-hidden');
    }
  }
  // textContent (like the capture's fullText) also holds text of menus that are closed, so both sides are measured alike; code is not text.
  let hiddenAndShownText = '';
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) if (CODE_TAGS.has(element.tagName.toUpperCase())) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const parts = [];
    while (walker.nextNode()) parts.push(walker.currentNode.nodeValue);
    hiddenAndShownText = parts.join('');
  }
  return { text: document.body ? `${visibleText}\n${hiddenAndShownText}` : '', visibleText, images: [...local], colours: [...colours], layout: measureRenderedLayout() };
}

/** Pure scoring from what was expected and what was rendered. */
function scorePage(expected, rendered, localToIdentity) {
  const renderedWords = wordsOf(rendered.text);
  let textHit = 0;
  for (const word of expected.words) if (renderedWords.has(word)) textHit += 1;
  const shownIdentities = new Set();
  for (const localPath of rendered.images || []) for (const id of localToIdentity.get(localPath) || []) shownIdentities.add(id);
  let imageHit = 0;
  for (const id of expected.images) if (shownIdentities.has(id)) imageHit += 1;
  const renderedColours = uniqueColours(rendered.colours);
  const expectedColours = expected.colours || [];
  const colourHit = expectedColours.filter((rgb) => colourPresent(rgb, renderedColours)).length;
  const ratio = (hit, total) => (total ? hit / total : 1);
  const layout = scoreLayout(expected.layout, rendered.layout);
  return {
    layout: layout ? layout.score : null,
    layoutProblems: layout ? layout.problems : [],
    text: ratio(textHit, expected.words.size),
    images: ratio(imageHit, expected.images.size),
    colors: ratio(colourHit, expectedColours.length),
    expectedWords: expected.words.size,
    expectedImages: expected.images.size,
    expectedColors: expectedColours.length,
    matchedWords: textHit,
    matchedImages: imageHit,
    matchedColors: colourHit
  };
}

/** Whole-site figures: totals are summed over pages so a big page counts for more than an empty one. */
function summarize(perPage) {
  const sum = (key) => perPage.reduce((total, page) => total + page[key], 0);
  const ratio = (hit, total) => (total ? hit / total : 1);
  return {
    text: ratio(sum('matchedWords'), sum('expectedWords')),
    images: ratio(sum('matchedImages'), sum('expectedImages')),
    colors: ratio(sum('matchedColors'), sum('expectedColors')),
    pages: perPage.length
  };
}

/**
 * Renders every captured route of `files` and scores it against the capture.
 * @param {Array} files project files of the clone
 * @param {{ pages: Array, assets: Array }} capture the capture result
 */
async function measureCloneFidelity(files, capture, { signal, routes = null, responsive = false, sections = process.env.CLONE_SECTION_FIDELITY !== '0' } = {}) {
  const { inspectRenderedPreview } = require('../ai/targetRenderVerifier');
  const visualDiff = require('./cloneVisualDiff');
  const localToIdentity = identitiesByLocalPath(capture.assets || []);
  const perPage = [];
  for (const page of (capture.pages || []).filter((item) => item.captureStatus === 'captured')) {
    if (routes && !routes.includes(page.path)) continue;
    const expected = expectedFromPage(page);
    let rendered = { text: '', images: [], colours: [] };
    let error = null;
    let cloneShots = [];
    let cloneResponsive = null;
    try {
      rendered = await inspectRenderedPreview(files, {
        signal, routePath: page.path, inspect: inspectRenderedPage,
        onPage: async (renderedPage) => {
          if (sections && page.sectionShots?.length) cloneShots = await visualDiff.captureSectionShots(renderedPage);
          if (responsive && page.responsiveLayouts) cloneResponsive = await visualDiff.measureResponsive(renderedPage);
        }
      });
    } catch (renderError) {
      if (renderError.name === 'AbortError') throw renderError;
      error = renderError.message;
    }
    const sectionScores = sections && page.sectionShots?.length && !error ? await visualDiff.compareSections(page.sectionShots, cloneShots) : [];
    const sectionAverage = sectionScores.length ? sectionScores.reduce((total, item) => total + item.score, 0) / sectionScores.length : null;
    const responsiveScores = responsive && cloneResponsive ? visualDiff.compareResponsive(page.responsiveLayouts, cloneResponsive) : null;
    perPage.push({
      path: page.path, ...scorePage(expected, rendered, localToIdentity),
      sectionScores, sectionAverage, weakSections: sectionScores.filter((item) => item.weak),
      ...(responsiveScores ? { responsive: responsiveScores } : {}),
      ...(error ? { error } : {})
    });
  }
  return { ...summarize(perPage), perPage };
}

module.exports = { scoreLayout, expectedLayout, measureCloneFidelity, expectedFromPage, scorePage, summarize, identitiesByLocalPath, inspectRenderedPage, canonicalIdentity, wordsOf };
