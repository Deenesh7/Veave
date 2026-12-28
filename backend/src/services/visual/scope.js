/**
 * Scope-aware classification of the visual differences of an edit (services/visual/diff.js findings), using the Phase 3 edit request.
 *
 * Every finding becomes one of:
 *   expected   the change that was asked for: inside the permitted region of the request, and of a kind the request allows;
 *   harmless   a legitimate consequence of the expected change (the content after a heading that now wraps moves down by exactly the
 *              heading's growth; its container grows by as much), or a change of an element the edit itself rewrote that the plan allows;
 *   potential  an unexpected change that is not obviously damaging (a font, colour, spacing or size change outside the request);
 *   severe     an unexpected change of a damaging kind (VISUAL_SEVERE_KINDS: content removed, an unrelated picture replaced, a link or
 *              handler changed, a whole section moved further than the request explains), and always a new defect (clipping, overlap,
 *              sideways scrolling, a picture that no longer loads), even inside the requested region.
 *
 * The permitted region comes only from the request (never widened here):
 *   element   the selected element and what it contains;
 *   section   the selected element's section;
 *   page      the edited page(s); other pages are outside. Styles may change anywhere on them (a stylesheet cascades), but words,
 *             pictures, links, handlers and removals only where the edit rewrote that element's source;
 *   project   every page (a site-wide change), with the same rule for content.
 * Without a resolved target (no selection, or its source could not be found), the region is what the edit itself rewrote: elements whose
 * source lines changed, and texts, pictures and links whose new value was written by the edit. When the request could not be read
 * (Phase 3 fallback), the region is the section and behaviour or picture changes are allowed only when their new value is in the request,
 * exactly as Phase 3's source check allows them.
 */
const structuralContext = require('../ai/structuralContext');
const { parseSrc } = require('./match');

const CLASSES = Object.freeze(['expected', 'harmless', 'potential', 'severe']);
const DEFECTS = new Set(['clipped', 'overlap', 'overflow', 'image-broken']);
// What each kind of finding is, in Phase 3's vocabulary of changes (structuralContext.ASPECT_KINDS / allowedChanges).
const CHANGE_KINDS = {
  text: ['text'], image: ['image'], link: ['behavior'], handler: ['behavior'], typography: ['style:typography'], spacing: ['style:spacing'],
  alignment: ['style:layout'], layout: ['style:layout'], resized: ['style:size'], moved: ['style:layout'], removed: ['structure'], inserted: ['structure'],
  hidden: ['structure', 'style:effect'], shown: ['structure', 'style:effect'], appearance: ['style:background', 'image']
};
const changeKindsOf = (finding) => {
  if (finding.kind === 'color') return (finding.properties || []).some((name) => /^background/.test(name)) ? ['style:background', 'style:color'] : ['style:color'];
  return CHANGE_KINDS[finding.kind] || ['other'];
};
const kindAllowed = (kinds, kind) => !kinds || kinds.has(kind) || (kind.startsWith('style:') && kinds.has('style:*'));

/** The changed after-lines of every changed text file and the text the edit wrote, for "what the edit itself rewrote". */
function editedSource(beforeFiles = [], afterFiles = []) {
  const { number } = require('../../config/aiConfig');
  const beforeByPath = new Map(beforeFiles.filter((file) => file && file.encoding !== 'base64').map((file) => [file.path, String(file.content ?? '')]));
  const lines = new Map();
  let written = '';
  for (const file of afterFiles) {
    if (!file || file.encoding === 'base64') continue;
    const after = String(file.content ?? '');
    const before = beforeByPath.get(file.path);
    if (before === after) continue;
    const a = (before ?? '').split('\n');
    const b = after.split('\n');
    const set = new Set();
    for (const [, , fb, tb] of before === undefined ? [[0, 0, 0, b.length]] : structuralContext.lineHunks(a, b, number('EDIT_SCOPE_DIFF_MAX_CHANGES'))) {
      for (let line = fb; line < tb; line += 1) { set.add(line + 1); written += `${b[line]}\n`; }
    }
    lines.set(file.path, set);
  }
  return { lines, written };
}

