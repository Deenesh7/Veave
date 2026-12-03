/**
 * The page reader for HTML. `walkDom` is written as ONE self-contained function so it can run inside the browser (Playwright, for pages built
 * by JavaScript) and in Node over a parsed document (static HTML) with the same result. It uses only the standard DOM.
 */
function walkDom(doc, base, options) {
  var opts = options || {};
  var elements = [];
  var anchors = [];
  var BLOCK_SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|IFRAME|CANVAS|HEAD|META|LINK|OBJECT|EMBED|VIDEO|AUDIO|SELECT|OPTION|BUTTON|INPUT|TEXTAREA|FORM)$/;
  var INLINE = /^(A|SPAN|B|STRONG|I|EM|U|SMALL|MARK|ABBR|CITE|CODE|SUB|SUP|LABEL|TIME|BR|S|DEL|INS|Q|BDI|BDO|WBR|DFN|KBD|SAMP|VAR|FONT)$/;
  var REGION_BY_TAG = { NAV: 'nav', HEADER: 'header', FOOTER: 'footer', ASIDE: 'aside', MAIN: 'main', ARTICLE: 'main' };
  var REGION_BY_ROLE = { navigation: 'nav', banner: 'header', contentinfo: 'footer', complementary: 'aside', main: 'main' };
  function abs(value) { try { return new URL(value, base).href; } catch (e) { return ''; } }
  function norm(text) { return String(text == null ? '' : text).replace(/\s+/g, ' ').trim(); }
  function hidden(el) {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.getAttribute('hidden') !== null) return true;
    var style = el.getAttribute('style') || '';
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
    try { if (typeof getComputedStyle === 'function') { var cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return true; } } catch (e) { /* no layout engine */ }
    return false;
  }
  function regionOf(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var role = n.getAttribute && n.getAttribute('role');
      if (role && REGION_BY_ROLE[role]) return REGION_BY_ROLE[role];
      if (REGION_BY_TAG[n.tagName]) { if (n.tagName === 'HEADER' && n.parentElement && /^(ARTICLE|SECTION|MAIN)$/.test(n.parentElement.tagName)) continue; return REGION_BY_TAG[n.tagName]; }
    }
    return 'main';
  }
  function linksIn(el) {
    var out = [];
    var list = el.tagName === 'A' ? [el] : Array.prototype.slice.call(el.querySelectorAll('a[href]'));
    for (var i = 0; i < list.length; i += 1) {
      var href = list[i].getAttribute('href') || '';
      if (!href || /^(#|javascript:|data:)/i.test(href)) continue;
      var url = abs(href);
      if (/^(https?:|mailto:|tel:)/i.test(url)) out.push({ url: url, text: norm(list[i].textContent).slice(0, 200) });
    }
    return out;
  }
  function bestSrc(img) {
    var srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    var best = ''; var bestWidth = -1;
    srcset.split(',').forEach(function (part) {
      var bits = part.trim().split(/\s+/);
      if (!bits[0]) return;
      var width = /w$/.test(bits[1] || '') ? parseInt(bits[1], 10) : (/x$/.test(bits[1] || '') ? parseFloat(bits[1]) * 1000 : 0);
      if (width > bestWidth) { bestWidth = width; best = bits[0]; }
    });
    return abs(best || img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || '');
  }
  function push(el, fields) { fields.region = regionOf(el); elements.push(fields); }
  function imageOf(img, extra) {
    var src = bestSrc(img);
    if (!src || /^data:image\/gif;base64,R0lGOD/.test(src)) return;
    var width = img.naturalWidth || parseInt(img.getAttribute('width'), 10) || 0;
    var height = img.naturalHeight || parseInt(img.getAttribute('height'), 10) || 0;
    var link = img.closest ? img.closest('a[href]') : null;
    push(img, Object.assign({ type: 'image', src: src, alt: norm(img.getAttribute('alt')), title: norm(img.getAttribute('title')), width: width, height: height, links: link ? linksIn(link).slice(0, 1) : [] }, extra || {}));
  }
  function listOf(el, level, out) {
    Array.prototype.forEach.call(el.children, function (li) {
      if (li.tagName !== 'LI') return;
      var own = norm(Array.prototype.filter.call(li.childNodes, function (n) { return n.nodeType === 3 || (n.nodeType === 1 && !/^(UL|OL)$/.test(n.tagName)); }).map(function (n) { return n.textContent; }).join(' '));
      if (own) out.push({ text: own, level: level });
      Array.prototype.forEach.call(li.children, function (child) { if (/^(UL|OL)$/.test(child.tagName)) listOf(child, level + 1, out); });
    });
  }
  function tableOf(table) {
    var rows = []; var cells = []; var header = false;
    var trs = Array.prototype.slice.call(table.querySelectorAll('tr'));
    trs.forEach(function (tr, r) {
      var row = [];
      Array.prototype.forEach.call(tr.children, function (cell) {
        if (cell.tagName !== 'TH' && cell.tagName !== 'TD') return;
        var text = norm(cell.textContent);
        var colSpan = parseInt(cell.getAttribute('colspan'), 10) || 1;
        var rowSpan = parseInt(cell.getAttribute('rowspan'), 10) || 1;
        if (cell.tagName === 'TH') header = true;
        cells.push({ row: r, col: row.length, rowSpan: rowSpan, colSpan: colSpan, text: text, header: cell.tagName === 'TH' });
        row.push(text);
        for (var k = 1; k < colSpan; k += 1) row.push('');
      });
      if (row.some(Boolean)) rows.push(row);
    });
    var caption = table.querySelector('caption');
    return { rows: rows, cells: cells, header: header, caption: caption ? norm(caption.textContent) : '' };
  }
  function flush(parent, run) {
    var text = norm(run.text);
    if (text.length > 0 && (text.length > 1 || /\w/.test(text))) push(parent, { type: 'paragraph', text: text, links: run.links });
    run.text = ''; run.links = [];
  }
  function visit(parent) {
    var run = { text: '', links: [] };
    Array.prototype.forEach.call(parent.childNodes, function (node) {
      if (node.nodeType === 3) { run.text += node.textContent; return; }
      if (node.nodeType !== 1) return;
      var tag = node.tagName;
      if (BLOCK_SKIP.test(tag) || hidden(node)) return;
      if (INLINE.test(tag)) {
        if (tag === 'BR') { run.text += ' '; return; }
        var inner = node.querySelector && node.querySelector('img, table, ul, ol, h1, h2, h3, h4, h5, h6, p, div, figure');
        if (!inner) { run.text += ' ' + node.textContent + ' '; run.links = run.links.concat(linksIn(node)); return; }
      }
      flush(parent, run);
      if (/^H[1-6]$/.test(tag)) { var h = norm(node.textContent); if (h) push(node, { type: 'heading', level: Number(tag[1]), text: h, links: linksIn(node) }); return; }
      if (tag === 'P') { var p = norm(node.textContent); if (p) push(node, { type: 'paragraph', text: p, links: linksIn(node) }); node.querySelectorAll && Array.prototype.forEach.call(node.querySelectorAll('img'), function (img) { imageOf(img); }); return; }
      if (tag === 'UL' || tag === 'OL') { var items = []; listOf(node, 0, items); if (items.length) push(node, { type: 'list', listItems: items.map(function (i) { return i.text; }), levels: items.map(function (i) { return i.level; }), ordered: tag === 'OL', links: linksIn(node) }); return; }
      if (tag === 'TABLE') { var t = tableOf(node); if (t.rows.length) push(node, { type: 'table', rows: t.rows, cells: t.cells, headerRow: t.header, caption: t.caption, links: linksIn(node) }); return; }
      if (tag === 'IMG') { imageOf(node); return; }
      if (tag === 'PICTURE') { var img = node.querySelector('img'); if (img) { var source = node.querySelector('source[srcset]'); if (source && !img.getAttribute('srcset')) img.setAttribute('srcset', source.getAttribute('srcset')); imageOf(img); } return; }
      if (tag === 'FIGURE') { var fi = node.querySelector('img'); var cap = node.querySelector('figcaption'); if (fi) imageOf(fi, { caption: cap ? norm(cap.textContent) : '' }); else visit(node); return; }
      if (tag === 'BLOCKQUOTE') { var q = norm(node.textContent); if (q) push(node, { type: 'quote', text: q, links: linksIn(node) }); return; }
      if (tag === 'PRE') { var code = String(node.textContent || '').trim(); if (code) push(node, { type: 'paragraph', text: code.slice(0, 4000), code: true, links: [] }); return; }
      if (tag === 'MATH' || (node.getAttribute && /katex|mathjax/i.test(node.getAttribute('class') || '') && !node.querySelector('.katex'))) {
        var annotation = node.querySelector && node.querySelector('annotation[encoding="application/x-tex"]');
        var formula = norm(annotation ? annotation.textContent : node.textContent);
        if (formula) push(node, { type: 'equation', text: formula, formula: formula, links: [] });
        return;
      }
      visit(node);
    });
    flush(parent, run);
  }
  var root = doc.body || doc.documentElement;
  // Only one part of the page is wanted (an address with #section, or a selector): everything else is left out.
  var scoped = false; var missing = false;
  if (opts.section) {
    var wanted = null;
    try { wanted = /^[#.\[]/.test(opts.section) ? doc.querySelector(opts.section) : (doc.getElementById(opts.section) || doc.querySelector('#' + opts.section)); } catch (e) { wanted = null; }
    if (wanted) { root = wanted; scoped = true; } else missing = true;
  }
  visit(root);
  Array.prototype.forEach.call(root.querySelectorAll('a[href]'), function (a) {
    if (hidden(a)) return;
    var href = a.getAttribute('href') || '';
    if (!href || /^(#|javascript:|data:)/i.test(href)) return;
    var url = abs(href);
    if (!/^(https?:|mailto:|tel:)/i.test(url)) return;
    anchors.push({ url: url, text: norm(a.textContent).slice(0, 200) || norm(a.getAttribute('aria-label') || a.getAttribute('title')), region: regionOf(a), rel: a.getAttribute('rel') || '' });
  });
  function meta(name) { var el = doc.querySelector('meta[name="' + name + '"], meta[property="' + name + '"]'); return el ? norm(el.getAttribute('content')) : ''; }
  var jsonld = [];
  Array.prototype.forEach.call(doc.querySelectorAll('script[type="application/ld+json"]'), function (s) { try { jsonld.push(JSON.parse(s.textContent)); } catch (e) { /* not valid */ } });
  var canonical = doc.querySelector('link[rel="canonical"]');
  return {
    title: norm(doc.title), language: (doc.documentElement.getAttribute('lang') || '').slice(0, 12),
    description: meta('description') || meta('og:description'), ogImage: abs(meta('og:image')), canonical: canonical ? abs(canonical.getAttribute('href')) : '',
    scoped: scoped, sectionMissing: missing, elements: elements, anchors: anchors, jsonld: JSON.stringify(jsonld).length < 20000 ? jsonld : []
  };
}

/** Reads a static HTML string (no scripts run) with the same walker. */
function walkHtml(html, base) {
  const { parseHTML } = require('linkedom');
  const { document } = parseHTML(String(html));
  return walkDom(document, base, {});
}

module.exports = { walkDom, walkHtml };
