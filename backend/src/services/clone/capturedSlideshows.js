const capturedVisibility = require('./capturedVisibility');

/**
 * Slideshows and carousels of a captured source website.
 *
 * The captured page runs without the source site's JavaScript. That script laid a slideshow out as ONE visible slide with the
 * others stacked behind it (fading or sliding between them, with arrows and a strip of thumbnails). Without it every slide is an
 * ordinary block, so a gallery of 15 pictures becomes 15 full-width pictures one below the other.
 *
 * This module adds a small, dependency-free runtime to the project (src/captured-slideshows.js, imported once from src/main.jsx)
 * that finds those galleries in any captured page and gives them back their behaviour: one slide at a time, autoplay, arrows,
 * a clickable thumbnail strip. It is not tied to one website or one library: it recognises "a group of slide-like siblings that are
 * stacked on top of each other", which is what every slideshow looks like once its script is gone. Galleries that already lay their
 * slides out side by side (a track) are left alone. It is idempotent and needs no rendering, so it runs on every build.
 */

const RUNTIME_PATH = 'src/captured-slideshows.js';
const CSS_PATH = capturedVisibility.SITE_CSS_PATH;
const CSS_START = '/* veave-slideshows:start';
const CSS_END = 'veave-slideshows:end */';
const IMPORT_LINE = "import './captured-slideshows.js';";

