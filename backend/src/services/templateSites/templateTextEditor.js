/**
 * Saves one text the owner edited directly in the preview. The browser sends the text as it was shown and the new text; this finds
 * that exact text in the site's source (JSX text or a string in a data file), replaces it, and records a revision. It never guesses:
 * a text that is not written in the source (it is built from other values) or that appears more than once is refused with a reason,
 * unless the preview reported the exact file and line of the clicked element (component identity), which says which one it is.
 */
const TemplateRevision = require('../../models/TemplateRevision');
const TemplateSite = require('../../models/TemplateSite');
const pageDistinctness = require('../ai/pageDistinctness');
const store = require('./siteFileStore');
const { getPage, idOf } = require('./templateSiteService');
const { parseSource, walk } = require('./templateDependencyGraph');
const { createTracer, collapse } = require('./templateTextTrace');
const { assertNoRunningJob, changeFiles, undoFiles, bumpSite, cleanSource } = require('./templatePageService');
const { ValidationError, ConflictError } = require('../../utils/errors');
const resolver = require('./templateTargetResolver');

const activeProjectEdits = new Map(); // String(projectId) -> Set<Promise>

async function trackProjectEdit(projectId, fn) {
  const key = String(projectId || '');
  if (!key) return fn();
  let set = activeProjectEdits.get(key);
  if (!set) { set = new Set(); activeProjectEdits.set(key, set); }
  const promise = Promise.resolve().then(fn);
  set.add(promise);
  try { return await promise; }
  finally {
    set.delete(promise);
    if (set.size === 0) activeProjectEdits.delete(key);
  }
}

/** Waits for any in-flight text/link write on this project so preview reloads after unload never serve pre-edit files. */
async function waitForActiveEdits(projectId) {
  const key = String(projectId || '');
  while (activeProjectEdits.get(key)?.size) {
    await Promise.allSettled([...activeProjectEdits.get(key)]);
  }
}

async function commitTextChange({ site, user, change, instruction, page = null }) {
  let bumped = false;
  try {
    const updated = await bumpSite(site._id);
    bumped = Boolean(updated);
    await TemplateRevision.create({
      siteId: site._id, pageId: null, userId: idOf(user), number: updated.revision, kind: 'text-edit',
      instruction, files: change.changed, before: change.previous, siteRevision: updated.revision, affectedPageId: page?._id || null
    });
    return { changed: true, path: change.extra.path, siteRevision: updated.revision, projectRevision: change.written, ...(change.extra.wholeOnly ? { wholeOnly: true } : {}) };
  } catch (error) {
    if (bumped) await TemplateSite.updateOne({ _id: site._id }, { $inc: { revision: -1 } }).catch(() => {});
    await undoFiles(site, change);
    throw error;
  }
}

const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/i;
const IGNORED_SITE_FILE = /^(?:node_modules|dist|build|coverage|\.git)\/|^(?:package(?:-lock)?\.json|(?:vite|tailwind|postcss|eslint|prettier)\.config\.[cm]?[jt]s|tsconfig[^/]*\.json)$/i;
const REACHABLE_DEPTH = 12;
const MAX_TEXT = 2000;
const escapeRe = (ch) => ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** A pattern for the text as it may be written in source: any whitespace run, HTML entities, JSX spaces, and smart quotes. */
function patternFor(text, { ignoreCase = false, links = false } = {}) {
  // With `links`, link tags already written inside the text (a part of it was linked before) may sit between any two letters.
  const tag = links ? '(?:<\\/?a(?:\\s[^>]*?)?>)*' : '';
  const parts = text.trim().split(/\s+/).map((word) => Array.from(word).map((ch) => {
    if (ch === "'" || ch === '\u2019' || ch === '\u2018') return "(?:'|\\\\'|&apos;|&#0*39;|&#x0*27;|\\\\u201[89]|\u2019|\u2018)";
    if (ch === '"' || ch === '\u201c' || ch === '\u201d') return '(?:"|\\\\"|&quot;|&#0*34;|&ldquo;|&rdquo;|\\\\u201[CcDd]|\u201c|\u201d)';
    if (ch === '&') return '(?:&amp;|&#0*38;|&)';
    if (ch === '\u2014') return '(?:\u2014|&mdash;|&#0*8212;|\\\\u2014)';
    if (ch === '\u2013') return '(?:\u2013|&ndash;|&#0*8211;|\\\\u2013)';
    if (ch === '\u2026') return '(?:\u2026|&hellip;|&#0*8230;|\\\\u2026)';
    return escapeRe(ch);
  }).join(tag));
  const gap = tag + "(?:\\s+|&nbsp;|&#0*160;|\\\\u00[aA]0|\\{\\s*(?:'\\s+'|\"\\s+\"|`\\s+`)\\s*\\})+" + tag;
  return new RegExp(parts.join(gap), ignoreCase ? 'gi' : 'g');
}

const isWordChar = (ch) => /[A-Za-z0-9]/.test(ch || '');