/**
 * The selected element on both sides of one comparison slot: its element ids (every instance, for an element repeated from data), its
 * section ids, and its source location. `request.target` is the resolved Phase 3 target ({ file, line, column (0-based) }).
 */
function locateTarget(before, after, request, lineMap, pairs = []) {
  const out = { before: new Set(), after: new Set(), sectionsBefore: new Set(), sectionsAfter: new Set(), found: false };
  const target = request?.target;
  const wanted = target && target.file && target.line ? `${target.file}:${target.line}:${Number(target.column) + 1}` : null;
  const mappedLine = wanted ? lineMap(target.file, target.line) : null;
  const wantedAfter = mappedLine ? `${target.file}:${mappedLine}:${Number(target.column) + 1}` : null;
  for (const element of before?.snapshot?.elements || []) {
    const identity = element.identity;
    if (!identity) continue;
    if ((wanted && identity.src === wanted) || (request.elementId && identity.eid === request.elementId)) {
      out.before.add(identity.eid);
      if (identity.section) out.sectionsBefore.add(identity.section);
    }
  }
  if (request?.sectionId) out.sectionsBefore.add(request.sectionId);
  // After the edit: the same element by its mapped source location, or the element it was matched with (its own line may have changed).
  const matchedAfter = new Map(pairs);
  for (const element of after?.snapshot?.elements || []) {
    const identity = element.identity;
    if (!identity) continue;
    if (wantedAfter && identity.src === wantedAfter) { out.after.add(identity.eid); if (identity.section) out.sectionsAfter.add(identity.section); }
  }
  for (const eid of out.before) if (matchedAfter.has(eid)) out.after.add(matchedAfter.get(eid));
  for (const eid of out.sectionsBefore) if (matchedAfter.has(eid)) out.sectionsAfter.add(matchedAfter.get(eid));
  if (out.after.size) {
    for (const element of after?.snapshot?.elements || []) if (element.identity && out.after.has(element.identity.eid) && element.identity.section) out.sectionsAfter.add(element.identity.section);
  }
  out.found = out.before.size > 0 || out.after.size > 0;
  return out;
}

/**
 * Classifies the findings of every compared slot. `diffs` from diff.diffAll; `captures` { before, after } from capture.captureAll;
 * `request` { scope, target, elementId, sectionId, allowed: { behavior, image, kinds (Set or null) }, fallback, prompt, routes (the
 * edited routes, for page scope) }. Returns { slots, findings, counts, region }.
 */
