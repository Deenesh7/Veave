// What really changed in a section, read from what the visitor sees before and after (not from what the AI says it did).
const norm = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const parse = (html) => new DOMParser().parseFromString(`<div id="r">${html || ''}</div>`, 'text/html').querySelector('#r');
const SKIP = /^(script|style|svg|path|noscript|option)$/;
// The preview serves the files under an address that is new after every save, and animations write their state into class and style: neither is a change.
const address = (src) => String(src || '').replace(/^.*\/api\/preview-assets\/[^/]+/i, '').replace(/[?#].*$/, '');
const RUNTIME_STYLE = /^(opacity|transform|translate|scale|visibility|transition|animation|will-change)/;
const RUNTIME_CLASS = /^(animate-|aos-|is-visible$|in-view$|visible$|active$|loaded$)/;
const lookOf = (el) => {
  const classes = norm(el.getAttribute('class')).split(' ').filter((name) => name && !RUNTIME_CLASS.test(name)).sort().join(' ');
  const style = String(el.getAttribute('style') || '').replace(/\/api\/preview-assets\/[^/]+/gi, '').split(';').map(norm).filter((rule) => rule && !RUNTIME_STYLE.test(rule)).sort().join(';');
  return `${classes}|${style}`;
};
const ownText = (el) => norm([...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.nodeValue).join(''));

function read(html) {
  const texts = []; const pictures = []; const boxes = new Set();
  for (const el of parse(html).querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase();
    if (SKIP.test(tag) || el.closest('svg')) continue;
    if (/^(img|video|iframe)$/.test(tag)) { pictures.push({ tag, src: address(el.getAttribute('src')), alt: norm(el.getAttribute('alt')), look: lookOf(el) }); continue; }
    const text = /^(input|textarea|select)$/.test(tag) ? norm(el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('name')) : ownText(el);
    if (text) texts.push({ tag, text, href: el.closest('a')?.getAttribute('href') || '', look: lookOf(el) });
    else boxes.add(`${tag}|${lookOf(el)}`);
  }
  return { texts, pictures, boxes };
}

/** Pairs what is the same in both lists; returns the pairs and what is left of each. */
function pair(before, after, same) {
  const left = [...before]; const added = []; const pairs = [];
  for (const item of after) {
    const at = left.findIndex((other) => same(other, item));
    if (at < 0) added.push(item); else pairs.push([left.splice(at, 1)[0], item]);
  }
  return { pairs, removed: left, added };
}
const words = (text) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
const alike = (x, y) => { const a = words(x); const b = words(y); return [...a].filter((word) => b.has(word)).length / Math.max(a.size, b.size, 1); };
const heading = (tag) => /^h[1-6]$/.test(tag);
const kindOf = (item) => (heading(item.tag) ? 'Heading' : item.tag === 'button' || item.tag === 'a' ? 'Button or link' : /^(input|textarea|select)$/.test(item.tag) ? 'Form field' : 'Text');
const nameOf = (picture) => picture.alt || decodeURIComponentSafe(picture.src.split('/').pop()) || 'no description';
function decodeURIComponentSafe(value) { try { return decodeURIComponent(value || ''); } catch { return value || ''; } }
const PICTURE = { img: 'Picture', video: 'Video', iframe: 'Embedded content' };

/**
 * [{ kind: 'changed' | 'added' | 'removed' | 'look' | 'link' | 'moved', what, name?, from?, to? }], in the order of the section.
 */
export function describeSectionChanges(beforeHtml, afterHtml) {
  const before = read(beforeHtml); const after = read(afterHtml);
  const out = [];
  const exact = pair(before.texts, after.texts, (x, y) => x.text === y.text && x.tag === y.tag);
  const retagged = pair(exact.removed, exact.added, (x, y) => x.text === y.text);
  let { removed, added } = retagged;
  // A text that was rewritten: the one of the same kind that shares the most words; then those left at the same place among their kind.
  for (const strict of [true, false]) {
    for (const item of [...added]) {
      const options = removed.filter((other) => kindOf(other) === kindOf(item)).map((other) => ({ other, score: alike(other.text, item.text) })).sort((x, y) => y.score - x.score);
      const same = (list) => list.filter((entry) => kindOf(entry) === kindOf(item)).length;
      const best = strict ? options.find((entry) => entry.score >= 0.4)?.other : (same(removed) === same(added) ? options.map((entry) => entry.other).sort((x, y) => before.texts.indexOf(x) - before.texts.indexOf(y))[0] : null);
      if (!best) continue;
      out.push({ kind: 'changed', what: kindOf(item), from: best.text, to: item.text, at: after.texts.indexOf(item) });
      removed = removed.filter((entry) => entry !== best); added = added.filter((entry) => entry !== item);
    }
  }
  for (const item of added) out.push({ kind: 'added', what: kindOf(item), to: item.text, at: after.texts.indexOf(item) });
  for (const [old, now] of [...exact.pairs, ...retagged.pairs]) {
    if (old.href !== now.href) out.push({ kind: 'link', what: 'Link', from: old.href || 'no link', to: now.href || 'no link', name: now.text, at: after.texts.indexOf(now) });
    if (old.look !== now.look || old.tag !== now.tag) out.push({ kind: 'look', what: kindOf(now), to: now.text, at: after.texts.indexOf(now) });
  }
  out.sort((x, y) => x.at - y.at);
  for (const item of removed) out.push({ kind: 'removed', what: kindOf(item), from: item.text });

  const media = pair(before.pictures, after.pictures, (x, y) => x.tag === y.tag && x.src === y.src);
  const swapped = Math.min(media.removed.length, media.added.length);
  for (let i = 0; i < swapped; i += 1) out.push({ kind: 'changed', what: PICTURE[media.added[i].tag], from: nameOf(media.removed[i]), to: nameOf(media.added[i]) });
  for (const item of media.added.slice(swapped)) out.push({ kind: 'added', what: PICTURE[item.tag], to: nameOf(item) });
  for (const item of media.removed.slice(swapped)) out.push({ kind: 'removed', what: PICTURE[item.tag], from: nameOf(item) });
  for (const [old, now] of media.pairs) if (old.look !== now.look) out.push({ kind: 'look', what: PICTURE[now.tag], to: nameOf(now) });

  const order = exact.pairs.map(([old]) => before.texts.indexOf(old));
  if (order.some((place, i) => i && place < order[i - 1])) out.push({ kind: 'moved', what: 'Order', to: 'Some parts are in another place' });
  if ([...after.boxes].some((box) => !before.boxes.has(box)) || [...before.boxes].some((box) => !after.boxes.has(box))) out.push({ kind: 'look', what: 'Layout', to: 'The layout, spacing or colours around the content' });
  // Many texts with a new look are one change ("the table is cards now"), not a line each.
  const restyled = out.filter((item) => item.kind === 'look' && item.at !== undefined);
  const list = restyled.length > 2 ? out.filter((item) => !restyled.includes(item)) : out;
  if (restyled.length > 2) list.push({ kind: 'look', what: `${restyled.length} texts`, to: `${restyled.slice(0, 3).map((item) => item.to).join(', ')}${restyled.length > 3 ? ', …' : ''}` });
  const tables = (boxes) => [...boxes].some((box) => box.startsWith('table|'));
  if (tables(before.boxes) !== tables(after.boxes)) list.unshift(tables(before.boxes) ? { kind: 'changed', what: 'Layout', from: 'a table', to: 'no longer a table' } : { kind: 'added', what: 'Layout', to: 'a table' });
  return list.map(({ kind, what, name, from, to }) => ({ kind, what, ...(name ? { name } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) }));
}

/** The section with the texts the owner typed already in it: what was typed by hand is not shown as a change of the AI. */
export function withTypedTexts(html, typed) {
  if (!typed?.length) return html;
  const root = parse(html);
  for (const { old, next } of typed) {
    for (const el of root.querySelectorAll('*')) {
      if (ownText(el) === norm(old) && !el.children.length) { el.textContent = next; break; }
      const node = [...el.childNodes].find((child) => child.nodeType === 3 && norm(child.nodeValue) === norm(old));
      if (node) { node.nodeValue = next; break; }
    }
  }
  return root.innerHTML;
}
