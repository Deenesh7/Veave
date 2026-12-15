const capturedVisibility = require('./capturedVisibility');

/**
 * Layout guard for pages rebuilt from a captured copy of a source website (`.veave-fallback` + src/styles/captured-site.css).
 *
 * The captured page runs without the source site's JavaScript. That script sized slideshow pictures and fitted their frames, so
 * without it a frame can stay hundreds of pixels tall around a picture that is shown as a thumbnail: a large empty block between
 * the picture and the text. This guard RENDERS every route and
 *   1. finds pictures shown far smaller than the size the source site gave them and makes them fill their frame;
 *   2. finds big frames that are mostly empty and shrinks them to their content (the space nobody needs is removed);
 * then writes both as CSS in one marked block (recomputed on every run) and keeps it only when a second render proves the empty
 * space went down while no text and no picture was lost.
 */

const SITE_CSS_PATH = capturedVisibility.SITE_CSS_PATH;
const START = '/* veave-space-guard:start';
const END = 'veave-space-guard:end */';
const DESKTOP_ONLY = '@media (min-width: 1024px)';

function routesOf(files) {
  const app = files.find((file) => file.path === 'src/App.jsx');
  const text = String(app?.content || '');
  const found = new Set(['/']);
  for (const match of text.matchAll(/<Route\s+path=["']([^"'*:]+)["']/g)) found.add(match[1]);
  const known = text.match(/VEAVE_KNOWN_ROUTES\s*=\s*(\[[^\]]*\])/);
  try { for (const route of known ? JSON.parse(known[1]) : []) found.add(route); } catch { /* the marker is optional */ }
  const cap = Math.max(1, Number.parseInt(process.env.CAPTURED_SPACE_MAX_ROUTES, 10) || 40);
  return [...found].slice(0, cap);
}