const RUNTIME_BODY = `// Gives the slideshows of a captured website their behaviour back (see the Veave clone engine). Safe to remove: the pages still render.
const SLIDE = /(?:^|[-_\\s])(?:slide|swiper-slide|slick-slide|owl-item|splide__slide|carousel-item|glide__slide)(?:$|[-_\\s])/i;
const NOT_SLIDE = /(?:thumb|strip|dot|bullet|pagination|nav|arrow|prev|next|clone|duplicate)/i;
const AUTOPLAY_MS = 5000;

function slidesOf(parent) {
  return [...parent.children].filter((child) => {
    const cls = typeof child.className === 'string' ? child.className : '';
    return SLIDE.test(cls) && !NOT_SLIDE.test(cls) && (child.querySelector('img, picture, video, [style*="background-image"]') || child.matches('[style*="background-image"]'));
  });
}

// Slides that are stacked one below the other, or lie on top of each other (the source's script showed one and hid the rest), are changed.
// A row of slides is a carousel track that already works as laid out.
function stacked(slides) {
  const a = slides[0].getBoundingClientRect();
  const b = slides[1].getBoundingClientRect();
  return Math.abs(b.left - a.left) < Math.max(40, a.width * 0.2) && (b.top >= a.bottom - 4 || Math.abs(b.top - a.top) < Math.max(12, a.height * 0.1));
}

function setup(parent, slides) {
  parent.setAttribute('data-veave-slides', '');
  let index = Math.max(0, slides.findIndex((slide) => /(?:^|[-_\\s])active(?:$|[-_\\s])/i.test(slide.className)));
  // The thumbnail strip is near the slides, not always inside the same wrapper: look a few levels up for a group of exactly one thumbnail per slide.
  const thumbs = (() => {
    for (let frame = parent.parentElement, level = 0; frame && level < 4 && frame !== document.body; frame = frame.parentElement, level += 1) {
      for (const selector of ['[role="button"][aria-label^="slide" i]', '[class*="thumb-image"]', '[class*="strip-slide"]', 'img[class*="thumb"]', '[class*="thumb"]']) {
        const found = [...frame.querySelectorAll(selector)].filter((el) => !slides.some((slide) => slide.contains(el)));
        const list = found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
        if (list.length === slides.length) return list.map((el, i) => ({ el, index: i }));
        // A strip that names its pictures ("Slide 4") may lack some of them in a captured copy: the label says which slide each one is.
        if (selector.startsWith('[role') && list.length >= 2) {
          const labelled = list.map((el) => ({ el, index: Number.parseInt(String(el.getAttribute('aria-label')).replace(/\\D+/g, ''), 10) - 1 })).filter((item) => item.index >= 0 && item.index < slides.length);
          if (labelled.length === list.length) return labelled;
        }
      }
    }
    return [];
  })();
  let timer = null;
  let paused = false;

  const show = (next) => {
    index = (next + slides.length) % slides.length;
    slides.forEach((slide, i) => {
      slide.setAttribute('data-veave-slide', i === index ? 'active' : '');
      slide.setAttribute('aria-hidden', i === index ? 'false' : 'true');
    });
    thumbs.forEach((thumb) => thumb.el.classList.toggle('veave-thumb-active', thumb.index === index));
  };
  const button = (label, delta, side) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'veave-slide-btn veave-slide-btn-' + side;
    el.setAttribute('aria-label', label);
    el.textContent = side === 'prev' ? '\\u2039' : '\\u203A';
    el.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); show(index + delta); });
    return el;
  };
  // The source's script sized the thumbnail strip (a row of small pictures); without it the thumbnails are full-size pictures one below the other.
  if (thumbs.length) {
    const strip = thumbs[0].el.parentElement && thumbs.every((thumb) => thumb.el.parentElement === thumbs[0].el.parentElement) ? thumbs[0].el.parentElement : null;
    // Inline !important beats any rule of the source site's stylesheet, whatever its specificity.
    const force = (el, rules) => { for (const [name, value] of Object.entries(rules)) el.style.setProperty(name, value, 'important'); };
    if (strip) { strip.classList.add('veave-thumb-strip'); force(strip, { display: 'flex', 'flex-wrap': 'nowrap', gap: '8px', 'overflow-x': 'auto', position: 'relative', left: 'auto', width: 'auto', height: 'auto', 'margin-top': '8px' }); }
    for (const thumb of thumbs) { thumb.el.classList.add('veave-thumb'); force(thumb.el, { height: '64px', width: 'auto', 'max-width': 'none', flex: 'none', position: 'static', 'object-fit': 'cover' }); }
  }
  parent.appendChild(button('Previous slide', -1, 'prev'));
  parent.appendChild(button('Next slide', 1, 'next'));
  thumbs.forEach((thumb) => { thumb.el.style.cursor = 'pointer'; thumb.el.addEventListener('click', (event) => { event.preventDefault(); show(thumb.index); }); });
  parent.addEventListener('mouseenter', () => { paused = true; });
  parent.addEventListener('mouseleave', () => { paused = false; });
  show(index);
  if (!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
    timer = setInterval(() => {
      if (!parent.isConnected) { clearInterval(timer); return; }
      if (!paused && !document.hidden) show(index + 1);
    }, AUTOPLAY_MS);
  }
}

// Pages written by hand (not copied as HTML) show a gallery as a plain list of pictures. A column of several full-width pictures that
// together are far taller than the screen is what a slideshow looks like once its behaviour is missing, so it gets the behaviour back.
function pictureOf(child) {
  // A picture that is a link to another page is navigation (a grid of institutions, a list of partners), not a slide.
  if (child.tagName === 'A' && /^(?!#|$|javascript:)/i.test(child.getAttribute('href') || '')) return null;
  if (child.tagName === 'IMG' || child.tagName === 'PICTURE') return child;
  const pictures = child.querySelectorAll('img, picture');
  return pictures.length === 1 && child.textContent.trim().length < 40 ? pictures[0] : null;
}

function scanPictureColumns(root) {
  for (const parent of root.querySelectorAll('div, ul, section')) {
    if (parent.hasAttribute('data-veave-slides') || parent.hasAttribute('data-veave-skip') || parent.closest('[data-veave-slides]')) continue;
    const children = [...parent.children];
    if (children.length < 4 || children.length > 60) continue;
    const slides = children.filter((child) => pictureOf(child));
    if (slides.length !== children.length) continue;
    const boxes = slides.map((slide) => slide.getBoundingClientRect());
    const first = boxes[0];
    const column = boxes.every((box, i) => box.width >= 300 && box.height >= 150 && Math.abs(box.left - first.left) < Math.max(8, first.width * 0.1) && (i === 0 || box.top >= boxes[i - 1].bottom - 4));
    const total = boxes[boxes.length - 1].bottom - first.top;
    if (!column || total < window.innerHeight * 1.5) continue;
    setup(parent, slides);
  }
}

function scan(root) {
  const seen = new Set();
  for (const first of root.querySelectorAll('[class*="slide"]')) {
    const parent = first.parentElement;
    if (!parent || seen.has(parent) || parent.hasAttribute('data-veave-slides') || parent.hasAttribute('data-veave-skip')) continue;
    seen.add(parent);
    const slides = slidesOf(parent);
    if (slides.length < 2) continue;
    if (!stacked(slides)) { parent.setAttribute('data-veave-skip', ''); continue; }
    setup(parent, slides);
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__veaveSlideshows) {
  window.__veaveSlideshows = true;
  let queued = false;
  const run = () => {
    queued = false;
    for (const root of document.querySelectorAll('.veave-fallback')) scan(root);
    const app = document.getElementById('root');
    if (app) scanPictureColumns(app);
  };
  const schedule = () => { if (!queued) { queued = true; setTimeout(run, 120); } };
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('load', schedule);
  schedule();
}
`;

