/**
 * What changed inside one page between two saved states of its source: sections added, removed, moved or changed, text, pictures,
 * styling and layout. Read from the real source of both states (never from dates or descriptions). Pure functions, no database.
 */
const { extractSections } = require('./templatePageService');

const LIMIT = 20;
const IMAGE = /["'`]((?:\/(?:assets|images)\/[^"'`\s]+)|(?:https?:\/\/[^"'`\s]+?\.(?:png|jpe?g|webp|gif|avif)(?:\?[^"'`\s]*)?))["'`]/gi;
const LAYOUT = /^(?:(?:sm|md|lg|xl|2xl):)*(?:-?(?:grid|flex|inline-flex|block|hidden|absolute|relative|fixed|sticky|order|col|row|gap|grid-cols|grid-rows|justify|items|self|place|top|left|right|bottom|inset|translate|z|w|h|min-w|max-w|min-h|max-h|space-[xy]|container|columns|basis|grow|shrink)(?:-|$))/;

const decode = (value) => String(value).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

/** The words a visitor reads in a piece of source: JSX text and the text attributes. */
function texts(source) {
  const out = [];
  for (const match of String(source).matchAll(/>([^<>{}]+)</g)) { const value = decode(match[1]); if (value.length > 1 && /[\p{L}\p{N}]/u.test(value)) out.push(value); }
  for (const match of String(source).matchAll(/\b(?:title|alt|label|placeholder|heading|subtitle|description|aria-label|cta|text|name)\s*[=:]\s*["'`]([^"'`\n]{2,200})["'`]/g)) out.push(decode(match[1]));
  return out;
}
const images = (source) => [...String(source).matchAll(IMAGE)].map((match) => match[1]);
const classTokens = (source) => [...String(source).matchAll(/class(?:Name)?\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})/g)].flatMap((match) => (match[1] ?? match[2] ?? match[3] ?? '').replace(/\$\{[^}]*\}/g, ' ').split(/\s+/)).filter(Boolean);
const inlineStyles = (source) => [...String(source).matchAll(/style=\{\{([^}]*)\}\}/g)].flatMap((match) => match[1].split(',').map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean));

/** Items in `b` that are not in `a` (counted: two copies of a word are two items). */
function minus(b, a) {
  const left = new Map();
  for (const item of a) left.set(item, (left.get(item) || 0) + 1);
  const result = [];
  for (const item of b) { const n = left.get(item) || 0; if (n) left.set(item, n - 1); else result.push(item); }
  return result;
}
const unique = (list) => [...new Set(list)];

/** Pairs what was removed with what was added at the same position, so a rewritten line reads as "changed", not as two unrelated lines. */
function pair(removed, added) {
  const modified = [];
  const count = Math.min(removed.length, added.length);
  for (let i = 0; i < count; i += 1) modified.push({ from: removed[i], to: added[i] });
  return { modified, removed: removed.slice(count), added: added.slice(count) };
}

function sectionsWithBodies(source) {
  const list = extractSections(source, { withRanges: true });
  return list.map((item) => ({ id: item.id, name: item.name, kind: item.kind, body: item.kind === 'section' && item.end != null ? String(source).slice(item.index, item.end) : null }));
}

function pageDetails(beforeSource = '', afterSource = '') {
  const a = sectionsWithBodies(beforeSource);
  const b = sectionsWithBodies(afterSource);
  const aById = new Map(a.map((item) => [item.id, item]));
  const bById = new Map(b.map((item) => [item.id, item]));
  const common = b.filter((item) => aById.has(item.id));
  const orderA = a.filter((item) => bById.has(item.id)).map((item) => item.id);
  const orderB = common.map((item) => item.id);
  const moved = orderA.join('|') !== orderB.join('|') ? orderB.filter((id, index) => orderA[index] !== id).map((id) => bById.get(id).name) : [];
  const changedSections = common.filter((item) => item.body !== null && aById.get(item.id).body !== null && item.body !== aById.get(item.id).body);

  // Text and pictures: section by section where a section changed (so the pairing is local), the rest of the page as a whole.
  const textRemoved = []; const textAdded = []; const imgRemoved = []; const imgAdded = [];
  const insideChanged = new Set(changedSections.map((item) => item.id));
  for (const section of changedSections) {
    const before = aById.get(section.id).body;
    textRemoved.push(...minus(texts(before), texts(section.body)));
    textAdded.push(...minus(texts(section.body), texts(before)));
    imgRemoved.push(...minus(images(before), images(section.body)));
    imgAdded.push(...minus(images(section.body), images(before)));
  }
  // Everything outside sections that exist in both states (headers, data written inline, whole-page edits).
  const strip = (source, list) => list.reduce((rest, item) => (item.body ? rest.split(item.body).join('') : rest), String(source));
  const restA = strip(beforeSource, a.filter((item) => insideChanged.has(item.id)));
  const restB = strip(afterSource, b.filter((item) => insideChanged.has(item.id)));
  textRemoved.push(...minus(texts(restA), texts(restB)));
  textAdded.push(...minus(texts(restB), texts(restA)));
  imgRemoved.push(...minus(images(restA), images(restB)));
  imgAdded.push(...minus(images(restB), images(restA)));

  const text = pair(textRemoved, textAdded);
  const pictures = pair(imgRemoved, imgAdded);
  const tokensA = classTokens(beforeSource); const tokensB = classTokens(afterSource);
  const tokenAdded = unique(minus(tokensB, tokensA)); const tokenRemoved = unique(minus(tokensA, tokensB));
  const styleA = inlineStyles(beforeSource); const styleB = inlineStyles(afterSource);
  const styleAdded = unique(minus(styleB, styleA)); const styleRemoved = unique(minus(styleA, styleB));
  const isLayout = (token) => LAYOUT.test(token);

  return {
    sections: {
      added: b.filter((item) => !aById.has(item.id)).map((item) => item.name), removed: a.filter((item) => !bById.has(item.id)).map((item) => item.name),
      moved, modified: changedSections.map((item) => item.name)
    },
    text: { modified: text.modified.slice(0, LIMIT), added: text.added.slice(0, LIMIT), removed: text.removed.slice(0, LIMIT), total: textRemoved.length + textAdded.length },
    images: { replaced: pictures.modified.slice(0, LIMIT), added: pictures.added.slice(0, LIMIT), removed: pictures.removed.slice(0, LIMIT) },
    style: { added: tokenAdded.filter((token) => !isLayout(token)).slice(0, LIMIT), removed: tokenRemoved.filter((token) => !isLayout(token)).slice(0, LIMIT) },
    layout: { added: [...tokenAdded.filter(isLayout), ...styleAdded].slice(0, LIMIT), removed: [...tokenRemoved.filter(isLayout), ...styleRemoved].slice(0, LIMIT), sectionOrderChanged: moved.length > 0 }
  };
}

/** True when nothing inside the details differs. */
const isEmpty = (d) => !d.sections.added.length && !d.sections.removed.length && !d.sections.moved.length && !d.sections.modified.length && !d.text.total
  && !d.images.replaced.length && !d.images.added.length && !d.images.removed.length && !d.style.added.length && !d.style.removed.length && !d.layout.added.length && !d.layout.removed.length;

module.exports = { pageDetails, isEmpty, texts, images, classTokens, minus };
