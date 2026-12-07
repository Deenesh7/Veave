'use strict';

/**
 * The structure of a rendered page, as measured in the browser: headers, logos, buttons and links, repeated card groups (a faculty
 * directory is one), pictures, empty painted boxes, headings and text blocks. The SAME function runs on the real website (live) and on the
 * clone's render, so the two can be compared structurally (see structuralAudit.js). Nothing about a particular site is assumed.
 */

/* eslint-disable no-undef */
// Runs inside a browser page. It must not use anything from this file's scope.
function inventoryInPage(options) {
  const limits = Object.assign({ maxItems: 400, maxText: 1500, maxGroups: 40 }, options || {});
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const key = (value) => norm(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const rectOf = (element) => element.getBoundingClientRect();
  const visible = (element) => {
    const rect = rectOf(element);
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return typeof element.checkVisibility === 'function' ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
  };
  const top = (element) => Math.round(rectOf(element).y + window.scrollY);
  const alpha = (color) => {
    const m = /^rgba?\(([^)]+)\)$/.exec(color || '');
    if (!m) return 0;
    const parts = m[1].split(',').map((part) => part.trim());
    return parts.length > 3 ? Number.parseFloat(parts[3]) : 1;
  };
  const regionOf = (element) => {
    if (element.closest('footer,[role="contentinfo"]')) return 'footer';
    if (element.closest('header,[role="banner"],nav')) return 'header';
    return top(element) < 220 ? 'top' : 'body';
  };
  const hash = (text) => { let h = 0; for (let i = 0; i < text.length; i += 1) h = ((h << 5) - h + text.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
  const classOf = (element) => String(element.className && element.className.baseVal !== undefined ? element.className.baseVal : element.className || '');
  const bgUrl = (element) => { const m = /url\(["']?([^"')]+)["']?\)/.exec(getComputedStyle(element).backgroundImage || ''); return m ? m[1] : ''; };
  const LOGO_HINT = /logo|brand|site-?title|site-?name|emblem|crest/i;

  // Headers (landmarks that are really on screen).
  // Only the site's header: a <header> inside the page's own content (an article's or a section's heading block) is not one.
  const headers = [...document.querySelectorAll('header,[role="banner"]')].filter((element) => visible(element) && (element.getAttribute('role') === 'banner' || !element.closest('main,article,section,aside,[role="main"]'))).map((element) => ({ tag: element.tagName.toLowerCase(), top: top(element), height: Math.round(rectOf(element).height), links: element.querySelectorAll('a').length }));

  // Logos.
  const logos = [];
  const seen = new Set();
  const consider = (element, kind, src) => {
    if (logos.length >= limits.maxItems || seen.has(element) || !visible(element)) return;
    const rect = rectOf(element);
    if (rect.width < 20 || rect.height < 12 || rect.width > 460 || rect.height > 240) return;
    const link = element.closest('a');
    const href = link ? (link.getAttribute('href') || '') : '';
    const toHome = /^(?:\/|\.\/?|#|index\.html?|https?:\/\/[^/]+\/?)$/i.test(href.trim()) || (link && link.pathname === '/' && link.origin === location.origin);
    const region = regionOf(element);
    const hinted = LOGO_HINT.test(classOf(element) + ' ' + (element.getAttribute('alt') || '') + ' ' + (element.getAttribute('id') || '') + ' ' + src + ' ' + (element.parentElement ? classOf(element.parentElement) : ''));
    if (!(hinted || (toHome && region !== 'body') || (region === 'header' && link))) return;
    seen.add(element);
    logos.push({ kind, key: kind === 'svg' ? `svg:${hash(element.outerHTML.slice(0, 3000))}` : src, alt: norm(element.getAttribute('alt') || element.getAttribute('aria-label') || ''), region, w: Math.round(rect.width), h: Math.round(rect.height), top: top(element), left: Math.round(rect.x) });
  };
  for (const img of document.images) consider(img, 'img', img.currentSrc || img.src || '');
  for (const svg of document.querySelectorAll('svg')) if (!svg.closest('button,[role="button"]') || LOGO_HINT.test(classOf(svg))) consider(svg, 'svg', '');
  for (const element of document.querySelectorAll('[class*="logo" i],[id*="logo" i]')) { const url = bgUrl(element); if (url) consider(element, 'bg', url); }

  // Buttons and links.
  const buttons = [];
  for (const element of document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"]')) {
    if (buttons.length >= limits.maxItems * 2) break;
    if (!visible(element)) continue;
    const rect = rectOf(element);
    if (rect.width < 16 || rect.height < 12) continue;
    if (/skip/i.test(classOf(element)) || /^#/.test(element.getAttribute('href') || '') && /^skip to/i.test(norm(element.textContent))) continue; // a skip link is only there for the keyboard
    const text = norm(element.innerText || element.value || '');
    const label = text || norm(element.getAttribute('aria-label') || element.getAttribute('title') || (element.querySelector('img[alt]') ? element.querySelector('img[alt]').getAttribute('alt') : ''));
    const before = getComputedStyle(element, '::before').content;
    const after = getComputedStyle(element, '::after').content;
    const hasIcon = Boolean(element.querySelector('svg,img,i,picture,[class*="icon" i],[class*="fa-" i]')) || (before && before !== 'none' && before !== 'normal' && before !== '""') || (after && after !== 'none' && after !== 'normal' && after !== '""') || Boolean(bgUrl(element));
    const style = getComputedStyle(element);
    const painted = alpha(style.backgroundColor) >= 0.5 || ['borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth'].some((name) => Number.parseFloat(style[name]) > 0);
    const buttonLike = element.tagName === 'BUTTON' || element.getAttribute('role') === 'button' || /btn|button/i.test(classOf(element)) || painted;
    const rawHref = element.tagName === 'A' ? (element.getAttribute('href') || '') : '';
    let href = rawHref;
    try { if (rawHref) { const url = new URL(rawHref, location.href); href = url.origin === location.origin ? url.pathname + url.search : url.href; } } catch { /* keep as written */ }
    buttons.push({ label, key: key(label), href, tag: element.tagName.toLowerCase(), buttonLike, hasIcon, empty: !label && !hasIcon, w: Math.round(rect.width), h: Math.round(rect.height), region: regionOf(element), top: top(element) });
  }

  // Repeated card groups: a parent whose visible children are several alike, sizeable blocks.
  const groups = [];
  const signature = (element) => `${element.tagName.toLowerCase()}.${classOf(element).split(/\s+/).filter((token) => token && !/^(?:cx-)?(?:is-|has-|active|selected|open|hover|visible|hidden|in-view|fade|animate)/i.test(token) && !/\d{3,}/.test(token)).map((token) => token.replace(/^cx-/, '')).sort().slice(0, 4).join('.')}`;
  const inspected = new Set();
  for (const parent of document.querySelectorAll('div,ul,ol,section,main,article,tbody,dl')) {
    if (groups.length >= limits.maxGroups || inspected.has(parent)) continue;
    const kids = [...parent.children].filter((child) => visible(child) && rectOf(child).width >= 90 && rectOf(child).height >= 60);
    if (kids.length < 3) continue;
    const bySignature = new Map();
    for (const kid of kids) { const sig = signature(kid); bySignature.set(sig, [...(bySignature.get(sig) || []), kid]); }
    for (const [sig, members] of bySignature) {
      if (members.length < 3) continue;
      const texts = members.map((member) => key(member.innerText || '').slice(0, 60)).filter(Boolean);
      const heads = members.map((member) => { const h = member.querySelector('h1,h2,h3,h4,h5,h6,strong,b,[class*="name" i],[class*="title" i]'); return key(h ? h.textContent : (member.innerText || '').split('\n')[0]).slice(0, 50); }).filter(Boolean);
      const pictures = members.filter((member) => member.querySelector('img,picture,svg') || bgUrl(member)).length;
      groups.push({ signature: sig, count: members.length, texts: texts.slice(0, 400), heads: heads.slice(0, 400), withPicture: pictures, w: Math.round(rectOf(members[0]).width), h: Math.round(rectOf(members[0]).height), top: top(members[0]) });
      members.forEach((member) => inspected.add(member));
    }
  }

  // Pictures.
  const images = [];
  for (const img of document.images) {
    if (images.length >= limits.maxItems * 2) break;
    if (!visible(img)) continue;
    const rect = rectOf(img);
    if (rect.width < 40 || rect.height < 40) continue;
    images.push({ src: img.currentSrc || img.src || '', alt: norm(img.alt || ''), w: Math.round(rect.width), h: Math.round(rect.height), ok: img.complete && img.naturalWidth > 0, region: regionOf(img), top: top(img) });
  }
  for (const element of document.querySelectorAll('*')) {
    if (images.length >= limits.maxItems * 2) break;
    const url = bgUrl(element);
    if (!url || element.tagName === 'IMG' || !visible(element)) continue;
    const rect = rectOf(element);
    if (rect.width < 80 || rect.height < 60) continue;
    images.push({ src: url, alt: '', w: Math.round(rect.width), h: Math.round(rect.height), ok: true, background: true, region: regionOf(element), top: top(element) });
  }

  // Painted boxes with nothing in them: no text, no picture, no icon, no control. (Transparent spacers are not counted: they paint nothing.)
  const blanks = [];
  const MEDIA = 'img,picture,video,canvas,iframe,svg,input,select,textarea,button,a,object,embed,audio,table,hr';
  for (const element of document.querySelectorAll('div,section,span,li,p,figure,aside,article,header,footer,nav')) {
    if (blanks.length >= limits.maxItems) break;
    if (norm(element.textContent) || element.querySelector(MEDIA)) continue;
    if (!visible(element)) continue;
    const rect = rectOf(element);
    if (rect.width < 60 || rect.height < 24) continue;
    const style = getComputedStyle(element);
    if (style.backgroundImage && style.backgroundImage !== 'none') continue;
    const before = getComputedStyle(element, '::before').content;
    const after = getComputedStyle(element, '::after').content;
    if ((before && before !== 'none' && before !== 'normal') || (after && after !== 'none' && after !== 'normal')) continue;
    const bordered = ['borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth'].some((name) => Number.parseFloat(style[name]) > 0 && alpha(style[name.replace('Width', 'Color')]) > 0.05);
    const shadow = style.boxShadow && style.boxShadow !== 'none';
    const painted = alpha(style.backgroundColor) >= 0.5;
    if (!(painted || bordered || shadow)) continue;
    // An element that only holds a background-coloured box for a layout reason is still a blank rectangle to the visitor.
    blanks.push({ tag: element.tagName.toLowerCase(), cls: classOf(element).split(/\s+/).slice(0, 3).join('.'), w: Math.round(rect.width), h: Math.round(rect.height), top: top(element), bg: style.backgroundColor, region: regionOf(element) });
  }

  // Headings and text blocks, in page order.
  const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible).slice(0, 300).map((element) => ({ level: Number(element.tagName[1]), text: norm(element.textContent).slice(0, 160), top: top(element) }));
  const textBlocks = [];
  for (const element of document.querySelectorAll('p,li,blockquote,td,th,figcaption,dd,dt,h1,h2,h3,h4,h5,h6')) {
    if (textBlocks.length >= 1500) break;
    if (!visible(element)) continue;
    const own = norm(element.innerText);
    if (own.length < 25) continue;
    textBlocks.push({ key: key(own).slice(0, limits.maxText), length: own.length, tag: element.tagName.toLowerCase(), top: top(element) });
  }
  const links = [...document.querySelectorAll('a[href]')].filter(visible).slice(0, 1500).map((element) => ({ href: element.getAttribute('href'), text: norm(element.innerText).slice(0, 80) }));
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight }, docHeight: Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement.scrollHeight),
    headers, logos, buttons, groups, images, blanks, headings, textBlocks, links, fullTextKey: key(document.body ? document.body.innerText : '').slice(0, 600000)
  };
}

module.exports = { inventoryInPage };