const CSS = `${CSS_START} (recomputed by the clone engine; do not edit) */
[data-veave-slides] { position: relative !important; }
[data-veave-slides] > [data-veave-slide]:not([data-veave-slide="active"]) { display: none !important; }
[data-veave-slides] > [data-veave-slide="active"] { display: block !important; opacity: 1 !important; visibility: visible !important; position: relative !important; transform: none !important; left: auto !important; top: auto !important; }
[data-veave-slides] > [data-veave-slide="active"] img { opacity: 1 !important; visibility: visible !important; }
.veave-slide-btn { position: absolute; top: 50%; z-index: 5; width: 44px; height: 44px; margin-top: -22px; border: 0; border-radius: 50%; background: rgba(0,0,0,.45); color: #fff; font: 28px/44px Arial, sans-serif; text-align: center; cursor: pointer; padding: 0; }
.veave-slide-btn:hover { background: rgba(0,0,0,.7); }
.veave-slide-btn-prev { left: 12px; }
.veave-slide-btn-next { right: 12px; }
.veave-thumb-strip { display: flex !important; flex-wrap: nowrap !important; gap: 8px; overflow-x: auto; position: relative !important; left: auto !important; width: auto !important; height: auto !important; margin-top: 8px; }
.veave-thumb { height: 64px !important; width: auto !important; max-width: none !important; flex: none; object-fit: cover; opacity: .7; position: static !important; }
.veave-thumb-active { outline: 2px solid currentColor; outline-offset: -2px; opacity: 1 !important; }
${CSS_END}`;

// The rules ship inside the runtime too: a project without the captured stylesheet (a hand-built clone) still gets them.
const RUNTIME = `${RUNTIME_BODY}
if (typeof document !== 'undefined' && !document.getElementById('veave-slideshow-css')) {
  const style = document.createElement('style');
  style.id = 'veave-slideshow-css';
  style.textContent = ${JSON.stringify(CSS)};
  document.head.appendChild(style);
}
`;

const withBlock = (css, block) => {
  const start = css.indexOf(CSS_START);
  const end = css.indexOf(CSS_END);
  if (start >= 0 && end > start) return `${css.slice(0, start).trimEnd()}\n${block}${css.slice(end + CSS_END.length)}`;
  return `${css.trimEnd()}\n${block}\n`;
};

const MAIN_CANDIDATES = ['src/main.jsx', 'src/main.js', 'src/main.tsx', 'src/index.jsx', 'src/index.js'];

/** Adds (or refreshes) the slideshow runtime in a project that contains captured pages. Pure: no rendering, no model. */
function ensureCapturedSlideshows(files, { clone = false, autoplayMs = null } = {}) {
  if (!clone && !capturedVisibility.hasCapturedPages(files)) return { files, applied: false, skipped: 'no captured pages' };
  const main = MAIN_CANDIDATES.map((path) => files.find((file) => file.path === path && typeof file.content === 'string')).find(Boolean);
  if (!main) return { files, applied: false, skipped: 'no entry file to load the slideshow runtime from' };
  let next = files.slice();
  const put = (path, content, language) => {
    const index = next.findIndex((file) => file.path === path);
    if (index >= 0) { if (next[index].content !== content) next[index] = { ...next[index], content }; }
    else next = [...next, { path, content, language }];
  };
  // The source's own autoplay delay (measured from its carousel library) replaces the default when the capture knows it.
  const delay = Number.isFinite(autoplayMs) && autoplayMs >= 1000 && autoplayMs <= 30000 ? Math.round(autoplayMs) : null;
  put(RUNTIME_PATH, delay ? RUNTIME.replace('const AUTOPLAY_MS = 5000;', `const AUTOPLAY_MS = ${delay};`) : RUNTIME, 'javascript');
  const css = next.find((file) => file.path === CSS_PATH);
  if (css) { const updated = withBlock(String(css.content || ''), CSS); if (updated !== css.content) next = next.map((file) => (file === css ? { ...file, content: updated } : file)); }
  if (!main.content.includes(IMPORT_LINE)) {
    next = next.map((file) => (file.path === main.path ? { ...file, content: `${IMPORT_LINE}\n${file.content}` } : file));
  }
  const changed = next.length !== files.length || next.some((file, i) => file !== files[i]);
  return { files: next, applied: changed, runtimePath: RUNTIME_PATH };
}

/** The carousel autoplay delay (ms) the source pages really use: the most common measured value, or null when none was measured. */
function measuredAutoplayMs(pages = []) {
  const counts = new Map();
  for (const page of pages) for (const carousel of page?.animations?.carousels || []) {
    const value = Number(carousel.autoplay);
    if (Number.isFinite(value) && value >= 1000) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

module.exports = { measuredAutoplayMs, ensureCapturedSlideshows, RUNTIME, CSS, RUNTIME_PATH };
