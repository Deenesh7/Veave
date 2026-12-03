/**
 * The pictures a page REALLY shows, read from the rendered page (not guessed from its code): the page is built and opened in the
 * headless browser the build checks already use, every visible picture is collected (<img> and CSS background pictures) with the section
 * and the card it is in, and each one is traced back to the exact place in the code where its path is written (the page, a data record,
 * a component only this page uses), so a new picture can replace it right there. Pictures the code computes per card are found by
 * templateJobManager.computedPictureSets. Logos and pictures in the site's header and footer are not page pictures.
 */
const logger = require('../../utils/logger');

/** Runs in the browser: every visible picture with its place on the page. */
function collectPictures() {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width >= 60 && r.height >= 40; };
  const text = (el) => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '');
  const sectionOf = (el) => { const node = el.closest('section') || el.closest('main > div'); return text(node && node.querySelector('h1, h2, h3')); };
  const cardOf = (el) => {
    let node = el.parentElement;
    for (let i = 0; i < 7 && node; i += 1, node = node.parentElement) {
      if (node.matches('section, main, body')) break;
      const heading = node.querySelector('h2, h3, h4, h5');
      if (heading) return text(heading);
    }
    return '';
  };
  const chrome = (el) => Boolean(el.closest('header, nav, footer'));
  const clean = (src) => String(src || '').replace(/^https?:\/\/[^/]+/, '').replace(/^__VEAVE_ASSET_BASE__/, '');
  const out = [];
  let order = 0;
  for (const img of document.querySelectorAll('img')) {
    if (!visible(img) || chrome(img)) continue;
    const r = img.getBoundingClientRect();
    out.push({ kind: 'image', src: clean(img.getAttribute('src')), alt: img.getAttribute('alt') || '', section: sectionOf(img), card: cardOf(img), width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top + window.scrollY), order: order += 1 });
  }
  for (const el of document.querySelectorAll('body *')) {
    const bg = getComputedStyle(el).backgroundImage;
    const match = /url\(["']?([^"')]+)["']?\)/.exec(bg || '');
    if (!match || /^data:/.test(match[1]) || !visible(el) || chrome(el)) continue;
    const r = el.getBoundingClientRect();
    out.push({ kind: 'background', src: clean(match[1]), alt: '', section: sectionOf(el), card: cardOf(el), width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top + window.scrollY), order: order += 1 });
  }
  return out.sort((a, b) => a.top - b.top || a.order - b.order);
}

/** The pictures the page shows, as rendered. [] when the page cannot be rendered (the code-based reading is used instead). */
async function renderedPictures({ files, page, signal, deps = {} }) {
  const inspect = deps.inspectPage || ((list, options) => require('../ai/targetRenderVerifier').inspectRenderedPreview(list, options));
  try {
    const found = await inspect(files, { signal, routePath: page.route || '/', inspect: collectPictures, timeoutMs: 60000 });
    // An inline grey "Photo placeholder" picture is a picture to replace; every other inline picture (icons, art) is left alone.
    const isHolder = (src) => { try { return /^data:image\/svg/.test(src) && /placeholder/i.test(decodeURIComponent(src)); } catch { return false; } };
    return (Array.isArray(found) ? found : []).filter((item) => item && item.src && (!/^data:/.test(item.src) || isHolder(item.src)));
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`The ${page.name} page could not be rendered to find its pictures (${String(error.message).slice(0, 160)}); its code is read instead.`);
    return [];
  }
}

const SOURCE = /^src\/.+\.(?:jsx?|tsx?)$/;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The record ({ ... }) around a place in a source file, and its title. */
function recordAround(content, at) {
  let depth = 0;
  let start = -1;
  for (let i = at; i >= 0; i -= 1) { if (content[i] === '}') depth += 1; else if (content[i] === '{') { if (depth === 0) { start = i; break; } depth -= 1; } }
  if (start < 0) return { title: '', text: '' };
  depth = 0;
  let end = content.length;
  for (let i = start; i < content.length; i += 1) { if (content[i] === '{') depth += 1; else if (content[i] === '}') { depth -= 1; if (!depth) { end = i; break; } } }
  const text = content.slice(start, end + 1);
  const title = (/["']?\b(?:title|name|label|heading)["']?\s*:\s*["'`]([^"'`]+)["'`]/.exec(text) || [])[1] || '';
  return { title, text };
}

/**
 * Where each rendered picture's path is written in the code: [{ ...picture, kind: 'occurrence', file, start, end, title }].
 * Only places a picture swap may change: the page's own file, data files (a programme's picture is its picture everywhere), and
 * components no other page uses. A path written in several records is matched to the card it is shown in by the card's heading.
 */
function locate(pictures, files, page, sharedWith) {
  const used = new Set();
  const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const allowed = (path) => path === page.componentPath || /^src\/data\//.test(path) || (/^src\/components\//.test(path) && !sharedWith(files, path, page.componentPath).length);
  const located = [];
  for (const picture of pictures) {
    const quoted = new RegExp(`(["'\`])${escape(picture.src)}\\1`, 'g');
    const places = [];
    for (const file of files.filter((item) => SOURCE.test(item.path) && typeof item.content === 'string' && allowed(item.path))) {
      for (const match of file.content.matchAll(quoted)) {
        const key = `${file.path}:${match.index}`;
        if (used.has(key)) continue;
        // The name the path is written under ("mbbs: '/images/x.svg'", "image: ..."), a hint at which card it belongs to.
        const label = (/["']?([A-Za-z][\w-]*)["']?\s*:\s*$/.exec(file.content.slice(Math.max(0, match.index - 60), match.index)) || [])[1] || '';
        places.push({ file: file.path, start: match.index, end: match.index + match[0].length, key, label, ...recordAround(file.content, match.index) });
      }
    }
    if (!places.length) continue;
    // The place that fits this card best: its record's title, the name the path is written under ("nursing" for the B.Sc Nursing card,
    // "mbbs" for the MBBS page's own picture), the record's text; the page's own file before the others; then the first one left.
    const card = norm(picture.card || picture.alt);
    const section = norm(picture.section);
    const words = (value) => new Set(norm(value).split(' ').filter((word) => word.length >= 3));
    const cardWords = words(`${picture.card || picture.alt} ${picture.section}`);
    const score = (place) => {
      let value = 0;
      if (card && place.title && (norm(place.title).includes(card) || card.includes(norm(place.title)))) value += 4;
      const label = norm(place.label);
      if (label && !['image', 'img', 'photo', 'picture', 'src', 'cover', 'thumbnail', 'hero'].includes(label) && (cardWords.has(label) || [...cardWords].some((word) => word.startsWith(label) || label.startsWith(word)) || section === label)) value += 3;
      if (card && place.text && norm(place.text).includes(card)) value += 1;
      if (place.file === page.componentPath) value += 0.5;
      return value;
    };
    const best = places.reduce((top, place) => (score(place) > score(top) ? place : top), places[0]);
    used.add(best.key);
    located.push({ ...picture, kind: 'occurrence', file: best.file, start: best.start, end: best.end, alt: picture.card ? `the card "${picture.card}"` : (picture.alt || best.title || ''), title: best.title || picture.card || '' });
  }
  return located;
}

module.exports = { renderedPictures, locate, collectPictures, recordAround };
