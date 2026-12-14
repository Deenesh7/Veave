'use strict';

/**
 * What the source page does besides standing still: running CSS animations and transitions (from the browser's own animation
 * engine, with timings and keyframes), which elements have transitions, what changes when the pointer is over an element, which
 * animation / carousel / scroll libraries and media (video, Lottie, animated SVG) the page uses, and the settings of carousels.
 *
 * It is a measurement only: it adds nothing to the page's design. The result is stored on the captured page (`page.animations`) and
 * given to the reconstruction as source facts, so animations are rebuilt from what the source really does and none are invented.
 */

const HOVER_PROPS = ['transform', 'opacity', 'color', 'backgroundColor', 'boxShadow', 'filter', 'borderColor', 'textDecorationLine', 'scale', 'translate'];
const HOVER_BUDGET_MS = 6000;
const MAX_HOVER_TARGETS = 14;

/** Runs inside the page: everything that can be read without interacting. */
function inspectAnimationState({ maxElements = 2500 } = {}) {
  const selectorOf = (element) => {
    if (!(element instanceof Element)) return '';
    if (element.id) return `#${CSS.escape(element.id)}`;
    const parts = [];
    let current = element;
    while (current && current !== document.body && parts.length < 4) {
      let part = current.tagName.toLowerCase();
      const classes = [...current.classList].filter((name) => !/[0-9]{4,}/.test(name)).slice(0, 2);
      if (classes.length) part += classes.map((name) => `.${CSS.escape(name)}`).join('');
      const siblings = current.parentElement ? [...current.parentElement.children].filter((item) => item.tagName === current.tagName) : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(' > ');
  };
  const round = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : value);
  const out = { running: [], transitions: [], keyframes: {}, libraries: [], carousels: [], media: [], scrollReveal: [], svgAnimations: 0, observers: 0 };

  // 1. What the browser is animating right now (after the page was scrolled through, so scroll-started animations are included).
  let animations = [];
  try { animations = document.getAnimations(); } catch { animations = []; }
  for (const animation of animations.slice(0, 400)) {
    const effect = animation.effect;
    const target = effect && effect.target;
    if (!(target instanceof Element)) continue;
    let timing = {};
    try { timing = effect.getComputedTiming(); } catch { timing = {}; }
    const kind = animation.constructor && animation.constructor.name ? animation.constructor.name : 'Animation';
    const entry = {
      kind,
      selector: selectorOf(target),
      pseudo: effect.pseudoElement || undefined,
      name: animation.animationName || undefined,
      property: animation.transitionProperty || undefined,
      duration: round(timing.duration),
      delay: round(timing.delay),
      endDelay: round(timing.endDelay),
      easing: timing.easing,
      iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations,
      direction: timing.direction,
      fill: timing.fill,
      playState: animation.playState
    };
    let frames = [];
    try { frames = effect.getKeyframes(); } catch { frames = []; }
    entry.keyframes = frames.slice(0, 8).map((frame) => {
      const item = {};
      for (const [key, value] of Object.entries(frame)) {
        if (['computedOffset', 'composite'].includes(key)) continue;
        item[key] = typeof value === 'string' ? value.slice(0, 120) : value;
      }
      return item;
    });
    if (entry.easing === 'linear' && entry.keyframes[0] && entry.keyframes[0].easing && entry.keyframes[0].easing !== 'linear') entry.easing = entry.keyframes[0].easing;
    if (entry.name && !out.keyframes[entry.name] && entry.keyframes.length) out.keyframes[entry.name] = entry.keyframes;
    out.running.push(entry);
  }

  // 2. Which elements have transitions or an animation set (also the ones that are idle now).
  const groups = new Map();
  const all = [...document.querySelectorAll('body *')].slice(0, maxElements);
  for (const element of all) {
    const style = getComputedStyle(element);
    const durations = style.transitionDuration.split(',').map((value) => value.trim());
    if (durations.some((value) => value !== '0s' && value !== '')) {
      const key = [style.transitionProperty, style.transitionDuration, style.transitionTimingFunction, style.transitionDelay].join('|');
      const group = groups.get(key) || { property: style.transitionProperty, duration: style.transitionDuration, easing: style.transitionTimingFunction, delay: style.transitionDelay, count: 0, examples: [] };
      group.count += 1;
      if (group.examples.length < 3) group.examples.push(selectorOf(element));
      groups.set(key, group);
    }
    if (element.namespaceURI === 'http://www.w3.org/2000/svg' && /^(animate|animateTransform|animateMotion|set)$/i.test(element.localName)) out.svgAnimations += 1;
  }
  out.transitions = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 40);

  // 3. Scroll-reveal markers the page's own libraries read (the reveal itself is a script, so the settings are kept).
  const reveal = [...document.querySelectorAll('[data-aos],[data-wow-duration],[data-sal],[data-scroll],[data-animate],[data-framer-appear-id],[data-reveal],[class*="wow"],[class*="reveal"],[class*="animate__"]')].slice(0, 300);
  const seen = new Set();
  for (const element of reveal) {
    const info = {
      selector: selectorOf(element),
      type: element.getAttribute('data-aos') || element.getAttribute('data-sal') || [...element.classList].find((name) => /^animate__|wow|reveal/.test(name)) || 'scroll',
      duration: element.getAttribute('data-aos-duration') || element.getAttribute('data-wow-duration') || element.getAttribute('data-sal-duration') || undefined,
      delay: element.getAttribute('data-aos-delay') || element.getAttribute('data-wow-delay') || element.getAttribute('data-sal-delay') || undefined,
      easing: element.getAttribute('data-aos-easing') || element.getAttribute('data-sal-easing') || undefined
    };
    const key = `${info.type}|${info.duration}|${info.delay}|${info.easing}`;
    if (seen.has(key) && out.scrollReveal.length > 40) continue;
    seen.add(key);
    out.scrollReveal.push(info);
  }

  // 4. Libraries (globals and script addresses).
  const globals = { gsap: 'GSAP', ScrollTrigger: 'GSAP ScrollTrigger', lottie: 'Lottie', bodymovin: 'Lottie', AOS: 'AOS', WOW: 'WOW.js', Swiper: 'Swiper', Splide: 'Splide', Flickity: 'Flickity', Glide: 'Glide', Lenis: 'Lenis', LocomotiveScroll: 'Locomotive Scroll', Rellax: 'Rellax', anime: 'anime.js', Velocity: 'Velocity', Typed: 'Typed.js', CountUp: 'CountUp', ScrollReveal: 'ScrollReveal', Waypoint: 'Waypoints', Framer: 'Framer' };
  for (const [name, label] of Object.entries(globals)) { try { if (window[name]) out.libraries.push(label); } catch { /* blocked */ } }
  try { if (window.jQuery && window.jQuery.fn) { if (window.jQuery.fn.slick) out.libraries.push('Slick'); if (window.jQuery.fn.owlCarousel) out.libraries.push('Owl Carousel'); if (window.jQuery.fn.waypoint) out.libraries.push('Waypoints'); } } catch { /* ignore */ }
  const scriptNames = [...document.scripts].map((script) => script.src || '').join(' ');
  const byAddress = [[/framer-motion|framerusercontent|\/framer\b/i, 'Framer / Framer Motion'], [/gsap|ScrollTrigger/i, 'GSAP'], [/lottie|bodymovin|dotlottie/i, 'Lottie'], [/swiper/i, 'Swiper'], [/slick(?:\.min)?\.js|slick-carousel/i, 'Slick'], [/aos(?:\.|@|\/)/i, 'AOS'], [/lenis/i, 'Lenis'], [/elementor/i, 'Elementor animations'], [/webflow/i, 'Webflow interactions']];
  for (const [pattern, label] of byAddress) if (pattern.test(scriptNames)) out.libraries.push(label);
  out.libraries = [...new Set(out.libraries)];
  try { out.observers = Number(window.__veaveObserverCount || 0); } catch { out.observers = 0; }

  // 5. Carousels and their real settings.
  for (const element of [...document.querySelectorAll('.swiper,.swiper-container,.slick-slider,.splide,.flickity-enabled,.owl-carousel,.glide,[data-carousel],[data-slider]')].slice(0, 12)) {
    const info = { selector: selectorOf(element), library: '' };
    try {
      if (element.swiper && element.swiper.params) {
        const p = element.swiper.params;
        Object.assign(info, { library: 'Swiper', effect: p.effect, speed: p.speed, loop: Boolean(p.loop), slidesPerView: p.slidesPerView, autoplay: p.autoplay && p.autoplay.delay ? p.autoplay.delay : false, direction: p.direction });
      } else if (window.jQuery && element.classList.contains('slick-slider')) {
        const slick = window.jQuery(element).slick('getSlick');
        const o = slick && slick.options ? slick.options : {};
        Object.assign(info, { library: 'Slick', speed: o.speed, autoplay: o.autoplay ? o.autoplaySpeed : false, loop: Boolean(o.infinite), fade: Boolean(o.fade), slidesPerView: o.slidesToShow });
      } else if (element.splide && element.splide.options) {
        const o = element.splide.options;
        Object.assign(info, { library: 'Splide', speed: o.speed, autoplay: o.autoplay ? (o.interval || 5000) : false, loop: o.type === 'loop', slidesPerView: o.perPage });
      } else {
        info.library = [...element.classList].find((name) => /swiper|slick|splide|flickity|owl|glide/.test(name)) || 'carousel';
      }
    } catch { /* settings are optional */ }
    info.slides = element.querySelectorAll('.swiper-slide,.slick-slide:not(.slick-cloned),.splide__slide,.owl-item:not(.cloned),.glide__slide,[class*="slide"]').length;
    out.carousels.push(info);
  }

  // 5b. GSAP (when the page uses it): its tweens and scroll triggers are read from the library itself, so the recreation can use the same
  // library with the same targets, durations, easing and trigger positions instead of an approximation.
  try {
    const g = window.gsap;
    if (g && g.globalTimeline && typeof g.globalTimeline.getChildren === 'function') {
      const plain = (vars) => {
        const result = {};
        for (const [key, value] of Object.entries(vars || {})) {
          if (['onComplete', 'onStart', 'onUpdate', 'onRepeat', 'scrollTrigger', 'targets', 'overwrite', 'immediateRender', 'id', 'data', 'callbackScope'].includes(key)) continue;
          if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') result[key] = typeof value === 'string' ? value.slice(0, 60) : value;
        }
        return result;
      };
      const tweens = [];
      for (const child of g.globalTimeline.getChildren(true, true, false).slice(0, 80)) {
        let target = null;
        try { target = child.targets && child.targets()[0]; } catch { target = null; }
        if (!(target instanceof Element)) continue;
        tweens.push({ selector: selectorOf(target), duration: round(child.duration()), delay: round(child.delay()), repeat: child.repeat ? child.repeat() : 0, vars: plain(child.vars) });
      }
      const triggers = [];
      const ScrollTrigger = window.ScrollTrigger || (g.core && g.core.globals && g.core.globals().ScrollTrigger);
      if (ScrollTrigger && typeof ScrollTrigger.getAll === 'function') {
        for (const trigger of ScrollTrigger.getAll().slice(0, 60)) {
          const vars = trigger.vars || {};
          const element = vars.trigger instanceof Element ? vars.trigger : (typeof vars.trigger === 'string' ? document.querySelector(vars.trigger) : null);
          triggers.push({ selector: element ? selectorOf(element) : '', start: typeof vars.start === 'string' ? vars.start : String(vars.start || ''), end: typeof vars.end === 'string' ? vars.end : '', scrub: vars.scrub === undefined ? false : vars.scrub, pin: Boolean(vars.pin), toggleActions: vars.toggleActions || '' });
        }
      }
      if (tweens.length || triggers.length) out.gsap = { tweens, scrollTriggers: triggers };
    }
  } catch { /* GSAP details are optional */ }

  // 6. Media that moves.
  for (const video of [...document.querySelectorAll('video')].slice(0, 20)) {
    const rect = video.getBoundingClientRect();
    out.media.push({ type: 'video', selector: selectorOf(video), src: video.currentSrc || video.getAttribute('src') || (video.querySelector('source') && video.querySelector('source').getAttribute('src')) || '', poster: video.getAttribute('poster') || '', autoplay: video.autoplay, loop: video.loop, muted: video.muted, background: rect.width > 600 && (video.autoplay || video.loop), width: Math.round(rect.width), height: Math.round(rect.height) });
  }
  for (const element of [...document.querySelectorAll('lottie-player,dotlottie-player,dotlottie-wc,[data-lottie],[data-animation-path],[data-bm-renderer],[class*="lottie"]')].slice(0, 20)) {
    const src = element.getAttribute('src') || element.getAttribute('data-src') || element.getAttribute('data-animation-path') || element.getAttribute('data-lottie') || '';
    out.media.push({ type: 'lottie', selector: selectorOf(element), src, loop: element.hasAttribute('loop') || element.getAttribute('data-loop') === 'true', autoplay: element.hasAttribute('autoplay') || element.getAttribute('data-autoplay') === 'true' });
  }
  for (const image of [...document.querySelectorAll('img[src$=".gif"],img[src*=".gif?"],img[src$=".svg"],img[src$=".webp"]')].slice(0, 20)) {
    if (/\.gif(?:\?|$)/i.test(image.currentSrc || image.src)) out.media.push({ type: 'gif', selector: selectorOf(image), src: image.currentSrc || image.src });
  }
  return out;
}

