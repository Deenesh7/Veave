// Scripts that run INSIDE the preview frames. They are written as real functions (so they are checked and formatted like the rest of
// the code) and sent to the frame as text with toString(); they must not use anything from outside their own body.

/**
 * Runs first in the preview and tells the other scripts what a "section" of the page is. Pages are not all built from <section> tags:
 * on one page the blocks are <section>s, on another they are a <header> and plain <div>s. So it is decided from the page's structure
 * and nothing else (no names, routes or class names): the blocks are the top-level pieces of the page's content area (the <main>, or the
 * app root without the site's own header, navigation and footer), looking inside a wrapper that holds only one block-sized child. A real
 * <section> inside that content is preferred, as before. Exposes window.__studioBlocks = { all(), of(node) }.
 */
export function blocksScript() {
  // Scripts and styles are not content, and a picture, video or frame is not a section (it holds no text to edit).
  var SKIP = /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META|IMG|PICTURE|VIDEO|CANVAS|SVG|IFRAME)$/i;
  var CHROME = /^(HEADER|NAV|FOOTER)$/;
  function shown(el) {
    if (!el || el.nodeType !== 1 || SKIP.test(el.tagName)) return false;
    var r = el.getBoundingClientRect();
    if (r.height < 24 || r.width < 40) return false;
    var cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.position !== 'fixed';
  }
  function kids(el, withoutChrome) {
    var out = [];
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) { if (shown(c) && !(withoutChrome && CHROME.test(c.tagName))) out.push(c); }
    return out;
  }
  // A block is something with a real size of its own: a section or an article, a heading band, or anything at least 120px tall.
  function blockSized(c) { return /^(SECTION|ARTICLE|HEADER)$/.test(c.tagName) || c.getBoundingClientRect().height >= 120; }
  function top() {
    var el = document.querySelector('main') || document.getElementById('root') || document.body;
    var withoutChrome = el.tagName !== 'MAIN';
    var list = kids(el, withoutChrome);
    for (var depth = 0; depth < 4 && list.length === 1; depth += 1) {
      var inner = kids(list[0], false);
      if (inner.filter(blockSized).length < 2) break;
      el = list[0];
      list = inner;
    }
    return list;
  }
  function all() {
    var list = top();
    return list.length ? list : Array.prototype.slice.call(document.querySelectorAll('section'));
  }
  function of(node) {
    var start = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!start) return null;
    var blocks = all();
    var inside = function (el) { return blocks.some(function (b) { return b === el || b.contains(el); }); };
    var section = start.closest ? start.closest('section') : null;
    if (section && inside(section)) return section;
    for (var n = start; n && n !== document.body; n = n.parentElement) { if (blocks.indexOf(n) >= 0) return n; }
    return null;
  }
  window.__studioBlocks = { all: all, of: of };
}