function classify({ diffs, captures, request = {}, beforeFiles, afterFiles, lineMap, settings = require('../../config/aiConfig').visualSettings().diff }) {
  const scope = request.scope || 'page';
  const severe = new Set(settings.severeKinds);
  const allowed = request.allowed || { behavior: false, image: false, kinds: null };
  const kinds = allowed.kinds ? new Set(allowed.kinds) : null;
  const edited = editedSource(beforeFiles, afterFiles);
  const prompt = String(request.prompt || '');
  const editedRoutes = new Set(request.routes || []);
  const tol = settings.geometryTolerancePx;
  const slots = [];
  const all = [];
  // What the edit itself rewrote: the element's source line changed, or its new words (also of a new element), picture or link were
  // written by the edit (an item added to a data file and rendered by an unchanged component).
  const rewrote = (finding) => {
    const src = parseSrc(finding.src);
    if (finding.kind === 'removed') return Boolean(src && lineMap(src.file, src.line) === null); // its source line was taken out
    if (src && edited.lines.get(src.file)?.has(src.line)) return true;
    const value = ['text', 'inserted'].includes(finding.kind) ? finding.textAfter : finding.kind === 'image' ? finding.srcAfter : finding.kind === 'link' ? finding.hrefAfter : null;
    return Boolean(value && String(value).trim().length >= 2 && edited.written.includes(String(value).trim()));
  };
  // Page scope: a change the edit wrote into a shared part (a menu, a footer) shows on every page that renders it. On another page it is
  // the same requested change only when the same change, from the same source, also shows on a requested page.
  const sameChange = (finding) => `${finding.kind}|${finding.src || ''}|${finding.textAfter || finding.srcAfter || finding.hrefAfter || finding.label || ''}`;
  const onRequestedPages = new Set(diffs.filter((slot) => slot.compared && editedRoutes.has(slot.route)).flatMap((slot) => slot.findings).filter((finding) => rewrote(finding)).map(sameChange));
  for (const slot of diffs) {
    if (!slot.compared) { slots.push({ ...slot, findings: [] }); continue; }
    const before = captures.before.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    const after = captures.after.find((item) => item.route === slot.route && item.viewport.width === slot.viewportSize.width);
    const target = request.target || request.elementId || request.sectionId ? locateTarget(before, after, request, lineMap, slot.pairs) : { before: new Set(), after: new Set(), sectionsBefore: new Set(), sectionsAfter: new Set(), found: false };
    // Each side's ids against that side's target (ids are paths, so the same id can name different elements before and after).
    const hits = (set, ...ids) => ids.flat().some((eid) => eid && set.has(eid));
    const inElement = (finding) => hits(target.before, finding.eidBefore, finding.ancestryBefore || []) || hits(target.after, finding.eidAfter, finding.ancestryAfter || []);
    const inSection = (finding) => inElement(finding)
      || hits(target.sectionsBefore, finding.sectionBefore, finding.eidBefore, finding.ancestryBefore || [])
      || hits(target.sectionsAfter, finding.sectionAfter, finding.eidAfter, finding.ancestryAfter || []);
    const pinned = target.found || target.sectionsBefore.size > 0;
    const CONTENT = new Set(['text', 'image', 'link', 'handler', 'removed', 'inserted', 'hidden', 'shown']);
    const inRegion = (finding) => {
      // Page and project scope: a style may cascade anywhere on the page (or site), but words, pictures, links and removals change only
      // where the edit rewrote them.
      if (scope === 'project') return !CONTENT.has(finding.kind) || rewrote(finding);
      if (scope === 'page') {
        if (!editedRoutes.size || editedRoutes.has(slot.route)) return !CONTENT.has(finding.kind) || rewrote(finding);
        return CONTENT.has(finding.kind) && rewrote(finding) && onRequestedPages.has(sameChange(finding));
      }
      if (!pinned) return rewrote(finding); // no pinned target: only what the edit rewrote
      return scope === 'element' ? inElement(finding) : inSection(finding);
    };
    // Behaviour and pictures: only what the request allows (in fallback, only to a value written in the request, as in Phase 3).
    const kindFits = (finding) => {
      if (finding.kind === 'link' || finding.kind === 'handler') {
        if (allowed.behavior) return true;
        return Boolean(request.fallback && finding.kind === 'link' && finding.hrefAfter && prompt.includes(finding.hrefAfter));
      }
      if (finding.kind === 'image') {
        if (allowed.image) return true;
        return Boolean(request.fallback && (['img', 'picture', 'source', 'video', 'image'].includes(finding.tag) || (finding.srcAfter && prompt.includes(finding.srcAfter))));
      }
      return changeKindsOf(finding).some((kind) => kindAllowed(kinds, kind));
    };
    const classified = slot.findings.map((finding) => ({ ...finding }));
    const mark = (finding, cls, reason) => { finding.class = cls; finding.reason = reason; };
    // 1. Defects are never expected. 2. Requested changes. Consequences are decided after, from the expected changes' geometry.
    for (const finding of classified) {
      if (DEFECTS.has(finding.kind)) { mark(finding, 'severe', `a new defect: ${finding.detail}`); continue; }
      if (inRegion(finding) && kindFits(finding)) { mark(finding, 'expected', scope === 'project' ? 'a site-wide change the request allows' : `inside the requested ${pinned ? scope : 'change'} and a kind of change the request allows`); continue; }
    }
    // The geometry the expected changes explain: growth (or shrinking) of expected elements and of expected insertions and removals.
    const expected = classified.filter((finding) => finding.class === 'expected');
    const keyOf = (finding) => finding.eidBefore || `after:${finding.eidAfter}`;
    const expectedKeys = new Set(expected.map(keyOf));
    const elementChangedAsExpected = (finding) => expectedKeys.has(keyOf(finding));
    // The element whose words or picture were changed as asked: its own size follows (a heading that wraps onto more lines).
    for (const finding of classified) {
      if (!finding.class && finding.kind === 'resized' && elementChangedAsExpected(finding)) {
        mark(finding, 'harmless', `the size follows the requested change of this element${finding.lines?.after && finding.lines.after !== finding.lines.before ? ` (its text now takes ${finding.lines.after} line(s))` : ''}`);
      }
    }
    const changes = classified.filter((finding) => finding.class === 'expected' || (finding.class === 'harmless' && finding.kind === 'resized')).map((finding) => ({
      key: keyOf(finding), eidBefore: finding.eidBefore, eidAfter: finding.eidAfter,
      top: (finding.rectBefore || finding.rectAfter).top,
      bottom: (finding.rectBefore || finding.rectAfter).bottom,
      dh: finding.kind === 'removed' ? -(finding.rectBefore?.height || 0) : finding.kind === 'inserted' ? (finding.rectAfter?.height || 0) : (finding.delta?.dh || 0),
      dw: finding.kind === 'removed' ? -(finding.rectBefore?.width || 0) : finding.kind === 'inserted' ? (finding.rectAfter?.width || 0) : (finding.delta?.dw || 0),
      ancestryBefore: finding.ancestryBefore || [], ancestryAfter: finding.ancestryAfter || []
    }));
    // One entry per element (its largest change), and only the outermost: a removed section's pictures are part of its own height.
    const byKey = new Map();
    for (const item of changes) if (!byKey.has(item.key) || Math.abs(item.dh) > Math.abs(byKey.get(item.key).dh)) byKey.set(item.key, item);
    const nested = (item, others) => others.some((other) => other !== item && ((other.eidBefore && item.ancestryBefore.includes(other.eidBefore)) || (other.eidAfter && item.ancestryAfter.includes(other.eidAfter))));
    const merged = [...byKey.values()];
    const sources = merged.filter((item) => !nested(item, merged));
    const totalAbove = (top) => sources.filter((item) => item.bottom <= top + tol).reduce((sum, item) => sum + item.dh, 0);
    const insideOf = (finding) => sources.filter((item) => (finding.eidBefore && item.ancestryBefore.includes(finding.eidBefore)) || (finding.eidAfter && item.ancestryAfter.includes(finding.eidAfter)));
    for (const finding of classified) {
      if (finding.class) continue;
      if (finding.kind === 'resized') {
        // A container of expected changes grows or shrinks by as much as they do.
        const inner = insideOf(finding);
        const explainedH = inner.reduce((sum, item) => sum + item.dh, 0);
        const explainedW = inner.reduce((sum, item) => sum + Math.abs(item.dw), 0);
        if (inner.length && Math.abs((finding.delta?.dh || 0) - explainedH) <= tol * (inner.length + 1) && Math.abs(finding.delta?.dw || 0) <= explainedW + tol) {
          mark(finding, 'harmless', `the container grows by the requested change inside it (${Math.round(explainedH)}px)`);
          continue;
        }
      }
      if (finding.kind === 'moved') {
        // A requested move of an element past this one: this one steps aside by exactly the moved element's height, in the other
        // direction (a section moved up above its neighbour pushes the neighbour down by the section's height, and nothing else).
        const passing = expected.filter((item) => item.kind === 'moved' && item.rectBefore && item.rectAfter && finding.rectBefore && finding.rectAfter && keyOf(item) !== keyOf(finding)
          && ((item.rectBefore.top > finding.rectBefore.top && item.rectAfter.top < finding.rectAfter.top) || (item.rectBefore.top < finding.rectBefore.top && item.rectAfter.top > finding.rectAfter.top)));
        const asideY = passing.reduce((sum, item) => sum + (item.rectAfter.top < item.rectBefore.top ? 1 : -1) * item.rectBefore.height, 0);
        if (passing.length && Math.abs((finding.own?.dy || 0) - asideY - totalAbove(finding.rectBefore.top)) <= tol * (passing.length + sources.length + 1)) {
          mark(finding, 'harmless', `moved aside by the requested move of ${passing.map((item) => item.label || item.tag || 'an element').join(', ')} (${Math.round(finding.own?.dy || 0)}px)`);
          continue;
        }
        // Content after the change moves by exactly the change's growth; side by side, by its change of width.
        const shiftY = totalAbove(finding.rectBefore.top);
        const siblingsW = sources.filter((item) => (finding.ancestryAfter || []).some((anc) => item.ancestryAfter.includes(anc))).reduce((sum, item) => sum + Math.abs(item.dw), 0);
        if (Math.abs((finding.own?.dy || 0) - shiftY) <= tol * (sources.length + 1) && Math.abs(finding.own?.dx || 0) <= siblingsW + tol && (shiftY !== 0 || Math.abs(finding.own?.dx || 0) > 0)) {
          mark(finding, 'harmless', `moved by the requested change above or beside it (${Math.round(finding.own?.dy || 0)}px)`);
          continue;
        }
      }
      // An element the edit rewrote, of an allowed kind, at page or project scope or inside the region (already expected above), or the
      // follow-on of the expected element itself (its own styles changing with a requested style change).
      if (elementChangedAsExpected(finding) && kindFits(finding) && inRegion(finding)) { mark(finding, 'harmless', 'part of the requested change of this element'); continue; }
      const severity = finding.kind === 'moved' && finding.isSection ? 'moved-section' : finding.kind;
      const isSevere = severe.has(severity);
      const where = inRegion(finding) ? 'inside the requested region, but the request does not ask for this kind of change' : `outside the requested ${scope}`;
      mark(finding, isSevere ? 'severe' : 'potential', `${where}: ${finding.detail}`);
    }
    for (const finding of classified) finding.slot = `${slot.route}@${slot.viewport}`;
    slots.push({ ...slot, findings: classified, target: { found: target.found, elementsBefore: [...target.before], elementsAfter: [...target.after], sectionsBefore: [...target.sectionsBefore], sectionsAfter: [...target.sectionsAfter] } });
    all.push(...classified);
  }
  // A regression only at the smaller window sizes is a responsive regression: said so in its explanation.
  const unexpectedAt = (finding, viewport) => all.some((other) => other.viewport === viewport && other.kind === finding.kind && (other.eid || other.eidBefore) === (finding.eid || finding.eidBefore) && ['potential', 'severe'].includes(other.class));
  const widest = diffs.find((slot) => slot.compared)?.viewport;
  for (const finding of all) {
    if (['potential', 'severe'].includes(finding.class) && widest && finding.viewport !== widest && !unexpectedAt(finding, widest)) {
      finding.responsiveOnly = true;
      finding.reason = `only at ${finding.viewport} width: ${finding.reason}`;
    }
  }
  const counts = Object.fromEntries(CLASSES.map((cls) => [cls, all.filter((finding) => finding.class === cls).length]));
  return { slots, findings: all, counts, region: { scope, fallback: Boolean(request.fallback), targetFound: slots.some((slot) => slot.target?.found) } };
}

module.exports = { CLASSES, DEFECTS, classify, locateTarget, editedSource, changeKindsOf };