/** Runs inside the page: marks hover candidates and returns how to find them again. */
function markHoverTargets(limit) {
  const clickable = [...document.querySelectorAll('a[href],button,[role="button"],[class*="card"],[class*="btn"],[class*="button"],li,nav a,img')];
  const picked = [];
  const seenClass = new Set();
  for (const element of clickable) {
    if (picked.length >= limit) break;
    const rect = element.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 14 || rect.width > 1200) continue;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const hasMotion = style.transitionDuration.split(',').some((value) => value.trim() !== '0s') || style.cursor === 'pointer';
    if (!hasMotion) continue;
    const key = `${element.tagName}.${String(element.className).split(/\s+/).slice(0, 3).join('.')}`;
    if (seenClass.has(key)) continue;
    seenClass.add(key);
    element.setAttribute('data-veave-hover', String(picked.length));
    picked.push(picked.length);
  }
  return picked;
}

function snapshotHover({ index, props }) {
  const element = document.querySelector(`[data-veave-hover="${index}"]`);
  if (!element) return null;
  const style = getComputedStyle(element);
  const values = {};
  for (const prop of props) values[prop] = style[prop];
  const selectorParts = [];
  let current = element;
  while (current && current !== document.body && selectorParts.length < 3) {
    let part = current.tagName.toLowerCase();
    const classes = [...current.classList].filter((name) => !/[0-9]{4,}/.test(name)).slice(0, 2);
    if (classes.length) part += classes.map((name) => `.${CSS.escape(name)}`).join('');
    selectorParts.unshift(part);
    current = current.parentElement;
  }
  return { selector: element.id ? `#${CSS.escape(element.id)}` : selectorParts.join(' > '), values, transition: { property: style.transitionProperty, duration: style.transitionDuration, easing: style.transitionTimingFunction } };
}