/** In the website preview: a pen button at the top right of the section under the pointer. Clicking it sends that section to the studio. */
export function penScript() {
  var btn = document.createElement('button');
  btn.id = 'studio-pen';
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Edit this section with AI');
  btn.title = 'Open the AI section editor';
  btn.style.cssText = 'position:fixed;z-index:2147483000;display:none;width:28px;height:28px;border-radius:8px;border:1px solid rgba(255,255,255,.85);background:rgba(94,123,95,.92);color:#fff;cursor:pointer;box-shadow:0 1px 6px rgba(0,0,0,.25);opacity:.9;align-items:center;justify-content:center;padding:0;margin:0';
  btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  document.body.appendChild(btn);
  var cur = null;
  // The hover pen is not shown: sections are opened in the AI editor from the pen in the studio's Sections list.
  var enabled = false;
  // What a section is comes from the shared helper (a <section>, or the page's top-level block on pages that do not use <section>).
  function blocks() { return window.__studioBlocks || { all: function () { return document.querySelectorAll('section'); }, of: function (n) { return n && n.closest ? n.closest('section') : null; } }; }
  function sectionOf(node) { return blocks().of(node); }
  // How far down the page's own fixed or sticky navigation bar reaches from the top of the window (0 when there is none). A section that
  // is scrolled under it is only visible below it, so that is where the button belongs.
  function topInset() {
    var inset = 0;
    var stack = document.elementsFromPoint(Math.round(window.innerWidth / 2), 2);
    for (var i = 0; i < stack.length; i += 1) {
      var el = stack[i];
      if (el === btn || el === document.documentElement || el === document.body) continue;
      for (var n = el; n && n !== document.body; n = n.parentElement) {
        var position = window.getComputedStyle(n).position;
        if (position === 'fixed' || position === 'sticky') {
          var box = n.getBoundingClientRect();
          if (box.width >= window.innerWidth * 0.5 && box.height < window.innerHeight * 0.5) inset = Math.max(inset, box.bottom);
          break;
        }
      }
    }
    return Math.max(0, Math.min(inset, 400));
  }
  function place() {
    if (!enabled || !cur) { btn.style.display = 'none'; return; }
    var r = cur.getBoundingClientRect();
    var visibleTop = Math.max(r.top, topInset());
    if (r.bottom - visibleTop < 48 || r.top > window.innerHeight - 48) { btn.style.display = 'none'; return; }
    btn.style.display = 'flex';
    btn.style.top = visibleTop + 8 + 'px';
    btn.style.left = Math.max(Math.min(r.right, document.documentElement.clientWidth) - 28 - 8, 4) + 'px';
  }
  // The pointer often crosses the navigation bar (or a gap) on its way to the button: leaving the section only hides the button after a
  // short pause, and not at all while the pointer is on the button.
  var leaveTimer = null;
  // One click on the pen "lifts" the section: it stands out and every other section is dimmed and cannot be touched, as if the owner
  // were working only inside it. Clicking the pen again, pressing Escape or clicking outside the section puts the page back.
  var lifted = null;
  var liftStyle = document.createElement('style');
  liftStyle.textContent = '[data-studio-locked]{opacity:.2!important;filter:blur(12px) grayscale(.6) brightness(.4)!important;pointer-events:none!important;user-select:none!important;transition:opacity .25s ease,filter .25s ease}'
    + '[data-studio-lifted]{transform:translateY(-12px) scale(1.012)!important;border-radius:14px;box-shadow:0 30px 70px rgba(0,0,0,.4),0 0 0 3px #5E7B5F!important}';
  document.head.appendChild(liftStyle);
  function unlift() {
    if (!lifted) return;
    var locked = document.querySelectorAll('[data-studio-locked]');
    for (var i = 0; i < locked.length; i += 1) locked[i].removeAttribute('data-studio-locked');
    var gone = lifted;
    gone.removeAttribute('data-studio-lifted');
    setTimeout(function () { if (!gone.hasAttribute('data-studio-lifted')) gone.style.transition = ''; }, 450);
    if (lifted.getAttribute('data-studio-lift-pos')) { lifted.style.position = ''; lifted.style.zIndex = ''; lifted.removeAttribute('data-studio-lift-pos'); }
    lifted = null;
    window.dispatchEvent(new CustomEvent('studio-unlift'));
    window.parent.postMessage({ type: 'studio-lift-state', lifted: false }, '*');
    btn.style.background = 'rgba(94,123,95,.92)';
    btn.setAttribute('aria-pressed', 'false');
  }
  function lift(section) {
    unlift();
    lifted = section;
    var all = blocks().all();
    for (var i = 0; i < all.length; i += 1) {
      var other = all[i];
      if (other !== section && !other.contains(section) && !section.contains(other)) other.setAttribute('data-studio-locked', '');
    }
    if (window.getComputedStyle(section).position === 'static') { section.style.position = 'relative'; section.style.zIndex = '1'; section.setAttribute('data-studio-lift-pos', '1'); }
    section.style.transition = 'transform .4s cubic-bezier(.2,.8,.2,1),box-shadow .4s ease,border-radius .4s ease';
    void section.offsetWidth;
    section.setAttribute('data-studio-lifted', '');
    try { section.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (err) { /* ignore */ }
    window.dispatchEvent(new CustomEvent('studio-lift', { detail: { section: section } }));
    // The studio's left column highlights this same section in its list.
    var h = section.querySelector('h1,h2,h3,h4');
    window.parent.postMessage({ type: 'studio-nav-section', domId: section.id || '', name: norm(section.getAttribute('aria-label') || (h && h.textContent) || section.id).slice(0, 120) }, '*');
    window.parent.postMessage({ type: 'studio-lift-state', lifted: true, domId: section.id || '', name: norm(section.getAttribute('aria-label') || (h && h.textContent) || section.id).slice(0, 120) }, '*');
    btn.style.background = '#2B2823';
    btn.setAttribute('aria-pressed', 'true');
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') unlift(); });
  document.addEventListener('click', function (e) {
    if (!lifted || e.target === btn || btn.contains(e.target)) return;
    if (!lifted.contains(e.target)) unlift();
  }, true);
  var pointer = null;
  var overChrome = false;
  var scrollTimer = null;
  // Scrolling moves the section under a resting pointer: the pen follows it.
  window.addEventListener('scroll', function () {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(function () {
      if (lifted || overChrome || !enabled || !pointer) return;
      var stack = document.elementsFromPoint(pointer.x, pointer.y);
      for (var i = 0; i < stack.length; i += 1) {
        if (stack[i] === btn) continue;
        var found = sectionOf(stack[i]);
        if (found) { cur = found; break; }
      }
      place();
    }, 60);
  }, true);
  document.addEventListener('mouseover', function (e) {
    if (e.target === btn || btn.contains(e.target)) { clearTimeout(leaveTimer); return; }
    if (lifted) { clearTimeout(leaveTimer); if (cur !== lifted) { cur = lifted; place(); } return; }
    clearTimeout(leaveTimer);
    pointer = { x: e.clientX, y: e.clientY };
    // Over the site's own header, menu or footer the bar's pen is shown instead: one pen at a time.
    overChrome = !!(e.target.closest && e.target.closest('header,nav,footer,[role="banner"],[role="contentinfo"],[role="navigation"]')) && !sectionOf(e.target);
    if (overChrome) { cur = null; place(); return; }
    var next = sectionOf(e.target);
    if (next) { if (next !== cur) { cur = next; place(); } return; }
    leaveTimer = setTimeout(function () { cur = null; place(); }, 700);
  }, true);
  document.documentElement.addEventListener('mouseleave', function () { clearTimeout(leaveTimer); if (lifted) return; leaveTimer = setTimeout(function () { cur = null; place(); }, 700); });
  window.addEventListener('scroll', place, true);
  window.addEventListener('resize', place);
  function norm(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }
  // A background put behind a section lives in a wrapper around it: the pop-up shows the wrapper, so the background is seen there too.
  // The studio plays a YouTube background itself and empties the frame in the page: the pop-up gets the frame back, so it can show the video's cover picture.
  function restoreYoutube(root) {
    Array.prototype.forEach.call(root.querySelectorAll('iframe[data-studio-yt]'), function (f) {
      f.setAttribute('src', 'https://www.youtube-nocookie.com/embed/' + f.getAttribute('data-studio-yt'));
      f.style.display = '';
    });
    return root;
  }
  function withBackground(n) { var p = n.parentElement; return p && p.hasAttribute('data-veave-bg-host') ? p : n; }
  function openEditor() {
    if (!cur) return;
    var heading = cur.querySelector('h1,h2,h3,h4');
    var name = norm(cur.getAttribute('aria-label') || (heading && heading.textContent) || cur.id);
    var live = withBackground(cur);
    var clone = restoreYoutube(live.cloneNode(true));
    // The pop-up shows one section on its own: each element carries its position among the page's copies of the same code.
    var originals = [live].concat(Array.prototype.slice.call(live.querySelectorAll('*')));
    var written = {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-veave-src]'), function (n) {
      var key = n.tagName + ' ' + n.getAttribute('data-veave-src');
      (written[key] = written[key] || []).push(n);
    });
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n, i) {
      var list = originals[i] && written[originals[i].tagName + ' ' + originals[i].getAttribute('data-veave-src')];
      if (list) n.setAttribute('data-veave-nth', list.indexOf(originals[i]) + '/' + list.length);
    });
    Array.prototype.forEach.call(clone.querySelectorAll('script,[data-studio-pen]'), function (n) { n.remove(); });
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) { if (/^data-studio-/.test(a.name)) n.removeAttribute(a.name); });
    });
    var head = Array.prototype.map.call(document.querySelectorAll('style,link[rel="stylesheet"]'), function (n) { return n.outerHTML; }).join('');
    var all = blocks().all();
    // Where the section is written (component identity): the studio places it in the page's code by this, not by its heading.
    var source = null;
    try { source = window.__veaveIdentity && window.__veaveIdentity.locate ? window.__veaveIdentity.locate(cur) : null; } catch (err) { source = null; }
    window.parent.postMessage({
      type: 'studio-section-edit', name: name.slice(0, 120), domId: cur.id || '', index: Array.prototype.indexOf.call(all, cur), total: all.length,
      html: clone.outerHTML, head: head, htmlClass: document.documentElement.className, bodyClass: document.body.className, source: source
    }, '*');
  }
  // Clicking the pen in the preview opens the AI section editor straight away. Making the section's texts editable right in the page
  // is done with the pen in the studio's Sections list (studio-section-lift).
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    unlift();
    openEditor();
  });
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && d.type === 'studio-section-pen') { place(); }
    if (d && d.type === 'studio-section-open') {
      var open = d.domId ? document.getElementById(d.domId) : null;
      open = open ? blocks().of(open) : null;
      if (!open) {
        var want = norm(d.name).toLowerCase();
        Array.prototype.forEach.call(blocks().all(), function (sec) {
          var hd = sec.querySelector('h1,h2,h3,h4');
          if (!open && want && ((hd && norm(hd.textContent).toLowerCase() === want) || norm(sec.getAttribute('aria-label')).toLowerCase() === want)) open = sec;
        });
      }
      if (!open) return;
      unlift();
      cur = open;
      openEditor();
    }
    if (d && d.type === 'studio-section-lift') {
      var target = d.domId ? document.getElementById(d.domId) : null;
      target = target ? blocks().of(target) : null;
      if (!target) {
        var wanted = norm(d.name).toLowerCase();
        Array.prototype.forEach.call(blocks().all(), function (sec) {
          var h = sec.querySelector('h1,h2,h3,h4');
          if (!target && wanted && ((h && norm(h.textContent).toLowerCase() === wanted) || norm(sec.getAttribute('aria-label')).toLowerCase() === wanted)) target = sec;
        });
      }
      if (!target) return;
      if (lifted === target) unlift(); else lift(target);
    }
    if (d && d.type === 'studio-section-get') {
      // The studio's page prompt asks for what one section shows right now, so the AI gets the same context as the section pop-up.
      var list = Array.prototype.slice.call(blocks().all()).concat(Array.prototype.slice.call(document.querySelectorAll('section')));
      var found = d.domId ? document.getElementById(d.domId) : null;
      // The whole page the visitor sees (its main content, without the shared menu and footer when the page has a <main>).
      if (d.whole) found = document.querySelector('main') || document.getElementById('root') || document.body;
      else if (!found || !blocks().of(found)) {
        found = null;
        var want = norm(d.name).toLowerCase();
        Array.prototype.forEach.call(list, function (sec) {
          var h = sec.querySelector('h1,h2,h3,h4');
          if (!found && want && ((h && norm(h.textContent).toLowerCase() === want) || norm(sec.getAttribute('aria-label')).toLowerCase() === want)) found = sec;
        });
      } else { found = blocks().of(found); }
      var out = '';
      if (found) {
        var clone = restoreYoutube(withBackground(found).cloneNode(true));
        Array.prototype.forEach.call(clone.querySelectorAll('script,[data-studio-pen]'), function (n) { n.remove(); });
        [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n) {
          Array.prototype.slice.call(n.attributes).forEach(function (a) { if (/^data-studio-/.test(a.name)) n.removeAttribute(a.name); });
        });
        out = clone.outerHTML;
      }
      // The styles travel with the markup: a change can add new classes, and the section pop-up must be drawn with the page's current CSS.
      var head = Array.prototype.map.call(document.querySelectorAll('style,link[rel="stylesheet"]'), function (n) { return n.outerHTML; }).join('');
      window.parent.postMessage({ type: 'studio-section-html', key: d.key, html: out, head: head, htmlClass: document.documentElement.className, bodyClass: document.body.className }, '*');
    }
  });
}

