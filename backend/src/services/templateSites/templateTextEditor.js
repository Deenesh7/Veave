/**
 * Saves one text the owner edited directly in the preview. The browser sends the text as it was shown and the new text; this finds
 * that exact text in the site's source (JSX text or a string in a data file), replaces it, and records a revision. It never guesses:
 * a text that is not written in the source (it is built from other values) or that appears more than once is refused with a reason,
 * unless the preview reported the exact file and line of the clicked element (component identity), which says which one it is.
 */
const TemplateRevision = require('../../models/TemplateRevision');
const pageDistinctness = require('../ai/pageDistinctness');
const store = require('./siteFileStore');
const { getPage, idOf } = require('./templateSiteService');
const { assertNoRunningJob, changeFiles, undoFiles, bumpSite, cleanSource } = require('./templatePageService');
const { ValidationError, ConflictError } = require('../../utils/errors');

const SOURCE = /\.(?:jsx?|tsx?)$/i;
const MAX_TEXT = 2000;
const escapeRe = (ch) => ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** A pattern for the text as it may be written in source: any whitespace run, and the usual spellings of quotes and ampersands. */
function patternFor(text) {
  const parts = text.trim().split(/\s+/).map((word) => Array.from(word).map((ch) => {
    if (ch === "'" || ch === '\u2019') return "(?:'|\\\\'|&apos;|&#39;|\u2019)";
    if (ch === '"') return '(?:"|\\\\"|&quot;)';
    if (ch === '&') return '(?:&amp;|&)';
    return escapeRe(ch);
  }).join(''));
  return new RegExp(parts.join('\\s+'), 'g');
}

const isWordChar = (ch) => /[A-Za-z0-9]/.test(ch || '');