/**
 * Measures what changes when the pointer rests on the page's interactive elements. Nothing is clicked.
 * Returns [{ selector, changes: { prop: { from, to } }, transition }].
 */
async function captureHoverStates(page, { budgetMs = HOVER_BUDGET_MS, limit = MAX_HOVER_TARGETS } = {}) {
  const started = Date.now();
  const results = [];
  let marked = [];
  try {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    marked = await page.evaluate(markHoverTargets, limit);
    for (const index of marked) {
      if (Date.now() - started > budgetMs) break;
      const locator = page.locator(`[data-veave-hover="${index}"]`).first();
      const before = await page.evaluate(snapshotHover, { index, props: HOVER_PROPS }).catch(() => null);
      if (!before) continue;
      try {
        await locator.scrollIntoViewIfNeeded({ timeout: 600 });
        await locator.hover({ timeout: 800, force: false });
        await page.waitForTimeout(460);
      } catch { continue; }
      const after = await page.evaluate(snapshotHover, { index, props: HOVER_PROPS }).catch(() => null);
      if (!after) continue;
      const changes = {};
      for (const prop of HOVER_PROPS) if (before.values[prop] !== after.values[prop]) changes[prop] = { from: before.values[prop], to: after.values[prop] };
      if (Object.keys(changes).length) results.push({ selector: before.selector, changes, transition: before.transition });
    }
  } catch { /* hover states are optional */ } finally {
    await page.mouse.move(0, 0).catch(() => {});
    await page.evaluate(() => document.querySelectorAll('[data-veave-hover]').forEach((element) => element.removeAttribute('data-veave-hover'))).catch(() => {});
  }
  return results;
}