/** Runs inside the rendered page. Everything it returns is plain data. */
function inspectSpace() {
  const root = document.querySelector('.veave-fallback');
  if (!root) return null;
  const MIN_FRAME_H = 280;
  const MIN_FRAME_W = 300;
  const MIN_TRAILING = 200;
  const SKIP = /(modal|menu|dropdown|popup|overlay|lightbox|tooltip|search|cart|drawer|cookie|mobile|hamburger|folder|subnav|skip|sr-only|screen-reader|hidden-)/i;
  const px = (value) => { const m = String(value || '').match(/^\s*(-?[\d.]+)px/); return m ? parseFloat(m[1]) : null; };
  const shown = (el) => {
    for (let node = el; node && node !== root.parentElement; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) < 0.05) return false;
      if (node.getAttribute && (node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('hidden'))) return false;
    }
    return true;
  };
  const cleanClasses = (el) => [...el.classList].filter((n) => /^[\w-]+$/.test(n) && !/\d{4,}/.test(n) && !/(?:^|-)(?:loaded|active|current|selected|open|visible|shown|hover|focus|is-\w+)(?:-|$)/.test(n));
  const child = (el) => `${el.tagName.toLowerCase()}${cleanClasses(el).slice(0, 3).map((n) => `.${CSS.escape(n)}`).join('')}:nth-child(${[...el.parentElement.children].indexOf(el) + 1})`;
  // All pages share one stylesheet, so a rule must name something that exists on ONE page only: the nearest ancestor with an id that
  // is unique in the document (blocks and sections of the source site have them), then the exact child path from it.
  // The page frame (siteWrapper, page, page-regions...) has the same id on every page, so a rule anchored on it would resize every other page too.
  const STRUCTURAL_ID = /^(siteWrapper|page|page-regions|canvas|header|headerWrapper|footer-sections|footer|content|main|root)$/i;
  const anchorOf = (el) => {
    let anchor = el;
    while (anchor && anchor !== root && !(anchor.id && /^[\w:.-]+$/.test(anchor.id) && !STRUCTURAL_ID.test(anchor.id) && document.querySelectorAll(`[id="${anchor.id}"]`).length === 1)) anchor = anchor.parentElement;
    return !anchor || anchor === root ? null : anchor;
  };
  const uniqueSelector = (el) => {
    const anchor = anchorOf(el);
    if (!anchor) return null;
    const chain = [];
    for (let node = el; node && node !== anchor; node = node.parentElement) chain.unshift(child(node));
    return `.veave-fallback [id="${anchor.id}"]${chain.length ? ` > ${chain.join(' > ')}` : ''}`;
  };

  const content = [];
  const add = (rect) => { if (rect.width >= 2 && rect.height >= 2) content.push({ top: rect.top + scrollY, bottom: rect.bottom + scrollY, left: rect.left + scrollX, right: rect.right + scrollX }); };
  let textLength = 0;
  let imageCount = 0;
  for (const el of root.querySelectorAll('*')) {
    if (!shown(el)) continue;
    const tag = el.tagName;
    if (['IMG', 'VIDEO', 'IFRAME', 'CANVAS', 'OBJECT', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) { add(el.getBoundingClientRect()); if (tag === 'IMG') imageCount += 1; }
    else if (tag === 'svg') add(el.getBoundingClientRect());
    if (getComputedStyle(el).backgroundImage !== 'none') add(el.getBoundingClientRect());
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim()) continue;
      textLength += node.textContent.trim().length;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) add(rect);
    }
  }

  // 1) Pictures shown far smaller than the size the source site's script set on them.
  const undersized = [];
  for (const img of root.querySelectorAll('img')) {
    if (!(img.naturalWidth > 0) || !shown(img)) continue;
    const declaredW = px(img.style.width);
    const declaredH = px(img.style.height);
    const rect = img.getBoundingClientRect();
    if (!declaredW || !declaredH || declaredW < 200 || declaredH < 120) continue;
    if (rect.width >= declaredW * 0.5 && rect.height >= declaredH * 0.5) continue;
    const frame = img.parentElement;
    if (!frame || frame === root) continue;
    const classesOf = (node, max) => cleanClasses(node).slice(0, max).map((c) => `.${CSS.escape(c)}`).join('');
    const frameSelector = `.veave-fallback ${frame.tagName.toLowerCase()}${classesOf(frame, 4)}`;
    const imageSelector = `${frameSelector} > ${img.tagName.toLowerCase()}${classesOf(img, 2)}`;
    // Slides that show the whole picture ("fit") keep it whole; slides that fill their frame crop it.
    const fit = /(?:^|[-_\s])fit(?:$|[-_\s])/.test(frame.className) ? 'contain' : 'cover';
    if (!cleanClasses(frame).length) { const own = uniqueSelector(img); if (own) undersized.push({ selector: own, fit, frame: null, anchor: anchorOf(img)?.id || null }); continue; }
    undersized.push({ selector: imageSelector, fit, frame: getComputedStyle(frame).position === 'static' ? frameSelector : null });
  }

  // 2) Big frames that are mostly empty: how much of a frame's height has content in it.
  const dead = [];
  for (const el of root.querySelectorAll('*')) {
    if (el === root || ['IMG', 'svg', 'VIDEO', 'IFRAME', 'CANVAS', 'PATH'].includes(el.tagName)) continue;
    const r = el.getBoundingClientRect();
    if (r.height < MIN_FRAME_H || r.width < MIN_FRAME_W || !shown(el)) continue;
    if (SKIP.test(`${el.id} ${el.className && el.className.toString()}`)) continue;
    const top = r.top + scrollY; const bottom = r.bottom + scrollY;
    const inside = content.filter((c) => c.bottom > top && c.top < bottom && c.right > r.left + scrollX && c.left < r.right + scrollX);
    const lastContent = inside.length ? Math.max(...inside.map((c) => Math.min(c.bottom, bottom))) : top;
    const trailing = bottom - lastContent;
    // Calibrated on the real pages: a block that ends in 200px or more of nothing (and for a fifth of its height) is not design spacing.
    if (trailing < MIN_TRAILING || trailing / r.height < 0.2) continue;
    if (getComputedStyle(el).position === 'fixed' || getComputedStyle(el).position === 'sticky') continue;
    const selector = uniqueSelector(el);
    if (!selector) continue;
    dead.push({ selector, anchor: anchorOf(el)?.id || null, height: Math.round(r.height), trailing: Math.round(trailing), newHeight: Math.max(48, Math.round(lastContent - top + 16)) });
  }
  const trailingTotal = dead.reduce((sum, item) => sum + item.trailing, 0);
  return { undersized, dead: dead.slice(0, 200), deadPx: trailingTotal, textLength, imageCount, ids: [...root.querySelectorAll('[id]')].map((node) => node.id).slice(0, 5000) };
}

