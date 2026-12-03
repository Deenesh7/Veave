/**
 * What the research browser reads from a rendered page. `extractInPage` runs INSIDE Chromium (so JavaScript-rendered and lazy-loaded
 * content is what a visitor sees), `autoScroll` triggers lazy loading first.
 */

async function autoScroll(page, { maxMs = 4000, step = 700 } = {}) {
  const started = Date.now();
  try {
    await page.evaluate(async ({ maxMs: limit, step: size, started: t0 }) => {
      let last = -1;
      for (let i = 0; i < 40 && Date.now() - t0 < limit; i += 1) {
        window.scrollBy(0, size);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const y = window.scrollY + window.innerHeight;
        if (y >= document.documentElement.scrollHeight - 2 && y === last) break;
        last = y;
      }
      window.scrollTo(0, 0);
    }, { maxMs, step, started });
  } catch { /* a page that navigates away while scrolling is simply read as it is */ }
}

/** Runs in the page. Keep it self-contained: no closures over Node variables. */
function extractInPage(opts) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const abs = (value) => { try { return new URL(value, document.baseURI).href; } catch { return ''; } };
  const shown = (el) => { try { return typeof el.checkVisibility === 'function' ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true; } catch { return true; } };
  const inside = (el, selector) => Boolean(el.closest(selector));
  const CHROME = 'nav, footer, aside, script, style, noscript, svg, [role=navigation], [role=contentinfo], [role=banner] nav, [aria-hidden="true"], .cookie, #cookie, [class*="cookie-"], [id*="cookie"], [class*="consent"]';

  const headings = [];
  const paragraphs = [];
  const lines = [];
  const seenText = new Set();
  for (const el of document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,blockquote,figcaption,dt,dd,summary,td')) {
    if (lines.length > 900) break;
    if (inside(el, CHROME) || !shown(el)) continue;
    const text = clean(el.innerText || el.textContent);
    if (!text || text.length < 2 || seenText.has(text)) continue;
    if (/^h[1-6]$/i.test(el.tagName)) {
      seenText.add(text);
      headings.push({ level: Number(el.tagName[1]), text: text.slice(0, 200) });
      lines.push(`${'#'.repeat(Number(el.tagName[1]))} ${text.slice(0, 200)}`);
    } else if (text.length >= 25 || el.tagName === 'LI' || el.tagName === 'TD') {
      if (el.tagName === 'TD') continue; // table cells are read with their table below
      if (el.querySelector('p, li, blockquote') && el.tagName !== 'LI') continue; // the inner blocks carry the text
      seenText.add(text);
      if (text.length >= 40) paragraphs.push(text.slice(0, 1200));
      lines.push(el.tagName === 'LI' ? `- ${text.slice(0, 500)}` : text.slice(0, 1500));
    }
  }
  let text = lines.join('\n');
  if (text.length < 400) text = clean(document.body ? document.body.innerText : '').slice(0, 20000);

  const tables = [];
  for (const table of document.querySelectorAll('table')) {
    if (tables.length >= 6) break;
    if (inside(table, CHROME) || !shown(table)) continue;
    const rows = [...table.querySelectorAll('tr')].slice(0, 41).map((tr) => [...tr.children].map((cell) => clean(cell.innerText || cell.textContent).slice(0, 160)));
    if (rows.length < 2 || !rows.some((row) => row.length > 1)) continue;
    tables.push({ caption: clean(table.querySelector('caption')?.innerText || '').slice(0, 160), header: rows[0], rows: rows.slice(1, 41) });
  }

  const links = [];
  const contacts = { emails: [], phones: [] };
  const seenLink = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    if (links.length >= 700) break;
    const raw = a.getAttribute('href') || '';
    if (/^mailto:/i.test(raw)) { const mail = raw.slice(7).split('?')[0]; if (mail && !contacts.emails.includes(mail)) contacts.emails.push(mail); continue; }
    if (/^tel:/i.test(raw)) { const phone = raw.slice(4); if (phone && !contacts.phones.includes(phone)) contacts.phones.push(phone); continue; }
    if (/^(javascript:|#|data:)/i.test(raw)) continue;
    const url = abs(raw);
    if (!/^https?:/i.test(url)) continue;
    const label = clean(a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || a.querySelector('img')?.alt || '').slice(0, 140);
    const key = `${url}|${label}`;
    if (seenLink.has(key)) continue;
    seenLink.add(key);
    links.push({ url, text: label, nav: inside(a, 'nav, [role=navigation], header, .menu, .navbar, .nav, [class*="menu"]'), footer: inside(a, 'footer, [role=contentinfo]'), rel: a.getAttribute('rel') || '' });
  }

  const images = [];
  const seenImage = new Set();
  const bestFromSrcset = (srcset) => {
    let best = ''; let width = 0;
    for (const part of String(srcset || '').split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      const w = Number.parseInt(d, 10) || 0;
      if (u && w >= width) { best = u; width = w; }
    }
    return best;
  };
  const headingBefore = (el) => {
    let node = el;
    for (let hops = 0; node && hops < 8; hops += 1) {
      let sib = node.previousElementSibling;
      while (sib) { const h = /^H[1-6]$/.test(sib.tagName) ? sib : sib.querySelector?.('h1,h2,h3'); if (h) return clean(h.innerText).slice(0, 120); sib = sib.previousElementSibling; }
      node = node.parentElement;
      const own = node?.querySelector?.('h1,h2,h3');
      if (own) return clean(own.innerText).slice(0, 120);
    }
    return '';
  };
  const pushImage = (record) => {
    if (!record.url || !/^https?:/i.test(record.url) || seenImage.has(record.url)) return;
    seenImage.add(record.url);
    images.push(record);
  };
  for (const img of document.querySelectorAll('img')) {
    if (images.length >= 160) break;
    const src = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy') || bestFromSrcset(img.getAttribute('srcset') || img.getAttribute('data-srcset'));
    const url = abs(src);
    const rect = img.getBoundingClientRect();
    const hint = `${img.className} ${img.id} ${src} ${img.alt}`;
    pushImage({
      url, alt: clean(img.alt).slice(0, 200), title: clean(img.title).slice(0, 120),
      width: img.naturalWidth || Math.round(rect.width), height: img.naturalHeight || Math.round(rect.height),
      renderedWidth: Math.round(rect.width), renderedHeight: Math.round(rect.height),
      loaded: img.complete && img.naturalWidth > 0, kind: 'img',
      logo: /logo|brand|emblem|crest/i.test(hint) || Boolean(img.closest('.logo, .site-logo, .navbar-brand, [class*="logo"], a[href="/"]')),
      inHeader: inside(img, 'header, nav'), inFooter: inside(img, 'footer'),
      caption: clean(img.closest('figure')?.querySelector('figcaption')?.innerText || '').slice(0, 200),
      nearHeading: headingBefore(img), top: Math.round(rect.top + window.scrollY)
    });
  }
  let backgrounds = 0;
  for (const el of document.querySelectorAll('section, header, div, a, figure, li')) {
    if (backgrounds >= 24 || images.length >= 190) break;
    const rect = el.getBoundingClientRect();
    if (rect.width < 300 || rect.height < 160) continue;
    const bg = getComputedStyle(el).backgroundImage;
    const match = /url\(["']?([^"')]+)["']?\)/.exec(bg || '');
    if (!match || /^data:/.test(match[1])) continue;
    backgrounds += 1;
    pushImage({ url: abs(match[1]), alt: '', title: '', width: 0, height: 0, renderedWidth: Math.round(rect.width), renderedHeight: Math.round(rect.height), loaded: true, kind: 'background', logo: false, inHeader: inside(el, 'header, nav'), inFooter: inside(el, 'footer'), caption: '', nearHeading: clean(el.querySelector('h1,h2,h3')?.innerText || headingBefore(el)).slice(0, 120), top: Math.round(rect.top + window.scrollY) });
  }
  const meta = (selector) => document.querySelector(selector)?.getAttribute('content') || '';
  for (const [selector, kind] of [['meta[property="og:image"]', 'og'], ['meta[name="twitter:image"]', 'og']]) {
    const content = meta(selector);
    if (content) pushImage({ url: abs(content), alt: clean(meta('meta[property="og:image:alt"]')), title: clean(meta('meta[property="og:title"]')), width: Number.parseInt(meta('meta[property="og:image:width"]'), 10) || 0, height: Number.parseInt(meta('meta[property="og:image:height"]'), 10) || 0, loaded: true, kind, logo: false, inHeader: false, inFooter: false, caption: '', nearHeading: '', top: 0 });
  }
  for (const link of document.querySelectorAll('link[rel~="apple-touch-icon"], link[rel~="icon"]')) {
    const size = Number.parseInt((link.getAttribute('sizes') || '').split('x')[0], 10) || 0;
    if (size >= 120 || /apple-touch-icon/.test(link.getAttribute('rel') || '')) pushImage({ url: abs(link.getAttribute('href')), alt: 'site icon', title: '', width: size, height: size, loaded: true, kind: 'icon', logo: true, inHeader: true, inFooter: false, caption: '', nearHeading: '', top: 0 });
  }

  const structured = [];
  const WANTED = /Organization|Corporation|School|University|College|Hospital|Medical|LocalBusiness|Restaurant|Store|Clinic|Place|Person|Event|Course|WebSite/i;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const type = [].concat(node['@type'] || []).join(',');
    if (type && WANTED.test(type)) {
      const pick = (v) => (v && typeof v === 'object' ? (v.url || v['@id'] || v.name || JSON.stringify(v).slice(0, 200)) : v);
      structured.push({ type, name: clean(node.name), url: pick(node.url), description: clean(node.description).slice(0, 400), logo: pick(node.logo), image: [].concat(node.image || []).map(pick).filter(Boolean).slice(0, 4), telephone: node.telephone, email: node.email, foundingDate: node.foundingDate, address: node.address && typeof node.address === 'object' ? clean([node.address.streetAddress, node.address.addressLocality, node.address.addressRegion, node.address.postalCode, node.address.addressCountry].filter(Boolean).join(', ')) : clean(node.address), sameAs: [].concat(node.sameAs || []).slice(0, 8) });
    }
    if (node['@graph']) visit(node['@graph']);
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    if (structured.length >= 6) break;
    try { visit(JSON.parse(script.textContent)); } catch { /* malformed structured data is ignored */ }
  }

  const next = document.querySelector('a[rel~="next"], link[rel="next"]');
  let nextUrl = next ? abs(next.getAttribute('href')) : '';
  const pageLinks = [];
  for (const a of document.querySelectorAll('.pagination a, .pager a, .page-numbers a, nav[aria-label*="agination" i] a, ul.pages a')) {
    const label = clean(a.innerText);
    const url = abs(a.getAttribute('href'));
    if (!url || /^javascript/i.test(url)) continue;
    if (!nextUrl && /^(next|older|more|›|»|>|→)/i.test(label)) nextUrl = url;
    if (/^\d{1,3}$/.test(label) && pageLinks.length < 12) pageLinks.push({ page: Number(label), url });
  }

  const footerText = clean(document.querySelector('footer')?.innerText || '').slice(0, 800);
  const licenseHint = (() => {
    const rel = document.querySelector('link[rel~="license"], a[rel~="license"]');
    if (rel) return `declared license link: ${abs(rel.getAttribute('href'))}`;
    const hay = `${meta('meta[name="rights"]')} ${meta('meta[name="copyright"]')} ${footerText}`;
    const cc = /creative commons[^.]{0,60}|CC[- ]BY[- A-Z0-9.]{0,20}|public domain/i.exec(hay);
    if (cc) return cc[0].trim();
    const rights = /(?:©|copyright)[^.]{0,80}|all rights reserved/i.exec(hay);
    return rights ? rights[0].trim() : '';
  })();

  return {
    title: clean(document.title).slice(0, 240),
    description: clean(meta('meta[name="description"]') || meta('meta[property="og:description"]')).slice(0, 500),
    siteName: clean(meta('meta[property="og:site_name"]')),
    canonical: abs(document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '') || '',
    lang: document.documentElement.lang || '',
    headings: headings.slice(0, 80), paragraphs: paragraphs.slice(0, 120), text: text.slice(0, opts.maxText || 60000),
    tables, links, contacts, images, structured, nextUrl, pageLinks, licenseHint,
    copyright: /©|copyright/i.test(footerText) ? footerText.slice(0, 200) : ''
  };
}

module.exports = { autoScroll, extractInPage };