/** Counts IntersectionObserver users from the start of the page (the init script is added to the capture context). */
const OBSERVER_COUNTER_SCRIPT = `(() => {
  try {
    const Native = window.IntersectionObserver;
    if (!Native || window.__veaveObserverCount !== undefined) return;
    window.__veaveObserverCount = 0;
    window.IntersectionObserver = function (...args) { window.__veaveObserverCount += 1; return new Native(...args); };
    window.IntersectionObserver.prototype = Native.prototype;
  } catch (error) { /* the count is optional */ }
})();`;

/** The whole animation measurement of one page. Never throws: a page without it is still captured. */
async function captureAnimations(page) {
  try {
    const state = await page.evaluate(inspectAnimationState, { maxElements: 2500 });
    const hover = await captureHoverStates(page);
    return { ...state, hover, capturedAt: new Date().toISOString() };
  } catch {
    return null;
  }
}

/** A compact, prompt-sized view of the measurement (the facts the reconstruction needs, nothing decorative). */
function summarizeAnimations(animations, { maxRunning = 24, maxTransitions = 16, maxHover = 10 } = {}) {
  if (!animations) return null;
  const running = [];
  const seen = new Set();
  for (const item of animations.running || []) {
    const key = `${item.kind}|${item.name || item.property}|${item.duration}|${item.easing}|${item.selector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    running.push({ kind: item.kind, selector: item.selector, name: item.name, property: item.property, duration: item.duration, delay: item.delay, easing: item.easing, iterations: item.iterations, direction: item.direction, fill: item.fill });
    if (running.length >= maxRunning) break;
  }
  return {
    running,
    keyframes: animations.keyframes || {},
    transitions: (animations.transitions || []).slice(0, maxTransitions),
    hover: (animations.hover || []).slice(0, maxHover),
    scrollReveal: (animations.scrollReveal || []).slice(0, 12),
    libraries: animations.libraries || [],
    carousels: (animations.carousels || []).slice(0, 6),
    media: (animations.media || []).slice(0, 12),
    svgAnimations: animations.svgAnimations || 0,
    intersectionObservers: animations.observers || 0,
    gsap: animations.gsap ? { tweens: animations.gsap.tweens.slice(0, 30), scrollTriggers: animations.gsap.scrollTriggers.slice(0, 20) } : undefined
  };
}

module.exports = { captureAnimations, captureHoverStates, summarizeAnimations, inspectAnimationState, OBSERVER_COUNTER_SCRIPT };
