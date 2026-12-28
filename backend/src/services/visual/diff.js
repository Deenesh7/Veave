/**
 * What changed on a page between before and after an edit, element by element (services/visual/match.js pairs the elements).
 *
 * Primary evidence is the measured page: geometry, computed styles, texts, link destinations, event handlers and image sources of each
 * matched element. Pixels (services/visual/pixels.js) are secondary: a matched section whose picture differs although nothing measured
 * inside it changed is reported as "appearance", because something the DOM does not show (a canvas, a background picture file) did.
 *
 * Findings are raw facts ("moved 84px down", "font changed from Georgia to Arial"); whether a fact was asked for, is a consequence of what
 * was asked, or is a regression is decided by services/visual/scope.js. Two rules keep one change from being reported many times:
 *  - movement is measured relative to the element's matched parent, so content carried along by a moved container is not reported again;
 *  - an inherited style (font, colour...) that changed on the parent in exactly the same way is not reported again on its children.
 * Elements that change on their own (video, canvas, frames, endless animations) are never compared: they are listed as not compared.
 */
const { matchSnapshots, buildLineMap } = require('./match');
const pixels = require('./pixels');

const KINDS = Object.freeze([
  'removed', 'inserted', 'moved', 'resized', 'text', 'image', 'image-broken', 'link', 'handler', 'typography', 'color', 'spacing',
  'alignment', 'layout', 'hidden', 'shown', 'clipped', 'overlap', 'overflow', 'appearance'
]);
const STYLE_GROUPS = {
  typography: ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'textTransform', 'textDecorationLine', 'whiteSpace'],
  color: ['color', 'backgroundColor', 'backgroundImage', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor', 'boxShadow', 'filter', 'opacity'],
  spacing: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'rowGap', 'columnGap'],
  alignment: ['textAlign', 'justifyContent', 'alignItems', 'alignContent', 'alignSelf'],
  layout: ['display', 'position', 'flexDirection', 'flexWrap', 'gridTemplateRows', 'float', 'zIndex', 'transform', 'objectFit', 'objectPosition', 'backgroundSize', 'backgroundPosition', 'borderTopLeftRadius', 'borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth', 'aspectRatio', 'boxSizing']
};
// CSS properties a child takes from its parent unless it sets its own.
const INHERITED = new Set(['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'textTransform', 'whiteSpace', 'color', 'textAlign']);

const diffSettings = (env = process.env) => require('../../config/aiConfig').visualSettings(env).diff;
const isContent = (element) => Boolean(element && !element.hidden && (element.hasText || element.replaced || element.paintsImage));
const isSectionRoot = (element) => Boolean(element?.identity && element.identity.section && element.identity.section === element.identity.eid);
const pathOfUrl = (value) => String(value || '').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
const labelOf = (element) => (element.text || element.label || (element.media?.src ? pathOfUrl(element.media.src).split('/').pop() : '') || element.tag).slice(0, 80);
const round = (value) => Math.round(value * 10) / 10;
const linesOf = (element) => {
  const lineHeight = Number.parseFloat(element.style?.lineHeight);
  const size = Number.parseFloat(element.style?.fontSize);
  const height = element.rect?.height || 0;
  const per = Number.isFinite(lineHeight) ? lineHeight : Number.isFinite(size) ? size * 1.2 : null;
  return element.hasText && per ? Math.max(1, Math.round(height / per)) : null;
};
const broken = (element) => Boolean(element?.media && (element.media.src || element.media.current) && element.media.complete && element.media.naturalWidth === 0);

/** Whether two boxes overlap by at least `share` of the smaller one. */
function overlapShare(a, b) {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (width <= 0 || height <= 0) return 0;
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? (width * height) / smaller : 0;
}

/** Pairs of visible content leaves that overlap, keyed by a key function (to compare before and after by identity). */
function overlapsOf(snapshot, keyOf, minShare) {
  const byId = new Map(snapshot.elements.map((element) => [element.id, element]));
  const ancestors = (element) => { const out = new Set(); for (let at = element.parent; at >= 0; at = byId.get(at)?.parent ?? -1) out.add(at); return out; };
  const leaves = snapshot.elements.filter((element) => isContent(element) && !element.dynamic && (element.hasText || element.replaced) && element.style?.position !== 'fixed');
  const found = new Map();
  for (let i = 0; i < leaves.length; i += 1) {
    const a = leaves[i];
    const upA = ancestors(a);
    for (let j = i + 1; j < leaves.length; j += 1) {
      const b = leaves[j];
      if (upA.has(b.id) || ancestors(b).has(a.id)) continue;
      const share = overlapShare(a.vis || a.rect, b.vis || b.rect);
      if (share >= minShare) found.set([keyOf(a), keyOf(b)].sort().join('&'), { a, b, share });
    }
  }
  return found;
}

/**
 * Compares one route at one window size. `before`/`after` are capture results (services/visual/capture.js). `lineMap` maps old source
 * lines to new ones (match.buildLineMap); `noise` is the measured jitter ({ byKey: Map(eid -> px) }) of a calibration render, if any.
 * Returns { route, viewport, findings, notCompared, match: quality, page, pixelRegions }.
 */
async function diffCapture(before, after, { lineMap, noise = null, settings = diffSettings(), pixelSettings = pixels.pixelSettings() } = {}) {
  const findings = [];
  const route = after.route;
  const viewport = after.viewport.name || `${after.viewport.width}`;
  const matched = matchSnapshots(before.snapshot, after.snapshot, { lineMap });
  const afterOf = new Map(matched.pairs.map((pair) => [pair.before, pair.after]));
  const beforeById = new Map(before.snapshot.elements.map((element) => [element.id, element]));
  const afterById = new Map(after.snapshot.elements.map((element) => [element.id, element]));
  // The element ids of every ancestor (both sides), so scope.js can tell "inside the selected element" and "inside its section".
  const ancestryOf = (element, byId) => { const out = []; for (let at = byId.get(element.parent); at; at = byId.get(at.parent)) if (at.identity?.eid) out.push(at.identity.eid); return out; };
  const parentPair = (element) => { const parent = beforeById.get(element.parent); return parent && afterOf.has(parent) ? [parent, afterOf.get(parent)] : null; };
  const tolerance = (element) => settings.geometryTolerancePx + (noise?.byKey?.get(element.identity?.eid || element.path) || 0);
  const add = (kind, a, b, detail, extra = {}) => findings.push({
    kind, route, viewport, eid: (b || a).identity?.eid || null, src: (b || a).identity?.src || null, section: (b || a).identity?.section || null,
    beforeSrc: a?.identity?.src || null, tag: (b || a).tag, label: labelOf(b || a), path: (b || a).path, isSection: isSectionRoot(b || a), content: isContent(b || a),
    rectBefore: a ? a.rect : null, rectAfter: b ? b.rect : null, detail,
    // Element ids are paths inside a component, so the same id can name different elements before and after (a deleted section's id is
    // taken by the one that moved up): each side keeps its own ids, and scope.js compares before with before and after with after.
    eidBefore: a?.identity?.eid || null, eidAfter: b?.identity?.eid || null, sectionBefore: a?.identity?.section || null, sectionAfter: b?.identity?.section || null,
    ancestryBefore: a ? ancestryOf(a, beforeById) : [], ancestryAfter: b ? ancestryOf(b, afterById) : [],
    ancestry: [...new Set([...(b ? ancestryOf(b, afterById) : []), ...(a ? ancestryOf(a, beforeById) : [])])], ...extra
  });
  const notCompared = [...new Map([...(before.notCompared || []), ...(after.notCompared || [])].map((region) => [region.eid || region.path, region])).values()];
  const skipped = new Set(notCompared.map((region) => region.eid || region.path));
  const dynamic = (element) => element.dynamic || skipped.has(element.identity?.eid || element.path);

  for (const { before: a, after: b, method } of matched.pairs) {
    if (dynamic(a) || dynamic(b)) continue;
    // Geometry, relative to the matched parent (what the parent's own move carried along is not this element's change).
    const tol = tolerance(a);
    const up = parentPair(a);
    const carried = up ? { dx: up[1].rect.left - up[0].rect.left, dy: up[1].rect.top - up[0].rect.top } : { dx: 0, dy: 0 };
    const delta = { dx: b.rect.left - a.rect.left, dy: b.rect.top - a.rect.top, dw: b.rect.width - a.rect.width, dh: b.rect.height - a.rect.height };
    const own = { dx: delta.dx - carried.dx, dy: delta.dy - carried.dy };
    if (Math.abs(own.dx) > tol || Math.abs(own.dy) > tol) {
      add('moved', a, b, `moved ${Math.abs(round(own.dy)) > Math.abs(round(own.dx)) ? `${Math.abs(round(own.dy))}px ${own.dy > 0 ? 'down' : 'up'}` : `${Math.abs(round(own.dx))}px ${own.dx > 0 ? 'right' : 'left'}`}${up ? ' within its container' : ''}`, { delta, own, method });
    }
    if (Math.abs(delta.dw) > tol || Math.abs(delta.dh) > tol) {
      const lines = { before: linesOf(a), after: linesOf(b) };
      add('resized', a, b, `size ${round(a.rect.width)}x${round(a.rect.height)} -> ${round(b.rect.width)}x${round(b.rect.height)}${lines.before && lines.after && lines.before !== lines.after ? ` (text now on ${lines.after} line(s), was ${lines.before})` : ''}`, { delta, lines, method });
    }
    if (a.textHash !== b.textHash) add('text', a, b, `text "${a.text}" -> "${b.text}"`, { textBefore: a.text, textAfter: b.text, method });
    const srcA = pathOfUrl(a.media?.current || a.media?.src);
    const srcB = pathOfUrl(b.media?.current || b.media?.src);
    if (a.media && b.media && (srcA !== srcB || (!broken(a) && !broken(b) && (a.media.naturalWidth !== b.media.naturalWidth || a.media.naturalHeight !== b.media.naturalHeight)))) {
      add('image', a, b, srcA !== srcB ? `picture ${srcA || '(none)'} -> ${srcB || '(none)'}` : `picture ${srcB} now has other content (${a.media.naturalWidth}x${a.media.naturalHeight} -> ${b.media.naturalWidth}x${b.media.naturalHeight})`, { srcBefore: srcA, srcAfter: srcB, method });
    }
    if (broken(b) && !broken(a)) add('image-broken', a, b, `picture ${srcB} no longer loads`, { srcAfter: srcB, method });
    if (a.href !== b.href || a.target !== b.target) add('link', a, b, `link ${a.href || '(none)'} -> ${b.href || '(none)'}${a.target !== b.target ? ` (target ${a.target || 'same tab'} -> ${b.target || 'same tab'})` : ''}`, { hrefBefore: a.href, hrefAfter: b.href, method });
    const handlerNames = new Set([...Object.keys(a.handlers || {}), ...Object.keys(b.handlers || {})]);
    const handlerChanges = [...handlerNames].filter((name) => (a.handlers || {})[name] !== (b.handlers || {})[name]).map((name) => `${name} ${!(a.handlers || {})[name] ? 'added' : !(b.handlers || {})[name] ? 'removed' : 'changed'}`);
    if (handlerChanges.length) add('handler', a, b, `behaviour: ${handlerChanges.join(', ')}`, { handlers: handlerChanges, method });
    for (const [group, keys] of Object.entries(STYLE_GROUPS)) {
      const changed = keys.filter((key) => a.style[key] !== b.style[key]).filter((key) => {
        if (!INHERITED.has(key) || !up) return true;
        return !(up[0].style[key] === a.style[key] && up[1].style[key] === b.style[key]);
      });
      if (changed.length) add(group, a, b, `${group}: ${changed.slice(0, 4).map((key) => `${key} ${String(a.style[key]).slice(0, 40)} -> ${String(b.style[key]).slice(0, 40)}`).join('; ')}`, { properties: changed, method });
    }
    if (!a.hidden && b.hidden) add('hidden', a, b, 'no longer visible', { method });
    if (a.hidden && !b.hidden) add('shown', a, b, 'now visible', { method });
    if (!a.clipped && b.clipped) add('clipped', a, b, `now cut off by its container (${round(b.vis?.width || 0)}x${round(b.vis?.height || 0)} of ${round(b.rect.width)}x${round(b.rect.height)} visible)`, { method });
  }
  // Removed and inserted content (and whole sections); empty wrappers are not reported on their own.
  for (const element of matched.removed) if ((isContent(element) || isSectionRoot(element)) && !dynamic(element)) add('removed', element, null, `${isSectionRoot(element) ? 'section' : element.tag} "${labelOf(element)}" is gone`);
  for (const element of matched.inserted) if ((isContent(element) || isSectionRoot(element)) && !dynamic(element)) add('inserted', null, element, `${isSectionRoot(element) ? 'section' : element.tag} "${labelOf(element)}" is new`, { textAfter: element.text || '' });
  // New overlaps between content, by identity on both sides.
  const keyBefore = (element) => (afterOf.get(element) || element).identity?.eid || `path:${element.path}`;
  const keyAfter = (element) => element.identity?.eid || `path:${element.path}`;
  const overlapBefore = overlapsOf(before.snapshot, keyBefore, settings.overlapMinShare);
  for (const [key, { a, b, share }] of overlapsOf(after.snapshot, keyAfter, settings.overlapMinShare)) {
    if (overlapBefore.has(key)) continue;
    add('overlap', null, a, `"${labelOf(a)}" now overlaps "${labelOf(b)}" (${Math.round(share * 100)}% of the smaller box)`, { other: { eid: b.identity?.eid || null, label: labelOf(b), src: b.identity?.src || null } });
  }
  // The page itself: new sideways scrolling.
  const tol = settings.geometryTolerancePx;
  const page = { docHeight: { before: before.snapshot.docHeight, after: after.snapshot.docHeight }, docWidth: { before: before.snapshot.docWidth, after: after.snapshot.docWidth }, width: after.snapshot.viewport.width };
  if (after.snapshot.docWidth > after.snapshot.viewport.width + tol && !(before.snapshot.docWidth > before.snapshot.viewport.width + tol)) {
    findings.push({ kind: 'overflow', route, viewport, eid: null, src: null, section: null, tag: 'page', label: 'page', path: 'page', isSection: false, content: true, rectBefore: null, rectAfter: null, detail: `the page now scrolls sideways (${after.snapshot.docWidth}px wide in a ${after.snapshot.viewport.width}px window)` });
  }
  // Pixels, as secondary evidence per matched section: a section that looks different with nothing measured inside it changed.
  const pixelRegions = [];
  const shotsBefore = new Map((before.screenshots?.sections || []).map((shot) => [shot.sectionId, shot]));
  const shotsAfter = new Map((after.screenshots?.sections || []).map((shot) => [shot.sectionId, shot]));
  for (const { before: a, after: b } of matched.pairs) {
    if (!isSectionRoot(a) || !isSectionRoot(b)) continue;
    const shotA = shotsBefore.get(a.identity.eid);
    const shotB = shotsAfter.get(b.identity.eid);
    if (!shotA || !shotB) { pixelRegions.push({ section: b.identity.eid, compared: false, reason: 'no picture of this section on both sides' }); continue; }
    try {
      const result = await pixels.changedPixels(shotA.buffer, shotB.buffer, { channelThreshold: pixelSettings.channelThreshold });
      const sameSize = shotA.clip.width === shotB.clip.width && shotA.clip.height === shotB.clip.height;
      pixelRegions.push({ section: b.identity.eid, compared: true, sameSize, changedFraction: result.changedFraction });
      const measuredInside = findings.some((finding) => finding.section === b.identity.eid || finding.eid === b.identity.eid);
      if (sameSize && result.changedFraction > settings.regionChangedPixels && !measuredInside) {
        add('appearance', a, b, `the section looks different (${(result.changedFraction * 100).toFixed(1)}% of its pixels changed) although nothing measured inside it changed`, { changedFraction: result.changedFraction });
      }
    } catch (error) {
      pixelRegions.push({ section: b.identity.eid, compared: false, reason: String(error.message).slice(0, 160) });
    }
  }
  // Which element (by id) became which, for the elements that carry an identity: scope.js follows the selected element across the edit.
  const pairs = matched.pairs.filter((pair) => pair.before.identity?.eid && pair.after.identity?.eid).map((pair) => [pair.before.identity.eid, pair.after.identity.eid]);
  return { route, viewport, viewportSize: { width: after.viewport.width, height: after.viewport.height }, findings, notCompared, match: matched.quality, page, pixelRegions, pairs };
}

/**
 * Compares the before and after captures of every route and window size of one comparison. `captures` is { before: [...], after: [...] }
 * from capture.captureAll with the same routes and viewports. A pair whose capture failed or was incomplete is reported as such (never
 * compared as if complete).
 */
async function diffAll({ before, after, beforeFiles, afterFiles, noise = null, settings = diffSettings() }) {
  const lineMap = buildLineMap(beforeFiles, afterFiles);
  const results = [];
  for (const shot of after) {
    const base = before.find((item) => item.route === shot.route && item.viewport.width === shot.viewport.width);
    const slot = { route: shot.route, viewport: shot.viewport.name || `${shot.viewport.width}`, viewportSize: { width: shot.viewport.width, height: shot.viewport.height } };
    if (!base) { results.push({ ...slot, compared: false, reason: 'the page before the edit was not captured' }); continue; }
    if (shot.status !== 'captured' || base.status !== 'captured') {
      const beforeEmpty = base.status === 'did-not-render';
      if (beforeEmpty && shot.status === 'captured') {
        // The page did not render before the edit: everything shown now is new, and nothing could have regressed.
        results.push({ ...slot, compared: true, beforeDidNotRender: true, findings: [], notCompared: shot.notCompared, match: { identified: 0, structural: 0, total: 0, share: 1 }, page: null, pixelRegions: [] });
        continue;
      }
      results.push({ ...slot, compared: false, reason: [base.status !== 'captured' ? `before: ${base.status} (${(base.reasons || []).join('; ').slice(0, 200)})` : '', shot.status !== 'captured' ? `after: ${shot.status} (${(shot.reasons || []).join('; ').slice(0, 200)})` : ''].filter(Boolean).join(' / '), beforeStatus: base.status, afterStatus: shot.status });
      continue;
    }
    results.push({ ...(await diffCapture(base, shot, { lineMap, noise: noise?.[`${shot.route}@${shot.viewport.width}`] || null, settings })), compared: true });
  }
  return results;
}

module.exports = { KINDS, STYLE_GROUPS, diffCapture, diffAll, overlapShare, isContent, isSectionRoot };
