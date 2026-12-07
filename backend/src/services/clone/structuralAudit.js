'use strict';

/**
 * Structural validation of a clone against the real website. The inventory (structuralInventory.js) is measured on the live original and on
 * the clone's render, and compared: headers and logos (duplicates, missing), buttons and their labels and links, repeated card groups (such as
 * the profiles of a faculty page), empty painted boxes, pictures, text completeness (missing and truncated blocks) and section order.
 *
 * `compare()` is pure; `auditRoute()` does the measuring. A kind is either "blocking" (the clone is wrong) or "advisory" (worth showing).
 */
const { inventoryInPage } = require('./structuralInventory');
const { canonicalIdentity, identitiesByLocalPath } = require('./cloneFidelity');

const SEVERITY = {
  'header-duplicated': 'blocking', 'logo-duplicated': 'blocking', 'logo-missing': 'blocking', 'empty-block': 'blocking', 'button-missing': 'blocking',
  'button-empty': 'blocking', 'link-lost': 'advisory', 'group-count': 'blocking', 'group-missing': 'blocking', 'text-truncated': 'blocking', 'text-missing': 'blocking',
  'text-invented': 'blocking', 'placeholder-page': 'blocking', 'image-missing': 'advisory', 'image-broken': 'blocking', 'section-order': 'advisory'
};
const keyOf = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const real = (href) => Boolean(href) && !/^(?:#|javascript:|mailto:|tel:)/i.test(String(href).trim());

function pathOf(src) {
  try { const url = new URL(src); return /^(?:data|blob):/.test(url.protocol) ? null : decodeURIComponent(url.pathname); } catch { return src && String(src).startsWith('/') ? decodeURIComponent(String(src).split(/[?#]/)[0]) : null; }
}

/** The identities (canonical addresses on the original site) a picture of the clone stands for. */
function identitiesOfClone(src, localMap) {
  const own = pathOf(src);
  const mapped = own && localMap.get(own);
  return mapped ? [...mapped] : [canonicalIdentity(src)];
}

function countBy(values) { const map = new Map(); for (const value of values) map.set(value, (map.get(value) || 0) + 1); return map; }

/**
 * @param original  inventory of the real page (desktop)
 * @param clone     inventory of the clone (desktop)
 * @param options   { localMap }  local public path -> Set of original identities (cloneFidelity.identitiesByLocalPath)
 */
function compare(original, clone, { localMap = new Map() } = {}) {
  const issues = [];
  const add = (kind, message, detail = {}) => issues.push({ kind, severity: SEVERITY[kind] || 'advisory', message, ...detail });

  // Headers
  if (clone.headers.length > Math.max(1, original.headers.length)) add('header-duplicated', `The clone shows ${clone.headers.length} headers; the real page shows ${original.headers.length || 1}.`, { expected: Math.max(1, original.headers.length), actual: clone.headers.length });

  // Logos: the same logo may not appear more often than on the real page.
  const origLogos = countBy(original.logos.map((logo) => (logo.kind === 'img' || logo.kind === 'bg' ? canonicalIdentity(logo.key) : logo.key)));
  const cloneLogoIds = new Map();
  for (const logo of clone.logos) {
    const ids = logo.kind === 'img' || logo.kind === 'bg' ? identitiesOfClone(logo.key, localMap) : [logo.key];
    const id = ids.find((candidate) => origLogos.has(candidate)) || ids[0];
    cloneLogoIds.set(id, [...(cloneLogoIds.get(id) || []), logo]);
  }
  for (const [id, shown] of cloneLogoIds) {
    const allowed = origLogos.get(id) || 0;
    const shownInHeader = shown.filter((logo) => logo.region !== 'footer').length;
    const allowedInHeader = original.logos.filter((logo) => logo.region !== 'footer' && (logo.kind === 'img' || logo.kind === 'bg' ? canonicalIdentity(logo.key) : logo.key) === id).length;
    if (shown.length > Math.max(allowed, 1) || shownInHeader > Math.max(allowedInHeader, 1)) {
      add('logo-duplicated', `A logo is shown ${shown.length} times (${shown.map((logo) => logo.region).join(', ')}); the real page shows it ${allowed || 1} time(s).`, { expected: Math.max(allowed, 1), actual: shown.length, regions: shown.map((logo) => logo.region) });
    }
  }
  for (const logo of original.logos.filter((entry) => entry.region !== 'footer' && (entry.kind === 'img' || entry.kind === 'bg'))) {
    const id = canonicalIdentity(logo.key);
    const mappable = [...localMap.values()].some((ids) => ids.has(id));
    if (mappable && !cloneLogoIds.has(id) && !clone.images.some((image) => identitiesOfClone(image.src, localMap).includes(id))) { add('logo-missing', `The real page's logo (${logo.alt || id.split('/').pop()}) is not shown in the clone.`, { logo: id }); break; }
  }

  // Empty painted boxes beyond the ones the real page has.
  const extraBlank = clone.blanks.length - original.blanks.length;
  if (extraBlank >= 2 || (extraBlank >= 1 && clone.blanks.some((blank) => blank.w >= 240 && blank.h >= 60))) {
    add('empty-block', `${clone.blanks.length} empty painted rectangles in the clone (the real page has ${original.blanks.length}).`, { expected: original.blanks.length, actual: clone.blanks.length, samples: clone.blanks.slice(0, 6) });
  }

  // Buttons: every labelled button of the real page exists in the clone, with its link; no button is an empty rectangle.
  const cloneButtons = new Map();
  for (const button of clone.buttons) if (button.key) cloneButtons.set(button.key, [...(cloneButtons.get(button.key) || []), button]);
  const missingButtons = [];
  const lostLinks = [];
  for (const button of original.buttons) {
    if (!button.key || button.key.length < 2 || !(button.buttonLike || button.region !== 'body')) continue;
    const found = cloneButtons.get(button.key);
    if (!found) { if (!clone.fullTextKey.includes(button.key)) missingButtons.push(button.label); continue; }
    if (real(button.href) && !found.some((candidate) => real(candidate.href))) lostLinks.push(button.label);
  }
  if (missingButtons.length) add('button-missing', `${missingButtons.length} button(s) of the real page are missing: ${[...new Set(missingButtons)].slice(0, 8).join(', ')}.`, { labels: [...new Set(missingButtons)].slice(0, 30) });
  if (lostLinks.length) add('link-lost', `${lostLinks.length} button(s) lost their link: ${[...new Set(lostLinks)].slice(0, 6).join(', ')}.`, { labels: [...new Set(lostLinks)].slice(0, 30) });
  const emptyButtons = clone.buttons.filter((button) => button.empty && button.buttonLike).length - original.buttons.filter((button) => button.empty && button.buttonLike).length;
  if (emptyButtons > 0) add('button-empty', `${emptyButtons} button(s) in the clone have no label and no icon.`, { count: emptyButtons });

  // Repeated groups (cards, profiles): the same number of members, found by their own text.
  for (const group of original.groups.filter((entry) => entry.count >= 3)) {
    const wanted = group.heads.length ? group.heads : group.texts;
    if (!wanted.length) continue;
    let best = null;
    for (const candidate of clone.groups) {
      const pool = new Set(candidate.heads.length ? candidate.heads : candidate.texts);
      const hit = wanted.filter((text) => pool.has(text)).length;
      if (!best || hit > best.hit) best = { group: candidate, hit };
    }
    const ratio = best ? best.hit / wanted.length : 0;
    if (ratio < 0.2) {
      // Not found as a group: it may still be on the page as text (then it is a layout difference, not missing content).
      const present = wanted.filter((text) => clone.fullTextKey.includes(text)).length / wanted.length;
      if (present < 0.8) add('group-missing', `A group of ${group.count} repeated items (for example ${wanted.slice(0, 3).join(', ')}) is not in the clone.`, { expected: group.count, actual: 0, samples: wanted.slice(0, 5) });
    } else if (best.group.count < group.count) {
      add('group-count', `A group shows ${best.group.count} items; the real page shows ${group.count}.`, { expected: group.count, actual: best.group.count, samples: wanted.slice(0, 5) });
    } else if (group.withPicture >= 3 && best.group.withPicture < group.withPicture) {
      add('image-missing', `${group.withPicture - best.group.withPicture} item(s) of a group of ${group.count} lost their picture.`, { expected: group.withPicture, actual: best.group.withPicture });
    }
  }

  // Pictures
  const shown = new Set();
  for (const image of clone.images) if (image.ok) for (const id of identitiesOfClone(image.src, localMap)) shown.add(id);
  const brokenImages = clone.images.filter((image) => !image.ok);
  if (brokenImages.length) add('image-broken', `${brokenImages.length} picture(s) do not load.`, { count: brokenImages.length, samples: brokenImages.slice(0, 5).map((image) => image.src) });
  const wantedImages = [...new Set(original.images.filter((image) => image.w >= 80 && image.h >= 60 && !/^data:/.test(image.src)).map((image) => canonicalIdentity(image.src)))];
  const missingImages = wantedImages.filter((id) => !shown.has(id));
  if (wantedImages.length >= 2 && missingImages.length / wantedImages.length > 0.1) add('image-missing', `${missingImages.length} of ${wantedImages.length} pictures of the real page are not shown.`, { expected: wantedImages.length, actual: wantedImages.length - missingImages.length });

  // Text: every block of the real page is complete in the clone.
  const blocks = original.textBlocks.filter((block) => block.key.length >= 40);
  let okBlocks = 0; const truncated = []; const missing = [];
  for (const block of blocks) {
    if (clone.fullTextKey.includes(block.key)) { okBlocks += 1; continue; }
    if (clone.fullTextKey.includes(block.key.slice(0, 50))) truncated.push(block.key.slice(0, 80)); else missing.push(block.key.slice(0, 80));
  }
  const text = { total: blocks.length, ok: okBlocks, truncated: truncated.length, missing: missing.length, ratio: blocks.length ? okBlocks / blocks.length : 1 };
  if (truncated.length) add('text-truncated', `${truncated.length} text block(s) are cut short in the clone.`, { count: truncated.length, samples: truncated.slice(0, 5) });
  if (missing.length >= 3 || (blocks.length && missing.length / blocks.length > 0.1)) add('text-missing', `${missing.length} text block(s) of the real page are missing in the clone.`, { count: missing.length, samples: missing.slice(0, 5) });

  // Text the real page does not have: a clone must not invent content (filler such as "Our institution brings together...").
  const invented = clone.textBlocks.filter((block) => block.key.length >= 60 && !original.fullTextKey.includes(block.key.slice(0, 60)));
  text.invented = invented.length;
  if (invented.length >= 2) add('text-invented', `${invented.length} text block(s) in the clone are not on the real page.`, { count: invented.length, samples: invented.slice(0, 4).map((block) => block.key.slice(0, 80)) });

  // A stand-in left in place of a page ("This section is being prepared", "... Captured Page") is not a page.
  const PLACEHOLDER = ['thissectionisbeingprepared', 'loremipsum', 'comingsoon', 'contentcomingsoon', 'underconstruction', 'veaveremovedsection', 'imagetobeadded'];
  const stood = PLACEHOLDER.filter((marker) => clone.fullTextKey.includes(marker) && !original.fullTextKey.includes(marker));
  if (clone.headings.some((heading) => /captured\s*page\b/i.test(heading.text)) && !original.headings.some((heading) => /captured\s*page\b/i.test(heading.text))) stood.push('captured page');
  if (stood.length) add('placeholder-page', 'The clone shows a placeholder instead of the real content.', { samples: stood });

  // Order of the sections (their headings)
  const cloneHeadings = clone.headings.map((heading) => keyOf(heading.text));
  const positions = original.headings.map((heading) => cloneHeadings.indexOf(keyOf(heading.text))).filter((position) => position >= 0);
  let inversions = 0;
  for (let i = 1; i < positions.length; i += 1) if (positions[i] < positions[i - 1]) inversions += 1;
  if (inversions > 0) add('section-order', `${inversions} section heading(s) are in a different order than on the real page.`, { count: inversions });

  const blocking = issues.filter((issue) => issue.severity === 'blocking');
  const summarize = (inv) => ({ headers: inv.headers.length, logos: inv.logos.length, buttons: inv.buttons.length, groups: inv.groups.map((group) => group.count), emptyBoxes: inv.blanks.length, pictures: inv.images.length, textBlocks: inv.textBlocks.length, headings: inv.headings.length, height: inv.docHeight });
  return { ok: blocking.length === 0, blocking, advisory: issues.filter((issue) => issue.severity !== 'blocking'), issues, text, summary: { original: summarize(original), clone: summarize(clone) } };
}

/** On a phone-width render: no header and no logo shown twice at the same time. */
function compareMobile(clone, { localMap = new Map() } = {}) {
  const issues = [];
  if (clone.headers.length > 1) issues.push({ kind: 'header-duplicated', severity: 'blocking', message: `${clone.headers.length} headers are shown at phone width.`, viewport: 'mobile', actual: clone.headers.length });
  const seen = countBy(clone.logos.filter((logo) => logo.region !== 'footer').map((logo) => (logo.kind === 'img' || logo.kind === 'bg' ? identitiesOfClone(logo.key, localMap)[0] : logo.key)));
  for (const [id, count] of seen) if (count > 1) issues.push({ kind: 'logo-duplicated', severity: 'blocking', message: `A logo is shown ${count} times at phone width.`, viewport: 'mobile', actual: count, logo: id });
  return issues;
}

/**
 * Measures the real page and the clone's render of the same route, and compares them.
 * @param {{ files, routePath, originUrl, capture, signal, original?, deps }} args  deps: { inspectRenderedPreview, inspectLivePage }
 */
async function auditRoute({ files, routePath, originUrl, assets = [], signal, original = null, deps }) {
  const { inspectRenderedPreview, inspectLivePage } = deps;
  const localMap = identitiesByLocalPath(assets);
  const live = original || await inspectLivePage(originUrl, { signal, inspect: inventoryInPage });
  const desktop = await inspectRenderedPreview(files, { signal, routePath, inspect: inventoryInPage });
  const result = compare(live, desktop, { localMap });
  try {
    const phone = await inspectRenderedPreview(files, { signal, routePath, viewport: { width: 390, height: 844 }, inspect: inventoryInPage });
    const mobile = compareMobile(phone, { localMap });
    result.issues.push(...mobile.filter((issue) => !result.issues.some((existing) => existing.kind === issue.kind)));
    result.blocking = result.issues.filter((issue) => issue.severity === 'blocking');
    result.advisory = result.issues.filter((issue) => issue.severity !== 'blocking');
    result.ok = result.blocking.length === 0;
  } catch (error) { if (signal?.aborted || error?.name === 'AbortError') throw error; /* the phone render is advisory */ }
  return { ...result, route: routePath, original: live };
}

/** What to try for these problems (the page rebuilt without its own header, ...). */
const fixesFor = (issues) => ({ stripChrome: issues.some((issue) => ['header-duplicated', 'logo-duplicated'].includes(issue.kind)) });

const describe = (result) => (result.ok ? 'Structure matches the real page.' : `${result.blocking.length} structural problem(s): ${result.blocking.slice(0, 4).map((issue) => issue.message).join(' ')}`);

module.exports = { compare, compareMobile, auditRoute, fixesFor, describe, SEVERITY };