/** Occurrences of the text that stand on their own (not inside a longer word). */
function occurrences(source, text) {
  const found = [];
  const re = patternFor(text);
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
 * A text the owner deleted completely: when it is all that its element holds (<h2>Text</h2>), the element goes with it, so no empty
 * block is left behind. A text inside a quoted string, or in an element with other content, is just emptied.
 */
function removalRange(source, at) {
  const quoted = ['\'', '"', '`'].includes(source[at.index - 1]) && source[at.index - 1] === source[at.index + at.length];
  if (quoted) return { index: at.index, length: at.length, text: '' };
  const before = source.slice(0, at.index);
  const open = /<([A-Za-z][\w.]*)(?:\s[^<>]*)?>\s*$/.exec(before);
  const close = open ? new RegExp(`^\\s*</${open[1].replace(/\./g, '\\.')}\\s*>`).exec(source.slice(at.index + at.length)) : null;
  if (open && close && !/\/\s*>$/.test(open[0])) {
    const start = open.index;
    const lead = /[ \t]*\n?[ \t]*$/.exec(source.slice(0, start))[0];
    return { index: start - lead.length, length: at.index + at.length + close[0].length - (start - lead.length), text: lead.includes('\n') ? '' : lead };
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
  if (!source?.file || !source?.line) return null;
  const lineOf = (path, index) => byPath.get(path).content.slice(0, index).split('\n').length;
  const below = hits
    .filter((hit) => hit.path === source.file)
    .map((hit) => ({ hit, distance: lineOf(hit.path, hit.at.index) - source.line }))
    .filter((entry) => entry.distance >= 0 && entry.distance <= MAX_LINES_BELOW_TAG)
    .sort((a, b) => a.distance - b.distance);
  return below.length ? below[0].hit : null;
}


const QUOTES = ['\'', '"', '`'];

/** Written as a text the visitor can see: a quoted string, or text between JSX tags. Not a name, a call or a comment. */
function isVisibleText(content, at) {
  const before = content[at.index - 1];
  const after = content[at.index + at.length];
  const lineStart = content.lastIndexOf('\n', at.index - 1) + 1;
  const lineText = content.slice(lineStart, content.indexOf('\n', at.index) === -1 ? undefined : content.indexOf('\n', at.index)).trim();
  if (/^(?:\/\/|\/\*|\*)/.test(lineText)) return false;
  if (QUOTES.includes(before) && before === after) return true;
  const left = /(\S)\s*$/.exec(content.slice(Math.max(0, at.index - 40), at.index));
  const right = /^\s*(\S)/.exec(content.slice(at.index + at.length, at.index + at.length + 40));
  return Boolean(left && right && left[1] === '>' && (right[1] === '<' || right[1] === '{'));
}

/** Is the position inside the [ ... ] list that belongs to the property `key` (for example nav: [ ... ])? */
function insideList(content, index, key) {
  const re = new RegExp(`\\b${key}\\s*:\\s*\\[`, 'g');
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

function applyEdit(files, page, oldText, newText, source = null) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pageFiles = pageDistinctness.reachableFiles(page.componentPath, byPath, 3).filter((path) => SOURCE.test(path));
  const siteFiles = files.filter((file) => /\.(?:jsx?|tsx?|json)$/i.test(file.path) && /^src\//.test(file.path) && file.encoding !== 'base64').map((file) => file.path);
  // What the clicked element's own component reads from comes first: the words it shows are written there.
  const ownFiles = source?.file && byPath.get(source.file) ? [...pageDistinctness.reachableFiles(source.file, byPath, 3), ...(source.trail || []).flatMap((item) => [item.file, item.usageFile]).filter(Boolean)].filter((path) => /\.(?:jsx?|tsx?|json)$/i.test(path)) : [];
  for (const group of [ownFiles, pageFiles, siteFiles]) {
    const hits = [];
    for (const path of new Set(group)) {
      const file = byPath.get(path);
      if (!file || typeof file.content !== 'string') continue;
      for (const at of occurrences(file.content, oldText)) hits.push({ path, at });
    }
    if (!hits.length) continue;
    const found = hits.length > 1 ? narrow(hits, byPath, source) : hits;
    const chosen = found.length > 1 ? clickedHit(found, byPath, source) : found[0];
    if (!chosen) throw ambiguity(found, byPath, `These words are used in ${found.length} places. Which one do you want to change?`);
    const { path, at } = chosen;
    const file = byPath.get(path);
    const range = newText ? { index: at.index, length: at.length, text: renderFor(file.content, at, newText) } : removalRange(file.content, at);
    const content = `${file.content.slice(0, range.index)}${range.text}${file.content.slice(range.index + range.length)}`;
    return { files: files.map((item) => (item.path === path ? { ...item, content } : item)), path };
  }
  throw new ValidationError('This text comes from the site\'s content, so it can\'t be edited by hand here. Ask the AI to change it instead.');
}

async function editText({ user, siteId, pageId, oldText, newText, source = null }) {
  const from = String(oldText ?? '').replace(/\s+/g, ' ').trim();
  const to = String(newText ?? '').replace(/\s+/g, ' ').trim();
  if (!from) throw new ValidationError('Click a text in the preview first.');
  if (from.length > MAX_TEXT || to.length > MAX_TEXT) throw new ValidationError(`Text is limited to ${MAX_TEXT} characters.`);
  if (from === to) return { changed: false, path: null };
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const clicked = cleanSource(source);
  const change = await changeFiles(site, (files) => applyEdit(files, page, from, to, clicked));
  if (!change.changed.length) return { changed: false, path: null };
  try {
    const updated = await bumpSite(site._id);
    await TemplateRevision.create({
      siteId: site._id, pageId: null, userId: idOf(user), number: updated.revision, kind: 'text-edit',
      instruction: to ? `Edited text on ${page.name}: "${from.slice(0, 60)}" -> "${to.slice(0, 60)}"` : `Deleted the text "${from.slice(0, 60)}" on ${page.name}`, files: change.changed, before: change.previous, siteRevision: updated.revision
    });
  } catch (error) {
    await undoFiles(site, change);
    throw error;
  }
  return { changed: true, path: change.extra.path };
}

/**
 * The children of the JSX element that starts on the given line (what the owner clicked), as { index, length } in the file.
 * Used when the clicked text is not written in the JSX (it is a value such as {site.name}), so the element's content is linked instead.
 */
function elementChildren(content, line) {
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
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pageFiles = pageDistinctness.reachableFiles(page.componentPath, byPath, 3).filter((path) => SOURCE.test(path));
  const siteFiles = files.filter((file) => /\.(?:jsx?|tsx?|json)$/i.test(file.path) && /^src\//.test(file.path) && file.encoding !== 'base64').map((file) => file.path);
  // Only files that can have given the clicked element its text: its own file, what it imports, and where it was used with its props.
  const allowed = source?.file ? new Set([
    ...pageDistinctness.reachableFiles(source.file, byPath, 3),
    ...(source.trail || []).flatMap((item) => [item.file, item.usageFile]).filter(Boolean)
  ]) : null;
  for (const group of [pageFiles, siteFiles]) {
    const hits = [];
    for (const path of new Set(group)) {
      const file = byPath.get(path);
      if (!file || typeof file.content !== 'string') continue;
      if (allowed && !allowed.has(path)) continue;
      for (const at of occurrences(file.content, text)) hits.push({ path, at });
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
  // Not written in the page's JSX at all (a value such as {site.name}): the clicked element itself carries the link.
  const own = source?.file ? byPath.get(source.file) : null;
  const children = own && typeof own.content === 'string' ? elementChildren(own.content, source.line) : null;
  if (children) return { path: own.path, at: children, file: own, element: true };
  throw new ValidationError('This text comes from the site\'s content, so a link can\'t be added by hand here. Ask the AI to add it instead.');
}

/** A safe address: web, mail, phone, a page of the site or a place on the page. Anything else is refused. */
function cleanUrl(raw) {
  const url = String(raw ?? '').trim();
  if (!url) return '';
  if (url.length > 2000 || /[\s"'`{}<>\\]/.test(url)) throw new ValidationError('That address has characters that can\'t be used in a link.');
  if (/^(?:https?:\/\/|mailto:|tel:|\/|#)/i.test(url)) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) throw new ValidationError('Links can start with https://, mailto:, tel:, / or #.');
  return `https://${url}`;
}

/**
 * Makes a text (or a part of it) a link, changes where an existing link goes, or removes the link (empty url).
 * Only text written in the page's JSX can hold a link; a text from a data file cannot.
 */
function applyLink(files, page, text, part, url, source = null) {
  const hit = locate(files, page, text, source);
  const { content } = hit.file;
  const { at } = hit;
  if (hit.element) return applyLinkAt(files, hit.path, content, at, part, text, url);
  const quoted = ['\'', '"', '`'].includes(content[at.index - 1]) && content[at.index - 1] === content[at.index + at.length];
  if (quoted) {
    // The text is a string in a data file or a prop: link the clicked element's content instead.
    const own = source?.file ? byPathOf(files, source.file) : null;
    const children = own ? elementChildren(own.content, source.line) : null;
    if (!children) throw new ValidationError('This text comes from the site\'s content, so a link can\'t be added by hand here. Ask the AI to add it instead.');
    return applyLinkAt(files, own.path, own.content, children, part, text, url);
  }
  return applyLinkAt(files, hit.path, content, at, part, text, url);
}

const byPathOf = (files, path) => files.find((file) => file.path === path && typeof file.content === 'string');

function applyLinkAt(files, filePath, content, at, part, text, url) {
  // A clicked element that is the only thing inside a link (the logo's name inside its home link): that link is the one to change.
  if (at.outer && /<(a|Link|NavLink)(\s[^<>]*)?>\s*$/.test(content.slice(0, at.outer.index)) && /^\s*<\/(a|Link|NavLink)\s*>/.test(content.slice(at.outer.index + at.outer.length))) at = at.outer;
  const before = content.slice(0, at.index);
  const after = content.slice(at.index + at.length);
  const whole = !part || part === text;
  const open = /<(a|Link|NavLink)(\s[^<>]*)?>\s*$/.exec(before);
  const close = open ? new RegExp(`^\\s*</${open[1]}\\s*>`).exec(after) : null;
  let next;
  if (open && close) {
    if (!whole) throw new ValidationError('This text is already a link. Select all of it to change or remove the link.');
    if (!url) {
      next = `${content.slice(0, open.index)}${content.slice(at.index, at.index + at.length)}${content.slice(at.index + at.length + close[0].length)}`;
    } else {
      const external = /^(?:https?:)?\/\//i.test(url);
      const attrs = open[2] || '';
      if (open[1] === 'a' || external) {
        // A plain anchor (also used instead of a router Link for outside addresses, which the router cannot open).
        let nextAttrs = attrs.replace(/\s(?:to|href)=(?:"[^"]*"|'[^']*'|\{[^}]*\})/, '').replace(/\s(?:target|rel)=(?:"[^"]*"|'[^']*'|\{[^}]*\})/g, '');
        nextAttrs = ` href="${url}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}${nextAttrs}`;
        next = `${content.slice(0, open.index)}<a${nextAttrs}>${content.slice(open.index + open[0].length, at.index + at.length)}${after.slice(0, close[0].length).replace(/<\/\w+/, '</a')}${content.slice(at.index + at.length + close[0].length)}`;
      } else {
        const existing = /\b(?:href|to)=("[^"]*"|'[^']*'|\{[^}]*\})/.exec(attrs);
        const newAttrs = existing ? attrs.replace(existing[0], existing[0].split('=')[0] + `="${url}"`) : `${attrs} to="${url}"`;
        next = `${content.slice(0, open.index)}<${open[1]}${newAttrs}>${content.slice(open.index + open[0].length)}`;
      }
    }
  } else {
    if (!url) throw new ValidationError('This text has no link to remove.');
    let start = at.index;
    let length = at.length;
    if (!whole) {
      const found = occurrences(content.slice(at.index, at.index + at.length), part);
      if (found.length !== 1) throw new ValidationError('Select a part of the text that appears only once in it.');
      start = at.index + found[0].index;
      length = found[0].length;
    }
    const target = /^(?:https?:)?\/\//i.test(url) ? ' target="_blank" rel="noopener noreferrer"' : '';
    next = `${content.slice(0, start)}<a href="${url}"${target} className="underline underline-offset-2">${content.slice(start, start + length)}</a>${content.slice(start + length)}`;
  }
  return { files: files.map((item) => (item.path === filePath ? { ...item, content: next } : item)), path: filePath };
}

async function setLink({ user, siteId, pageId, text, part, url, source = null }) {
  const from = String(text ?? '').replace(/\s+/g, ' ').trim();
  const piece = String(part ?? '').replace(/\s+/g, ' ').trim();
  if (!from) throw new ValidationError('Click a text in the preview first.');
  if (from.length > MAX_TEXT || piece.length > MAX_TEXT) throw new ValidationError(`Text is limited to ${MAX_TEXT} characters.`);
  if (piece && !from.includes(piece)) throw new ValidationError('The selected words are not part of this text.');
  const address = cleanUrl(url);
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id);
  const clicked = cleanSource(source);
  const change = await changeFiles(site, (files) => applyLink(files, page, from, piece, address, clicked));
  if (!change.changed.length) return { changed: false, path: null };
  try {
    const updated = await bumpSite(site._id);
    await TemplateRevision.create({
      siteId: site._id, pageId: null, userId: idOf(user), number: updated.revision, kind: 'text-edit',
      instruction: address ? `Linked "${(piece || from).slice(0, 60)}" to ${address.slice(0, 120)} on ${page.name}` : `Removed the link from "${from.slice(0, 60)}" on ${page.name}`, files: change.changed, before: change.previous, siteRevision: updated.revision
    });
  } catch (error) {
    await undoFiles(site, change);
    throw error;
  }
  return { changed: true, path: change.extra.path };
}

module.exports = { editText, setLink, applyEdit, applyLink, occurrences, patternFor };