/** Occurrences of the text that stand on their own (not inside a longer word). */
function occurrences(source, text, opts = {}) {
  const found = [];
  const re = patternFor(text, opts);
  let match;
  while ((match = re.exec(source))) {
    const before = source[match.index - 1];
    const after = source[match.index + match[0].length];
    if (!isWordChar(text[0]) || !isWordChar(before)) { if (!isWordChar(text.at(-1)) || !isWordChar(after)) found.push({ index: match.index, length: match[0].length }); }
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return found;
}

/** The replacement, written the way the surrounding source needs it. */
function renderFor(source, at, newText) {
  const before = source[at.index - 1];
  const after = source[at.index + at.length];
  const quoted = ['\'', '"', '`'].includes(before) && before === after;
  if (quoted) {
    const attribute = source[at.index - 2] === '=';
    if (attribute) return newText.replace(/"/g, '&quot;');
    let out = newText.replace(/\\/g, '\\\\').replace(new RegExp(escapeRe(before), 'g'), `\\${before}`);
    if (before === '`') out = out.replace(/\$\{/g, '\\${');
    return out;
  }
  // JSX text (or a bare piece of text): characters that mean something to JSX cannot be written plainly.
  if (/[{}<>\\`]/.test(newText)) throw new ValidationError('Please avoid the characters { } < > and \\ in this text, as they can\'t be saved here. Ask the AI if you need them.');
  if (/^['"`]/.test(newText.trim()) || /['"`]$/.test(newText.trim())) {
    // a quote next to a JSX tag is fine; inside JSX text it is plain text. Nothing to do.
  }
  return newText;
}

/**
 * Finds the JSX opening tag immediately enclosing `innerStart` (allowing whitespace before `innerStart`),
 * properly handling `{...}` expressions (such as arrow functions `=>`) and quoted attributes.
 */
function enclosingOpenTag(source, innerStart) {
  const windowStart = Math.max(0, innerStart - 2000);
  const re = /<([A-Za-z][\w.]*)(?=[\s>])/g;
  re.lastIndex = windowStart;
  const candidates = [];
  let m;
  while ((m = re.exec(source)) && m.index < innerStart) candidates.push(m);
  for (let c = candidates.length - 1; c >= 0; c -= 1) {
    const match = candidates[c];
    let i = match.index + match[0].length;
    let depth = 0;
    let quote = '';
    for (; i < innerStart; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '>' && depth === 0) break;
    }
    if (i < innerStart && source[i] === '>' && depth === 0 && !quote) {
      if (source[i - 1] !== '/' && /^\s*$/.test(source.slice(i + 1, innerStart))) {
        return { tagName: match[1], index: match.index, end: i + 1, attrs: source.slice(match.index + match[0].length, i) };
      }
      break;
    }
  }
  return null;
}

/** Finds the matching closing `</tagName>` starting from `afterIndex`. */
function matchingCloseTag(source, tagName, afterIndex) {
  const esc = tagName.replace(/\./g, '\\.');
  const re = new RegExp(`<(/?)${esc}(?=[\\s>/])`, 'g');
  re.lastIndex = afterIndex;
  let depth = 1;
  let m;
  while ((m = re.exec(source))) {
    if (m[1]) {
      depth -= 1;
      if (depth === 0) {
        const gt = source.indexOf('>', m.index);
        if (gt < 0) return null;
        return { index: m.index, end: gt + 1 };
      }
    } else {
      let i = m.index + m[0].length;
      let brace = 0;
      let quote = '';
      for (; i < source.length; i += 1) {
        const ch = source[i];
        if (quote) { if (ch === '\\') { i += 1; continue; } if (ch === quote) quote = ''; continue; }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
        if (ch === '{') brace += 1;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (ch === '>' && brace === 0) break;
      }
      if (i < source.length && source[i - 1] !== '/') depth += 1;
    }
  }
  return null;
}

/** Whether a JSX fragment holds only decorative SVGs / self-closing icons and whitespace. */
function isOnlyIcons(fragment) {
  const rest = String(fragment || '').trim();
  return Boolean(rest)
    && !/<(?:img|picture|video|audio|iframe|canvas|input|button|a|Link|NavLink)\b/i.test(rest)
    && rest.replace(/<svg\b[\s\S]*?<\/svg>/gi, '').replace(/<[^<>]+\/>/g, '').replace(/<(?:span|i)\b[^>]*>\s*<\/(?:span|i)>/gi, '').trim() === '';
}

/** Finds an enclosing `<a|Link|NavLink>` around `[innerStart, innerEnd]` allowing decorative icon siblings before or after. */
function enclosingLinkTag(source, innerStart, innerEnd) {
  const windowStart = Math.max(0, innerStart - 2000);
  const re = /<(a|Link|NavLink)(?=[\s>])/g;
  re.lastIndex = windowStart;
  const candidates = [];
  let m;
  while ((m = re.exec(source)) && m.index < innerStart) candidates.push(m);
  for (let c = candidates.length - 1; c >= 0; c -= 1) {
    const match = candidates[c];
    let i = match.index + match[0].length;
    let depth = 0;
    let quote = '';
    for (; i < innerStart; i += 1) {
      const ch = source[i];
      if (quote) { if (ch === '\\') { i += 1; continue; } if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '>' && depth === 0) break;
    }
    if (i < innerStart && source[i] === '>' && depth === 0 && !quote && source[i - 1] !== '/') {
      const close = matchingCloseTag(source, match[1], i + 1);
      if (!close || close.index < innerEnd) continue;
      const open = { tagName: match[1], index: match.index, end: i + 1, attrs: source.slice(match.index + match[0].length, i) };
      const before = source.slice(open.end, innerStart);
      const after = source.slice(innerEnd, close.index);
      const allowed = (part) => /^\s*$/.test(part) || isOnlyIcons(part);
      if (allowed(before) && allowed(after)) return { open, close };
      return null;
    }
  }
  return null;
}

function isEmptyJsxNode(node) {
  if (!node) return false;
  if (node.type === 'NullLiteral') return true;
  if (node.type === 'BooleanLiteral') return !node.value;
  if (node.type === 'Identifier') return node.name === 'undefined';
  if (node.type === 'StringLiteral') return node.value === '';
  if (node.type === 'JSXFragment') return !(node.children || []).length;
  return false;
}

function unwrappedParenSpan(source, node) {
  let start = node.start;
  let end = node.end;
  if (node.extra?.parenthesized && Number.isInteger(node.extra.parenStart)) {
    start = node.extra.parenStart;
    const prefix = source.slice(start, node.start).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    let remaining = Math.max(1, prefix.replace(/[^()]/g, '').length);
    while (remaining > 0) {
      const tail = /^\s*\)/.exec(source.slice(end));
      if (!tail) break;
      end += tail[0].length;
      remaining -= 1;
    }
  }
  return { start, end };
}

/**
 * When deleting `[removeStart, removeEnd]` removes a JSX element inside a JS/JSX expression (`{cond && <a>...</a>}`,
 * `{cond ? <a>...</a> : null}`, `=> <a>...</a>`, `return (<a>...</a>)`), either drops the whole JSX expression container
 * or replaces the removed expression with `null` so the resulting code stays valid JSX.
 */
function expandRemovalForJsxContext(source, removeStart, removeEnd) {
  const ast = parseSource(source);
  if (!ast) return null;
  let found = null;
  walk(ast, (node, parents) => {
    if (found) return false;
    if (node.start === removeStart && node.end === removeEnd && (node.type === 'JSXElement' || node.type === 'JSXFragment')) {
      found = { node, parents };
      return false;
    }
  });
  if (!found || !found.parents.length) return null;
  const { node, parents } = found;
  let curr = node;
  let idx = parents.length - 1;
  while (idx >= 0) {
    const parent = parents[idx];
    if (parent.type === 'JSXElement' || parent.type === 'JSXFragment') {
      return curr === node ? null : { removeStart: curr.start, removeEnd: curr.end };
    }
    if (parent.type === 'JSXExpressionContainer') {
      const holder = parents[idx - 1];
      if (holder && (holder.type === 'JSXElement' || holder.type === 'JSXFragment')) {
        return { removeStart: parent.start, removeEnd: parent.end };
      }
      break;
    }
    if (parent.type === 'LogicalExpression' && parent.operator === '&&' && parent.right === curr) {
      curr = parent;
      idx -= 1;
      continue;
    }
    if (parent.type === 'ConditionalExpression' && (parent.consequent === curr || parent.alternate === curr)) {
      const other = parent.consequent === curr ? parent.alternate : parent.consequent;
      if (isEmptyJsxNode(other)) {
        curr = parent;
        idx -= 1;
        continue;
      }
    }
    break;
  }
  const span = unwrappedParenSpan(source, curr);
  return { index: span.start, length: span.end - span.start, text: 'null' };
}

/**
 * Deleting a link removes the `<a|Link|NavLink>` (plus an empty inner `<span>` or sole-child `<li>` wrapping it).
 * Clearing ordinary text (including text inside divs, sections, cards, headings, paragraphs, buttons, labels, or quoted strings)
 * preserves all parent containers, layout elements, classes, styles, and sibling elements cleanly.
 */
function removalRange(source, at) {
  let innerStart = at.index;
  let innerEnd = at.index + at.length;
  const quoted = ['\'', '"', '`'].includes(source[innerStart - 1]) && source[innerStart - 1] === source[innerEnd];
  if (quoted) {
    const leftBrace = /\{\s*$/.exec(source.slice(Math.max(0, innerStart - 40), innerStart - 1));
    const rightBrace = /^\s*\}/.exec(source.slice(innerEnd + 1, innerEnd + 41));
    if (leftBrace && rightBrace) {
      const braceStart = innerStart - 1 - leftBrace[0].length;
      const braceEnd = innerEnd + 1 + rightBrace[0].length;
      const jsxWrapped = source[braceStart - 1] !== '$'
        && (Boolean(enclosingOpenTag(source, braceStart)) || Boolean(enclosingLinkTag(source, braceStart, braceEnd)));
      if (jsxWrapped) {
        innerStart = braceStart;
        innerEnd = braceEnd;
      } else {
        return { index: at.index, length: at.length, text: '' };
      }
    } else {
      return { index: at.index, length: at.length, text: '' };
    }
  }
  let removeStart = null;
  let removeEnd = null;
  const directOpen = enclosingOpenTag(source, innerStart);
  const directClose = directOpen ? new RegExp(`^\\s*</${directOpen.tagName.replace(/\./g, '\\.')}\\s*>`).exec(source.slice(innerEnd)) : null;
  if (directOpen && directClose && /^(?:a|Link|NavLink)$/.test(directOpen.tagName)) {
    removeStart = directOpen.index;
    removeEnd = innerEnd + directClose[0].length;
  } else {
    const linkBox = enclosingLinkTag(source, innerStart, innerEnd);
    if (linkBox) {
      removeStart = linkBox.open.index;
      removeEnd = linkBox.close.end;
    } else if (directOpen && directClose && /^span$/i.test(directOpen.tagName)) {
      const outerLink = enclosingLinkTag(source, directOpen.index, innerEnd + directClose[0].length);
      if (outerLink) {
        removeStart = outerLink.open.index;
        removeEnd = outerLink.close.end;
      }
    }
  }
  if (removeStart !== null) {
    while (true) {
      const outerOpen = enclosingOpenTag(source, removeStart);
      if (outerOpen && /^(?:a|Link|NavLink|li)$/i.test(outerOpen.tagName)) {
        const outerClose = new RegExp(`^\\s*</${outerOpen.tagName.replace(/\./g, '\\.')}\\s*>`).exec(source.slice(removeEnd));
        if (outerClose) {
          removeStart = outerOpen.index;
          removeEnd += outerClose[0].length;
          continue;
        }
      }
      const outerLink = enclosingLinkTag(source, removeStart, removeEnd);
      if (outerLink) {
        removeStart = outerLink.open.index;
        removeEnd = outerLink.close.end;
        continue;
      }
      break;
    }
    const jsxCtx = expandRemovalForJsxContext(source, removeStart, removeEnd);
    if (jsxCtx && jsxCtx.text !== undefined) return jsxCtx;
    if (jsxCtx && Number.isInteger(jsxCtx.removeStart)) {
      removeStart = jsxCtx.removeStart;
      removeEnd = jsxCtx.removeEnd;
    }
    const lead = /[ \t]*\n?[ \t]*$/.exec(source.slice(0, removeStart))[0];
    const text = lead.includes('\n') ? '' : (lead && /^[ \t]+/.test(source.slice(removeEnd)) ? '' : lead);
    return { index: removeStart - lead.length, length: removeEnd - (removeStart - lead.length), text };
  }
  return { index: at.index, length: at.length, text: '' };
}

// How far below the element's opening tag its text may start (attributes and nested tags can take a few lines).
const MAX_LINES_BELOW_TAG = 40;

/**
 * Of several places with the same text, the one the owner clicked: the preview's component identity reports the file and line of the
 * clicked element's JSX, and its text is the first occurrence at or just below that line in that file. Null when that does not decide.
 */
function clickedHit(hits, byPath, source) {
  const uniquePaths = new Set(hits.map((hit) => hit.path));
  const singleFileOrdered = uniquePaths.size === 1
    ? [...hits].sort((a, b) => a.at.index - b.at.index)
    : null;
  const repeatMatch = () => (
    singleFileOrdered
    && Number.isInteger(source?.repeatIndex)
    && source.repeatIndex >= 0
    && source.repeatTotal === singleFileOrdered.length
      ? singleFileOrdered[source.repeatIndex]
      : null
  );
  const lineOf = (path, index) => byPath.get(path).content.slice(0, index).split('\n').length;
  const closestBelow = (filePath, lineNum) => {
    if (!filePath || !(lineNum > 0)) return [];
    return hits
      .filter((hit) => hit.path === filePath)
      .map((hit) => ({ hit, distance: lineOf(hit.path, hit.at.index) - lineNum }))
      .filter((entry) => entry.distance >= 0 && entry.distance <= MAX_LINES_BELOW_TAG)
      .sort((a, b) => a.distance - b.distance);
  };
  if (!source?.file || !source?.line) {
    const repeated = repeatMatch();
    if (repeated) return repeated;
  } else {
    const below = closestBelow(source.file, source.line);
    if (below.length && below[0].distance === 0) return below[0].hit;
    const repeated = repeatMatch();
    if (repeated) return repeated;
    if (below.length) return below[0].hit;
  }
  for (const part of [...(source?.trail || [])].reverse()) {
    const trailBelow = closestBelow(part?.usageFile, part?.usageLine);
    if (trailBelow.length) return trailBelow[0].hit;
  }
  return null;
}


const QUOTES = ['\'', '"', '`'];

/** Written as a text the visitor can see: a quoted string, template literal chunk, or text between JSX tags. Not a name, call or comment. */
function isVisibleText(content, at) {
  const before = content[at.index - 1];
  const after = content[at.index + at.length];
  const lineStart = content.lastIndexOf('\n', at.index - 1) + 1;
  const lineText = content.slice(lineStart, content.indexOf('\n', at.index) === -1 ? undefined : content.indexOf('\n', at.index)).trim();
  if (/^(?:\/\/|\/\*|\*)/.test(lineText)) return false;
  if (QUOTES.includes(before) && before === after) return true;
  if ((before === '`' || before === '}') && (after === '`' || content.slice(at.index + at.length, at.index + at.length + 2) === '${')) return true;
  const left = /(\S)\s*$/.exec(content.slice(Math.max(0, at.index - 400), at.index));
  const right = /^\s*(\S)/.exec(content.slice(at.index + at.length, at.index + at.length + 400));
  return Boolean(left && right && left[1] === '>' && (right[1] === '<' || right[1] === '{'));
}

/** Is the position inside the [ ... ] list that belongs to the property `key` (for example nav: [ ... ])? */
function insideList(content, index, key) {
  const re = new RegExp(`\\b${escapeRe(key)}\\s*[:=]\\s*\\[`, 'g');
  let match;
  while ((match = re.exec(content)) && match.index < index) {
    let depth = 0;
    for (let i = match.index + match[0].length - 1; i < content.length; i += 1) {
      if (content[i] === '[') depth += 1;
      else if (content[i] === ']') { depth -= 1; if (depth === 0) { if (index < i) return true; break; } }
    }
  }
  return false;
}

/** The lists the clicked element is drawn from (site.nav.map(...), then an outer links.map(...) above it): their names, innermost first. */
function listKeysAt(content, line) {
  const lines = content.split('\n');
  const keys = [];
  for (let i = Math.min(line - 1, lines.length - 1); i >= Math.max(0, line - 40); i -= 1) {
    for (const m of [...lines[i].matchAll(/([A-Za-z_$][\w$]*)\s*\.map\s*\(/g)].reverse()) if (!keys.includes(m[1])) keys.push(m[1]);
  }
  return keys;
}

/**
 * Of several places with the same words, the ones the clicked element can really show: written as visible text (not a function
 * name or a comment), in a file the clicked element's component reads from, and in the list it is drawn from.
 */
function narrow(hits, byPath, source) {
  let list = hits;
  const visible = list.filter((hit) => isVisibleText(byPath.get(hit.path).content, hit.at));
  if (visible.length) list = visible;
  if (list.length > 1 && source?.file && byPath.get(source.file)) {
    const allowed = new Set([
      ...pageDistinctness.reachableFiles(source.file, byPath, 3),
      ...(source.trail || []).flatMap((item) => [item.file, item.usageFile]).filter(Boolean)
    ]);
    const near = list.filter((hit) => allowed.has(hit.path));
    if (near.length) list = near;
  }
  if (list.length > 1 && source?.file && byPath.get(source.file) && typeof byPath.get(source.file).content === 'string') {
    // Each list the element is drawn from narrows the places further (a menu's own list, not the footer's).
    for (const key of listKeysAt(byPath.get(source.file).content, source.line)) {
      const inList = list.filter((hit) => insideList(byPath.get(hit.path).content, hit.at.index, key));
      if (inList.length) list = inList;
      if (list.length === 1) break;
    }
  }
  return list;
}

const humanize = (word) => String(word || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

/** Where a place is, in words an owner understands (no code): what kind of text it is, where it lives, and the words around it. */
function describePlace(content, at, path) {
  const base = path.split('/').pop().replace(/\.\w+$/, '');
  const where = base === 'site' ? 'Site settings' : /\/data\//.test(path) ? `${humanize(base)} data` : /\/components\//.test(path) ? `${humanize(base)} (shared on every page)` : `${humanize(base)} page`;
  let start = at.index;
  let end = at.index + at.length;
  let kind = 'Text';
  const quote = content[start - 1];
  if (['\'', '"', '`'].includes(quote) && content[end] === quote) {
    const before = content.slice(Math.max(0, start - 60), start - 1);
    const key = /([A-Za-z_$][\w$]*)\s*[:=]\s*$/.exec(before);
    if (key) kind = humanize(key[1]);
  } else {
    let from = start;
    while (from > 0 && !'\n<>{}\'"`'.includes(content[from - 1])) from -= 1;
    let to = end;
    while (to < content.length && !'\n<>{}\'"`'.includes(content[to])) to += 1;
    start = from; end = to;
    const tag = /<([A-Za-z][\w]*)[^<>]*>\s*$/.exec(content.slice(Math.max(0, at.index - 200), at.index));
    if (tag) kind = /^h[1-6]$/i.test(tag[1]) ? 'Heading' : /^p$/i.test(tag[1]) ? 'Paragraph' : /^(a|Link|NavLink|button)$/i.test(tag[1]) ? 'Link or button' : 'Text';
  }
  const full = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return { label: `${kind} · ${where}`, preview: full.length > 110 ? `${full.slice(0, 110)}…` : full };
}

/** The same text in several places: the places are sent back so the owner can say which one is meant. */
function ambiguity(hits, byPath, message) {
  const candidates = hits.slice(0, 8).map((hit) => {
    const content = byPath.get(hit.path).content;
    const line = content.slice(0, hit.at.index).split('\n').length;
    return { file: hit.path, line, ...describePlace(content, hit.at, hit.path) };
  });
  return new ConflictError(message, 'AMBIGUOUS_TEXT', { candidates });
}

function fileGroupsFor(files, page, source) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pageFiles = page?.componentPath && byPath.get(page.componentPath)
    ? pageDistinctness.reachableFiles(page.componentPath, byPath, REACHABLE_DEPTH).filter((path) => SOURCE.test(path))
    : [];
  const siteFiles = files
    .filter((file) => SOURCE.test(file.path) && !IGNORED_SITE_FILE.test(file.path) && file.encoding !== 'base64')
    .map((file) => file.path);
  const ownFiles = source?.file && byPath.get(source.file)
    ? [...pageDistinctness.reachableFiles(source.file, byPath, REACHABLE_DEPTH), ...(source.trail || []).flatMap((item) => [item.file, item.usageFile]).filter(Boolean)].filter((path) => SOURCE.test(path))
    : [];
  return { byPath, groups: [ownFiles, pageFiles, siteFiles] };
}

function normalizeJsxText(raw) {
  const text = String(raw || '');
  if (!text) return '';
  const hasNewline = /[\r\n]/.test(text);
  const leadSpace = /^\s/.test(text) && !/^[ \t]*[\r\n]/.test(text) ? ' ' : '';
  const trailSpace = /\s$/.test(text) && !/[\r\n][ \t]*$/.test(text) ? ' ' : '';
  const mid = text.trim().replace(/\s+/g, ' ');
  if (!mid) return hasNewline ? '' : ' ';
  return `${leadSpace}${mid}${trailSpace}`;
}

function extractPropKeys(expr, out = []) {
  if (!expr) return out;
  if (expr.type === 'Identifier' && expr.name && !out.includes(expr.name)) out.push(expr.name);
  else if (expr.type === 'MemberExpression' || expr.type === 'OptionalMemberExpression') {
    if (expr.property?.name && !out.includes(expr.property.name)) out.push(expr.property.name);
    extractPropKeys(expr.object, out);
  } else if (expr.type === 'LogicalExpression' || expr.type === 'ConditionalExpression' || expr.type === 'BinaryExpression') {
    extractPropKeys(expr.left || expr.consequent, out);
    extractPropKeys(expr.right || expr.alternate, out);
  } else if (expr.type === 'CallExpression' || expr.type === 'OptionalCallExpression') {
    extractPropKeys(expr.callee, out);
    for (const arg of expr.arguments || []) extractPropKeys(arg, out);
  }
  return out;
}

const SKIP_INLINE_TAG = /^(?:svg|img|video|audio|iframe|canvas|script|style|hr|input|select|textarea)$/i;

function collectExprSegments(expr, source) {
  if (!expr) return [];
  if (expr.type === 'StringLiteral') {
    return [{ kind: 'static', text: expr.value, parts: [{ nodeType: 'StringLiteral', start: expr.start + 1, end: expr.end - 1, quote: source[expr.start] }] }];
  }
  if (expr.type === 'NumericLiteral') {
    return [{ kind: 'static', text: String(expr.value), parts: [{ nodeType: 'NumericLiteral', start: expr.start, end: expr.end }] }];
  }
  if (expr.type === 'TemplateLiteral') {
    const segs = [];
    for (let i = 0; i < expr.quasis.length; i += 1) {
      const q = expr.quasis[i];
      const text = q.value?.cooked ?? q.value?.raw ?? '';
      if (text) segs.push({ kind: 'static', text, parts: [{ nodeType: 'TemplateElement', start: q.start, end: q.end, quote: '`' }] });
      if (i < expr.expressions.length) segs.push(...collectExprSegments(expr.expressions[i], source));
    }
    return segs;
  }
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    return [...collectExprSegments(expr.left, source), ...collectExprSegments(expr.right, source)];
  }
  if (expr.type === 'ParenthesizedExpression' && expr.expression) {
    return collectExprSegments(expr.expression, source);
  }
  if (expr.type === 'JSXElement' || expr.type === 'JSXFragment') {
    return collectElementSegments(expr, source);
  }
  return [{ kind: 'expr', exprNode: expr, propKeys: extractPropKeys(expr), start: expr.start, end: expr.end }];
}

function collectElementSegments(elNode, source, insideChildTag = false) {
  const segs = [];
  for (const child of elNode.children || []) {
    if (child.type === 'JSXText') {
      const text = normalizeJsxText(child.value);
      if (text) segs.push({ kind: 'static', text, parts: [{ nodeType: 'JSXText', start: child.start, end: child.end, raw: child.value, insideChildTag }] });
    } else if (child.type === 'JSXExpressionContainer' && child.expression?.type !== 'JSXEmptyExpression') {
      segs.push(...collectExprSegments(child.expression, source).map((s) => (s.parts ? { ...s, parts: s.parts.map((p) => ({ ...p, insideChildTag })) } : s)));
    } else if (child.type === 'JSXFragment') {
      segs.push(...collectElementSegments(child, source, true));
    } else if (child.type === 'JSXElement') {
      const tagName = child.openingElement?.name?.name || '';
      if (tagName === 'br') {
        segs.push({ kind: 'static', text: ' ', parts: [{ nodeType: 'JSXElement', start: child.start, end: child.end, insideChildTag: true }] });
      } else if (!SKIP_INLINE_TAG.test(tagName)) {
        segs.push(...collectElementSegments(child, source, true));
      }
    }
  }
  return segs;
}

function mergeSegments(segments) {
  const merged = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (seg.kind === 'static' && prev?.kind === 'static') {
      prev.text += seg.text;
      prev.parts.push(...seg.parts);
    } else if (seg.kind === 'expr' && prev?.kind === 'expr') {
      prev.propKeys = [...new Set([...prev.propKeys, ...seg.propKeys])];
    } else {
      merged.push(seg.kind === 'static' ? { ...seg, parts: [...seg.parts] } : { ...seg, propKeys: [...seg.propKeys] });
    }
  }
  while (merged.length && merged[0].kind === 'static' && !merged[0].text.trim()) merged.shift();
  while (merged.length && merged[merged.length - 1].kind === 'static' && !merged[merged.length - 1].text.trim()) merged.pop();
  return merged;
}

function matchSegmentsToText(merged, targetText, { ignoreCase = false } = {}) {
  if (!merged.length || !merged.some((s) => s.kind === 'static' && s.text.trim())) return null;
  const hay = String(targetText || '').replace(/\s+/g, ' ').trim();
  const cmp = (a, b) => (ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b);
  const idxOf = (str, sub, from) => (ignoreCase ? str.toLowerCase().indexOf(sub.toLowerCase(), from) : str.indexOf(sub, from));

  // Fast trim helpers at segment boundaries
  const anchorAt = (seg, isFirst, isLast) => {
    let txt = seg.text.replace(/\s+/g, ' ');
    if (isFirst) txt = txt.trimStart();
    if (isLast) txt = txt.trimEnd();
    return txt;
  };

  let cursor = 0;
  const entries = [];
  for (let i = 0; i < merged.length; i += 1) {
    const seg = merged[i];
    const isFirst = i === 0;
    const isLast = i === merged.length - 1;
    if (seg.kind === 'static') {
      const anchor = anchorAt(seg, isFirst, isLast);
      const compact = anchor.trim();
      if (isFirst) {
        if (anchor && hay.length >= anchor.length && cmp(hay.slice(0, anchor.length), anchor)) {
          entries.push({ kind: 'static', seg, anchor, matched: hay.slice(0, anchor.length) });
          cursor = anchor.length;
        } else if (compact && hay.length >= compact.length && cmp(hay.slice(0, compact.length), compact) && (!hay.slice(compact.length).trim())) {
          entries.push({ kind: 'static', seg, anchor: compact, matched: hay.slice(0, compact.length) });
          cursor = compact.length;
        } else {
          return null;
        }
      } else if (isLast) {
        if (anchor && hay.length - cursor >= anchor.length && cmp(hay.slice(hay.length - anchor.length), anchor)) {
          const exprVal = hay.slice(cursor, hay.length - anchor.length).trim();
          if (entries[entries.length - 1]?.kind === 'expr') entries[entries.length - 1].value = exprVal;
          entries.push({ kind: 'static', seg, anchor, matched: hay.slice(hay.length - anchor.length) });
          cursor = hay.length;
        } else if (compact && hay.length - cursor >= compact.length && cmp(hay.slice(hay.length - compact.length), compact) && (!hay.slice(cursor, hay.length - compact.length).trim())) {
          if (entries[entries.length - 1]?.kind === 'expr') entries[entries.length - 1].value = '';
          entries.push({ kind: 'static', seg, anchor: compact, matched: hay.slice(hay.length - compact.length) });
          cursor = hay.length;
        } else {
          return null;
        }
      } else {
        const atPos = idxOf(hay, anchor, cursor);
        if (atPos >= 0) {
          if (entries[entries.length - 1]?.kind === 'expr') entries[entries.length - 1].value = hay.slice(cursor, atPos).trim();
          entries.push({ kind: 'static', seg, anchor, matched: hay.slice(atPos, atPos + anchor.length) });
          cursor = atPos + anchor.length;
        } else if (compact && idxOf(hay, compact, cursor) === cursor && (!hay.slice(cursor + compact.length).trim())) {
          if (entries[entries.length - 1]?.kind === 'expr') entries[entries.length - 1].value = '';
          entries.push({ kind: 'static', seg, anchor: compact, matched: hay.slice(cursor, cursor + compact.length) });
          cursor = hay.length;
        } else {
          return null;
        }
      }
    } else {
      entries.push({ kind: 'expr', seg, value: '' });
    }
  }
  if (entries.length && entries[entries.length - 1].kind === 'expr') {
    entries[entries.length - 1].value = hay.slice(cursor).trim();
  }
  return entries;
}

function isInsideUrlLiteral(content, at) {
  const before = content.slice(Math.max(0, at.index - 40), at.index);
  return /(?:['"`])(?:https?:\/\/|mailto:|tel:|\/)[^'"`\n]*$/i.test(before);
}

function pickHoleEditHit(valOld, propKeys, groups, byPath, source) {
  const scan = (opts) => {
    for (const group of groups) {
      const allHits = [];
      for (const path of new Set(group)) {
        const file = byPath.get(path);
        if (!file || typeof file.content !== 'string') continue;
        for (const at of occurrences(file.content, valOld, opts)) {
          if (!isInsideUrlLiteral(file.content, at)) allHits.push({ path, at });
        }
      }
      allHits.splice(0, allHits.length, ...onlyWords(allHits, byPath));
      if (!allHits.length) continue;
      // Prefer full quoted string values bound to matching property/attribute key (`{ subject: 'Dentistry' }` or `subject="Dentistry"`)
      const quotedFull = allHits.filter((hit) => {
        const c = byPath.get(hit.path).content;
        const q = c[hit.at.index - 1];
        return QUOTES.includes(q) && c[hit.at.index + hit.at.length] === q;
      });
      const keyPattern = propKeys.length ? new RegExp(`(?:['"]?(?:${propKeys.map(escapeRe).join('|')})['"]?\\s*[:=]\\s*|\\b(?:${propKeys.map(escapeRe).join('|')})\\s*=\\s*\\{\\s*)$`) : null;
      const keyed = keyPattern
        ? quotedFull.filter((hit) => keyPattern.test(byPath.get(hit.path).content.slice(Math.max(0, hit.at.index - 80), hit.at.index - 1)))
        : [];
      const pool = keyed.length ? keyed : (quotedFull.length ? quotedFull : allHits);
      const found = pool.length > 1 ? narrow(pool, byPath, source) : pool;
      const chosen = found.length > 1 ? clickedHit(found, byPath, source) : found[0];
      if (!chosen) throw ambiguity(found, byPath, `These words are used in ${found.length} places. Which one do you want to change?`);
      return chosen;
    }
    return null;
  };
  return scan({ ignoreCase: false }) || scan({ ignoreCase: true });
}

function replaceTextSpan(files, filePath, content, range, newText) {
  const next = `${content.slice(0, range.index)}${newText}${content.slice(range.index + range.length)}`;
  return { files: files.map((item) => (item.path === filePath ? { ...item, content: next, blob: null } : item)), path: filePath };
}

function isSafeSelfContainedElement(elNode, parents) {
  if (!elNode || !elNode.closingElement) return false;
  if (parents.some((p) => p.type === 'CallExpression' && p.callee?.type === 'MemberExpression' && ['map', 'flatMap'].includes(p.callee.property?.name))) return false;
  const tagName = elNode.openingElement?.name?.name || '';
  if (!tagName || /^[A-Z]/.test(tagName)) return false;
  for (const child of elNode.children || []) {
    let unsafe = false;
    walk(child, (node) => {
      if (node.type === 'JSXElement') {
        const name = node.openingElement?.name?.name || '';
        if (/^(?:div|section|main|header|footer|nav|aside|article|form|button|a|Link|NavLink|img|svg|video|audio|iframe|input|select|textarea)$/i.test(name) || /^[A-Z]/.test(name)) {
          unsafe = true;
          return false;
        }
      }
    });
    if (unsafe) return false;
  }
  return true;
}

function tryEditElementViaAst(files, filePath, content, elNode, parents, oldText, newText, groups, byPath, source) {
  const merged = mergeSegments(collectElementSegments(elNode, content));
  if (!merged.length) return null;

  const hasExpr = merged.some((s) => s.kind === 'expr');
  const hasStatic = merged.some((s) => s.kind === 'static' && s.text.trim());

  // 1. All-static multi-piece element (`<span>Subject: {'Dentistry'}</span>`, `<span>{'Subject: ' + 'Dentistry'}</span>`, `<p><strong>Subject:</strong> Dentistry</p>`)
  if (!hasExpr && hasStatic) {
    const full = merged.map((s) => s.text).join('').replace(/\s+/g, ' ').trim();
    const normOld = oldText.replace(/\s+/g, ' ').trim();
    if (full === normOld || full.toLowerCase() === normOld.toLowerCase()) {
      const allParts = merged.flatMap((s) => s.parts);
      if (allParts.length === 1 && (allParts[0].nodeType === 'StringLiteral' || allParts[0].nodeType === 'TemplateElement')) {
        const p = allParts[0];
        const at = { index: p.start, length: p.end - p.start };
        const rendered = newText ? renderFor(content, at, newText) : '';
        return replaceTextSpan(files, filePath, content, { index: at.index, length: at.length }, rendered);
      }
      if (!allParts.some((p) => p.insideChildTag) && elNode.openingElement && elNode.closingElement) {
        const start = elNode.openingElement.end;
        const end = elNode.closingElement.start;
        const rendered = newText ? renderFor(content, { index: start, length: end - start }, newText) : '';
        return replaceTextSpan(files, filePath, content, { index: start, length: end - start }, rendered);
      }
    }
    return null;
  }

  // 2. Mixed static + dynamic expression(s) (`Subject: {row.subject}`, `` `Subject: ${row.subject}` ``, `{row.rank}. {row.title}`)
  if (hasExpr && hasStatic) {
    const oldEntries = matchSegmentsToText(merged, oldText, { ignoreCase: false }) || matchSegmentsToText(merged, oldText, { ignoreCase: true });
    if (oldEntries) {
      const newEntries = newText
        ? (matchSegmentsToText(merged, newText, { ignoreCase: false }) || matchSegmentsToText(merged, newText, { ignoreCase: true }))
        : oldEntries.map((e) => (e.kind === 'expr' ? { ...e, value: '' } : { ...e }));
      if (newEntries) {
        const changedHoles = [];
        for (let i = 0; i < oldEntries.length; i += 1) {
          if (oldEntries[i].kind === 'expr' && oldEntries[i].value !== newEntries[i].value) {
            changedHoles.push({ seg: oldEntries[i].seg, oldVal: oldEntries[i].value, newVal: newEntries[i].value });
          }
        }
        if (changedHoles.length === 1 && changedHoles[0].oldVal) {
          const hole = changedHoles[0];
          const chosen = pickHoleEditHit(hole.oldVal, hole.seg.propKeys, groups, byPath, source);
          if (chosen) {
            const targetFile = byPath.get(chosen.path);
            const range = hole.newVal
              ? { index: chosen.at.index, length: chosen.at.length, text: renderFor(targetFile.content, chosen.at, hole.newVal) }
              : removalRange(targetFile.content, chosen.at);
            return replaceTextSpan(files, chosen.path, targetFile.content, range, range.text);
          }
        }
      } else if (oldEntries.filter((e) => e.kind === 'expr').length === 1 && merged.length === 2 && merged[0].kind === 'static' && merged[1].kind === 'expr') {
        // User changed the static prefix while preserving the dynamic suffix (`Subject: {row.subject}` -> `Topic: {row.subject}`)
        const oldVal = oldEntries[1].value;
        const normNew = newText.replace(/\s+/g, ' ').trim();
        if (oldVal && normNew.toLowerCase().endsWith(oldVal.toLowerCase()) && merged[0].parts.length === 1) {
          const nextPrefixRaw = normNew.slice(0, normNew.length - oldVal.length);
          const nextPrefix = nextPrefixRaw.trimEnd() + (/\s/.test(nextPrefixRaw.slice(-1)) || /\s$/.test(merged[0].text) ? ' ' : '');
          const p = merged[0].parts[0];
          if (p.nodeType === 'JSXText') {
            if (!/[{}<>\\`]/.test(nextPrefix)) {
              const lead = /^\s*/.exec(p.raw || '')[0];
              return replaceTextSpan(files, filePath, content, { index: p.start, length: p.end - p.start }, `${lead}${nextPrefix}`);
            }
          } else if (p.nodeType === 'TemplateElement') {
            const esc = nextPrefix.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
            return replaceTextSpan(files, filePath, content, { index: p.start, length: p.end - p.start }, esc);
          }
        }
      }
    }
  }

  // 3. Direct non-repeated safe single element (`<h1>{hero.heading}</h1>`, `<p>{formatText()}</p>`, or prefix+value replacement)
  if (source?.file === filePath && !(source?.repeatTotal > 1) && isSafeSelfContainedElement(elNode, parents)) {
    const start = elNode.openingElement.end;
    const end = elNode.closingElement.start;
    if (newText) {
      const rendered = renderFor(content, { index: start, length: end - start }, newText);
      return replaceTextSpan(files, filePath, content, { index: start, length: end - start }, rendered);
    }
    const outerAt = { index: start, length: end - start };
    const range = removalRange(content, outerAt);
    return replaceTextSpan(files, filePath, content, range, range.text);
  }
  return null;
}

function resolveAssembledEdit(files, groups, byPath, oldText, newText, source) {
  // 1. Prioritize the clicked JSX element at source.file : source.line
  if (source?.file && source?.line && byPath.get(source.file)?.content) {
    const clickedFile = byPath.get(source.file);
    const ast = parseSource(clickedFile.content);
    if (ast) {
      const candidates = [];
      walk(ast, (node, parents) => {
        if (node.type === 'JSXElement' && node.openingElement?.loc?.start?.line === source.line) {
          candidates.push({ node, parents });
        }
      });
      candidates.sort((a, b) => (a.node.end - a.node.start) - (b.node.end - b.node.start));
      for (const { node, parents } of candidates) {
        const edited = tryEditElementViaAst(files, source.file, clickedFile.content, node, parents, oldText, newText, groups, byPath, source);
        if (edited) return edited;
      }
    }
  }
  // 2. Scan files for matching assembled JSX templates / template literals even without exact source.line
  for (const group of groups) {
    for (const path of new Set(group)) {
      const file = byPath.get(path);
      if (!file || typeof file.content !== 'string' || /\.json$/i.test(path)) continue;
      const ast = parseSource(file.content);
      if (!ast) continue;
      const matches = [];
      walk(ast, (node, parents) => {
        if (node.type !== 'JSXElement') return;
        const merged = mergeSegments(collectElementSegments(node, file.content));
        if (!merged.length || !merged.some((s) => s.kind === 'static' && s.text.trim())) return;
        const m = matchSegmentsToText(merged, oldText, { ignoreCase: false }) || matchSegmentsToText(merged, oldText, { ignoreCase: true });
        if (m) matches.push({ node, parents });
      });
      matches.sort((a, b) => (a.node.end - a.node.start) - (b.node.end - b.node.start));
      for (const { node, parents } of matches) {
        const edited = tryEditElementViaAst(files, path, file.content, node, parents, oldText, newText, groups, byPath, { ...source, file: source?.file || path });
        if (edited) return edited;
      }
    }
  }
  return null;
}

/** The run's characters as the preview shows them (runs of space collapsed), each knowing which piece wrote it. */
function shownChars(run) {
  const chars = [];
  run.forEach((piece, owner) => {
    for (const ch of String(piece.value)) {
      const space = /\s/.test(ch);
      if (space && (!chars.length || chars[chars.length - 1].ch === ' ')) continue;
      chars.push({ ch: space ? ' ' : ch, owner });
    }
  });
  if (chars.length && chars[chars.length - 1].ch === ' ') chars.pop();
  return chars;
}

/** Words distinct enough to be looked up across the site. */
const searchable = (text) => String(text).length >= 8 || /\p{L}{3}/u.test(text);

const computedValue = (text) => new ValidationError(
  `“${text.slice(0, 60)}” is worked out by the site's code (a count or a formatted value), so there is no written text to change. Ask the AI to change how it is shown.`
);

/** A run with calculated parts, matched by its written words: each calculated part takes what stands between them. */
function withComputed(run, shownText) {
  if (!run.some((piece) => piece.unknown) || !run.some((piece) => !piece.unknown && /[\p{L}\p{N}]/u.test(piece.value))) return null;
  const pattern = run.map((piece) => (piece.unknown ? '(.*?)' : escapeRe(String(piece.value).replace(/\s+/g, ' ').trim()))).join('\\s*');
  const match = new RegExp(`^${pattern}$`).exec(shownText);
  if (!match) return null;
  let group = 1;
  return run.map((piece) => (piece.unknown ? { value: match[group++], computed: true } : piece));
}

/** Which pieces have to hold what, so that the run reads as `newText`. Returns a Map of piece number to its new value. */
function valuesFor(run, oldText, newText, repeated) {
  const changes = new Map();
  if (!newText) {
    // Clearing only the written words would leave the calculated part on screen and report success.
    if (run.some((piece) => piece.computed)) throw computedValue(oldText);
    // Text written in the element of a repeated card is shared by every card, so clearing one card leaves it.
    const data = run.map((piece, i) => i).filter((i) => run[i].file && !(repeated && run.length > 1 && (run[i].kind === 'jsx' || run[i].kind === 'template')));
    for (const i of data) changes.set(i, '');
    return changes;
  }
  const chars = shownChars(run);
  let prefix = 0;
  while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < oldText.length - prefix && suffix < newText.length - prefix && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix += 1;
  const end = oldText.length - suffix;
  let owners = [...new Set(chars.slice(prefix, end).map((item) => item.owner))];
  if (!owners.length) {
    const before = chars[prefix - 1];
    const after = chars[prefix];
    const pick = !before ? after : !after ? before : before.ch === ' ' ? after : before;
    owners = [pick.owner];
  }
  if (owners.some((owner) => run[owner].computed)) throw computedValue(oldText);
  if (owners.length === 1 && run[owners[0]].file) {
    const owner = owners[0];
    const first = chars.findIndex((item) => item.owner === owner);
    const last = chars.length - [...chars].reverse().findIndex((item) => item.owner === owner);
    const from = Math.min(first, prefix);
    const to = Math.max(last, end);
    const next = newText.slice(from, newText.length - (oldText.length - to));
    const raw = String(run[owner].value);
    const lead = /^\s*/.exec(raw)[0] && !/^\s/.test(next) ? ' ' : '';
    const tail = /\s*$/.exec(raw)[0] && !/\s$/.test(next) ? ' ' : '';
    changes.set(owner, next ? `${lead}${next}${tail}` : '');
    return changes;
  }
  // The change covers several values: keep the fixed words as anchors and read each value from between them.
  const fixed = (piece) => piece.kind === 'jsx' || piece.kind === 'template' || !piece.file;
  const pattern = run.map((piece) => (fixed(piece) ? escapeRe(String(piece.value).replace(/\s+/g, ' ').trim()) : '(.*?)')).join('\\s*');
  const match = new RegExp(`^${pattern}$`).exec(newText);
  if (match) {
    let group = 1;
    run.forEach((piece, i) => {
      if (fixed(piece)) return;
      const value = match[group].trim();
      group += 1;
      if (value !== collapse(piece.value)) changes.set(i, value);
    });
    if (changes.size) return changes;
  }
  const parts = run.map((piece) => collapse(piece.value)).filter(Boolean).map((part) => `“${part.slice(0, 40)}”`).join(' + ');
  throw new ValidationError(`This line is put together from separate values (${parts}). Change one of them at a time.`);
}

/** The new value of a traced piece, written the way its place in the source needs it. */
function writePiece(content, piece, value) {
  const raw = content.slice(piece.start, piece.end);
  if (!value) {
    const lead = raw.length - raw.trimStart().length;
    const at = { index: piece.start + (raw.trim() ? lead : 0), length: raw.trim().length };
    if (piece.kind === 'number') return { index: at.index, length: at.length, text: "''" };
    return removalRange(content, at);
  }
  const whole = (text) => ({ index: piece.start, length: piece.end - piece.start, text });
  if (/\.json$/i.test(piece.file)) return whole(piece.kind === 'number' && /^-?\d+(?:\.\d+)?$/.test(value) ? value : piece.kind === 'number' ? JSON.stringify(value) : JSON.stringify(value).slice(1, -1));
  if (piece.kind === 'jsx') {
    const lead = /^\s*/.exec(raw)[0];
    const tail = raw.trim() ? /\s*$/.exec(raw)[0] : '';
    // Characters that mean something to JSX are written as a string expression, which shows them as they are.
    if (/[{}<>]|&#?\w+;/.test(value)) return whole(`${lead}{${JSON.stringify(value)}}${tail}`);
    return whole(`${lead}${value.trim()}${tail}`);
  }
  if (piece.kind === 'number') return whole(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ? value : JSON.stringify(value));
  if (piece.kind === 'template') return whole(value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${'));
  const quote = content[piece.start - 1];
  if (piece.kind === 'attribute') return whole(value.replace(/&/g, '&amp;').split(quote).join(quote === '"' ? '&quot;' : '&apos;'));
  return whole(value.replace(/\\/g, '\\\\').split(quote).join(`\\${quote}`));
}

/** `{ id: 'Learn' }` shown as a tab's label and also compared by the code: rewriting it would break what refers to it. */
function assertNotIdentifier(content, piece) {
  const quote = content[piece.start - 1];
  if (piece.kind !== 'string' || !/\b(?:id|key|slug)\s*:\s*['"`]$/.test(content.slice(Math.max(0, piece.start - 20), piece.start))) return;
  const written = `${quote}${content.slice(piece.start, piece.end)}${quote}`;
  if (content.split(written).length > 2) {
    throw new ValidationError(`“${String(piece.value).slice(0, 60)}” is also the name the site's code uses for this item, so changing it here would break it. Ask the AI to rename it.`);
  }
}

const placeKey = (piece) => `${piece.file}:${piece.start}`;

/**
 * An element drawn several times shows one text per copy. A text that is data of ONE copy (its own record) is changed alone; text
 * written once in the template shows in every copy, so changing it would silently change all of them: that needs the owner's explicit
 * `all-instances`, which writes every copy's own value (and the shared template text once).
 */
function scopedChanges(chosen, pieceChanges, scope, oldText) {
  if (scope !== 'all-instances') {
    const others = new Set();
    chosen.element.copies.forEach((runs, copy) => { if (copy !== chosen.copy) runs.flat().forEach((piece) => { if (piece.file) others.add(placeKey(piece)); }); });
    const shared = pieceChanges.filter(({ piece }) => piece.file && others.has(placeKey(piece)));
    if (shared.length) {
      throw resolver.sharedTemplate(
        `“${String(oldText).slice(0, 60)}” is written once in the template that ${chosen.copies} items share, so changing it would change all of them. Choose to change all ${chosen.copies}, or edit the item's own data.`,
        { copies: chosen.copies, target: { file: shared[0].piece.file, repeated: true, change: 'jsx' } }
      );
    }
    return pieceChanges;
  }
  if (chosen.partial) throw new ValidationError('This text is partly calculated by the site, so it cannot be changed for every item at once.');
  // Every copy gets the same change in the same piece of its text: a value of its own record, or the template text they share (once).
  const merged = new Map();
  chosen.element.copies.forEach((runs) => {
    const run = chosen.flat ? runs.flat() : runs[chosen.runIndex];
    if (!run || run.length !== chosen.run.length) return;
    pieceChanges.forEach(({ piece, value }) => {
      const target = run[chosen.run.indexOf(piece)];
      if (target?.file && target.kind === piece.kind && !merged.has(placeKey(target))) merged.set(placeKey(target), { piece: target, value });
    });
  });
  return [...merged.values()];
}

/**
 * Edits by following the clicked element to the values it shows (see templateTextTrace). Null when the element cannot be followed,
 * so the caller searches for the words instead.
 */
function traceEdit(files, page, byPath, oldText, newText, source, scope = resolver.DEFAULT_SCOPE) {
  if (!source?.file || !source?.line || !byPath.get(source.file)) return null;
  const own = new Set(page?.componentPath && byPath.get(page.componentPath) ? pageDistinctness.reachableFiles(page.componentPath, byPath, REACHABLE_DEPTH) : []);
  // Other pages are not on screen, so what they pass to shared components is not what was clicked.
  const excluded = new Set(own.size ? files.map((file) => file.path).filter((path) => /^src\/pages\//.test(path) && !own.has(path) && path !== source.file) : []);
  const elements = createTracer(files, { excluded }).copiesAt(source.file, source.line, source.column);
  if (!elements) return null;
  const exact = [];
  const partial = [];
  let calculated = 0; // copies of the element that show nothing but calculated values
  for (const element of elements) {
    if (source.tag && /^[a-z]/.test(element.tag || '') && element.tag !== source.tag.toLowerCase()) continue;
    const { copies } = element;
    copies.forEach((runs, copy) => {
      if (runs.some((run) => run.every((piece) => piece.computed))) calculated = Math.max(calculated, copies.length);
      const candidates = runs.length > 1 ? [...runs, runs.flat()] : runs;
      candidates.forEach((run, runIndex) => {
        const found = { copy, copies: copies.length, unordered: runs.unordered, element, runIndex, flat: runs.length > 1 && runIndex === runs.length };
        if (!run.some((piece) => piece.unknown)) {
          if (shownChars(run).map((item) => item.ch).join('') === oldText) exact.push({ ...found, run });
        } else {
          const filled = withComputed(run, oldText);
          if (filled) partial.push({ ...found, run: filled, partial: true });
        }
      });
    });
  }
  const matches = exact.length ? exact : partial;
  if (!matches.length) return calculated ? { computed: true, copies: calculated, value: oldText } : null;
  const placeOf = (match) => match.run.map((piece) => `${piece.file}:${piece.start}`).join('|');
  let chosen = matches[0];
  if (new Set(matches.map(placeOf)).size > 1) {
    const position = [[source.srcIndex, source.srcTotal], [source.repeatIndex, source.repeatTotal]];
    chosen = null;
    for (const [index, total] of position) {
      if (!Number.isInteger(index) || chosen) continue;
      chosen = matches.find((match) => !match.unordered && match.copies === total && match.copy === index) || null;
    }
    if (!chosen) {
      const places = new Map();
      for (const match of matches) {
        const piece = match.run.find((item) => item.file && item.kind !== 'jsx') || match.run.find((item) => item.file);
        if (piece) places.set(`${piece.file}:${piece.start}`, { path: piece.file, at: { index: piece.start, length: piece.end - piece.start } });
      }
      if (places.size > 1) throw ambiguity([...places.values()], byPath, `These words are used in ${places.size} places. Which one do you want to change?`);
      chosen = matches[0];
    }
  }
  let changes;
  try { changes = valuesFor(chosen.run, oldText, newText, chosen.copies > 1); }
  catch (error) {
    const worked = chosen.run.filter((piece) => piece.computed).map((piece) => piece.value).join(' ');
    if (worked) return { computed: true, copies: chosen.copies, value: worked };
    throw error;
  }
  // A rewrite across the items of a .join() on a one-off element replaces the element's content instead of reshuffling the list.
  if (!changes.size || (changes.size > 1 && chosen.copies === 1 && chosen.run.some((piece) => !piece.file))) return null;
  let pieceChanges = [...changes].map(([i, value]) => ({ piece: chosen.run[i], value }));
  if (chosen.copies > 1) pieceChanges = scopedChanges(chosen, pieceChanges, scope, oldText);
  const edits = pieceChanges.map(({ piece, value }) => {
    assertNotIdentifier(byPath.get(piece.file).content, piece);
    return { path: piece.file, ...writePiece(byPath.get(piece.file).content, piece, value) };
  }).sort((a, b) => b.index - a.index);
  const contents = new Map();
  for (const edit of edits) {
    const content = contents.get(edit.path) ?? byPath.get(edit.path).content;
    contents.set(edit.path, `${content.slice(0, edit.index)}${edit.text}${content.slice(edit.index + edit.length)}`);
  }
  return { files: files.map((item) => (contents.has(item.path) ? { ...item, content: contents.get(item.path), blob: null } : item)), path: edits[0].path };
}

/**
 * Whether a found place is words (a string, template text or JSX text) and not code: a component or import name, an object key or a
 * comment can hold the same letters, and changing those breaks the site.
 */
function wordSpans(content) {
  const ast = parseSource(content);
  if (!ast) return null;
  const spans = [];
  walk(ast, (node, parents) => {
    const parent = parents[parents.length - 1];
    if (node.type === 'JSXText' || node.type === 'TemplateElement') spans.push([node.start, node.end]);
    if (node.type !== 'StringLiteral') return;
    if (/^(?:Import|ExportNamed|ExportAll)/.test(parent?.type || '')) return;
    if (parent?.type === 'ObjectProperty' && parent.key === node) return;
    spans.push([node.start, node.end]);
  });
  return spans;
}

function onlyWords(hits, byPath) {
  const cache = new Map();
  return hits.filter((hit) => {
    if (/\.json$/i.test(hit.path)) return true;
    if (!cache.has(hit.path)) cache.set(hit.path, wordSpans(byPath.get(hit.path).content));
    const spans = cache.get(hit.path);
    return !spans || spans.some(([start, end]) => hit.at.index >= start && hit.at.index < end);
  });
}

function applyEdit(files, page, oldText, newText, source = null, scope = resolver.DEFAULT_SCOPE) {
  resolver.cleanScope(scope);
  // The selected item is named by its key (the data record's own id); the positions the preview counted are used only without one.
  source = keyedSource(files, page, source);
  const { byPath, groups } = fileGroupsFor(files, page, source);
  const traced = traceEdit(files, page, byPath, oldText, newText, source, scope);
  if (traced?.computed) {
    // Searching the site for a short calculated value (a "1" or "$0") would change something unrelated. A single element
    // showing it can have it replaced by written text; longer words are still searched for below.
    if (!searchable(traced.value)) {
      const written = traced.copies === 1 ? resolveAssembledEdit(files, groups, byPath, oldText, newText, source) : null;
      if (written?.path === source.file) return written;
      throw computedValue(oldText);
    }
  } else if (traced) return traced;
  // A bare number or symbol is only changed where it was clicked: the same one elsewhere in the site is something else.
  const here = !searchable(oldText) && source?.file && source?.line && byPath.get(source.file) ? source : null;
  for (const ignoreCase of [false, true]) {
    for (const group of groups) {
      const hits = [];
      for (const path of new Set(group)) {
        const file = byPath.get(path);
        if (!file || typeof file.content !== 'string') continue;
        for (const at of occurrences(file.content, oldText, { ignoreCase })) hits.push({ path, at });
      }
      const near = (hit) => {
        const below = byPath.get(hit.path).content.slice(0, hit.at.index).split('\n').length - here.line;
        return hit.path === here.file && below >= 0 && below <= 3;
      };
      const words = onlyWords(here ? hits.filter(near) : hits, byPath);
      if (!words.length) continue;
      const found = words.length > 1 ? narrow(words, byPath, source) : words;
      const chosen = found.length > 1 ? clickedHit(found, byPath, source) : found[0];
      if (!chosen) throw ambiguity(found, byPath, `These words are used in ${found.length} places. Which one do you want to change?`);
      const { path, at } = chosen;
      const file = byPath.get(path);
      const range = newText ? { index: at.index, length: at.length, text: renderFor(file.content, at, newText) } : removalRange(file.content, at);
      return replaceTextSpan(files, path, file.content, range, range.text);
    }
  }
  const assembled = resolveAssembledEdit(files, groups, byPath, oldText, newText, source);
  if (assembled) return assembled;
  throw new ValidationError(
    source?.file && source?.line
      ? `Could not map “${oldText.slice(0, 60)}” at ${source.file}:${source.line} to a static source value (it may be computed dynamically inside a repeated expression).`
      : `Could not find an editable source match for “${oldText.slice(0, 60)}” in this site.`
  );
}

/** The preview's positions replaced by the item's place in its list, found from its key. The source itself when there is no key. */
function keyedSource(files, page, source) {
  if (!source?.identity?.itemKey) return source;
  const item = require('./templateElementEditor').itemOfSource(files, page, source);
  if (!item) return source;
  if (item.by === 'key') return { ...source, srcIndex: item.index, srcTotal: item.total, repeatIndex: item.index, repeatTotal: item.total };
  if (item.by === 'missing') throw resolver.ambiguous(`The selected item (${source.identity.itemKey}) is not in this list any more: the website changed since it was selected.`);
  if (item.by === 'duplicate') throw resolver.ambiguous(`${item.indexes.length} items of this list have the key “${source.identity.itemKey}”, so which one was selected cannot be told.`, { candidates: item.indexes });
  return source;
}

/**
 * The default edit: ONLY the clicked rendered instance changes. The words are first followed to where they are written (a prop at the
 * place that uses a component, a data record, plain text of the page). When that would reach other pages through a shared component, or
 * the words are written once in a template that several instances share, the instance gets an override of its own instead.
 */
function editInstance(files, page, from, to, clicked, others) {
  const editor = require('./templateElementEditor');
  const options = { otherPages: others };
  const plain = editor.instanceText(files, page, from, to, clicked, options);
  if (plain) return plain;
  let normal = null;
  let failure = null;
  try { normal = applyEdit(files, page, from, to, clicked, resolver.DEFAULT_SCOPE); } catch (error) { failure = error; }
  const before = new Map(files.map((file) => [file.path, file.content]));
  const touched = normal ? normal.files.filter((file) => before.get(file.path) !== file.content).map((file) => file.path) : [];
  if (normal && !editor.reachesOtherPages(files, page, touched, others)) return normal;
  if (failure && failure.code !== 'SHARED_TEMPLATE') throw failure;
  const wrapped = editor.instanceText(files, page, from, to, clicked, { ...options, wrapExpressions: true });
  if (wrapped) return wrapped;
  if (failure) throw failure;
  return normal;
}

async function editText({ user, siteId, pageId, oldText, newText, source = null, scope, expectedRevision }) {
  const from = String(oldText ?? '').replace(/\s+/g, ' ').trim();
  const to = String(newText ?? '').replace(/\s+/g, ' ').trim();
  if (!from) throw new ValidationError('Click a text in the preview first.');
  if (from.length > MAX_TEXT || to.length > MAX_TEXT) throw new ValidationError(`Text is limited to ${MAX_TEXT} characters.`);
  if (from === to) return { changed: false, path: null };
  const { site, page } = await getPage(user, siteId, pageId);
  return trackProjectEdit(site.projectId, async () => {
    await assertNoRunningJob(site._id, page._id);
    const clicked = cleanSource(source);
    const mode = resolver.cleanScope(scope);
    const others = mode === 'single-instance' && clicked?.file ? await require('../../models/TemplatePage').find({ siteId: site._id, _id: { $ne: page._id } }).select('name route componentPath').lean() : [];
    const change = await changeFiles(site, (files) => (mode === 'single-instance' && clicked?.file ? editInstance(files, page, from, to, clicked, others) : applyEdit(files, page, from, to, clicked, mode)), { expectedRevision });
    if (!change.changed.length) return { changed: false, path: null };
    const instruction = to ? `Edited text on ${page.name}: "${from.slice(0, 60)}" -> "${to.slice(0, 60)}"` : `Deleted the text "${from.slice(0, 60)}" on ${page.name}`;
    return commitTextChange({ site, user, change, instruction, page });
  });
}

/**
 * The children of the JSX element that starts on the given line (what the owner clicked), as { index, length } in the file.
 * Used when the clicked text is not written in the JSX (it is a value such as {site.name}), so the element's content is linked instead.
 */
function elementChildren(content, line) {
  const ast = parseSource(content);
  if (ast) {
    let picked = null;
    walk(ast, (node) => {
      if (node.type === 'JSXElement' && node.openingElement?.loc?.start?.line === line && node.closingElement) {
        if (!picked || (node.end - node.start) < (picked.end - picked.start)) picked = node;
      }
    });
    if (picked) {
      return {
        index: picked.openingElement.end,
        length: picked.closingElement.start - picked.openingElement.end,
        outer: { index: picked.start, length: picked.end - picked.start }
      };
    }
  }
  const lines = content.split('\n');
  if (line < 1 || line > lines.length) return null;
  let from = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
  const tagAt = /<([A-Za-z][\w.]*)/g;
  tagAt.lastIndex = from;
  const tag = tagAt.exec(content);
  if (!tag || tag.index > from + lines[line - 1].length + 200) return null;
  let i = tag.index + tag[0].length;
  let depth = 0;
  let quote = '';
  for (; i < content.length; i += 1) {
    const ch = content[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { if (depth > 0 || true) quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '>' && depth === 0) break;
  }
  if (i >= content.length || content[i - 1] === '/') return null;
  const start = i + 1;
  const name = tag[1].replace(/\./g, '\\.');
  const re = new RegExp(`<(/?)${name}(?=[\\s>/])`, 'g');
  re.lastIndex = start;
  let level = 1;
  let m;
  while ((m = re.exec(content))) {
    if (m[1]) level -= 1;
    else if (!/\/>$/.test(content.slice(m.index, content.indexOf('>', m.index) + 1))) level += 1;
    if (level === 0) {
      const inner = content.slice(start, m.index);
      if (!inner.trim() || /^\s*<a[\s>]/.test(inner)) return null;
      const lead = inner.length - inner.trimStart().length;
      const end = content.indexOf('>', m.index) + 1;
      return { index: start + lead, length: inner.trim().length, outer: { index: tag.index, length: end - tag.index } };
    }
  }
  return null;
}

/** The place in the source that holds this text and can carry a link: the clicked one when it appears several times. */
function locate(files, page, text, source = null) {
  const { byPath, groups } = fileGroupsFor(files, page, source);
  const [, pageFiles, siteFiles] = groups;
  const allowed = source?.file ? new Set(groups[0]) : null;
  for (const variant of [{ ignoreCase: false }, { ignoreCase: true }, { ignoreCase: false, links: true }]) {
    for (const group of [pageFiles, siteFiles]) {
      const hits = [];
      for (const path of new Set(group)) {
        const file = byPath.get(path);
        if (!file || typeof file.content !== 'string') continue;
        if (allowed && !allowed.has(path)) continue;
        for (const at of occurrences(file.content, text, variant)) hits.push({ path, at });
      }
      if (!hits.length) continue;
      const found = hits.length > 1 ? narrow(hits, byPath, source) : hits;
      const chosen = found.length > 1 ? clickedHit(found, byPath, source) : found[0];
      if (!chosen) {
        // Several places with the same text: prefer the ones written in JSX over strings in data files.
        throw ambiguity(found, byPath, `These words are used in ${found.length} places. Which one should get the link?`);
      }
      return { ...chosen, file: byPath.get(chosen.path) };
    }
  }
  // Not written verbatim in the page's JSX (e.g. {site.name} or Subject: {row.subject}): link the clicked element's children directly.
  const own = source?.file ? byPath.get(source.file) : null;
  const children = own && typeof own.content === 'string' && source?.line ? elementChildren(own.content, source.line) : null;
  if (children) return { path: own.path, at: children, file: own, element: true };
  throw new ValidationError(`Could not find a linkable source element for “${text.slice(0, 60)}”.`);
}

/** A safe address: web, mail, phone, a page of the site or a place on the page. Anything else is refused. */
function cleanUrl(raw) {
  const url = String(raw ?? '').trim();
  if (!url) return '';
  if (url.length > 2000 || /[\s"'`{}<>\\]/.test(url)) throw new ValidationError('That address has characters that can\'t be used in a link.');
  if (/^(?:https?:\/\/|mailto:|tel:|\/|#|\?|\.{1,2}\/)/i.test(url)) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) throw new ValidationError('Links can start with https://, mailto:, tel:, / or #.');
  // A word with no dot (about, programmes/medicine) is a page of this site, not a web address.
  if (!/^[^/?#]*\./.test(url)) return `/${url}`;
  return `https://${url}`;
}

/** The object literal `{ ... }` that holds the data-file string at `index`: { open, close } in the file, or null. */
function objectBounds(content, index) {
  let open = -1;
  let depth = 0;
  let quote = '';
  const startScan = ['\'', '"', '`'].includes(content[index - 1]) ? index - 2 : index - 1;
  for (let i = startScan; i >= Math.max(0, index - 800); i -= 1) {
    const ch = content[i];
    if (quote) { if (ch === quote && content[i - 1] !== '\\') quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '}') depth += 1;
    else if (ch === '{') { if (depth === 0) { open = i; break; } depth -= 1; }
  }
  if (open < 0) return null;
  let close = -1;
  depth = 1;
  quote = '';
  for (let i = open + 1; i < Math.min(content.length, open + 1200); i += 1) {
    const ch = content[i];
    if (quote) { if (ch === '\\') { i += 1; continue; } if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) { close = i; break; } }
  }
  return close < 0 ? null : { open, close };
}

const LINK_PROP = /\b(href|to|url|link|path)\s*:\s*(['"])([^'"]*)\2/;

/**
 * Sets, adds or removes the address of ONE item of a list written in a data file (a text that is rendered by .map()).
 * With a url: the item's own href/to/url property is changed, or `href` is added to this item only. With an empty url the property is removed.
 * Returns { content, key, added } (key: the property that holds the shown text), or null when the object cannot be found.
 */
function setObjectLink(content, index, url) {
  const box = objectBounds(content, index);
  if (!box) return null;
  const obj = content.slice(box.open, box.close + 1);
  const prop = LINK_PROP.exec(obj);
  const before = obj.slice(0, index - box.open);
  const keyHit = /([A-Za-z_$][\w$]*)\s*:\s*['"`]?$/.exec(before);
  const key = keyHit ? keyHit[1] : '';
  let replaced;
  let added = false;
  if (url) {
    if (prop) replaced = obj.replace(prop[0], `${prop[1]}: ${prop[2]}${url}${prop[2]}`);
    else { replaced = obj.replace(/[\s,]*\}$/, `, href: '${url}' }`); added = true; }
  } else {
    if (!prop) return { content, key, added: false, missing: true };
    replaced = obj.replace(new RegExp(`\\s*${prop[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*,?`), (m) => (/^\s*\n/.test(m) ? '' : ' ')).replace(/,(\s*)\}$/, '$1}');
  }
  return { content: `${content.slice(0, box.open)}${replaced}${content.slice(box.close + 1)}`, key, added, prop: prop ? prop[1] : 'href' };
}

/** In the JSX that draws a list, shows `{item.key}` as a link when this item has an href (so an added href really makes a link). */
function linkListText(content, key, prop = 'href') {
  if (!key) return content;
  const re = new RegExp(`\\{\\s*([A-Za-z_$][\\w$]*)\\.${key}\\s*\\}`, 'g');
  return content.replace(re, (whole, v, at) => {
    // Not the value of an attribute (key={item.label}), and not already inside a link.
    if (/=\s*$/.test(content.slice(Math.max(0, at - 6), at))) return whole;
    const open = enclosingOpenTag(content, at);
    if (open && /^(?:a|Link|NavLink|button)$/.test(open.tagName)) return whole;
    return `{${v}.${prop} ? <a href={${v}.${prop}} {...(/^https?:/i.test(${v}.${prop}) ? { target: '_blank', rel: 'noopener noreferrer' } : {})} className="underline underline-offset-2">{${v}.${key}}</a> : ${v}.${key}}`;
  });
}

/** After an item lost its address: a router link that read it still needs something to point to. */
function keepRouterTarget(content, prop) {
  return content.replace(new RegExp(`\\bto=\\{\\s*([A-Za-z_$][\\w$]*)\\.${prop}\\s*\\}`, 'g'), (whole, v) => `to={${v}.${prop} || '#'}`);
}

/** Finds an enclosing `<a|Link|NavLink>` around `[innerStart, innerEnd]`, climbing through simple inline wrapper tags. */
function enclosingLink(source, innerStart, innerEnd) {
  let start = innerStart;
  let end = innerEnd;
  for (let depth = 0; depth < 6; depth += 1) {
    const open = enclosingOpenTag(source, start);
    if (!open) return enclosingLinkTag(source, innerStart, innerEnd);
    if (/^(?:a|Link|NavLink)$/.test(open.tagName)) {
      const close = matchingCloseTag(source, open.tagName, open.end);
      if (!close || close.index < end) return null;
      const rest = source.slice(open.end, start) + source.slice(end, close.index);
      if (!/<(?:a|Link|NavLink)(?=[\s>])/.test(rest)) return { open, close };
      return null;
    }
    const immediateClose = new RegExp(`^\\s*</${open.tagName.replace(/\./g, '\\.')}\\s*>`).exec(source.slice(end));
    if (!immediateClose) return enclosingLinkTag(source, innerStart, innerEnd);
    start = open.index;
    end += immediateClose[0].length;
  }
  return enclosingLinkTag(source, innerStart, innerEnd);
}

/**
 * Makes a text (or a part of it) a link, changes where an existing link goes, or removes the link (empty url).
 * Only text written in the page's JSX can hold a link; a text from a data file cannot.
 */
function applyLink(files, page, text, part, url, source = null, options = {}) {
  const hit = locate(files, page, text, source);
  const { content } = hit.file;
  const { at } = hit;
  if (hit.element) return applyLinkAt(files, hit.path, content, at, part, text, url, options);
  const quoted = ['\'', '"', '`'].includes(content[at.index - 1]) && content[at.index - 1] === content[at.index + at.length];
  if (quoted) {
    // The text is a string in a data file or a prop: link the clicked element's content instead.
    const own = source?.file ? byPathOf(files, source.file) : null;
    const nearMap = own && source?.line ? /\.map\s*\(/.test(own.content.split('\n').slice(Math.max(0, source.line - 25), source.line).join('\n')) : false;
    if (nearMap) {
      // One item of a list: its own address is written into (or taken out of) the list's data, so no other item changes. Only the whole text can carry it.
      const done = setObjectLink(content, at.index, url);
      if (!done) throw new ValidationError('The list item of this text could not be found in its data.');
      if (done.missing) throw new ValidationError('This text has no link to remove.');
      let nextFiles = files.map((item) => (item.path === hit.path ? { ...item, content: done.content, blob: null } : item));
      nextFiles = nextFiles.map((item) => {
        if (item.path !== own.path || typeof item.content !== 'string') return item;
        const reads = new RegExp(`\\.${done.prop}\\b`).test(item.content);
        const jsx = url ? (reads ? item.content : linkListText(item.content, done.key, done.prop)) : keepRouterTarget(item.content, done.prop);
        return jsx === item.content ? item : { ...item, content: jsx, blob: null };
      });
      return { files: nextFiles, path: hit.path, wholeOnly: Boolean(part && part !== text) };
    }
    const children = own && source?.line ? elementChildren(own.content, source.line) : null;
    if (!children) throw new ValidationError(`Could not find a linkable JSX element for “${text.slice(0, 60)}”.`);
    return applyLinkAt(files, own.path, own.content, children, part, text, url, options);
  }
  return applyLinkAt(files, hit.path, content, at, part, text, url, options);
}

const byPathOf = (files, path) => files.find((file) => file.path === path && typeof file.content === 'string');

function applyLinkAt(files, filePath, content, at, part, text, url, options = {}) {
  // A clicked element that is the only thing inside a link (the logo's name inside its home link): that link is the one to change.
  if (at.outer && enclosingOpenTag(content, at.outer.index)?.tagName?.match(/^(?:a|Link|NavLink)$/) && /^\s*<\/(?:a|Link|NavLink)\s*>/.test(content.slice(at.outer.index + at.outer.length))) at = at.outer;
  const whole = !part || part === text;
  const foundLink = enclosingLink(content, at.index, at.index + at.length);
  let next;
  if (foundLink) {
    const { open, close } = foundLink;
    if (!url) {
      const inner = content.slice(open.end, close.index);
      const unwrapped = inner.includes('\n') ? inner.replace(/^\s*\n\s*|\s*\n\s*$/g, '') : inner;
      next = `${content.slice(0, open.index)}${unwrapped}${content.slice(close.end)}`;
    } else {
      const external = /^(?:https?:)?\/\//i.test(url);
      const blank = options.newTab === undefined ? external : Boolean(options.newTab);
      const attrs = open.attrs || '';
      if (open.tagName === 'a' || external || blank) {
        // A plain anchor (also used instead of a router Link for outside addresses, which the router cannot open).
        let nextAttrs = attrs.replace(/\s(?:to|href)=(?:"[^"]*"|'[^']*'|\{[^}]*\})/, '').replace(/\s(?:target|rel)=(?:"[^"]*"|'[^']*'|\{[^}]*\})/g, '');
        nextAttrs = ` href="${url}"${blank ? ' target="_blank" rel="noopener noreferrer"' : ''}${nextAttrs}`;
        next = `${content.slice(0, open.index)}<a${nextAttrs}>${content.slice(open.end, close.index)}</a>${content.slice(close.end)}`;
      } else {
        const existing = /\b(?:href|to)=("[^"]*"|'[^']*'|\{[^}]*\})/.exec(attrs);
        const newAttrs = existing ? attrs.replace(existing[0], existing[0].split('=')[0] + `="${url}"`) : `${attrs} to="${url}"`;
        next = `${content.slice(0, open.index)}<${open.tagName}${newAttrs}>${content.slice(open.end)}`;
      }
    }
  } else {
    if (!url) throw new ValidationError('This text has no link to remove.');
    let start = at.index;
    let length = at.length;
    if (!whole) {
      const region = content.slice(at.index, at.index + at.length);
      let found = occurrences(region, part);
      // Part of a word was highlighted: it is found as plain letters instead.
      if (!found.length) { const plain = occurrences(region, part, { ignoreCase: true }); found = plain.length ? plain : (region.includes(part) ? [{ index: region.indexOf(part), length: part.length }] : []); }
      // The same words may appear more than once: the editor says which of them was highlighted (0 = the first).
      const which = Number.isInteger(options.partIndex) && options.partIndex >= 0 && options.partIndex < found.length ? found[options.partIndex] : (found.length === 1 ? found[0] : null);
      if (!which) throw new ValidationError(found.length ? 'These words appear more than once in this text and the one you selected could not be told apart. Select a longer part of the text.' : 'The selected words could not be found in this text.');
      start = at.index + which.index;
      length = which.length;
    }
    const target = (options.newTab === undefined ? /^(?:https?:)?\/\//i.test(url) : Boolean(options.newTab)) ? ' target="_blank" rel="noopener noreferrer"' : '';
    next = `${content.slice(0, start)}<a href="${url}"${target} className="underline underline-offset-2">${content.slice(start, start + length)}</a>${content.slice(start + length)}`;
  }
  return { files: files.map((item) => (item.path === filePath ? { ...item, content: next, blob: null } : item)), path: filePath };
}

/**
 * Several typed texts and links, applied one after the other to the same files in memory (nothing is written here). The first one that
 * cannot be placed stops the whole batch; the error says which item it was, so the editor can show it and keep every change.
 */
function applyTextBatch(files, page, { texts = [], links = [], scope, others = [] } = {}) {
  let current = files;
  let path = null;
  const note = (error, item) => { if (error && typeof error === 'object') error.details = { ...(error.details || {}), item }; return error; };
  texts.forEach((item) => {
    const from = String(item?.oldText ?? '').replace(/\s+/g, ' ').trim();
    const to = String(item?.newText ?? '').replace(/\s+/g, ' ').trim();
    if (!from) throw new ValidationError('Click a text in the preview first.');
    if (from.length > MAX_TEXT || to.length > MAX_TEXT) throw new ValidationError(`Text is limited to ${MAX_TEXT} characters.`);
    if (from === to) return;
    const clicked = cleanSource(item.source);
    const mode = resolver.cleanScope(item.scope ?? scope);
    try {
      const done = mode === 'single-instance' && clicked?.file ? editInstance(current, page, from, to, clicked, others) : applyEdit(current, page, from, to, clicked, mode);
      current = done.files;
      path = done.path || path;
    } catch (error) { throw note(error, { kind: 'text', id: item.id, text: from, next: to }); }
  });
  links.forEach((item) => {
    const from = String(item?.text ?? '').replace(/\s+/g, ' ').trim();
    const piece = String(item?.part ?? '').replace(/\s+/g, ' ').trim();
    if (!from) throw new ValidationError('Click a text in the preview first.');
    if (piece && !from.includes(piece)) throw new ValidationError('The selected words are not part of this text.');
    try {
      const done = applyLink(current, page, from, piece, cleanUrl(item.url), cleanSource(item.source), { partIndex: Number.isInteger(item.partIndex) ? item.partIndex : undefined, newTab: typeof item.newTab === 'boolean' ? item.newTab : undefined });
      current = done.files;
      path = done.path || path;
    } catch (error) { throw note(error, { kind: 'link', text: from }); }
  });
  return { files: current, path };
}

async function setLink({ user, siteId, pageId, text, part, url, source = null }) {
  const from = String(text ?? '').replace(/\s+/g, ' ').trim();
  const piece = String(part ?? '').replace(/\s+/g, ' ').trim();
  if (!from) throw new ValidationError('Click a text in the preview first.');
  if (from.length > MAX_TEXT || piece.length > MAX_TEXT) throw new ValidationError(`Text is limited to ${MAX_TEXT} characters.`);
  if (piece && !from.includes(piece)) throw new ValidationError('The selected words are not part of this text.');
  const address = cleanUrl(url);
  const { site, page } = await getPage(user, siteId, pageId);
  return trackProjectEdit(site.projectId, async () => {
    await assertNoRunningJob(site._id, page._id);
    const clicked = cleanSource(source);
    const change = await changeFiles(site, (files) => applyLink(files, page, from, piece, address, clicked));
    if (!change.changed.length) return { changed: false, path: null };
    const instruction = address ? `Linked "${(piece || from).slice(0, 60)}" to ${address.slice(0, 120)} on ${page.name}` : `Removed the link from "${from.slice(0, 60)}" on ${page.name}`;
    return commitTextChange({ site, user, change, instruction, page });
  });
}

module.exports = { editText, editInstance, setLink, applyTextBatch, applyEdit, applyLink, occurrences, patternFor, waitForActiveEdits, trackProjectEdit, commitTextChange };