/** Inside the popup that shows ONE section: every piece of text can be typed over. Reports what changed to the studio. */
export function sectionEditScript() {
  var root = document.getElementById('studio-edit-root');
  var items = [];
  function norm(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }
  // The copied section keeps the preview's data-veave-src="file:line:column" on its elements: each text knows where it is written.
  function parseSrcAttr(raw) {
    var parts = raw ? String(raw).split(':') : [];
    if (parts.length < 3) return null;
    var ln = Number(parts[parts.length - 2]);
    var f = parts.slice(0, -2).join(':');
    return f && ln > 0 ? { file: f, line: ln } : null;
  }
  function sourceOf(el) {
    var holder = el.closest ? el.closest('[data-veave-src]') : null;
    var rawSrc = holder ? String(holder.getAttribute('data-veave-src') || '') : '';
    var base = parseSrcAttr(rawSrc);
    if (!base) return null;
    var same = root ? Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (node) { return node.tagName === holder.tagName && node.getAttribute('data-veave-src') === rawSrc; }) : [];
    var idx = same.length > 1 ? same.indexOf(holder) : -1;
    var nth = String(holder.getAttribute('data-veave-nth') || '').split('/');
    var trail = [];
    for (var p = holder.parentElement; p && root && root.contains(p); p = p.parentElement) {
      var anc = parseSrcAttr(p.getAttribute && p.getAttribute('data-veave-src'));
      if (anc && anc.file !== base.file && !trail.some(function (t) { return t.file === anc.file && t.usageLine === anc.line; })) {
        trail.unshift({ name: '', file: anc.file, usageFile: anc.file, usageLine: anc.line });
      }
    }
    return {
      file: base.file,
      line: base.line,
      ...(idx >= 0 ? { repeatIndex: idx, repeatTotal: same.length } : {}),
      ...(nth.length === 2 ? { srcIndex: Number(nth[0]), srcTotal: Number(nth[1]) } : {}),
      ...(trail.length ? { trail: trail.slice(-8) } : {})
    };
  }
  function textNodes(el) { var out = []; for (var c = el.firstChild; c; c = c.nextSibling) { if (c.nodeType === 3 && norm(c.nodeValue)) out.push(c); } return out; }
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#studio-img-btn')) return;
    var link = e.target.closest && e.target.closest('a,button,form,[role="tab"]');
    if (link) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener('submit', function (e) { e.preventDefault(); }, true);
  var skip = /^(SCRIPT|STYLE|SVG|PATH|INPUT|TEXTAREA|SELECT|OPTION|IMG|NOSCRIPT)$/i;
  var all = root.querySelectorAll('*');
  for (var i = 0; i < all.length; i += 1) {
    var el = all[i];
    if (skip.test(el.tagName) || (el.closest && el.closest('svg'))) continue;
    var nodes = textNodes(el);
    if (!nodes.length) continue;
    var elSrc = sourceOf(el);
    if (!el.children.length) {
      var full = norm(el.textContent);
      if (full.length < 1) continue;
      el.setAttribute('data-studio-edit', String(items.length));
      el.setAttribute('contenteditable', 'true');
      el.setAttribute('spellcheck', 'true');
      items.push({ el: el, old: full, source: elSrc });
      continue;
    }
    nodes.forEach(function (node) {
      var piece = norm(node.nodeValue);
      if (piece.length < 1) return;
      // Mixed element (heading + inner tag, icon + text, etc.): wrap the text node cleanly without disturbing sibling elements.
      var target = document.createElement('span');
      target.textContent = node.nodeValue;
      el.replaceChild(target, node);
      target.setAttribute('data-studio-edit', String(items.length));
      target.setAttribute('data-studio-wrap', '');
      target.setAttribute('contenteditable', 'true');
      target.setAttribute('spellcheck', 'true');
      items.push({ el: target, old: piece, source: elSrc });
    });
  }
  function report() {
    var edits = [];
    items.forEach(function (item, idx) { var now = norm(item.el.textContent); if (now !== item.old) edits.push({ id: idx, old: item.old, next: now, source: item.source }); });
    window.parent.postMessage({ type: 'sec-edit-change', edits: edits }, '*');
  }
  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.type === 'sec-edit-committed' && Array.isArray(d.saved)) {
      d.saved.forEach(function (entry) {
        var idx = Number(entry && entry.id);
        var target = Number.isInteger(idx) && items[idx] ? items[idx] : items.find(function (item) { return item.old === entry.old; });
        if (target) target.old = norm(entry.next);
      });
      report();
    }
    if (d.type === 'sec-edit-revert') {
      var ids = Array.isArray(d.ids) ? d.ids : null;
      items.forEach(function (item, idx) {
        if (!ids || ids.indexOf(idx) !== -1) item.el.textContent = item.old;
      });
      report();
    }
  });
  function height() { window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(root.getBoundingClientRect().height) }, '*'); }
  root.addEventListener('input', report);
  root.addEventListener('keydown', function (e) { if (e.key === 'Enter') e.preventDefault(); });
  window.addEventListener('load', function () { height(); setTimeout(height, 600); });
  window.addEventListener('resize', height);
  window.parent.postMessage({ type: 'sec-edit-ready', count: items.length }, '*');
  height();
}

