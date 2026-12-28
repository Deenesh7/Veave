/**
 * Pairs every element of the page before an edit with the same element after it, so the comparison is about the same thing on both
 * sides. In this order (each pass only sees what earlier passes left):
 *   1. identity:   the same Veave element id and repeat-item chain, and the same source location once the edit's line shifts are applied;
 *   2. source:     the same source location (mapped through the line shifts) and repeat-item chain, when the element id moved (an element
 *                  inserted earlier among same-tag siblings shifts their ids, never their source location);
 *   3. element-id: the same element id and repeat-item chain, when the element's own source line was changed by the edit;
 *   4. content:    the same tag, component, source column and whole text (or picture), when a block was moved to another place in the
 *                  file (its lines and its element id both changed);
 *   5. children:   an element whose matched children all belong to one unmatched element of the same tag on the other side (a moved
 *                  container without text of its own);
 *   5. relative-source: a child of an already matched pair at the same source position relative to its parent (the inside of a moved
 *                  block); passes 5 and 6 repeat, up and down the tree, as long as new pairs appear;
 *   6. structure:  the same DOM path and tag, as a last resort.
 * What is left over was removed (before) or inserted (after). The share of pairs made by passes 1-3 is the identity quality of the
 * comparison (scoring uses it for confidence).
 */
const structuralContext = require('../ai/structuralContext');

const METHODS = Object.freeze(['identity', 'source', 'element-id', 'content', 'children', 'relative-source', 'structure']);

/**
 * Old line -> new line for every unchanged line of every text file (1-based), or null for a line the edit changed or removed.
 * Files that did not change map every line to itself. Returns lookup(file, line).
 */
function buildLineMap(beforeFiles = [], afterFiles = []) {
  const { number } = require('../../config/aiConfig');
  const afterByPath = new Map(afterFiles.filter((file) => file && file.encoding !== 'base64').map((file) => [file.path, String(file.content ?? '')]));
  const maps = new Map();
  for (const file of beforeFiles) {
    if (!file || file.encoding === 'base64' || !afterByPath.has(file.path)) continue;
    const before = String(file.content ?? '');
    const after = afterByPath.get(file.path);
    if (before === after) continue;
    const a = before.split('\n');
    const b = after.split('\n');
    const hunks = structuralContext.lineHunks(a, b, number('EDIT_SCOPE_DIFF_MAX_CHANGES'));
    const map = new Int32Array(a.length).fill(-1);
    let ia = 0; let ib = 0;
    for (const [fa, ta, , tb] of [...hunks, [a.length, a.length, b.length, b.length]]) {
      while (ia < fa) { map[ia] = ib; ia += 1; ib += 1; }
      ia = ta; ib = tb;
    }
    maps.set(file.path, map);
  }
  const removed = new Set(beforeFiles.filter((file) => file && !afterByPath.has(file.path)).map((file) => file.path));
  return (filePath, line) => {
    if (removed.has(filePath)) return null;
    const map = maps.get(filePath);
    if (!map) return line;
    const mapped = map[line - 1];
    return mapped === undefined || mapped < 0 ? null : mapped + 1;
  };
}

const parseSrc = (src) => {
  const match = String(src || '').match(/^(.*):(\d+):(\d+)$/);
  return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]) } : null;
};
const chainOf = (element) => element.identity?.itemChain || element.identity?.itemKey || '';

/**
 * Matches two snapshots (layoutGeometryCollector.collectInPage). `lineMap` is buildLineMap's lookup. Returns { pairs: [{ before, after,
 * method }], removed: [elements], inserted: [elements], quality: { identified, structural, total, share } }.
 */