function guardBlock({ undersized = [], dead = [] }) {
  const lines = [];
  const fills = new Map();
  const positioned = new Set();
  for (const item of undersized) {
    if (!item.selector || !/^[\w\s.\\>[\]="'#:()-]+$/.test(item.selector)) continue;
    fills.set(item.selector, item.fit);
    if (item.frame && /^[\w\s.\\>[\]="'#:()-]+$/.test(item.frame)) positioned.add(item.frame);
  }
  if (fills.size) {
    lines.push('/* filled: pictures the source site sized with JavaScript; without it they were shown as thumbnails inside a large empty frame */');
    for (const frame of positioned) lines.push(`${frame} { position: relative !important; }`);
    for (const [selector, fit] of fills) lines.push(`.veave-fallback ${selector.replace(/^\.veave-fallback\s+/, '')} { position: absolute !important; inset: 0 !important; left: 0 !important; top: 0 !important; width: 100% !important; height: 100% !important; min-height: 0 !important; max-width: none !important; object-fit: ${fit} !important; }`);
  }
  const shrinks = [];
  for (const item of dead) if (item.selector && /^[\w\s.\\>[\]="'#:()-]+$/.test(item.selector)) shrinks.push(`  ${item.selector} { box-sizing: border-box !important; height: ${item.newHeight}px !important; min-height: 0 !important; padding-bottom: 0 !important; margin-bottom: 0 !important; }`);
  if (shrinks.length) {
    lines.push('/* trimmed: empty space at the end of a block, removed down to its content (desktop; phones keep their own layout) */', `${DESKTOP_ONLY} {`, ...shrinks, '}');
  }
  return lines.length ? `${START} (generated; recomputed on every build) */\n${lines.join('\n')}\n/* ${END}\n` : '';
}

const withBlock = (css, block) => {
  const a = css.indexOf(START);
  // Rules that were added after the generated block (a page added later brings its own) stay; only the block itself is replaced.
  const e = a >= 0 ? css.indexOf(END, a) : -1;
  const base = (a >= 0 ? css.slice(0, a) : css).replace(/\s+$/, '');
  const tail = e >= 0 ? css.slice(e + END.length).replace(/^\s+/, '').replace(/\s+$/, '') : '';
  return [base, block ? block.replace(/\s+$/, '') : '', tail].filter(Boolean).join('\n\n') + '\n';
};

/** Ids that exist on two or more pages: all pages share one stylesheet, so a rule anchored on such an id would change every page that has it. */
function sharedIds(results) {
  const seen = new Map();
  for (const r of results) for (const id of new Set(r?.ids || [])) seen.set(id, (seen.get(id) || 0) + 1);
  return new Set([...seen].filter(([, count]) => count > 1).map(([id]) => id));
}

const totals = (results) => {
  const shared = sharedIds(results);
  const own = (item) => !item.anchor || !shared.has(item.anchor);
  return results.reduce((t, r) => {
    const dead = (r?.dead || []).filter(own);
    const droppedPx = (r?.dead || []).filter((item) => !own(item)).reduce((sum, item) => sum + (item.trailing || 0), 0);
    return {
      undersized: [...t.undersized, ...(r?.undersized || []).filter(own)], dead: [...t.dead, ...dead],
      deadPx: t.deadPx + (r?.deadPx || 0) - droppedPx,
      textLength: t.textLength + (r?.textLength || 0), imageCount: t.imageCount + (r?.imageCount || 0)
    };
  }, { undersized: [], dead: [], deadPx: 0, textLength: 0, imageCount: 0 });
};

/**
 * @param files   project files
 * @param render  async (files, route) => result of inspectSpace (injectable for tests); defaults to the real preview renderer
 * @returns {{files, applied, before, after, routes, report}}  `report.remaining` is what is still empty after the repair.
 */
async function ensureNoDeadSpace(files, { signal, render = null, routes = null } = {}) {
  if (!capturedVisibility.hasCapturedPages(files)) return { files, applied: false, skipped: 'no captured pages' };
  const run = render || ((list, routePath) => require('../ai/targetRenderVerifier').inspectRenderedPreview(list, { signal, routePath, inspect: inspectSpace }));
  const list = routes || routesOf(files);
  const measure = async (candidate) => {
    const results = [];
    for (const route of list) {
      signal?.throwIfAborted();
      try { results.push(await run(candidate, route)); } catch (error) { if (signal?.aborted || error?.name === 'AbortError') throw error; results.push(null); }
    }
    return totals(results);
  };
  const cssOf = (candidate) => candidate.find((f) => f.path === SITE_CSS_PATH);
  const cleaned = files.map((f) => (f.path === SITE_CSS_PATH ? { ...f, content: withBlock(f.content, '') } : f));
  const before = await measure(cleaned);
  const summary = (state) => ({ undersizedPictures: state.undersized.length, emptyBlocks: state.dead.length, emptyPx: state.deadPx });
  if (!before.undersized.length && !before.dead.length) {
    return { files: cssOf(files).content === cssOf(cleaned).content ? files : cleaned, applied: false, before, after: before, routes: list, report: { routes: list.length, found: summary(before), remaining: summary(before) } };
  }
  const lost = (after) => (before.textLength > 0 && after.textLength < before.textLength * 0.98) || after.imageCount < before.imageCount;
  const withRules = (rules) => cleaned.map((f) => (f.path === SITE_CSS_PATH ? { ...f, content: withBlock(f.content, guardBlock(rules)) } : f));
  let current = cleaned;
  let state = before;
  let rules = { undersized: [], dead: [] };
  let applied = false;
  // Phase 1: pictures first. Empty space can only be judged on a page whose pictures are the right size, otherwise a frame that is
  // empty only because its picture is tiny would be shrunk around the thumbnail.
  if (before.undersized.length) {
    const next = { undersized: before.undersized, dead: [] };
    const candidate = withRules(next);
    const after = await measure(candidate);
    if (!lost(after) && after.undersized.length < before.undersized.length) { current = candidate; state = after; rules = next; applied = true; }
  }
  // Phase 2: what is still empty after that is trimmed to its content. A block that shrinks can expose empty space in its parent, so
  // the trim is repeated (up to three times); every round is kept only when it removed space and lost nothing.
  const trims = new Map();
  for (let round = 0; round < 3 && state.dead.length; round += 1) {
    const next = new Map(trims);
    for (const item of state.dead) next.set(item.selector, item);
    const rulesNext = { undersized: rules.undersized, dead: [...next.values()] };
    const candidate = withRules(rulesNext);
    const after = await measure(candidate);
    if (lost(after) || after.deadPx >= state.deadPx) break;
    for (const [selector, item] of next) trims.set(selector, item);
    current = candidate; state = after; rules = rulesNext; applied = true;
  }
  const report = { routes: list.length, found: summary(before), remaining: summary(state) };
  if (!applied) return { files, applied: false, before, after: before, routes: list, skipped: 'rules did not improve the render', report };
  return { files: current, applied: true, before, after: state, routes: list, report };
}

module.exports = { ensureNoDeadSpace, inspectSpace, guardBlock, routesOf, sharedIds, totals, withBlock, SITE_CSS_PATH };