/**
 * Inside the Section Edit window: click to select any element of the section (not only its texts), show it with an outline, size
 * handles and a tag label, and apply style / attribute / text changes to it at once. The window (the studio) gets a description
 * of the selected element in the same shape the full Visual Editor uses, so the same property panels can edit it, and a "sec-op"
 * message for every change so it can be saved to the source later. Nothing here writes to the website: that is done by the studio.
 */
export function sectionVisualScript() {
  var root = document.getElementById('studio-edit-root');
  if (!root) return;
  var sel = null;
  var nextId = 0;
  var sizing = null;
  var COLOR = '#5E7B5F';
  function norm(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }
  function make(id, css) { var d = document.createElement('div'); d.id = id; d.setAttribute('data-studio-ui', ''); d.style.cssText = css; document.body.appendChild(d); return d; }
  var box = make('studio-vsel', 'position:absolute;display:none;pointer-events:none;z-index:2147483000;border:2px solid ' + COLOR + ';box-sizing:border-box;border-radius:2px');
  var hoverBox = make('studio-vhov', 'position:absolute;display:none;pointer-events:none;z-index:2147482999;border:1px dashed ' + COLOR + ';box-sizing:border-box');
  var chip = document.createElement('span');
  chip.style.cssText = 'position:absolute;left:-2px;top:-20px;background:' + COLOR + ';color:#fff;font:600 11px/16px system-ui,sans-serif;padding:0 6px;border-radius:3px 3px 0 0;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis';
  box.appendChild(chip);
  var handles = {};
  [['e', 'right:-6px;top:50%;margin-top:-5px;cursor:ew-resize'], ['s', 'bottom:-6px;left:50%;margin-left:-5px;cursor:ns-resize'], ['se', 'right:-6px;bottom:-6px;cursor:nwse-resize']].forEach(function (h) {
    var n = document.createElement('i');
    n.setAttribute('data-studio-handle', h[0]);
    n.style.cssText = 'position:absolute;width:10px;height:10px;background:#fff;border:2px solid ' + COLOR + ';border-radius:2px;pointer-events:auto;box-sizing:border-box;' + h[1];
    box.appendChild(n);
    handles[h[0]] = n;
  });

  function srcOf(el) { var raw = el && el.getAttribute ? el.getAttribute('data-veave-src') : ''; var p = raw ? raw.split(':') : []; if (p.length < 3) return null; var line = Number(p[p.length - 2]); var column = Number(p[p.length - 1]); var file = p.slice(0, -2).join(':'); return file && line > 0 ? { file: file, line: line, column: column > 0 ? column : null, raw: raw } : null; }
  // What can be selected: an element that is written in the website's code (so a change can be saved there), inside this section.
  function pick(node) {
    for (var n = node && node.nodeType === 1 ? node : node && node.parentElement; n && n !== root && n !== document.body; n = n.parentElement) {
      if (!root.contains(n)) return null;
      if (n.hasAttribute('data-studio-ui') || n.closest('[data-studio-ui]')) return null;
      if (srcOf(n)) return n;
    }
    return null;
  }
  function chain(el) { var out = []; for (var n = el; n && n !== root; n = n.parentElement) { if (srcOf(n)) out.unshift(n); } return out; }
  function vid(el) { if (!el.getAttribute('data-studio-vid')) el.setAttribute('data-studio-vid', 'v' + (++nextId)); return el.getAttribute('data-studio-vid'); }
  function byVid(id) { return id ? root.querySelector('[data-studio-vid="' + id + '"]') : null; }
  function rectOf(el) { var r = el.getBoundingClientRect(); return { top: r.top + window.scrollY, left: r.left + window.scrollX, width: r.width, height: r.height }; }
  function place() {
    if (!sel || !document.contains(sel)) { box.style.display = 'none'; return; }
    var r = rectOf(sel);
    box.style.display = 'block';
    box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
    chip.style.top = r.top < 22 ? '2px' : '-20px';
    chip.style.borderRadius = r.top < 22 ? '3px' : '3px 3px 0 0';
  }
  function solidBackground(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) { var c = getComputedStyle(n).backgroundColor; if (c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') return c; }
    return 'rgb(255, 255, 255)';
  }
  function styles(el) {
    var cs = getComputedStyle(el);
    var r = el.getBoundingClientRect();
    var out = {
      fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, fontStyle: cs.fontStyle, textDecorationLine: cs.textDecorationLine || cs.textDecoration, textAlign: cs.textAlign,
      color: cs.color, backgroundColor: cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent' ? cs.backgroundColor : solidBackground(el), opacity: cs.opacity,
      borderWidth: cs.borderWidth, borderStyle: cs.borderStyle, borderColor: cs.borderColor, borderRadius: cs.borderRadius,
      borderTopLeftRadius: cs.borderTopLeftRadius, borderTopRightRadius: cs.borderTopRightRadius, borderBottomRightRadius: cs.borderBottomRightRadius, borderBottomLeftRadius: cs.borderBottomLeftRadius,
      width: cs.width && cs.width !== 'auto' ? cs.width : Math.round(r.width) + 'px', height: cs.height && cs.height !== 'auto' ? cs.height : Math.round(r.height) + 'px', boxWidth: Math.round(r.width), boxHeight: Math.round(r.height), sizingW: 'fixed', sizingH: 'fixed',
      display: cs.display, position: cs.position, flexDirection: cs.flexDirection, justifyContent: cs.justifyContent, alignItems: cs.alignItems, flexWrap: cs.flexWrap, gap: cs.gap,
      paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft, marginTop: cs.marginTop, marginRight: cs.marginRight, marginBottom: cs.marginBottom, marginLeft: cs.marginLeft,
      objectFit: cs.objectFit || 'cover', objectPosition: cs.objectPosition, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, textTransform: cs.textTransform, boxShadow: cs.boxShadow,
      minWidth: cs.minWidth, maxWidth: cs.maxWidth, minHeight: cs.minHeight, maxHeight: cs.maxHeight, overflow: cs.overflow, top: cs.top, right: cs.right, bottom: cs.bottom, left: cs.left, zIndex: cs.zIndex,
      flexGrow: cs.flexGrow, flexShrink: cs.flexShrink, flexBasis: cs.flexBasis, alignSelf: cs.alignSelf, gridTemplateColumns: cs.gridTemplateColumns, gridTemplateRows: cs.gridTemplateRows, rowGap: cs.rowGap, columnGap: cs.columnGap
    };
    return out;
  }
  function describe(el) {
    var tag = el.tagName.toLowerCase();
    var s = srcOf(el);
    var same = Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (n) { return n.tagName === el.tagName && n.getAttribute('data-veave-src') === s.raw; });
    var nth = String(el.getAttribute('data-veave-nth') || '').split('/');
    var kids = Array.prototype.filter.call(el.children, function (c) { return srcOf(c) || pick(c); });
    var img = tag === 'img' ? el : el.querySelector('img');
    var anchor = tag === 'a' ? el : el.closest('a');
    var r = rectOf(el);
    var cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').trim();
    var leaf = !el.children.length || !!el.querySelector(':scope > [data-studio-edit]');
    var path = chain(el).map(function (n) { return n.tagName.toLowerCase(); });
    return {
      tagName: tag, text: norm(el.textContent).slice(0, 600), className: cls, id: el.id || '', elementId: vid(el),
      selector: tag + (el.id ? '#' + el.id : (cls ? '.' + cls.split(' ')[0] : '')), elementPath: path,
      size: { width: Math.round(r.width), height: Math.round(r.height) }, rect: r,
      isImage: tag === 'img' || !!(img && tag === 'img'), isLink: !!anchor, leafText: leaf && !!norm(el.textContent),
      childCount: el.children.length, childList: kids.slice(0, 16).map(function (c, i) { return { index: Array.prototype.indexOf.call(el.children, c), tag: c.tagName.toLowerCase(), label: norm(c.textContent).slice(0, 24) }; }),
      attributes: { src: (el.getAttribute('src') || (img && img.getAttribute('src')) || ''), alt: (el.getAttribute('alt') || ''), href: (anchor && anchor.getAttribute('href')) || '', placeholder: el.getAttribute('placeholder') || '', title: el.getAttribute('title') || '' },
      imageInfo: img ? { width: img.naturalWidth || 0, height: img.naturalHeight || 0, renderedWidth: Math.round(img.getBoundingClientRect().width), renderedHeight: Math.round(img.getBoundingClientRect().height) } : undefined,
      sourceFile: s.file, sourceLine: s.line, sourceColumn: s.column, sourceExact: true, sourceComponent: '<' + tag + ' />',
      ref: { file: s.file, line: s.line, column: s.column, tag: tag,
        copyIndex: nth.length === 2 ? Number(nth[0]) : null, copyTotal: nth.length === 2 ? Number(nth[1]) : null,
        repeatIndex: same.length > 1 ? same.indexOf(el) : null, repeatTotal: same.length > 1 ? same.length : null },
      computedStyles: styles(el)
    };
  }
  function select(el, quiet) {
    if (!el) { sel = null; place(); window.parent.postMessage({ type: 'clear-inspect-selection' }, '*'); return; }
    sel = el;
    place();
    window.parent.postMessage({ type: 'visual-element-selected', element: describe(el) }, '*');
  }
  function refresh() {
    if (!sel) return;
    place();
    var info = describe(sel);
    window.parent.postMessage({ type: 'visual-element-rect-updated', rect: info.rect, elementId: info.elementId, computedStyles: info.computedStyles, size: info.size }, '*');
  }
  function kebab(p) { return p.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); }); }
  function setStyle(el, prop, value, silent) {
    if (!(prop in el.style)) return false;
    var prev = el.style.getPropertyValue(kebab(prop));
    if (value === null || value === undefined || value === '') el.style.removeProperty(kebab(prop)); else el.style.setProperty(kebab(prop), String(value));
    if (!silent) window.parent.postMessage({ type: 'sec-op', kind: 'style', elementId: vid(el), property: prop, prev: prev, next: value === undefined || value === null ? '' : String(value) }, '*');
    return true;
  }
  function setAttr(el, name, value, silent) {
    var prev = el.getAttribute(name);
    if (value === null || value === undefined || value === '') el.removeAttribute(name); else el.setAttribute(name, String(value));
    if (name === 'src' && el.tagName === 'IMG') { el.removeAttribute('srcset'); }
    if (!silent) window.parent.postMessage({ type: 'sec-op', kind: 'attr', elementId: vid(el), attr: name, prev: prev === null ? '' : prev, next: value === undefined || value === null ? '' : String(value) }, '*');
  }

  document.addEventListener('mousedown', function (e) {
    var handle = e.target && e.target.closest ? e.target.closest('[data-studio-handle]') : null;
    if (handle && sel) {
      e.preventDefault(); e.stopPropagation();
      var r = sel.getBoundingClientRect();
      sizing = { dir: handle.getAttribute('data-studio-handle'), x: e.clientX, y: e.clientY, w: r.width, h: r.height, pw: sel.style.width, ph: sel.style.height };
      return;
    }
    if (e.target && e.target.closest && e.target.closest('#studio-img-btn')) return;
    var el = pick(e.target);
    if (el !== sel) select(el);
    else refresh();
  }, true);
  document.addEventListener('mousemove', function (e) {
    if (sizing) {
      var w = Math.max(8, Math.round(sizing.w + (sizing.dir.indexOf('e') >= 0 ? e.clientX - sizing.x : 0)));
      var h = Math.max(8, Math.round(sizing.h + (sizing.dir.indexOf('s') >= 0 ? e.clientY - sizing.y : 0)));
      if (sizing.dir.indexOf('e') >= 0) sel.style.width = w + 'px';
      if (sizing.dir.indexOf('s') >= 0) sel.style.height = h + 'px';
      place();
      return;
    }
    var el = pick(e.target);
    if (!el || el === sel) { hoverBox.style.display = 'none'; return; }
    var r = rectOf(el);
    hoverBox.style.display = 'block';
    hoverBox.style.left = r.left + 'px'; hoverBox.style.top = r.top + 'px'; hoverBox.style.width = r.width + 'px'; hoverBox.style.height = r.height + 'px';
  }, true);
  document.addEventListener('mouseleave', function () { hoverBox.style.display = 'none'; });
  document.addEventListener('mouseup', function () {
    if (!sizing || !sel) return;
    var s = sizing; sizing = null;
    var w = sel.style.width; var h = sel.style.height;
    sel.style.width = s.pw; sel.style.height = s.ph;
    if (s.dir.indexOf('e') >= 0 && w) setStyle(sel, 'width', w);
    if (s.dir.indexOf('s') >= 0 && h) setStyle(sel, 'height', h);
    refresh();
    window.parent.postMessage({ type: 'visual-element-selected', element: describe(sel) }, '*');
  }, true);

  window.addEventListener('message', function (e) {
    var d = e.data || {};
    var el = d.elementId ? byVid(d.elementId) : sel;
    if (d.type === 'apply-visual-style' && el) { if (setStyle(el, d.property, d.value, d.silent)) refresh(); }
    else if (d.type === 'apply-visual-attribute' && el) { setAttr(el, d.attr, d.value, d.silent); refresh(); }
    else if (d.type === 'apply-visual-text' && el) {
      var target = el.hasAttribute('data-studio-edit') ? el : (el.querySelectorAll(':scope > [data-studio-edit]').length === 1 ? el.querySelector(':scope > [data-studio-edit]') : (!el.children.length ? el : null));
      if (target) { target.textContent = String(d.text); target.dispatchEvent(new Event('input', { bubbles: true })); refresh(); }
    } else if (d.type === 'select-parent-element' && sel) { var up = chain(sel); if (up.length > 1) select(up[up.length - 2]); }
    else if (d.type === 'select-ancestor-depth' && sel) { var all = chain(sel); if (all[d.depth]) select(all[d.depth]); }
    else if (d.type === 'select-child-element' && sel) { var kid = sel.children[d.index]; var found = kid && (srcOf(kid) ? kid : pick(kid)); if (found) select(found); }
    else if (d.type === 'select-by-id' && d.elementId) { var hit = byVid(d.elementId); if (hit) select(hit); }
    else if (d.type === 'clear-selection') { select(null); }
    else if (d.type === 'refresh-selection') { refresh(); if (sel) window.parent.postMessage({ type: 'visual-element-selected', element: describe(sel) }, '*'); }
  });
  window.addEventListener('resize', place);
  window.addEventListener('load', function () { setTimeout(place, 50); });
  try { new ResizeObserver(place).observe(document.body); } catch (err) { /* older browsers */ }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && sel && document.activeElement && !document.activeElement.isContentEditable) select(null); });
}