function matchSnapshots(before, after, { lineMap = (file, line) => line } = {}) {
  const left = new Set(before.elements);
  const right = new Set(after.elements);
  const pairs = [];
  const take = (a, b, method) => { pairs.push({ before: a, after: b, method }); left.delete(a); right.delete(b); };
  const mappedSrc = (element) => {
    const src = parseSrc(element.identity?.src);
    if (!src) return null;
    const line = lineMap(src.file, src.line);
    return line === null ? null : `${src.file}:${line}:${src.column}`;
  };
  // Pairs elements whose key is the same and unique on both sides (an ambiguous key pairs nothing: a later pass decides).
  const pass = (keyOfBefore, keyOfAfter, method) => {
    const index = (elements, keyOf) => {
      const map = new Map();
      for (const element of elements) {
        const key = keyOf(element);
        if (!key) continue;
        map.set(key, map.has(key) ? null : element);
      }
      return map;
    };
    const a = index(left, keyOfBefore);
    const b = index(right, keyOfAfter);
    for (const [key, element] of a) {
      const other = b.get(key);
      if (element && other && element.tag === other.tag) take(element, other, method);
    }
  };
  pass((element) => (element.identity?.eid && mappedSrc(element) ? `${element.identity.eid}|${chainOf(element)}|${mappedSrc(element)}` : null),
    (element) => (element.identity?.eid && element.identity.src ? `${element.identity.eid}|${chainOf(element)}|${element.identity.src}` : null), 'identity');
  pass((element) => { const src = mappedSrc(element); return src ? `${src}|${chainOf(element)}` : null; },
    (element) => (element.identity?.src ? `${element.identity.src}|${chainOf(element)}` : null), 'source');
  pass((element) => (element.identity?.eid ? `${element.identity.eid}|${chainOf(element)}` : null),
    (element) => (element.identity?.eid ? `${element.identity.eid}|${chainOf(element)}` : null), 'element-id');
  const contentKey = (element) => {
    const src = parseSrc(element.identity?.src);
    const what = element.fullTextLength ? `t:${element.fullTextHash}` : element.media?.src ? `m:${element.media.src}` : '';
    return src && what ? `${element.identity.cid}|${src.column}|${chainOf(element)}|${what}` : null;
  };
  pass(contentKey, contentKey, 'content');
  // The inside of matched pairs, by source position relative to the parent, down the tree as long as new pairs appear.
  const childrenOf = (snapshot) => { const map = new Map(); for (const element of snapshot.elements) { if (!map.has(element.parent)) map.set(element.parent, []); map.get(element.parent).push(element); } return map; };
  const kidsBefore = childrenOf(before);
  const kidsAfter = childrenOf(after);
  const relativeKey = (parent, element) => {
    const at = parseSrc(parent.identity?.src);
    const src = parseSrc(element.identity?.src);
    return at && src && at.file === src.file ? `${element.tag}|${src.line - at.line}|${src.column}|${chainOf(element)}` : null;
  };
  const pairOf = new Map();
  const afterById = new Map(after.elements.map((element) => [element.id, element]));
  const relativePass = (queue) => {
    const made = [];
    for (const { before: parentA, after: parentB } of queue) {
      const index = (elements, parent) => { const map = new Map(); for (const element of elements) { const key = relativeKey(parent, element); if (key) map.set(key, map.has(key) ? null : element); } return map; };
      const a = index((kidsBefore.get(parentA.id) || []).filter((element) => left.has(element)), parentA);
      const b = index((kidsAfter.get(parentB.id) || []).filter((element) => right.has(element)), parentB);
      for (const [key, element] of a) {
        const other = b.get(key);
        if (element && other && element.tag === other.tag) { take(element, other, 'relative-source'); made.push(pairs[pairs.length - 1]); }
      }
    }
    return made;
  };
  const childrenPass = () => {
    const made = [];
    for (const pair of pairs) pairOf.set(pair.before, pair.after);
    for (const element of [...left]) {
      const kids = (kidsBefore.get(element.id) || []).filter((kid) => pairOf.has(kid));
      if (!kids.length) continue;
      const parents = new Set(kids.map((kid) => pairOf.get(kid).parent));
      if (parents.size !== 1) continue;
      const other = afterById.get([...parents][0]);
      if (other && right.has(other) && other.tag === element.tag) { take(element, other, 'children'); made.push(pairs[pairs.length - 1]); pairOf.set(element, other); }
    }
    return made;
  };
  for (let queue = [...pairs]; queue.length;) queue = [...relativePass(queue), ...childrenPass()];
  pass((element) => `${element.path}|${element.tag}`, (element) => `${element.path}|${element.tag}`, 'structure');
  const identified = pairs.filter((pair) => pair.method !== 'structure').length;
  return {
    pairs,
    removed: [...left],
    inserted: [...right],
    quality: { identified, structural: pairs.length - identified, total: pairs.length, share: pairs.length ? identified / pairs.length : 0 }
  };
}

module.exports = { METHODS, buildLineMap, matchSnapshots, parseSrc };
