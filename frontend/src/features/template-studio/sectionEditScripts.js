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
  // The site's Header and Footer as real rendered elements. They are kept out of the numbered sections above on purpose, so they are found
  // here: first by the component file the studio names (every element of a component carries its file in data-veave-src, and the outermost
  // one is the component's root), then by what the element is (<header> / <footer>, ARIA banner / contentinfo, a top navigation bar).
  function chromeFind(kind, file) {
    function seen(el) { var r = el.getBoundingClientRect(); var cs = window.getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; }
    var name = String(file || '').replace(/^\/+/, '');
    var byFile = null;
    if (name) {
      var nodes = document.querySelectorAll('[data-veave-src]');
      var pageLike = /(?:^|\/)(?:pages?|routes?|views?|screens?)\//i.test(name);
      for (var i = 0; i < nodes.length && !pageLike; i += 1) {
        var el = nodes[i];
        var src = String(el.getAttribute('data-veave-src') || '');
        if (src.indexOf(name + ':') !== 0 || !seen(el)) continue;
        var up = el.parentElement;
        var parentSrc = up ? String(up.getAttribute('data-veave-src') || '') : '';
        if (parentSrc.indexOf(name + ':') === 0) continue;
        if (!byFile || (kind === 'header' ? el.getBoundingClientRect().top < byFile.getBoundingClientRect().top : el.getBoundingClientRect().bottom > byFile.getBoundingClientRect().bottom)) byFile = el;
      }
    }
    if (byFile) return byFile;
    var tags = Array.prototype.filter.call(document.querySelectorAll(kind === 'header' ? 'header,[role="banner"]' : 'footer,[role="contentinfo"]'), seen);
    // A <header> inside a section or article is that block's own heading band, not the site's header.
    var site = tags.filter(function (el) { return !el.closest('section,article,aside,main'); });
    if (site.length) return kind === 'header' ? site[0] : site[site.length - 1];
    if (kind === 'header') {
      var navs = Array.prototype.filter.call(document.querySelectorAll('nav'), function (el) { return seen(el) && el.getBoundingClientRect().top < 160 + window.scrollY && !el.closest('footer,main,section'); });
      return navs[0] || null;
    }
    return null;
  }
  window.__studioChrome = { find: chromeFind };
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
  var chromeKind = '';   // 'header' | 'footer' while the editor is being opened for the site's header or footer
  var chromeLabel = '';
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
  function want0(t) { return norm(t).toLowerCase(); }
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
  // Where React says an element was written, then where each component around it was used, with the list positions at each step.
  function writtenAt(el) {
    var key = Object.keys(el).filter(function (k) { return k.indexOf('__reactFiber') === 0 || k.indexOf('__reactInternalInstance') === 0; })[0];
    var out = [];
    for (var node = key ? el[key] : null; node && node._debugSource && out.length < 8; node = node._debugOwner) {
      var s = node._debugSource;
      var owner = node._debugOwner;
      var items = [];
      var keys = [];
      for (var f = node; f && f !== owner && !(owner && f === owner.alternate); f = f.return) { if (f.key !== null && f.key !== undefined) { items.unshift(f.index); keys.unshift(String(f.key)); } }
      // The key names the data record of each list item; the position is only fallback evidence.
      out.push({ file: s.fileName, line: s.lineNumber, column: s.columnNumber, items: items, keys: keys });
    }
    return out;
  }
  // The pop-up shows one section on its own: each element carries which copy of its code it is.
  function markCopies(live, clone) {
    var originals = [live].concat(Array.prototype.slice.call(live.querySelectorAll('*')));
    var written = {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-veave-src]'), function (n) {
      var key = n.tagName + ' ' + n.getAttribute('data-veave-src');
      (written[key] = written[key] || []).push(n);
    });
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n, i) {
      var original = originals[i];
      var list = original && written[original.tagName + ' ' + original.getAttribute('data-veave-src')];
      if (!list) return;
      n.setAttribute('data-veave-nth', list.indexOf(original) + '/' + list.length);
      var at = writtenAt(original);
      if (at.length) n.setAttribute('data-veave-at', JSON.stringify(at));
    });
  }
  // Parts of the section that the live page keeps hidden only until a scroll animation or a "loaded" handler shows them (cards that fade in,
  // photos that appear once loaded) would stay hidden in the pop-up, which has none of the page's scripts. They are marked, so the pop-up shows them.
  // Hidden on purpose (hover or focus menus, overlays that ignore the pointer, aria-hidden parts) are left as they are.
  function markHidden(live, clone) {
    var originals = [live].concat(Array.prototype.slice.call(live.querySelectorAll('*')));
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n, i) {
      var o = originals[i];
      if (!o || /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|HEAD)$/i.test(o.tagName)) return;
      var cs = window.getComputedStyle(o);
      if (cs.display === 'none' || cs.pointerEvents === 'none') return;
      if (cs.opacity !== '0' && cs.visibility !== 'hidden') return;
      if (o.closest('[aria-hidden="true"],[hidden],[inert],[data-veave-bg]')) return;
      if (/(?:hover|focus|group-|peer-|aria-|data-\[|sr-only|invisible)/.test(String(n.getAttribute('class') || ''))) return;
      var box = o.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return;
      n.setAttribute('data-veave-reveal', '');
    });
  }
  function openEditor() {
    if (!cur) return;
    var heading = cur.querySelector('h1,h2,h3,h4');
    var name = chromeLabel || norm(cur.getAttribute('aria-label') || (heading && heading.textContent) || cur.id);
    var live = withBackground(cur);
    var clone = restoreYoutube(live.cloneNode(true));
    try { markCopies(live, clone); } catch (err) { /* the copy marks are optional */ }
    try { markHidden(live, clone); } catch (err) { /* the marks are optional */ }
    Array.prototype.forEach.call(clone.querySelectorAll('script,[data-studio-pen]'), function (n) { n.remove(); });
    [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) { if (/^data-studio-/.test(a.name)) n.removeAttribute(a.name); });
    });
    var head = Array.prototype.map.call(document.querySelectorAll('style,link[rel="stylesheet"]'), function (n) { return n.outerHTML; }).join('');
    var all = chromeKind ? [] : blocks().all();
    // Where the section is written (component identity): the studio places it in the page's code by this, not by its heading.
    var source = null;
    try { source = window.__veaveIdentity && window.__veaveIdentity.locate ? window.__veaveIdentity.locate(cur) : null; } catch (err) { source = null; }
    try { source = source ? JSON.parse(JSON.stringify(source)) : null; } catch (err) { source = null; }
    var openedChrome = chromeKind;
    chromeKind = ''; chromeLabel = '';
    var message = {
      type: 'studio-section-edit', name: name.slice(0, 120), domId: openedChrome ? '' : (cur.id || ''), index: openedChrome ? -1 : Array.prototype.indexOf.call(all, cur), total: all.length, chrome: openedChrome || '',
      html: clone.outerHTML, head: head, htmlClass: document.documentElement.className, bodyClass: document.body.className, source: source
    };
    try { window.parent.postMessage(message, '*'); } catch (err) { message.source = null; window.parent.postMessage(message, '*'); }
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
    if (d && d.type === 'studio-section-open' && d.chrome) {
      // The site's Header or Footer: opened in the same editor as any section, from the real rendered element.
      var chromeEl = window.__studioChrome && window.__studioChrome.find(d.chrome, d.file);
      if (!chromeEl) { window.parent.postMessage({ type: 'studio-chrome-missing', chrome: d.chrome }, '*'); return; }
      unlift();
      cur = chromeEl; chromeKind = d.chrome; chromeLabel = d.name || (d.chrome === 'header' ? 'Header' : 'Footer');
      openEditor();
      return;
    }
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
      var every = Array.prototype.slice.call(blocks().all());
      // The page's blocks are only its top-level pieces: a section nested in a wrapper, or whose title is not the first heading of its
      // block, is found among every <section> and by any heading inside, innermost first, before anything looser is tried.
      if (!open && want0(d.name)) {
        var nameKey = function (t) { return norm(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };
        var wantKey = nameKey(d.name);
        var pool = every.concat(Array.prototype.slice.call(document.querySelectorAll('section,[aria-label]'))).filter(function (el, i, arr) { return arr.indexOf(el) === i && !el.hasAttribute('data-studio-pen'); });
        var hits = pool.filter(function (el) {
          if (nameKey(el.getAttribute('aria-label')) === wantKey) return true;
          return Array.prototype.some.call(el.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]'), function (h) { return nameKey(h.textContent) === wantKey; });
        });
        // The innermost one: the one that contains no other hit.
        open = hits.filter(function (el) { return !hits.some(function (o) { return o !== el && el.contains(o); }); })[0] || null;
      }
      if (!open && want0(d.name)) {
        var loose = want0(d.name);
        open = every.filter(function (sec) {
          var hd = sec.querySelector('h1,h2,h3,h4');
          var label = norm((hd && hd.textContent) || sec.getAttribute('aria-label') || sec.id).toLowerCase();
          return label && (label.indexOf(loose) >= 0 || loose.indexOf(label) >= 0);
        })[0] || null;
      }
      if (!open && typeof d.index === 'number' && every.length === d.total) open = every[d.index] || null;
      // The list's name comes from the page's code and can differ from the text the page shows (a heading built from data, a shortened
      // or reworded title): the section sharing the most words with the name is used when it is clearly the best match.
      if (!open && want0(d.name)) {
        var words = function (t) { return norm(t).toLowerCase().split(/[^a-z0-9]+/).filter(function (w) { return w.length > 2; }); };
        var wantWords = words(d.name);
        var best = null; var bestScore = 0; var tie = false;
        every.forEach(function (sec) {
          var hd = sec.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
          var pool = words((hd && hd.textContent) + ' ' + sec.getAttribute('aria-label') + ' ' + sec.id);
          var score = wantWords.filter(function (w) { return pool.indexOf(w) >= 0; }).length / Math.max(wantWords.length, 1);
          if (score > bestScore) { best = sec; bestScore = score; tie = false; } else if (score === bestScore && score > 0) tie = true;
        });
        if (best && bestScore >= 0.5 && !tie) open = best;
      }
      // Still nothing: the section at the same place in the list, when the page has about as many blocks as the list has rows.
      if (!open && typeof d.index === 'number' && d.index >= 0 && Math.abs(every.length - d.total) <= 1) open = every[Math.min(d.index, every.length - 1)] || null;
      if (!open) { window.parent.postMessage({ type: 'studio-section-missing', name: d.name || '' }, '*'); return; }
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
      if (d.chrome && window.__studioChrome) found = window.__studioChrome.find(d.chrome, d.file);
      // A button of the section pressed in the pop-up (a year tab, a toggle): it is pressed here, in the real page, and the section is read
      // again once the page has redrawn, so the pop-up shows what that button shows.
      var pressed = null;
      if (found && typeof d.press === 'number') {
        var pressable = Array.prototype.filter.call(found.querySelectorAll('button,[role="tab"],[role="button"],summary'), function (n) { return !n.closest('[data-studio-pen],[data-studio-ui]'); });
        pressed = pressable[d.press] || null;
        // Only a button that really drives the page is pressed: one with a click handler of its own (or on an element around it, up to
        // the section). A plain button or link-like call to action has none, and is left alone.
        var driven = false;
        for (var up = pressed; up && !driven; up = up !== found ? up.parentElement : null) {
          var pk = Object.keys(up).filter(function (k) { return k.indexOf('__reactProps$') === 0; })[0];
          if (pk && up[pk] && typeof up[pk].onClick === 'function') driven = true;
          else if (typeof up.onclick === 'function') driven = true;
          if (up === found) break;
        }
        if (d.probe) { window.parent.postMessage({ type: 'studio-section-html', key: d.key, html: '', dynamic: !!(pressed && driven) }, '*'); return; }
        if (!driven) pressed = null;
        if (pressed) pressed.click();
      }
      var finish = function () {
      var out = '';
      if (found) {
        var live = withBackground(found);
        var clone = restoreYoutube(live.cloneNode(true));
        markCopies(live, clone);
        Array.prototype.forEach.call(clone.querySelectorAll('script,[data-studio-pen]'), function (n) { n.remove(); });
        [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*'))).forEach(function (n) {
          Array.prototype.slice.call(n.attributes).forEach(function (a) { if (/^data-studio-/.test(a.name)) n.removeAttribute(a.name); });
        });
        out = clone.outerHTML;
      }
      // The styles travel with the markup: a change can add new classes, and the section pop-up must be drawn with the page's current CSS.
      var head = Array.prototype.map.call(document.querySelectorAll('style,link[rel="stylesheet"]'), function (n) { return n.outerHTML; }).join('');
      window.parent.postMessage({ type: 'studio-section-html', key: d.key, html: out, head: head, htmlClass: document.documentElement.className, bodyClass: document.body.className }, '*');
      };
      if (pressed) setTimeout(finish, 500); else finish();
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
    var parts = rawSrc.split(':');
    var atRaw = null;
    try { atRaw = JSON.parse(holder.getAttribute('data-veave-at') || 'null'); } catch (err) { atRaw = null; }
    return {
      file: base.file,
      line: base.line,
      column: Number(parts[parts.length - 1]) > 0 ? Number(parts[parts.length - 1]) : undefined,
      tag: holder.tagName.toLowerCase(),
      ...(Array.isArray(atRaw) && atRaw.length ? { at: atRaw } : {}),
      ...(idx >= 0 ? { repeatIndex: idx, repeatTotal: same.length } : {}),
      ...(nth.length === 2 ? { srcIndex: Number(nth[0]), srcTotal: Number(nth[1]) } : {}),
      ...(trail.length ? { trail: trail.slice(-8) } : {}),
      ...(holder.hasAttribute('data-veave-element-id') ? { identity: identityAttrs(holder, base) } : {})
    };
  }
  // The identity the preview stamped on the element: which data record (by its key) of which list it is drawn from.
  function identityAttrs(el, base) {
    function a(name) { return el.getAttribute('data-veave-' + name) || null; }
    var chain = null;
    try { chain = JSON.parse(a('item-chain') || 'null'); } catch (err) { chain = null; }
    return { sourceFile: a('source-file') || base.file, sourceLine: base.line, elementId: a('element-id'), componentInstanceId: a('component-id'),
      repeatGroupId: a('repeat-group'), itemKey: a('item-key'), itemChain: chain || [], elementPath: a('element-path'), elementType: el.tagName.toLowerCase() };
  }
  function textNodes(el) { var out = []; for (var c = el.firstChild; c; c = c.nextSibling) { if (c.nodeType === 3 && norm(c.nodeValue)) out.push(c); } return out; }
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#studio-img-btn')) return;
    var link = e.target.closest && e.target.closest('a,button,form,[role="tab"]');
    if (link) { e.preventDefault(); e.stopPropagation(); }
    // A button that changes what the section shows (a year tab, a toggle) works as a button: it is pressed in the real page and this
    // section is shown again as that page now draws it. Links and form buttons stay inert here.
    var press = e.target.closest && e.target.closest('button,[role="tab"],[role="button"],summary');
    if (press && root.contains(press) && e.button === 0 && !e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !press.closest('a,form') && (press.getAttribute('type') || 'button') !== 'submit') {
      var all2 = Array.prototype.filter.call(root.querySelectorAll('button,[role="tab"],[role="button"],summary'), function (n) { return !n.closest('[data-studio-pen],[data-studio-ui]'); });
      var at = all2.indexOf(press);
      // Sent after a short wait: a double-click (to rename the button) cancels it, so the page is not reloaded under the typing.
      clearTimeout(window.__studioPressTimer);
      if (at >= 0 && e.detail < 2) window.__studioPressTimer = setTimeout(function () { window.parent.postMessage({ type: 'sec-press', index: at }, '*'); }, 320);
    }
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
      el.setAttribute('contenteditable', 'false');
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
      target.setAttribute('contenteditable', 'false');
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
    if (d.type === 'sec-text-set' && Number.isInteger(d.id) && items[d.id] && typeof d.html === 'string') {
      var host = items[d.id].el;
      if (host.hasAttribute('data-studio-typing')) { host.__studioBefore = undefined; host.blur(); }
      host.innerHTML = d.html;
      report();
      height();
    }
    if (d.type === 'sec-edit-revert') {
      var ids = Array.isArray(d.ids) ? d.ids : null;
      items.forEach(function (item, idx) {
        if (!ids || ids.indexOf(idx) !== -1) item.el.textContent = item.old;
      });
      report();
    }
  });
  function height() { window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*'); }
  root.addEventListener('input', report);
  // The words highlighted inside a text being typed, so the studio can turn just those into a link.
  // The highlighted Range is kept here (lastRange): clicking the toolbar or typing in the address box moves the focus out of this page,
  // and the link must still go exactly where the words were highlighted, not on the current selection.
  var lastPick = '';
  var lastRange = null;
  window.__studioLinkHold = false;
  function hostOf(node) { var h = node ? (node.nodeType === 1 ? node : node.parentElement) : null; return h && h.closest ? h.closest('[data-studio-edit]') : null; }
  // How many times the same words already appear before the highlighted ones, so the same words elsewhere in the text are not linked by mistake.
  function wordsBefore(host, range, part) {
    if (!part) return 0;
    var pre = document.createRange(); pre.selectNodeContents(host); pre.setEnd(range.startContainer, range.startOffset);
    var text = norm(pre.toString()); var n = 0; var at = 0;
    // Counted like the server counts them: whole words only (a word inside a longer word does not count).
    var word = /[A-Za-z0-9]/;
    while ((at = text.indexOf(part, at)) >= 0) {
      var before = text.charAt(at - 1); var after = text.charAt(at + part.length);
      if (!((word.test(part.charAt(0)) && word.test(before)) || (word.test(part.charAt(part.length - 1)) && word.test(after)))) n += 1;
      at += part.length;
    }
    return n;
  }
  function describeLink(host, range, part, forced) {
    var idx = Number(host.getAttribute('data-studio-edit'));
    var anchor = host.closest('a') || (range ? null : host.querySelector('a'));
    if (!anchor && range) { var inside = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement; anchor = inside && inside.closest ? inside.closest('a') : null; }
    return { type: 'sec-selection', id: idx, part: part, partIndex: range && part ? wordsBefore(host, range, part) : 0, whole: !part, forced: !!forced,
      href: anchor ? anchor.getAttribute('href') || '' : '', newTab: anchor ? anchor.getAttribute('target') === '_blank' : false, inLink: !!anchor,
      text: norm(host.textContent), old: items[idx].old, source: items[idx].source };
  }
  function currentSelection(forced) {
    var s = window.getSelection();
    var host = s && s.rangeCount ? hostOf(s.anchorNode) : null;
    if (host && items[Number(host.getAttribute('data-studio-edit'))] && !s.isCollapsed && host.contains(s.focusNode) && (forced || host.hasAttribute('data-studio-typing'))) {
      var range = s.getRangeAt(0).cloneRange();
      lastRange = range;
      return { host: host, range: range, part: norm(s.toString()) };
    }
    if (forced && lastRange && lastRange.startContainer.isConnected) {
      var kept = hostOf(lastRange.startContainer);
      if (kept && items[Number(kept.getAttribute('data-studio-edit'))]) return { host: kept, range: lastRange, part: norm(lastRange.toString()) };
    }
    return null;
  }
  // No words highlighted: the whole text of the selected element becomes the link.
  function selectedTextHost() {
    var chosen = document.querySelector('[data-studio-selected]');
    if (!chosen) return null;
    if (chosen.hasAttribute('data-studio-edit')) return chosen;
    var inner = chosen.querySelectorAll('[data-studio-edit]');
    return inner.length === 1 ? inner[0] : null;
  }
  document.addEventListener('selectionchange', function () {
    // While the address box is open the highlighted words are kept as they are: the focus left this page on purpose.
    if (window.__studioLinkHold) return;
    var s = window.getSelection();
    var host = s && s.rangeCount ? hostOf(s.anchorNode) : null;
    var msg = { type: 'sec-selection', id: -1, part: '' };
    if (host && host.hasAttribute('data-studio-typing') && items[Number(host.getAttribute('data-studio-edit'))]) {
      var part = s.isCollapsed || !host.contains(s.focusNode) ? '' : norm(s.toString());
      var range = part ? s.getRangeAt(0).cloneRange() : null;
      if (range) lastRange = range;
      msg = describeLink(host, range, part, false);
    }
    var key = msg.id + '|' + msg.part + '|' + (msg.partIndex || 0) + '|' + (msg.href || '') + '|' + (msg.newTab ? 1 : 0);
    if (key === lastPick) return;
    lastPick = key;
    window.parent.postMessage(msg, '*');
  });
  // The studio asks what a link would go on (the highlighted words, or the whole text), and holds it while the address is typed.
  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.type === 'studio-link-capture') {
      window.__studioLinkHold = true;
      var found = currentSelection(true);
      var host = found ? found.host : selectedTextHost();
      if (host && items[Number(host.getAttribute('data-studio-edit'))]) window.parent.postMessage(describeLink(host, found ? found.range : null, found ? found.part : '', true), '*');
      else window.parent.postMessage({ type: 'sec-selection', id: -1, part: '', none: true }, '*');
    } else if (d.type === 'studio-link-release') {
      window.__studioLinkHold = false; lastRange = null; lastPick = '';
    } else if (d.type === 'studio-apply-link') {
      applyLinkInPreview(d);
      window.__studioLinkHold = false; lastRange = null; lastPick = '';
    }
  });
  // The link shows at once; it is written into the website's code with everything else when Save is pressed.
  function textPieces(host) {
    var out = []; var w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT); var n;
    while ((n = w.nextNode())) out.push(n);
    return out;
  }
  // The place of the words in the text: the highlighted Range when it still matches, else the n-th time the words appear.
  function rangeFor(host, d) {
    if (lastRange && lastRange.startContainer.isConnected && host.contains(lastRange.startContainer) && (!d.part || norm(lastRange.toString()) === d.part)) return lastRange;
    var range = document.createRange();
    if (!d.part) { range.selectNodeContents(host); return range; }
    var nodes = textPieces(host); var full = nodes.map(function (t) { return t.nodeValue; }).join('');
    var at = -1; var from = 0; var want = Number(d.partIndex) || 0;
    for (var k = 0; k <= want; k += 1) { at = full.indexOf(d.part, from); if (at < 0) break; from = at + d.part.length; }
    if (at < 0) return null;
    var pos = 0; var started = false;
    for (var i = 0; i < nodes.length; i += 1) {
      var len = nodes[i].nodeValue.length;
      if (!started && at < pos + len) { range.setStart(nodes[i], at - pos); started = true; }
      if (started && at + d.part.length <= pos + len) { range.setEnd(nodes[i], at + d.part.length - pos); return range; }
      pos += len;
    }
    return null;
  }
  function applyLinkInPreview(d) {
    var host = document.querySelector('[data-studio-edit="' + Number(d.id) + '"]');
    if (!host) return;
    var range = rangeFor(host, d);
    if (!range) return;
    var pieces = textPieces(host).filter(function (n) { return range.intersectsNode(n); });
    var seen = [];
    pieces.forEach(function (node) {
      var from = node === range.startContainer ? range.startOffset : 0;
      var to = node === range.endContainer ? range.endOffset : node.nodeValue.length;
      if (to <= from) return;
      var around = node.parentElement && node.parentElement.closest('a');
      if (d.remove) { if (around && seen.indexOf(around) < 0) { seen.push(around); if (host.contains(around)) around.replaceWith.apply(around, Array.prototype.slice.call(around.childNodes)); else around.removeAttribute('href'); } return; }
      var set = function (a) { a.setAttribute('href', d.url); if (d.newTab) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); } else { a.removeAttribute('target'); a.removeAttribute('rel'); } };
      if (around) { if (seen.indexOf(around) < 0) { seen.push(around); set(around); } return; }
      var part = document.createRange(); part.setStart(node, from); part.setEnd(node, to);
      var made = document.createElement('a'); set(made); made.setAttribute('data-studio-pending-link', '');
      part.surroundContents(made);
    });
    if (d.remove && !pieces.length) { var holder = host.closest('a'); if (holder) holder.removeAttribute('href'); }
  }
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
  // The layout model (sectionLayoutScript): which mode an element is edited in, the real grid of a container, and the plans for changes.
  var L = window.__studioLayout;
  var sel = null;
  var nextId = 0;
  var COLOR = '#2F7BFF';
  function norm(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }
  function make(id, css) { var d = document.createElement('div'); d.id = id; d.setAttribute('data-studio-ui', ''); d.style.cssText = css; document.body.appendChild(d); return d; }
  var box = make('studio-vsel', 'position:absolute;display:none;pointer-events:none;z-index:2147483002;border:2px solid ' + COLOR + ';box-sizing:border-box;border-radius:2px');
  var hoverBox = make('studio-vhov', 'position:absolute;display:none;pointer-events:none;z-index:2147482999;border:1px solid rgba(47,123,255,.4);box-sizing:border-box');
  // The editor's grid guide is NOT drawn here: it is an overlay of the studio window (over the preview, never inside the website).
  // This frame only reports where the section's content box is (sendGuides) and applies the snapping settings it is given.
  // What remains on this canvas is the highlight of the grid cells a dragged item is about to take (the website's own grid).
  var gridEl = document.createElement('canvas');
  gridEl.id = 'studio-vgrid'; gridEl.setAttribute('data-studio-ui', '');
  gridEl.style.cssText = 'position:absolute;left:0;top:0;display:none;pointer-events:none;z-index:2147482990';
  document.body.appendChild(gridEl);
  var gridPulse = false;
  function paintGrid() {
    var visible = !!(drag && drag.target);
    gridEl.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    var w = Math.max(document.documentElement.scrollWidth, window.innerWidth);
    var h = Math.min(12000, Math.max(document.documentElement.scrollHeight, window.innerHeight));
    var dpr = window.devicePixelRatio || 1;
    gridEl.width = Math.round(w * dpr); gridEl.height = Math.round(h * dpr);
    gridEl.style.width = w + 'px'; gridEl.style.height = h + 'px';
    var c = gridEl.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
    var t = drag.target;
    c.fillStyle = drag.blocked ? 'rgba(220,38,38,0.16)' : 'rgba(47,123,255,0.16)'; c.strokeStyle = drag.blocked ? '#DC2626' : '#2F7BFF'; c.lineWidth = 2;
    c.fillRect(t.left + window.scrollX, t.top + window.scrollY, t.width, t.height); c.strokeRect(t.left + window.scrollX + 1, t.top + window.scrollY + 1, t.width - 2, t.height - 2);
  }
  // Snapping is optional and set from the studio window: { enabled, columns, elements, edges, center, cols, gutter, margin }.
  var snapCfg = window.__studioSnap = { enabled: false };
  // The box the guide follows: the section's content area (its main box), in the frame document's coordinates.
  var guideTimer = 0;
  function guideBox() { var C = L.mainContainer() || root.firstElementChild || root; return L.contentBox(C); }
  function sendGuides() {
    cancelAnimationFrame(guideTimer);
    guideTimer = requestAnimationFrame(function () {
      var b = guideBox();
      // What sits in front of the grid: pictures, videos and buttons (a link counts when it has a fill of its own).
      var solids = [];
      Array.prototype.forEach.call(root.querySelectorAll('img, video, iframe, button, a'), function (n) {
        var cs = getComputedStyle(n);
        if (n.tagName === 'A' && cs.backgroundImage === 'none' && /^(transparent|rgba\(0, 0, 0, 0\))$/.test(cs.backgroundColor)) return;
        var r = n.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) solids.push({ left: r.left + window.scrollX, top: r.top + window.scrollY, width: r.width, height: r.height, radius: Math.min(parseFloat(cs.borderTopLeftRadius) || 0, r.height / 2) });
      });
      var rr = root.getBoundingClientRect();
      var pd = L.paddingBox(L.mainContainer() || root.firstElementChild || root);
      window.parent.postMessage({ type: 'sec-guides', box: { pad: { left: pd.left + window.scrollX, top: pd.top + window.scrollY, width: pd.right - pd.left, height: pd.bottom - pd.top }, left: b.left + window.scrollX, top: b.top + window.scrollY, width: b.right - b.left, height: b.bottom - b.top, full: document.documentElement.clientWidth, rootTop: rr.top + window.scrollY, rootHeight: rr.height, solids: solids } }, '*');
    });
  }
  // The column edges of the guide (the same maths as the overlay), for "snap to columns".
  function guideColumns() {
    var b = guideBox();
    var n = Math.max(1, Math.min(b.right - b.left < 600 ? 8 : 24, snapCfg.cols || 12)); var gut = snapCfg.gutter === undefined ? 20 : snapCfg.gutter; var m = snapCfg.margin || 0;
    var inner = (b.right - b.left) - 2 * m; if (inner <= 0) return [];
    var cw = (inner - gut * (n - 1)) / n; var out = [];
    for (var i = 0; i < n; i += 1) { var l = b.left + m + i * (cw + gut); out.push(l, l + cw); }
    return out;
  }
  // The studio shows its grid guide only while this is on (a drag or a resize is in progress).
  window.__studioGridPulse = function (on) { gridPulse = !!on; paintGrid(); sendGuides(); window.parent.postMessage({ type: 'sec-dragging', on: gridPulse }, '*'); };
  window.__studioPaintGrid = paintGrid;
  window.addEventListener('resize', function () { paintGrid(); sendGuides(); });
  window.addEventListener('load', function () { setTimeout(function () { paintGrid(); sendGuides(); }, 80); });
  var chip = document.createElement('span');
  chip.style.cssText = 'position:absolute;left:10px;top:-20px;background:' + COLOR + ';color:#fff;font:600 11px/16px system-ui,sans-serif;padding:0 6px;border-radius:3px 3px 0 0;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis;pointer-events:auto;cursor:grab';
  box.appendChild(chip);
  var grips = document.createElement('div');
  grips.style.cssText = 'position:absolute;left:0;top:0;right:0;bottom:0';
  box.appendChild(grips);
  // The eight resize boxes. Dragging them is handled by sectionResizeScript.
  [['nw', 'left:-11px;top:-11px;cursor:nwse-resize'], ['n', 'left:50%;margin-left:-6px;top:-11px;cursor:ns-resize'], ['ne', 'right:-11px;top:-11px;cursor:nesw-resize'], ['w', 'left:-11px;top:50%;margin-top:-6px;cursor:ew-resize'], ['e', 'right:-11px;top:50%;margin-top:-6px;cursor:ew-resize'], ['sw', 'left:-11px;bottom:-11px;cursor:nesw-resize'], ['s', 'left:50%;margin-left:-6px;bottom:-11px;cursor:ns-resize'], ['se', 'right:-11px;bottom:-11px;cursor:nwse-resize']].forEach(function (h) {
    var n = document.createElement('i');
    n.setAttribute('data-studio-handle', h[0]);
    n.style.cssText = 'position:absolute;width:12px;height:12px;background:#fff;border:2px solid ' + COLOR + ';border-radius:2px;pointer-events:auto;box-sizing:border-box;' + h[1];
    grips.appendChild(n);
  });

  function srcOf(el) { var raw = el && el.getAttribute ? el.getAttribute('data-veave-src') : ''; var p = raw ? raw.split(':') : []; if (p.length < 3) return null; var line = Number(p[p.length - 2]); var column = Number(p[p.length - 1]); var file = p.slice(0, -2).join(':'); return file && line > 0 ? { file: file, line: line, column: column > 0 ? column : null, raw: raw } : null; }
  // What can be selected: an element that is written in the website's code (so a change can be saved there), inside this section.
  function pick(node) {
    for (var n = node && node.nodeType === 1 ? node : node && node.parentElement; n && n !== root && n !== document.body; n = n.parentElement) {
      if (!root.contains(n)) return null;
      if (n.hasAttribute('data-studio-ui') || n.closest('[data-studio-ui]')) return null;
      if (n.ownerSVGElement) continue;
      if (srcOf(n)) return n;
    }
    return null;
  }
  // A picture drawn as a CSS background: the address inside url(...) of the element's own background-image (gradients do not count).
  function bgUrlOf(el) { try { var m = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(getComputedStyle(el).backgroundImage || ''); return m && !/^data:image\/svg/.test(m[1]) ? m[1] : ''; } catch (err) { return ''; } }
  function isPicture(el) { return !!el && (el.tagName === 'IMG' || !!bgUrlOf(el)); }
  // A shade or gradient laid over a picture (an empty, absolutely placed box) takes the click away from it: the picture beneath is what was meant.
  function isOverlay(el) {
    if (!el || el.tagName === 'IMG' || (el.textContent || '').trim() || el.querySelector('img,video,svg,input,button,a,picture')) return false;
    var cs = getComputedStyle(el); return (cs.position === 'absolute' || cs.position === 'fixed') && !bgUrlOf(el);
  }
  function pictureBeneath(x, y) {
    var stack = document.elementsFromPoint(x, y);
    for (var i = 0; i < stack.length; i += 1) { var n = stack[i]; if (n.closest && n.closest('[data-studio-ui]')) continue; var c = pick(n); if (c && isPicture(c)) return c; }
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
    // On a small element the boxes stand a little outside it, so that they do not lie on top of each other.
    var outX = Math.min(0, (r.width - 32) / 2); var outY = Math.min(0, (r.height - 32) / 2);
    grips.style.left = outX + 'px'; grips.style.right = outX + 'px'; grips.style.top = outY + 'px'; grips.style.bottom = outY + 'px';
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
      flexGrow: cs.flexGrow, flexShrink: cs.flexShrink, flexBasis: cs.flexBasis, alignSelf: cs.alignSelf, gridTemplateColumns: cs.gridTemplateColumns, gridTemplateRows: cs.gridTemplateRows, rowGap: cs.rowGap, columnGap: cs.columnGap, animationName: cs.animationName, justifySelf: cs.justifySelf, backgroundImage: cs.backgroundImage
    };
    return out;
  }
  // The identity the preview stamped on the element (read from its attributes, so it also works on the copy shown in this window).
  function identityOf(el) {
    function a(name) { return el.getAttribute('data-veave-' + name) || null; }
    var chain = null;
    try { chain = JSON.parse(a('item-chain') || 'null'); } catch (err) { chain = null; }
    var s = srcOf(el);
    return { sourceFile: a('source-file') || (s && s.file), sourceLine: s && s.line, sourceColumn: s && s.column, elementId: a('element-id'), componentInstanceId: a('component-id'),
      repeatGroupId: a('repeat-group'), itemKey: a('item-key'), itemChain: chain || [], elementPath: a('element-path'), elementType: el.tagName.toLowerCase(),
      sourceNodeId: s ? s.file + ':' + s.line + ':' + s.column : null, instanceId: a('component-id'), repeatedItemKey: a('item-key'),
      sectionId: (el.closest && el.closest('[data-veave-section]') ? el.closest('[data-veave-section]').getAttribute('data-veave-section') : null),
      parentElementId: (el.parentElement && el.parentElement.getAttribute) ? el.parentElement.getAttribute('data-veave-element-id') : null };
  }
  function refOf(el) {
    var s = srcOf(el);
    var same = Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (n) { return n.tagName === el.tagName && n.getAttribute('data-veave-src') === s.raw; });
    var nth = String(el.getAttribute('data-veave-nth') || '').split('/');
    return { file: s.file, line: s.line, column: s.column, tag: el.tagName.toLowerCase(),
      copyIndex: nth.length === 2 ? Number(nth[0]) : null, copyTotal: nth.length === 2 ? Number(nth[1]) : null,
      repeatIndex: same.length > 1 ? same.indexOf(el) : null, repeatTotal: same.length > 1 ? same.length : null,
      at: JSON.parse(el.getAttribute('data-veave-at') || 'null'), identity: identityOf(el) };
  }
  // Where the element is inside its container (the box its parent's padding leaves), and its size: what the X, Y, W and H boxes show.
  function positionOf(el) {
    var r = el.getBoundingClientRect(); var pe = el.parentElement;
    var box = pe && root.contains(pe) ? contentBox(pe) : { left: 0, top: 0 };
    var parts = String(getComputedStyle(el).translate || '').split(' ');
    var moved = !!parts[0] && parts[0] !== 'none' && (num(parts[0]) !== 0 || num(parts[1]) !== 0);
    return { x: Math.round(r.left - box.left), y: Math.round(r.top - box.top), w: Math.round(r.width), h: Math.round(r.height), moved: moved };
  }
  function describe(el) {
    var tag = el.tagName.toLowerCase();
    var s = srcOf(el);
    var kids = Array.prototype.filter.call(el.children, function (c) { return srcOf(c) || pick(c); });
    var img = tag === 'img' ? el : el.querySelector('img');
    var anchor = tag === 'a' ? el : el.closest('a');
    var r = rectOf(el);
    var cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').trim();
    var leaf = !el.children.length || !!el.querySelector(':scope > [data-studio-edit]');
    var path = chain(el).map(function (n) { return n.tagName.toLowerCase(); });
    return {
      additive: !!window.__studioAdd, tagName: tag, text: norm(el.textContent).slice(0, 600), className: cls, id: el.id || '', elementId: vid(el),
      selector: tag + (el.id ? '#' + el.id : (cls ? '.' + cls.split(' ')[0] : '')), elementPath: path,
      size: { width: Math.round(r.width), height: Math.round(r.height) }, rect: r,
      isImage: tag === 'img' || !!(img && tag === 'img'), hasBackground: tag !== 'img' && !!bgUrlOf(el), backgroundUrl: tag !== 'img' ? bgUrlOf(el) : '', inPicture: !!(el.closest && el.closest('picture')), isLink: (!!anchor && !el.hasAttribute('data-studio-link-removed')) || el.hasAttribute('data-studio-link'), leafText: leaf && !!norm(el.textContent),
      childCount: el.children.length, childList: kids.slice(0, 16).map(function (c, i) { return { index: Array.prototype.indexOf.call(el.children, c), tag: c.tagName.toLowerCase(), label: norm(c.textContent).slice(0, 24) }; }),
      attributes: { src: (el.getAttribute('src') || (img && img.getAttribute('src')) || (tag !== 'img' ? bgUrlOf(el) : '') || ''), alt: (el.getAttribute('alt') || ''), href: el.hasAttribute('data-studio-link-removed') ? '' : el.getAttribute('data-studio-link') || (anchor && anchor.getAttribute('href')) || '', linkNewTab: el.hasAttribute('data-studio-link') ? el.getAttribute('data-studio-link-tab') === '1' : !!anchor && anchor.getAttribute('target') === '_blank', placeholder: el.getAttribute('placeholder') || '', title: el.getAttribute('title') || '' },
      imageInfo: img ? { width: img.naturalWidth || 0, height: img.naturalHeight || 0, renderedWidth: Math.round(img.getBoundingClientRect().width), renderedHeight: Math.round(img.getBoundingClientRect().height) } : undefined,
      sourceFile: s.file, sourceLine: s.line, sourceColumn: s.column, sourceExact: true, sourceComponent: '<' + tag + ' />',
      ref: refOf(el),
      layout: (function () { var pe = el.parentElement; var pcs = pe && pe !== document.body ? getComputedStyle(pe) : null; return { parentDisplay: pcs ? pcs.display : '', parentDirection: pcs ? pcs.flexDirection : '', hidden: el.hasAttribute('data-studio-hidden') || el.hasAttribute('data-studio-ghost') || ['tablet', 'mobile'].some(function (bp) { var t = bpRules[bp][el.getAttribute('data-studio-vid') || '']; return !!t && t.display === 'none' && window.matchMedia(BPQ[bp]).matches; }) }; })(),
      position: positionOf(el),
      layoutInfo: L.summary(el),
      computedStyles: styles(el)
    };
  }
  // A dropdown that opens on hover closes, and slides back, as soon as the pointer leaves it, hiding what is being edited. While the
  // selected element is its trigger or inside it, it is held open. Found by the classes that open it, so nothing in the site's code changes.
  var OPENS_ON_HOVER = /(?:^|\s)(?:group-hover|group-focus-within|group-focus|peer-hover|peer-focus)(?:\/[\w-]+)?:(visible|opacity-100|block|flex|grid)(?=\s|$)/;
  function holdMenus(el) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-studio-held]'), function (n) {
      ['data-studio-held', 'data-studio-held-x', 'data-studio-held-y'].forEach(function (a) { n.removeAttribute(a); });
    });
    if (!el) return;
    var panels = [];
    for (var up = el; up && up !== document.body; up = up.parentElement) {
      panels.push(up);
      if (/(?:^|\s)(?:group|peer)(?:\/[\w-]+)?(?=\s|$)/.test(up.getAttribute('class') || '')) Array.prototype.push.apply(panels, up.querySelectorAll('[class*="group-"],[class*="peer-"]'));
    }
    panels.forEach(function (n) {
      var cls = n.getAttribute('class') || '';
      var opens = OPENS_ON_HOVER.exec(cls);
      if (!opens) return;
      n.setAttribute('data-studio-held', /^(block|flex|grid)$/.test(opens[1]) ? opens[1] : 'shown');
      // Only a slide that hovering itself undoes is undone: a panel centred with -translate-x-1/2 must stay where it is.
      ['x', 'y'].forEach(function (axis) { if (new RegExp('(?:group|peer)-(?:hover|focus-within|focus)(?:/[\\w-]+)?:translate-' + axis + '-0(?=\\s|$)').test(cls)) n.setAttribute('data-studio-held-' + axis, ''); });
    });
  }
  function select(el, quiet) {
    holdMenus(el);
    if (sel && sel !== el) sel.removeAttribute('data-studio-selected');
    if (!el) { sel = null; place(); paintGrid(); window.parent.postMessage({ type: 'clear-inspect-selection' }, '*'); return; }
    sel = el;
    el.setAttribute('data-studio-selected', '');
    chip.textContent = '\u283F ' + el.tagName.toLowerCase();
    chip.title = 'Drag to move this ' + el.tagName.toLowerCase() + ' with everything in it';
    place();
    paintGrid();
    window.parent.postMessage({ type: 'visual-element-selected', element: describe(el) }, '*');
  }
  function refresh() {
    paintGrid(); sendGuides();
    if (!sel) return;
    place();
    var info = describe(sel);
    window.parent.postMessage({ type: 'visual-element-rect-updated', rect: info.rect, elementId: info.elementId, computedStyles: info.computedStyles, size: info.size, position: info.position, layoutInfo: info.layoutInfo }, '*');
  }
  function kebab(p) { return p.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); }); }
  // Screen-size styles (tablet, mobile) are shown through real media queries in one style tag, so the frame's own width decides.
  var BPQ = { tablet: '(max-width: 1023px)', mobile: '(max-width: 767px)' };
  var bpRules = { tablet: {}, mobile: {} };
  var bpSheet = null;
  function paintBp() {
    if (!bpSheet) { bpSheet = document.createElement('style'); bpSheet.id = 'studio-bp'; document.head.appendChild(bpSheet); }
    var css = '';
    ['tablet', 'mobile'].forEach(function (bp) {
      var body = '';
      Object.keys(bpRules[bp]).forEach(function (v) {
        var d = ''; var t = bpRules[bp][v];
        Object.keys(t).forEach(function (p) { d += (p === 'display' && t[p] === 'none') ? 'opacity:.3 !important;outline:1px dashed #A4493A;' : kebab(p) + ':' + t[p] + ' !important;'; });
        if (d) body += '[data-studio-vid="' + v + '"]{' + d + '}';
      });
      if (body) css += '@media ' + BPQ[bp] + '{' + body + '}';
    });
    bpSheet.textContent = css;
  }
  // An element the saved styles hide at this screen size stays on the canvas, faded, so it can still be selected and shown again.
  var ghostSheet = document.createElement('style');
  ghostSheet.textContent = '[data-studio-ghost]{display:revert!important;opacity:.3!important;outline:1px dashed #A4493A}';
  document.head.appendChild(ghostSheet);
  function ghostScan() {
    var list = root.querySelectorAll('[class*="ve-"]');
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      item.removeAttribute('data-studio-ghost');
      if (/(^|\s)ve-[a-f0-9]{6}(\s|$)/.test(item.getAttribute('class') || '') && getComputedStyle(item).display === 'none') item.setAttribute('data-studio-ghost', '');
    }
  }
  window.addEventListener('resize', ghostScan);
  window.addEventListener('load', function () { setTimeout(ghostScan, 60); });
  function setBp(el, prop, value, bp) {
    var v = vid(el); var t = bpRules[bp][v] || (bpRules[bp][v] = {});
    var prev = t[prop] || '';
    if (value === null || value === undefined || value === '') delete t[prop]; else t[prop] = String(value);
    paintBp();
    return prev;
  }
  function setStyle(el, prop, value, silent, bp) {
    if (!(prop in el.style)) return false;
    if (bp === 'tablet' || bp === 'mobile') {
      var before = setBp(el, prop, value, bp);
      if (!silent) window.parent.postMessage({ type: 'sec-op', kind: 'style', elementId: vid(el), ref: srcOf(el) ? refOf(el) : undefined, property: prop, prev: before, next: value === undefined || value === null ? '' : String(value), bp: bp, drag: committing }, '*');
      return true;
    }
    var prev = el.style.getPropertyValue(kebab(prop));
    if (prop === 'display') {
      // A hidden element stays on the canvas, faded, so it can still be selected and shown again.
      prev = el.hasAttribute('data-studio-hidden') ? 'none' : prev;
      if (value === 'none') { el.setAttribute('data-studio-hidden', ''); el.style.removeProperty('display'); }
      else { el.removeAttribute('data-studio-hidden'); if (value === null || value === undefined || value === '') el.style.removeProperty('display'); else el.style.setProperty('display', String(value)); }
    } else if (value === null || value === undefined || value === '') el.style.removeProperty(kebab(prop)); else el.style.setProperty(kebab(prop), String(value));
    // The change names where its element is written, so it is saved even when that element was never selected (the parent that becomes
    // the anchor of a freely placed child, the children of a container turned into a grid).
    if (!silent) window.parent.postMessage({ type: 'sec-op', kind: 'style', elementId: vid(el), ref: srcOf(el) ? refOf(el) : undefined, property: prop, prev: prev, next: value === undefined || value === null ? '' : String(value), drag: committing, bp: bp === 'base' ? 'base' : undefined }, '*');
    return true;
  }
  function setAttr(el, name, value, silent) {
    var prev = el.getAttribute(name);
    if (value === null || value === undefined || value === '') el.removeAttribute(name); else el.setAttribute(name, String(value));
    if (name === 'src' && el.tagName === 'IMG') {
      el.removeAttribute('srcset');
      // Inside <picture> the <source> variants would still win: they show (and are saved as) the new picture too.
      var pic = el.closest ? el.closest('picture') : null;
      if (pic && value) Array.prototype.forEach.call(pic.querySelectorAll('source'), function (src) { src.setAttribute('srcset', String(value)); if (!silent && srcOf(src)) window.parent.postMessage({ type: 'sec-op', kind: 'attr', elementId: vid(src), ref: refOf(src), attr: 'srcset', prev: '', next: String(value) }, '*'); });
    }
    if (!silent) window.parent.postMessage({ type: 'sec-op', kind: 'attr', elementId: vid(el), ref: srcOf(el) ? refOf(el) : undefined, attr: name, prev: prev === null ? '' : prev, next: value === undefined || value === null ? '' : String(value) }, '*');
  }

  // ---- Direct dragging --------------------------------------------------------------------------------------------------------
  // What a drag does depends on the layout the element sits in: items of a flex row or column, of a grid, of a wrapping or inline
  // run and of normal block flow change their place among their siblings (and, across the flow, their alignment); an element that
  // is already absolutely positioned gets new left/top values. Nothing is ever given position:absolute because it was dragged.
  var armed = null;
  var drag = null;
  var lastPointer = null;
  document.addEventListener('pointerdown', function (e) { lastPointer = e.pointerId; }, true);
  var committing = false;
  var commitSeq = 0;
  var injected = document.createElement('style');
  injected.textContent = '[data-studio-edit]:not([data-studio-typing]){cursor:default!important;-webkit-user-select:none!important;user-select:none!important}[data-studio-edit][data-studio-typing]{cursor:text!important}[data-studio-selected]{cursor:move!important}[data-studio-link]:not([data-studio-selected]){outline:1px dotted rgba(47,123,255,.8)!important;outline-offset:2px}[data-studio-held]{visibility:visible!important;opacity:1!important;pointer-events:auto!important;transition:none!important}[data-studio-held-x]{--tw-translate-x:0px!important}[data-studio-held-y]{--tw-translate-y:0px!important}[data-studio-held="block"]{display:block!important}[data-studio-held="flex"]{display:flex!important}[data-studio-held="grid"]{display:grid!important}[data-studio-dragging]{opacity:.35!important}body[data-studio-busy-drag],body[data-studio-busy-drag] *{cursor:grabbing!important;-webkit-user-select:none!important;user-select:none!important}';
  document.head.appendChild(injected);
  var ghost = make('studio-vghost', 'position:absolute;display:none;pointer-events:none;z-index:2147483001;border:2px dashed ' + COLOR + ';background:rgba(94,123,95,.16);box-sizing:border-box;border-radius:3px');
  var dropLine = make('studio-vdrop', 'position:absolute;display:none;pointer-events:none;z-index:2147483002;background:#2F7BFF;border-radius:2px');
  var tip = make('studio-vtip', 'position:absolute;display:none;pointer-events:none;z-index:2147483003;background:#2B2823;color:#fff;font:600 11px/16px system-ui,sans-serif;padding:2px 7px;border-radius:4px;white-space:nowrap');
  var guidePool = [];
  function showGuides(list) {
    for (var i = 0; i < Math.max(list.length, guidePool.length); i += 1) {
      if (!guidePool[i]) guidePool[i] = make('studio-vguide-' + i, 'position:absolute;display:none;pointer-events:none;z-index:2147483000');
      var g = guidePool[i]; var spec = list[i];
      if (!spec) { g.style.display = 'none'; continue; }
      g.style.display = 'block';
      g.style.background = spec.strong ? '#2F7BFF' : 'rgba(47,123,255,.35)';
      if (spec.v) { g.style.left = spec.pos + window.scrollX + 'px'; g.style.top = spec.from + window.scrollY + 'px'; g.style.width = '1px'; g.style.height = Math.max(1, spec.to - spec.from) + 'px'; }
      else { g.style.top = spec.pos + window.scrollY + 'px'; g.style.left = spec.from + window.scrollX + 'px'; g.style.height = '1px'; g.style.width = Math.max(1, spec.to - spec.from) + 'px'; }
    }
  }
  function num(v) { return parseFloat(v) || 0; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function movers(parent) { return Array.prototype.filter.call(parent.children, function (c) { return srcOf(c) && getComputedStyle(c).display !== 'none'; }); }
  function parentSig(parent) {
    if (parent === root) return 'root';
    var s = srcOf(parent);
    if (!s) return '';
    var same = Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (n) { return n.tagName === parent.tagName && n.getAttribute('data-veave-src') === s.raw; });
    return s.raw + '#' + same.indexOf(parent);
  }
  function findSig(sig) {
    if (sig === 'root') return root;
    var at = sig.lastIndexOf('#');
    var raw = sig.slice(0, at); var index = Number(sig.slice(at + 1));
    var same = Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (n) { return n.getAttribute('data-veave-src') === raw; });
    return same[index] || null;
  }
  // Flow (normal flow and flexbox): how a reorder is read, along the parent's main axis.
  function modeOf(el, parent) {
    var pcs = getComputedStyle(parent); var cs = getComputedStyle(el);
    if (/flex/.test(pcs.display)) return { mode: pcs.flexWrap !== 'nowrap' ? 'wrap' : 'flex', axis: /column/.test(pcs.flexDirection) ? 'y' : 'x' };
    if (/^inline/.test(cs.display)) return { mode: 'inline', axis: 'x' };
    return { mode: 'block', axis: 'y' };
  }
  function contentBox(parent) { return L.contentBox(parent); }
  function boxParent(el) { return L.boxParent(el); }
  var LIVE_PROPS = ['left', 'top', 'right', 'bottom', 'width', 'height', 'gridColumn', 'gridRow'];
  function keepInline(el) { var out = {}; LIVE_PROPS.forEach(function (p) { out[p] = el.style[p] || ''; }); return out; }
  function putInline(el, saved) { LIVE_PROPS.forEach(function (p) { el.style[p] = saved[p]; }); }
  /**
   * A drag is read in the mode the element really has (sectionLayoutScript decides it from the computed CSS):
   *  - flow:     the element is reordered among its siblings (or moved into another container); the layout itself places it.
   *  - grid:     the element is placed in the cells of its parent's grid; the drop target is shown and the grid reflows live.
   *  - absolute: left and top change, measured from the element's parent and kept inside its content box.
   * Nothing is ever offset with a transform: every position is a real layout property that the saved page renders the same way.
   */
  // Frees an element for the duration of a drag without saving anything: the changes are only applied to the preview and remembered, so
  // they can be taken back exactly (a drag that does not really move the element) or written as one step (a drag that does).
  function freeLive(el) {
    var plan = L.planFree(el, snapCfg.place ? L.mainContainer() : null);
    var undo = plan.map(function (c) { return [c[0], c[1], c[0].style.getPropertyValue(kebab(c[1]))]; });
    plan.forEach(function (c) { c[0].style.setProperty(kebab(c[1]), String(c[2])); });
    return { plan: plan, undo: undo };
  }
  // `keep`: the free-up is being saved, so the marks that let Flow undo it stay; otherwise they go with the preview change.
  function unfreeLive(freed, el, keep) {
    freed.undo.slice().reverse().forEach(function (c) { if (c[2] === '') c[0].style.removeProperty(kebab(c[1])); else c[0].style.setProperty(kebab(c[1]), c[2]); });
    if (keep) return;
    el.removeAttribute('data-studio-free-was'); el.removeAttribute('data-studio-free-rel'); el.__studioHost = null;
    freed.plan.forEach(function (c) {
      if (!c[0].removeAttribute) return;
      if (c[1] === 'minHeight') c[0].removeAttribute('data-studio-free-minh');
      if (c[1] === 'gridTemplateRows') c[0].removeAttribute('data-studio-free-rows');
      if (c[1] === 'gridColumn' && c[0] !== el) c[0].removeAttribute('data-studio-free-pin');
    });
  }
  // A drag that moved the element less than this is a click, not a placement.
  var FREE_MIN = 8;
  function beginDrag(el, x, y) {
    // A picture that fills a frame (a card's picture slot, clipped by it) moves WITH its frame, as it is resized with it: moved alone it
    // would slide out of the clipping frame and vanish, and be placed from the wrong box.
    try { var frameOf = L.imageBlock(el); if (frameOf && frameOf !== el && frameOf.parentElement) el = frameOf; } catch (err) { /* the picture itself moves */ }
    var parent = el.parentElement;
    if (!parent) return;
    var info = L.infoOf(el);
    // With the grid on for placing, a drag takes the element out of the flow (shown by the Flow | Free control) and anchors it to the
    // section's content area, so it can be placed anywhere on the grid. Without it, flow items are reordered as before.
    // It is only shown while dragging: nothing is saved unless the element is really moved (a click with a shaky hand saves nothing).
    var freed = null;
    if (snapCfg.place && info.mode !== 'absolute' && chain(el).length > 1) { freed = freeLive(el); info = L.infoOf(el); }
    var saved = keepInline(el);
    // A drag never changes the parent's layout: flow items are reordered, grid items change cells, free items change left and top.
    var converted = null;
    var m = info.mode === 'flow' ? modeOf(el, parent) : { mode: info.mode, axis: 'y' };
    var sibs = movers(parent);
    drag = { el: el, freed: freed, parent: parent, info: info, converted: converted, mode: m.mode, axis: m.axis, sibs: sibs, from: sibs.indexOf(el), start: el.getBoundingClientRect(), x: x, y: y, box: info.box, saved: saved, drop: null, align: null, abs: null, cell: null, target: null, blocked: false, moved: false };
    drag.live = m.mode === 'absolute' || m.mode === 'grid';
    // Grid: the cells every other item of the grid has now, so a drop moves only the dragged item (see keepGridPlaces).
    if (m.mode === 'grid' && info.grid) drag.gridBefore = sibs.filter(function (k) { return k !== el && !L.isAbsolute(k); }).map(function (k) { return [k, L.placementOf(info.grid, k), k.style.gridColumn || '', k.style.gridRow || '']; });
    if (m.mode !== 'absolute') el.setAttribute('data-studio-dragging', '');
    document.body.setAttribute('data-studio-busy-drag', '');
    try { if (lastPointer !== null) document.documentElement.setPointerCapture(lastPointer); } catch (err) { /* capture is only a help */ }
    hoverBox.style.display = 'none';
    ghost.style.display = m.mode === 'absolute' ? 'none' : 'block';
    window.__studioGridPulse(true);
    var active = document.activeElement; if (active && active !== document.body && active.blur) active.blur();
    try { window.getSelection().removeAllRanges(); } catch (err) { /* nothing selected */ }
  }
  function layoutOf(parent) {
    var pcs = getComputedStyle(parent);
    if (/flex/.test(pcs.display)) return { mode: pcs.flexWrap !== 'nowrap' ? 'wrap' : 'flex', axis: /column/.test(pcs.flexDirection) ? 'y' : 'x' };
    if (/grid/.test(pcs.display)) return { mode: 'grid', axis: 'y' };
    return { mode: 'block', axis: 'y' };
  }
  function anchorAt(px, py) { return anchorIn(drag.parent, px, py, { mode: drag.mode, axis: drag.axis }); }
  // The neighbour a dragged element would be placed next to inside any container, and on which side.
  function anchorIn(container, px, py, lay) {
    var cand = movers(container).filter(function (c) { return c !== drag.el; });
    if (!cand.length) return null;
    var rects = cand.map(function (c) { return c.getBoundingClientRect(); });
    var vertical = lay.mode === 'block' || (lay.mode === 'flex' && lay.axis === 'y');
    var horizontal = lay.mode === 'flex' && lay.axis === 'x';
    var idx = -1; var place = 'before'; var line = 'h';
    if (vertical || horizontal) {
      var p = vertical ? py : px;
      for (var i = 0; i < rects.length; i += 1) { var mid = vertical ? rects[i].top + rects[i].height / 2 : rects[i].left + rects[i].width / 2; if (p < mid) { idx = i; break; } }
      if (idx === -1) { idx = cand.length - 1; place = 'after'; }
      line = vertical ? 'h' : 'v';
    } else {
      var best = 1e9;
      for (var j = 0; j < rects.length; j += 1) { var r = rects[j]; var d = Math.hypot(px - clamp(px, r.left, r.right), py - clamp(py, r.top, r.bottom)); if (d < best) { best = d; idx = j; } }
      var a = rects[idx]; var sameRow = Math.abs(py - (a.top + a.height / 2)) <= a.height / 2 + 1;
      place = sameRow ? (px < a.left + a.width / 2 ? 'before' : 'after') : (py < a.top + a.height / 2 ? 'before' : 'after');
      line = sameRow ? 'v' : 'h';
    }
    return { el: cand[idx], rect: rects[idx], place: place, line: line };
  }
  var VOID_TAGS = /^(IMG|INPUT|BR|HR|VIDEO|SVG|CANVAS|IFRAME|SELECT|TEXTAREA|AUDIO)$/;
  var targetBox = make('studio-vtarget', 'position:absolute;display:none;pointer-events:none;z-index:2147482998;border:2px solid #2F7BFF;background:rgba(47,123,255,.07);box-sizing:border-box;border-radius:3px');
  function showTarget(container) {
    if (!container) { targetBox.style.display = 'none'; return; }
    var r = rectOf(container);
    targetBox.style.display = 'block';
    targetBox.style.left = r.left + 'px'; targetBox.style.top = r.top + 'px'; targetBox.style.width = r.width + 'px'; targetBox.style.height = r.height + 'px';
  }
  // Where the element goes when the pointer is over another container (or the one around its own): the container, and the neighbour in it.
  // The element under the pointer is the container itself unless it holds only text or is a picture; then its parent is.
  function outsideTarget(px, py, alt) {
    var stack = document.elementsFromPoint(px, py);
    var u = null;
    for (var i = 0; i < stack.length && !u; i += 1) {
      var n = stack[i];
      if (n.closest && n.closest('[data-studio-ui]')) continue;
      if (drag.el.contains(n)) continue;
      var c = pick(n);
      if (c && !drag.el.contains(c)) u = c;
    }
    if (!u) return null;
    var kids = movers(u).filter(function (k) { return k !== drag.el; });
    var leaf = VOID_TAGS.test(u.tagName) || (!kids.length && norm(u.textContent) !== '');
    var empty = !kids.length && !leaf;
    // Inside its own parent a drop reorders among the neighbours; going into another container needs the pointer to leave the parent,
    // to be over an empty container, or Alt held down.
    var pr = drag.parent.getBoundingClientRect();
    var within = px >= pr.left && px <= pr.right && py >= pr.top && py <= pr.bottom;
    if (within && !alt && !empty) { if (u !== drag.parent && !leaf) drag.hint = 'Alt: drop inside <' + u.tagName.toLowerCase() + '>'; return null; }
    var container = leaf ? u.parentElement : u;
    if (!container || !srcOf(container) || container === drag.parent || drag.el.contains(container)) return null;
    var hit = anchorIn(container, px, py, layoutOf(container));
    if (!hit) return { container: container, anchor: null, place: 'inside', toIndex: 0, rect: null, line: 'h' };
    var list = movers(container);
    return { container: container, anchor: hit.el, place: hit.place, toIndex: list.indexOf(hit.el) + (hit.place === 'after' ? 1 : 0), rect: hit.rect, line: hit.line };
  }
  // Absolute mode: when snapping is on, the guide's columns, the edges and centres of the parent's content box and of the siblings attract
  // the dragged element (within 6px). With snapping off the element follows the pointer exactly.
  // The cells of the grid the studio shows while dragging, in the frame's viewport coordinates: where each column starts, and the row pitch.
  function gridCells() {
    var square = !!snapCfg.square;
    var b = guideBox();
    var pad = L.paddingBox(L.mainContainer() || root.firstElementChild || root);
    var n = Math.max(1, Math.min(b.right - b.left < 600 ? 8 : 24, snapCfg.cols || 12)); var gut = snapCfg.gutter === undefined ? 20 : snapCfg.gutter;
    var m = snapCfg.margin || 0;
    var inner = (b.right - b.left) - 2 * m; if (inner <= 0) return null;
    var cw = (inner - gut * (n - 1)) / n; var starts = [];
    // One cell column in each side margin (the space between the section's edge and its content), when there is room for it.
    for (var i = 0; i < n; i += 1) starts.push(b.left + m + i * (cw + gut));
    var row = square ? cw : Math.max(8, snapCfg.rowSize || 40); var gap = square ? gut : Math.min(16, Math.max(4, Math.round(gut / 2)));
    return { starts: starts, pitch: row + gap, origin: pad.top };
  }
  function nearest(list, v) { var best = list[0]; for (var i = 1; i < list.length; i += 1) { if (Math.abs(list[i] - v) < Math.abs(best - v)) best = list[i]; } return best; }
  function absoluteSnap(gx, gy, w, h) {
    // "Snap to grid cells" (on by default while elements are placed on the grid): the top-left corner always lands on a cell corner.
    if (snapCfg.place && snapCfg.cell !== false) {
      var cells = gridCells();
      if (cells && cells.starts.length) {
        var cx = nearest(cells.starts, gx); var cy = cells.origin + Math.round((gy - cells.origin) / cells.pitch) * cells.pitch;
        return { x: cx, y: cy, guides: [{ v: true, pos: cx, from: drag.box.top, to: drag.box.bottom, strong: true }, { h: true, v: false, pos: cy, from: drag.box.left, to: drag.box.right, strong: true }] };
      }
    }
    if (!snapCfg.enabled) return { x: gx, y: gy, guides: [] };
    var xs = []; var ys = [];
    if (snapCfg.edges !== false) { xs.push(drag.box.left, drag.box.right); ys.push(drag.box.top, drag.box.bottom); }
    if (snapCfg.center !== false) { xs.push((drag.box.left + drag.box.right) / 2); ys.push((drag.box.top + drag.box.bottom) / 2); }
    if (snapCfg.columns) guideColumns().forEach(function (v) { xs.push(v); });
    if (snapCfg.rows) { var gb = guideBox(); var step = Math.max(8, snapCfg.rowSize || 40); for (var gy0 = gb.top; gy0 <= gb.bottom + step; gy0 += step) ys.push(gy0); }
    if (snapCfg.elements !== false) drag.sibs.forEach(function (c) { if (c === drag.el) return; var r = c.getBoundingClientRect(); xs.push(r.left, r.left + r.width / 2, r.right); ys.push(r.top, r.top + r.height / 2, r.bottom); });
    var best = { x: null, y: null }; var out = [];
    [0, 0.5, 1].forEach(function (f) { var edge = gx + w * f; xs.forEach(function (t) { var dd = t - edge; if (Math.abs(dd) <= (snapCfg.place ? 10 : 6) && (best.x === null || Math.abs(dd) < Math.abs(best.x.d))) best.x = { d: dd, at: t }; }); });
    [0, 0.5, 1].forEach(function (f) { var edge = gy + h * f; ys.forEach(function (t) { var dd = t - edge; if (Math.abs(dd) <= (snapCfg.place ? 10 : 6) && (best.y === null || Math.abs(dd) < Math.abs(best.y.d))) best.y = { d: dd, at: t }; }); });
    if (best.x) { gx += best.x.d; out.push({ v: true, pos: best.x.at, from: drag.box.top, to: drag.box.bottom, strong: true }); }
    if (best.y) { gy += best.y.d; out.push({ h: true, v: false, pos: best.y.at, from: drag.box.left, to: drag.box.right, strong: true }); }
    return { x: gx, y: gy, guides: out };
  }
  // Left and top for an absolute element, written live; right and bottom stop applying, and the size is kept as it was.
  function applyAbsolute(el, plan, start) {
    el.style.left = plan.left; el.style.top = plan.top; el.style.right = 'auto'; el.style.bottom = 'auto';
    var now = el.getBoundingClientRect();
    if (Math.abs(now.width - start.width) > 0.5) {
      // Kept as a share of the box it is placed in (not pixels), so it still fits when the preview gets narrower or wider.
      var host = el.offsetParent; var hw = host && host !== document.body && host !== document.documentElement ? L.paddingBox(host) : null;
      el.style.width = hw && hw.right - hw.left > 20 ? Math.round(start.width / (hw.right - hw.left) * 10000) / 100 + '%' : Math.round(start.width) + 'px';
    }
    if (Math.abs(now.height - start.height) > 0.5) el.style.height = Math.round(start.height) + 'px';
  }
  // The item shown swapped during a grid drag gets back exactly the cells it had (before the drop is written, or when the drag is cancelled).
  function unswapLive(d) {
    d = d || drag;
    if (!d || !d.swapLive) return;
    d.swapLive.el.style.gridColumn = d.swapLive.col; d.swapLive.el.style.gridRow = d.swapLive.row;
    d.swapLive = null;
  }
  function moveGrid(e, gx, gy, s, note) {
    var g = drag.info.grid; var p0 = drag.info.placement;
    var hit = L.cellsOf(g, { left: gx, top: gy, right: gx + s.width, bottom: gy + s.height });
    // Pulled down past the end of the last row (by a quarter of its height, at most 48px), it goes into a new row below: a tall element
    // cannot be dragged with its top edge below the section, which is often the end of what can be seen.
    var lastRow = g.rows[g.rows.length - 1];
    if (lastRow && gy + s.height > lastRow.b + Math.min(48, s.height / 4)) hit.row = g.rows.length + 1;
    var p = L.clampPlacement(g, { col: hit.col, row: hit.row, colSpan: p0.colSpan, rowSpan: p0.rowSpan });
    var clash = L.conflicts(g, drag.el, p);
    // Dropped exactly on ONE item of the same size that has its own cells: the two swap (shown live: that item takes the cells the dragged
    // one left). Anything else that is in the way still blocks the drop.
    var swap = clash.length === 1 && samePlacement(L.placementOf(g, clash[0]), p) && p.colSpan === p0.colSpan && p.rowSpan === p0.rowSpan ? clash[0] : null;
    if (drag.swapLive && drag.swapLive.el !== swap) unswapLive();
    if (swap && !drag.swapLive) {
      drag.swapLive = { el: swap, col: swap.style.gridColumn || '', row: swap.style.gridRow || '' };
      var back = L.placementCss(p0); swap.style.gridColumn = back.gridColumn; swap.style.gridRow = back.gridRow;
    }
    if (swap) clash = [];
    drag.blocked = clash.length > 0;
    drag.target = L.cellRect(g, p);
    if (!drag.blocked) {
      drag.cell = p;
      var css = L.placementCss(p);
      drag.el.style.gridColumn = css.gridColumn; drag.el.style.gridRow = css.gridRow;
    }
    note.push(drag.blocked ? 'cell taken' : 'column ' + p.col + (p.colSpan > 1 ? '\u2013' + (p.col + p.colSpan - 1) : '') + ', row ' + p.row);
  }
  function moveFlow(e, dx, dy, s, guides, note, pos) {
    drag.hint = '';
    var out = outsideTarget(e.clientX, e.clientY, e.altKey);
    if (drag.hint && !out) note.push(drag.hint);
    showTarget(out ? out.container : null);
    if (out) {
      drag.drop = { cross: true, container: out.container, anchor: out.anchor, place: out.place, toIndex: out.toIndex };
      if (out.rect) {
        var q = out.rect; var firstSide = out.place === 'before';
        dropLine.style.display = 'block';
        if (out.line === 'h') { dropLine.style.left = q.left + window.scrollX + 'px'; dropLine.style.width = q.width + 'px'; dropLine.style.height = '3px'; dropLine.style.top = (firstSide ? q.top - 2 : q.bottom - 1) + window.scrollY + 'px'; }
        else { dropLine.style.top = q.top + window.scrollY + 'px'; dropLine.style.height = q.height + 'px'; dropLine.style.width = '3px'; dropLine.style.left = (firstSide ? q.left - 2 : q.right - 1) + window.scrollX + 'px'; }
      }
      note.push('into <' + out.container.tagName.toLowerCase() + '>' + (out.anchor ? (out.place === 'before' ? ' before <' : ' after <') + out.anchor.tagName.toLowerCase() + '>' : ''));
    }
    var a = out ? null : (drag.sibs.length > 1 ? anchorAt(e.clientX, e.clientY) : null);
    if (a) {
      var ai = drag.sibs.indexOf(a.el); var target = ai + (a.place === 'after' ? 1 : 0); var to = drag.from < target ? target - 1 : target;
      if (to !== drag.from) {
        drag.drop = { anchor: a.el, place: a.place, to: to };
        dropLine.style.display = 'block';
        var r = a.rect; var before = a.place === 'before';
        if (a.line === 'h') { dropLine.style.left = r.left + window.scrollX + 'px'; dropLine.style.width = r.width + 'px'; dropLine.style.height = '3px'; dropLine.style.top = (before ? r.top - 2 : r.bottom - 1) + window.scrollY + 'px'; }
        else { dropLine.style.top = r.top + window.scrollY + 'px'; dropLine.style.height = r.height + 'px'; dropLine.style.width = '3px'; dropLine.style.left = (before ? r.left - 2 : r.right - 1) + window.scrollX + 'px'; }
        note.push((before ? 'before <' : 'after <') + a.el.tagName.toLowerCase() + '>');
      }
    }
    // Across the flow, the element can be aligned to the start, centre or end of its parent (auto margins or align-self).
    var cross = out ? null : ((drag.mode === 'block' || drag.mode === 'flex') ? (drag.axis === 'y' ? 'x' : 'y') : null);
    if (!cross) return;
    var size = cross === 'x' ? s.width : s.height;
    var span = cross === 'x' ? drag.box.right - drag.box.left : drag.box.bottom - drag.box.top;
    var room = span - size;
    var delta = cross === 'x' ? dx : dy;
    if (room <= 6) return;
    var base = cross === 'x' ? s.left - drag.box.left : s.top - drag.box.top;
    var stops = [0, room / 2, room];
    var nearest = function (v) { var k = 0; for (var q2 = 1; q2 < 3; q2 += 1) { if (Math.abs(v - stops[q2]) < Math.abs(v - stops[k])) k = q2; } return k; };
    var now = nearest(base); var want = nearest(base + delta);
    var edge0 = cross === 'x' ? drag.box.left : drag.box.top; var edge1 = cross === 'x' ? drag.box.right : drag.box.bottom;
    var cuts = [edge0, (edge0 + edge1) / 2, edge1];
    if (Math.abs(delta) >= 12 && want !== now) {
      drag.align = { cross: cross, k: want };
      if (cross === 'x') pos.x = drag.box.left + stops[want]; else pos.y = drag.box.top + stops[want];
      note.push('align ' + ['start', 'center', 'end'][want]);
    }
    if (Math.abs(delta) >= 12) {
      [0, 1, 2].forEach(function (k) {
        guides.push(cross === 'x' ? { v: true, pos: cuts[k], from: drag.box.top, to: drag.box.bottom, strong: drag.align && drag.align.k === k } : { v: false, pos: cuts[k], from: drag.box.left, to: drag.box.right, strong: drag.align && drag.align.k === k });
      });
    }
  }
  function moveDrag(e) {
    var s = drag.start; var dx = e.clientX - drag.x; var dy = e.clientY - drag.y;
    drag.travel = Math.abs(dx) + Math.abs(dy);   // how far the pointer is from where it was pressed (not how far snapping moved the element)
    var pos = { x: s.left + dx, y: s.top + dy }; var guides = []; var note = [];
    drag.drop = null; drag.align = null; drag.abs = null; drag.target = null; drag.blocked = false; dropLine.style.display = 'none';
    if (drag.mode === 'grid') moveGrid(e, pos.x, pos.y, s, note);
    else if (drag.mode === 'absolute') {
      var snap = absoluteSnap(pos.x, pos.y, s.width, s.height);
      guides = snap.guides;
      var plan = L.planAbsolute(drag.el, s, snap.x - s.left, snap.y - s.top);
      applyAbsolute(drag.el, plan, s);
      drag.abs = plan; pos.x = plan.x; pos.y = plan.y;
    } else moveFlow(e, dx, dy, s, guides, note, pos);
    drag.moved = true;
    place();
    ghost.style.left = pos.x + window.scrollX + 'px'; ghost.style.top = pos.y + window.scrollY + 'px'; ghost.style.width = s.width + 'px'; ghost.style.height = s.height + 'px';
    showGuides(guides);
    paintGrid();
    tip.style.display = 'block';
    tip.style.left = pos.x + window.scrollX + 'px';
    tip.style.top = Math.max(0, pos.y + window.scrollY - 24) + 'px';
    var label = drag.mode === 'grid' ? 'grid' : drag.mode === 'absolute' ? 'x ' + Math.round(pos.x - drag.box.left) + '  y ' + Math.round(pos.y - drag.box.top) : 'reorder';
    tip.textContent = label + (note.length ? '  \u00B7 ' + note.join(', ') : '');
  }
  function clearDrag() {
    ghost.style.display = 'none'; dropLine.style.display = 'none'; tip.style.display = 'none'; showGuides([]); showTarget(null);
    if (drag) { drag.el.removeAttribute('data-studio-dragging'); drag.target = null; }
    document.body.removeAttribute('data-studio-busy-drag');
    try { if (lastPointer !== null) document.documentElement.releasePointerCapture(lastPointer); } catch (err) { /* nothing captured */ }
  }
  // Takes back a grid conversion that was only shown. The marks of what the children had before stay when the conversion is about to be
  // written (Back to flow needs them).
  function undoConversion(d, keepMarks) {
    if (!d || !d.converted) return;
    d.converted.before.slice().reverse().forEach(function (c) { c[0].style[c[1]] = c[2]; });
    if (!keepMarks) Array.prototype.forEach.call(d.info.parent.querySelectorAll('[data-studio-grid-was]'), function (n) { n.removeAttribute('data-studio-grid-was'); });
  }
  function cancelDrag() {
    if (!drag) return;
    unswapLive();
    if (drag.live) putInline(drag.el, drag.saved);
    if (drag.freed) unfreeLive(drag.freed, drag.el);
    undoConversion(drag);
    clearDrag(); drag = null; armed = null; window.__studioGridPulse(false); refresh();
  }
  function samePlacement(a, b) { return a && b && a.col === b.col && a.row === b.row && a.colSpan === b.colSpan && a.rowSpan === b.rowSpan; }
  // Writes a list of planned changes ([element, property, value]) as real, reported style changes of one history step.
  function writePlan(changes) {
    committing = ++commitSeq;
    changes.forEach(function (c) { setStyle(c[0], c[1], c[2], false, c[3]); });
    committing = false;
  }
  // The changes that pin `el`, placed at `rect` (viewport coordinates), to the frame of the picture lying under it; null when it is not
  // over a picture whose frame is a box that holds both (the frame is then not something the element can be pinned to).
  function pinToPicture(el, rect) {
    var cx = rect.left + rect.width / 2; var cy = rect.top + rect.height / 2;
    var pic = null; var best = Infinity;
    Array.prototype.forEach.call(root.querySelectorAll('img,picture,video'), function (p) {
      if (p === el || el.contains(p) || p.contains(el) || (p.closest && p.closest('[data-studio-ui]'))) return;
      var r = p.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return;
      if (r.width * r.height < best) { best = r.width * r.height; pic = p; }
    });
    if (!pic) return null;
    var host = el.parentElement;
    while (host && host !== root && !host.contains(pic)) host = host.parentElement;
    if (!host || host === root || host === document.body) return null;
    var pr = pic.getBoundingClientRect(); var hb = L.paddingBox(host);
    if (Math.abs(hb.left - pr.left) > 6 || Math.abs(hb.right - pr.right) > 6 || Math.abs(hb.top - pr.top) > 6 || Math.abs(hb.bottom - pr.bottom) > 6) return null;
    var gapL = rect.left - hb.left; var gapR = hb.right - (rect.left + rect.width);
    var gapT = rect.top - hb.top; var gapB = hb.bottom - (rect.top + rect.height);
    var out = [];
    if (window.getComputedStyle(host).position === 'static') out.push([host, 'position', 'relative']);
    // The gaps are shares of the picture's width and height (not pixels), so the text keeps its place on the picture when the preview
    // gets narrower or wider, and its width is limited to what is left of the picture on that side, so it wraps instead of leaving it.
    var hw = Math.max(1, hb.right - hb.left); var hh = Math.max(1, hb.bottom - hb.top);
    var share = function (v, whole) { return Math.round(Math.max(0, v) / whole * 10000) / 100; };
    var sideX = share(gapL <= gapR ? gapL : gapR, hw);
    out.push([el, 'position', 'absolute'], [el, 'margin', '0px'], [el, 'width', 'max-content'], [el, 'maxWidth', 'calc(100% - ' + sideX + '%)']);
    if (gapL <= gapR) out.push([el, 'left', sideX + '%'], [el, 'right', 'auto']); else out.push([el, 'right', sideX + '%'], [el, 'left', 'auto']);
    if (gapT <= gapB) out.push([el, 'top', share(gapT, hh) + '%'], [el, 'bottom', 'auto']); else out.push([el, 'bottom', share(gapB, hh) + '%'], [el, 'top', 'auto']);
    return out;
  }
  function endDrag() {
    var d = drag; clearDrag(); drag = null; armed = null;
    unswapLive(d);
    window.__studioGridPulse(false);
    if (d && d.freed && !(d.moved && d.abs && (d.travel || 0) >= FREE_MIN)) {
      // Not really moved: the element goes back to exactly where it was and nothing is saved.
      if (d.live) putInline(d.el, d.saved);
      unfreeLive(d.freed, d.el); undoConversion(d); refresh(); return;
    }
    if (!d || !d.moved) { if (d && d.live) putInline(d.el, d.saved); undoConversion(d); refresh(); return; }
    var el = d.el; var changed = false;
    // The live preview is taken back first, so each change is reported from the value the element really had.
    var shown = {}; LIVE_PROPS.forEach(function (p) { shown[p] = el.style[p] || ''; });
    if (d.live) putInline(el, d.saved);
    var plan = [];
    // The element was freed for this drag: that and its final place are written together, as one step.
    if (d.freed) { unfreeLive(d.freed, el, true); plan = d.freed.plan.filter(function (c) { return !(c[0] === el && (c[1] === 'left' || c[1] === 'top')); }); }
    // Grid: the element is placed when it lands in other cells. A box turned into a grid for this drag is written together with that
    // placement, as one step; let go in the cells it already had, the box is put back exactly as it was.
    var gridMoved = d.mode === 'grid' && !!d.cell && !samePlacement(d.cell, d.info.placement);
    var placeIt = d.mode === 'grid' && !!d.cell && (d.converted ? gridMoved : (gridMoved || !d.info.explicit));
    if (d.converted) {
      undoConversion(d, gridMoved);
      if (gridMoved) plan = d.converted.plan.filter(function (c) { return !(c[0] === el && /^grid(Column|Row)$/.test(c[1])); });
    }
    if (d.mode === 'absolute' && d.abs && (Math.abs(d.abs.x - d.start.left) >= 1 || Math.abs(d.abs.y - d.start.top) >= 1)) {
      ['left', 'top', 'right', 'bottom', 'width', 'height'].forEach(function (p) { if (shown[p] !== d.saved[p]) plan.push([el, p, shown[p]]); });
    }
    // Dropped on top of a picture: it is pinned to the nearest edges of that picture's frame instead of a fixed offset, so it stays on the
    // picture at every screen size (offsets from the flow position drift when the layout reflows).
    if (d.mode === 'absolute' && d.abs && (Math.abs(d.abs.x - d.start.left) >= 1 || Math.abs(d.abs.y - d.start.top) >= 1)) {
      var pinned = pinToPicture(el, { left: d.abs.x, top: d.abs.y, width: d.start.width, height: d.start.height });
      if (pinned) {
        var own = /^(position|left|top|right|bottom|width|height|margin|maxWidth)$/;
        plan = plan.filter(function (c) { return !(c[0] === el && own.test(c[1])); });
        pinned.forEach(function (c) { plan.push(c); });
      }
    }
    if (placeIt) {
      var css = L.placementCss(d.cell);
      plan.push([el, 'gridColumn', css.gridColumn], [el, 'gridRow', css.gridRow]);
      if (gridMoved) keepGridPlaces(d, css).forEach(function (c) { plan.push(c); });
    }
    if (d.align) {
      var k = d.align.k;
      if (d.mode === 'block') plan.push([el, 'marginLeft', k === 0 ? '0px' : 'auto'], [el, 'marginRight', k === 2 ? '0px' : 'auto']);
      else plan.push([el, 'alignSelf', ['flex-start', 'center', 'flex-end'][k]]);
    }
    if (plan.length) { writePlan(plan); changed = true; }
    var reorder = null;
    if (d.mode !== 'grid' && d.mode !== 'absolute') {
      if (d.drop && d.drop.cross) {
        reorder = { kind: 'moveTo', ref: refOf(el), anchor: d.drop.anchor ? refOf(d.drop.anchor) : null, container: refOf(d.drop.container), placement: d.drop.place,
          entry: { fromSig: parentSig(d.parent), fromIndex: d.from, toSig: parentSig(d.drop.container), toIndex: d.drop.toIndex } };
        changed = true;
      } else if (d.drop) {
        var sig = parentSig(d.parent);
        reorder = { kind: 'reorder', ref: refOf(el), anchor: refOf(d.drop.anchor), placement: d.drop.place, entry: { fromSig: sig, fromIndex: d.from, toSig: sig, toIndex: d.drop.to } };
        changed = true;
      }
    }
    refresh();
    window.parent.postMessage({ type: 'visual-element-selected', element: describe(el) }, '*');
    if (changed) window.parent.postMessage({ type: 'sec-drag-end', reorder: reorder }, '*');
  }
  // A grid item placed in other cells moves alone. The items the grid places by itself (no cells of their own) would otherwise all be laid
  // out again around it and shift: each item whose cells the move would change is pinned to the cells it had. The item that was in the
  // cells the dragged one now takes goes to the cells the dragged one left (they swap), when it is the same size; otherwise it is left to
  // the grid, so no two items are ever placed on the same cells.
  function keepGridPlaces(d, css) {
    if (!d.gridBefore || !d.gridBefore.length) return [];
    var el = d.el; var held = { col: el.style.gridColumn, row: el.style.gridRow };
    el.style.gridColumn = css.gridColumn; el.style.gridRow = css.gridRow;
    var grid = L.gridOf(d.parent);
    var out = [];
    var cover = function (a, b) { return a.col < b.col + b.colSpan && b.col < a.col + a.colSpan && a.row < b.row + b.rowSpan && b.row < a.row + a.rowSpan; };
    var same = function (a, b) { return a.col === b.col && a.row === b.row && a.colSpan === b.colSpan && a.rowSpan === b.rowSpan; };
    if (grid) d.gridBefore.forEach(function (entry) {
      var k = entry[0]; var was = entry[1];
      if (!k.isConnected) return;
      var to = was;
      if (cover(was, d.cell)) {
        var from = d.info.placement;
        if (!from || was.colSpan !== from.colSpan || was.rowSpan !== from.rowSpan) return;
        to = from;
      } else if (same(L.placementOf(grid, k), was)) return;
      var place = L.placementCss(to);
      out.push([k, 'gridColumn', place.gridColumn], [k, 'gridRow', place.gridRow]);
    });
    el.style.gridColumn = held.col; el.style.gridRow = held.row;
    return out;
  }
  // The layout actions of the panel and the keyboard, in the element's own mode.
  function layoutAction(el, d) {
    var info = L.infoOf(el);
    var plan = []; var problem = '';
    var gridBox = L.gridOf(el) ? el : (info.mode === 'grid' ? info.parent : null);
    if (d.action === 'free-on' && info.mode !== 'absolute') plan = L.planFree(el, snapCfg.place ? L.mainContainer() : null);
    else if (d.action === 'free-off' && info.mode === 'absolute') plan = L.planUnfree(el);
    else if ((d.action === 'xy' || d.action === 'nudge' || d.action === 'align') && info.mode === 'absolute') {
      var r = el.getBoundingClientRect(); var box = info.box; var tx = 0; var ty = 0;
      if (d.action === 'xy') { tx = d.x === undefined || d.x === null ? 0 : d.x - info.local.x; ty = d.y === undefined || d.y === null ? 0 : d.y - info.local.y; }
      else if (d.action === 'nudge') { tx = d.dx || 0; ty = d.dy || 0; }
      else if (d.edge === 'left') tx = box.left - r.left; else if (d.edge === 'center') tx = (box.left + box.right) / 2 - (r.left + r.right) / 2; else if (d.edge === 'right') tx = box.right - r.right;
      else if (d.edge === 'top') ty = box.top - r.top; else if (d.edge === 'middle') ty = (box.top + box.bottom) / 2 - (r.top + r.bottom) / 2; else if (d.edge === 'bottom') ty = box.bottom - r.bottom;
      var p = L.planAbsolute(el, r, tx, ty);
      plan = [[el, 'left', p.left], [el, 'top', p.top]];
      if (el.style.right && el.style.right !== 'auto') plan.push([el, 'right', 'auto']);
      if (el.style.bottom && el.style.bottom !== 'auto') plan.push([el, 'bottom', 'auto']);
    } else if (d.action === 'align' && info.mode === 'grid') {
      var map = { left: ['justifySelf', 'start'], center: ['justifySelf', 'center'], right: ['justifySelf', 'end'], top: ['alignSelf', 'start'], middle: ['alignSelf', 'center'], bottom: ['alignSelf', 'end'] };
      if (map[d.edge]) plan = [[el, map[d.edge][0], map[d.edge][1]]];
    } else if ((d.action === 'place' || d.action === 'nudge') && info.mode === 'grid') {
      var now = info.placement;
      var want = d.action === 'nudge' ? { col: now.col + Math.sign(d.dx || 0), row: now.row + Math.sign(d.dy || 0), colSpan: now.colSpan, rowSpan: now.rowSpan }
        : { col: d.col || now.col, row: d.row || now.row, colSpan: d.colSpan || now.colSpan, rowSpan: d.rowSpan || now.rowSpan };
      var fit = L.clampPlacement(info.grid, want);
      if (L.conflicts(info.grid, el, fit).length) problem = 'Those cells already hold another element.';
      else if (!info.explicit || !samePlacement(fit, now)) { var css = L.placementCss(fit); plan = [[el, 'gridColumn', css.gridColumn], [el, 'gridRow', css.gridRow]]; }
    } else if (d.action === 'unplace' && info.mode === 'grid') plan = [[el, 'gridColumn', ''], [el, 'gridRow', ''], [el, 'justifySelf', ''], [el, 'alignSelf', '']];
    else if (d.action === 'make-grid') {
      var target = info.ownGrid || el.children.length > 1 ? el : info.parent;
      if (!L.gridOf(target)) plan = L.planGrid(target, d.columns || 12, d.gap === undefined ? 20 : d.gap);
      else problem = 'This container is already a grid.';
    } else if (d.action === 'grid-columns' && gridBox) plan = L.planColumns(gridBox, d.columns);
    else if (d.action === 'grid-gap' && gridBox) plan = [[gridBox, 'columnGap', Math.max(0, d.gap) + 'px'], [gridBox, 'rowGap', Math.max(0, d.gap) + 'px']];
    else if (d.action === 'to-flow' && gridBox && gridBox.style.display === 'grid') {
      plan = [[gridBox, 'display', ''], [gridBox, 'gridTemplateColumns', ''], [gridBox, 'gridTemplateRows', ''], [gridBox, 'columnGap', ''], [gridBox, 'rowGap', ''], [gridBox, 'alignItems', '']];
      Array.prototype.forEach.call(gridBox.children, function (k) {
        if (k.style.gridColumn || k.style.gridRow) plan.push([k, 'gridColumn', ''], [k, 'gridRow', ''], [k, 'justifySelf', ''], [k, 'alignSelf', '']);
        var was = null; try { was = JSON.parse(k.getAttribute('data-studio-grid-was') || 'null'); } catch (err) { was = null; }
        if (was) { Object.keys(was).forEach(function (prop) { plan.push([k, prop, was[prop]]); }); k.removeAttribute('data-studio-grid-was'); }
      });
    } else if (d.action === 'reset-offset' && info.legacyOffset) plan = [[el, 'translate', '']];
    if (plan.length) writePlan(plan);
    refresh();
    window.parent.postMessage({ type: 'visual-element-selected', element: describe(el) }, '*');
    if (plan.length) window.parent.postMessage({ type: 'sec-drag-end', reorder: null }, '*');
    if (problem) window.parent.postMessage({ type: 'sec-layout-problem', text: problem }, '*');
    return plan.length > 0;
  }
  // Double-click starts typing AND selects the word under the pointer; a third click selects the whole text of the element
  // (the browser's own triple-click only selects one line or paragraph, which stops at a line break such as "learn,<br>live").
  function startTyping(t, x, y) {
    // The text as it was when this typing started: when the typing ends with another text, that is one step of the window's undo list.
    if (!t.hasAttribute('data-studio-typing')) t.__studioBefore = t.innerHTML;
    t.setAttribute('contenteditable', 'true'); t.setAttribute('data-studio-typing', ''); t.focus();
    try {
      var sl = window.getSelection();
      var r = document.caretRangeFromPoint(x, y);
      if (r && t.contains(r.startContainer)) {
        sl.removeAllRanges(); sl.addRange(r);
        if (sl.modify) { sl.modify('move', 'backward', 'word'); sl.modify('extend', 'forward', 'word'); }
      }
    } catch (err) { /* caret stays where focus put it */ }
  }
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || e.detail < 3 || !e.target || !e.target.closest) return;
    var t = e.target.closest('[data-studio-typing]');
    if (!t) return;
    e.preventDefault();
    var range = document.createRange(); range.selectNodeContents(t);
    var sl = window.getSelection(); sl.removeAllRanges(); sl.addRange(range);
  }, true);
  function finishTyping(t) { t.setAttribute('contenteditable', 'false'); t.removeAttribute('data-studio-typing'); endTypingStep(t); }
  document.addEventListener('focusout', function (e) { var t = e.target; if (window.__studioLinkHold) return; if (t && t.hasAttribute && t.hasAttribute('data-studio-typing')) finishTyping(t); }, true);
  // A press anywhere outside the text being typed ends the typing, even where that press keeps the focus (selecting another element):
  // otherwise the text stays in typing and Ctrl+Z keeps going to the browser's undo of that text, not to the window's list.
  // On the window and in the capture phase: the resize script owns presses on the background (selection rectangle) and stops them.
  window.addEventListener('mousedown', function (e) {
    if (window.__studioLinkHold) return;
    var t = document.querySelector('[data-studio-typing]');
    if (!t || (e.target && t.contains(e.target))) return;
    t.blur();
    if (t.hasAttribute('data-studio-typing')) finishTyping(t);
  }, true);
  // A typing that changed the text is one undo step (Ctrl+Z after the typing puts the whole text back as it was, Ctrl+Shift+Z / Ctrl+Y
  // redoes it). Only texts of the section's own list (data-studio-edit) are steps; a text added in this window has its own handling.
  function endTypingStep(t) {
    var before = t.__studioBefore;
    t.__studioBefore = undefined;
    var raw = t.getAttribute('data-studio-edit');
    var id = raw === null || raw === '' ? NaN : Number(raw);
    if (before === undefined || !Number.isInteger(id) || before === t.innerHTML) return;
    window.parent.postMessage({ type: 'sec-text-op', id: id, prev: before, next: t.innerHTML }, '*');
  }
  document.addEventListener('dblclick', function (e) {
    clearTimeout(window.__studioPressTimer);
    var t = e.target && e.target.closest ? e.target.closest('[data-studio-edit]') : null;
    if (!t) { var host = pick(e.target); var inner = host ? host.querySelectorAll(':scope > [data-studio-edit]') : []; if (inner.length === 1) t = inner[0]; }
    if (!t) { var fresh = e.target && e.target.closest ? e.target.closest('[data-studio-pending-new]') : null; if (fresh && fresh.tagName === 'P') t = fresh; } // a text added in this window
    if (!t) return;
    var owner = pick(t); if (owner && owner !== sel) select(owner);
    startTyping(t, e.clientX, e.clientY);
  }, true);

  // ---- A text or picture added in this window (not in the page's code yet) is moved by dragging it ----------------------------------
  // It has no place in the code to be found by, so it is moved to a spot next to (before or after) or inside an element that has one, and
  // the studio is told that spot: Save then writes it there.
  var PENDING_BOXES = /^(DIV|SECTION|MAIN|ARTICLE|ASIDE|HEADER|FOOTER|NAV|UL|OL|FORM|FIGURE|LI)$/;
  var pendDrag = null;
  function pendingSpot(x, y, made) {
    var stack = document.elementsFromPoint(x, y);
    var t = null;
    for (var i = 0; i < stack.length && !t; i += 1) { if (stack[i] === made || made.contains(stack[i]) || stack[i].closest('[data-studio-ui]')) continue; t = pick(stack[i]); }
    if (!t || t === made || made.contains(t)) return null;
    var r = t.getBoundingClientRect();
    var rel = r.height > 0 ? (y - r.top) / r.height : 0.5;
    if (PENDING_BOXES.test(t.tagName) && rel > 0.25 && rel < 0.75) return { el: t, place: 'inside', rect: r };
    return { el: t, place: rel < 0.5 ? 'before' : 'after', rect: r };
  }
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !e.target || !e.target.closest) return;
    var made = e.target.closest('[data-studio-pending-new]');
    if (!made) return;
    if (made.hasAttribute('data-studio-typing')) return; // typing in a new text: the click places the caret
    // Free placement and the resize boxes work on it as on any element; only in the flow is it moved to another place among the others.
    if (snapCfg.place || getComputedStyle(made).position === 'absolute') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (sel !== made) select(made); else refresh();
    pendDrag = { el: made, x: e.clientX, y: e.clientY, moved: false, spot: null };
    try { window.focus(); } catch (err) { /* keys go to the frame once it has focus */ }
  }, true);
  document.addEventListener('mousemove', function (e) {
    if (!pendDrag) return;
    if (!(e.buttons & 1)) { pendDrag = null; dropLine.style.display = 'none'; showTarget(null); return; }
    if (!pendDrag.moved && Math.abs(e.clientX - pendDrag.x) + Math.abs(e.clientY - pendDrag.y) < 6) return;
    pendDrag.moved = true; e.preventDefault();
    document.body.setAttribute('data-studio-busy-drag', '');
    var spot = pendingSpot(e.clientX, e.clientY, pendDrag.el);
    pendDrag.spot = spot;
    if (!spot) { dropLine.style.display = 'none'; showTarget(null); return; }
    if (spot.place === 'inside') { dropLine.style.display = 'none'; showTarget(spot.el); return; }
    showTarget(null);
    var q = spot.rect;
    dropLine.style.display = 'block'; dropLine.style.left = q.left + window.scrollX + 'px'; dropLine.style.width = q.width + 'px'; dropLine.style.height = '3px';
    dropLine.style.top = (spot.place === 'before' ? q.top - 2 : q.bottom - 1) + window.scrollY + 'px';
  }, true);
  document.addEventListener('mouseup', function () {
    if (!pendDrag) return;
    var d = pendDrag; pendDrag = null;
    dropLine.style.display = 'none'; showTarget(null); document.body.removeAttribute('data-studio-busy-drag');
    if (!d.moved || !d.spot) return;
    var t = d.spot.el;
    if (d.spot.place === 'inside') t.appendChild(d.el);
    else if (d.spot.place === 'before') t.parentNode.insertBefore(d.el, t);
    else t.parentNode.insertBefore(d.el, t.nextSibling);
    window.parent.postMessage({ type: 'studio-insert-moved', pendId: d.el.getAttribute('data-studio-pending-id') || '', ref: refOf(t), elementId: vid(t), placement: d.spot.place }, '*');
    window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*');
    refresh();
  }, true);
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    var t = e.target;
    window.__studioAdd = e.shiftKey || e.metaKey || e.ctrlKey;
    if (t && t.closest && t.closest('#studio-img-btn')) return;
    if (t && t.closest && t.closest('[data-studio-typing]')) return;
    var typing = document.querySelector('[data-studio-typing]');
    if (typing) typing.blur();
    var grip = t && t.closest ? t.closest('#studio-vsel') : null;
    var hit = pick(t);
    if (hit && !grip && isOverlay(hit)) { var beneath = pictureBeneath(e.clientX, e.clientY); if (beneath) hit = beneath; }
    var el = grip && sel ? sel : hit;
    if (el && e.altKey && !grip) { var up = chain(el); if (up.length > 1) el = up[up.length - 2]; }
    // What is pressed is what moves: a text or picture inside a box moves on its own. The box itself is moved by its own empty area or
    // by the name chip above its selection outline (which belongs to the selection, so it grabs the selected box).
    var again = !!el && el === sel && !grip;
    if (el !== sel) select(el); else refresh();
    if (el) { armed = { el: el, again: again, x: e.clientX, y: e.clientY }; e.preventDefault(); try { window.focus(); } catch (err) { /* keys go to the frame once it has focus */ } }
  }, true);
  document.addEventListener('mousemove', function (e) {
    if (armed && !drag && (e.buttons & 1) && Math.abs(e.clientX - armed.x) + Math.abs(e.clientY - armed.y) > 5) beginDrag(armed.el, armed.x, armed.y);
    if (drag) { if (!(e.buttons & 1)) { endDrag(); return; } moveDrag(e); return; }
    var el = pick(e.target);
    if (!el || el === sel) { hoverBox.style.display = 'none'; return; }
    var r = rectOf(el);
    hoverBox.style.display = 'block';
    hoverBox.style.left = r.left + 'px'; hoverBox.style.top = r.top + 'px'; hoverBox.style.width = r.width + 'px'; hoverBox.style.height = r.height + 'px';
  }, true);
  document.addEventListener('mouseleave', function () { hoverBox.style.display = 'none'; });
  // Clicking again on the selected element (without dragging) selects what is under it at that point: a picture covered by a heading's
  // box, a card under a link. Its parents are not in that cycle (Escape goes up to them).
  function underneath(x, y, current) {
    var seen = [];
    document.elementsFromPoint(x, y).forEach(function (n) {
      if (n.closest && n.closest('[data-studio-ui]')) return;
      var c = pick(n);
      if (c && seen.indexOf(c) < 0) seen.push(c);
    });
    var others = seen.filter(function (c) { return c === current || !c.contains(current); });
    if (others.length < 2) return null;
    var i = others.indexOf(current);
    return others[(i + 1) % others.length];
  }
  document.addEventListener('mouseup', function (e) {
    var clicked = armed && !drag ? armed : null;
    armed = null;
    if (drag) endDrag();
    else if (clicked && clicked.again) { var next = underneath(e.clientX, e.clientY, clicked.el); if (next && next !== clicked.el) select(next); }
  }, true);

  window.studioSelect = select;
  window.addEventListener('message', function (e) {
    var d = e.data || {};
    var el = d.elementId ? byVid(d.elementId) : sel;
    if (d.type === 'studio-hide-element' && el) {
      // A delete shows at once; it is written into the website's code when Save is pressed.
      if (el === sel) select(null);
      hoverBox.style.display = 'none';
      el.remove();
      window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*');
    }
    else if (d.type === 'studio-insert-element' && el) {
      // A new text or picture shows at once; it is written into the website's code when Save is pressed.
      var made;
      if (d.kind === 'image') { made = document.createElement('img'); made.src = String(d.src || ''); made.alt = String(d.alt || ''); // The same size the code gets on Save.
        if (d.compact) { made.style.height = '40px'; made.style.width = 'auto'; made.style.maxWidth = '160px'; made.style.objectFit = 'contain'; } else { made.style.width = '100%'; made.style.maxWidth = '480px'; made.style.height = 'auto'; } }
      else { made = document.createElement('p'); made.textContent = String(d.text || 'New text'); }
      made.setAttribute('data-studio-pending-new', ''); made.setAttribute('data-studio-pending-id', String(d.pendId || ''));
      // A new element has no place in the code yet: it is given a stand-in one, so it is selected, resized and moved like any other element
      // (its changes are kept with the new element by the studio and written with it on Save).
      made.setAttribute('data-veave-src', '__pending__:' + (String(d.pendId || '').replace(/\D/g, '') || '1') + ':1');
      made.style.outline = '1px dashed #5E7B5F'; made.style.outlineOffset = '2px';
      if (d.placement === 'inside') el.appendChild(made); else el.parentNode.insertBefore(made, el.nextSibling);
      // A new picture is sized to the room there is, in its own shape: never wider than its container, never taller than the section can
      // hold (a tall picture would otherwise push a large empty area into the page). The size is reported, so Save writes it too.
      if (d.kind === 'image' && !d.compact) {
        var fit = function () {
          var nw = made.naturalWidth; var nh = made.naturalHeight; if (!nw || !nh || !made.parentNode) return;
          // The room is the container's CONTENT width: clientWidth includes its padding, and a picture as wide as that sticks out of the
          // container (on a phone a section's 32px padding made the picture overflow the window and its handles go off-screen).
          var host = made.parentNode;
          var hcs = window.getComputedStyle(host);
          var hw = (host.clientWidth || root.clientWidth) - (parseFloat(hcs.paddingLeft) || 0) - (parseFloat(hcs.paddingRight) || 0);
          var room = Math.max(160, Math.min(320, Math.round(root.getBoundingClientRect().height - (made.getBoundingClientRect().height || 0)) || 320));
          var w = Math.min(480, nw, hw || 480); var h = w * nh / nw;
          if (h > room) { w = Math.round(room * nw / nh); }
          if (w < 1) return;
          setStyle(made, 'width', Math.round(w) + 'px');
          window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*');
        };
        if (made.complete && made.naturalWidth) fit(); else made.addEventListener('load', fit, { once: true });
      }
      if (d.kind !== 'image') {
        // A double click types in the new text; what is typed is kept with it for Save.
        made.setAttribute('contenteditable', 'false'); made.setAttribute('spellcheck', 'true');
        made.addEventListener('input', function () { window.parent.postMessage({ type: 'studio-pending-text', pendId: String(d.pendId || ''), text: String(made.textContent || '').slice(0, 5000) }, '*'); window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*'); });
        setTimeout(function () {
          // Selected and set free where it was added: it can be dragged anywhere in the section at once (Flow in the toolbar puts it back
          // in the page's flow); a double click types in it.
          try { select(made); layoutAction(made, { action: 'free-on' }); } catch (err) { /* it can still be clicked and dragged in the flow */ }
        }, 30);
      }
      try { made.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
      window.parent.postMessage({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) }, '*');
    }
    else if (d.type === 'apply-visual-style' && el) {
      // Sent behind: the parent becomes its own stacking layer, so the picture goes behind its siblings but not behind the parent's own background.
      if (d.property === 'zIndex' && Number(d.value) < 0 && el.parentElement && el.parentElement !== root && srcOf(el.parentElement) && window.getComputedStyle(el.parentElement).isolation !== 'isolate') setStyle(el.parentElement, 'isolation', 'isolate', d.silent);
      if (setStyle(el, d.property, d.value, d.silent, d.breakpoint)) { if (d.reset && (d.breakpoint === 'tablet' || d.breakpoint === 'mobile')) { bpRules[d.breakpoint][vid(el)][d.property] = 'unset'; paintBp(); } refresh(); } }
    else if (d.type === 'move-to-bp' && el) {
      // A change made by dragging or resizing was written inline; at tablet or mobile size it belongs to that screen size only.
      if (d.prev === '' || d.prev === null || d.prev === undefined) el.style.removeProperty(kebab(d.property)); else el.style.setProperty(kebab(d.property), String(d.prev));
      setBp(el, d.property, d.next, d.bp);
      refresh();
    }
    else if (d.type === 'describe-section-root') { var top1 = null; for (var m = root.firstElementChild; m && !top1; m = m.nextElementSibling) { top1 = srcOf(m) ? m : m.querySelector('[data-veave-src]'); } if (top1) window.parent.postMessage({ type: 'section-root', element: describe(top1) }, '*'); }
    else if (d.type === 'select-section-root') { var first = null; for (var n = root.firstElementChild; n && !first; n = n.nextElementSibling) { first = srcOf(n) ? n : n.querySelector('[data-veave-src]'); } if (first) select(first); }
    else if (d.type === 'apply-visual-attribute' && el) { setAttr(el, d.attr, d.value, d.silent); refresh(); }
    else if (d.type === 'apply-visual-text' && el) {
      var target = el.hasAttribute('data-studio-edit') ? el : (el.querySelectorAll(':scope > [data-studio-edit]').length === 1 ? el.querySelector(':scope > [data-studio-edit]') : (!el.children.length ? el : null));
      if (target) { target.textContent = String(d.text); target.dispatchEvent(new Event('input', { bubbles: true })); refresh(); }
    } else if (d.type === 'select-parent-element' && sel) { var up = chain(sel); if (up.length > 1) select(up[up.length - 2]); }
    else if (d.type === 'select-ancestor-depth' && sel) { var all = chain(sel); if (all[d.depth]) select(all[d.depth]); }
    else if (d.type === 'select-child-element' && sel) { var kid = sel.children[d.index]; var found = kid && (srcOf(kid) ? kid : pick(kid)); if (found) select(found); }
    else if (d.type === 'select-by-id' && d.elementId) { var hit = byVid(d.elementId); if (hit) select(hit); }
    else if (d.type === 'studio-move-index') {
      var fromBox = findSig(d.fromSig); var toBox = findSig(d.toSig);
      var mover = fromBox ? movers(fromBox)[d.fromIndex] : null;
      var result = null;
      if (mover && toBox) {
        var kids = movers(toBox).filter(function (k) { return k !== mover; });
        if (d.fromSig === d.toSig) {
          var other = movers(toBox)[d.toIndex];
          if (other) result = { kind: 'reorder', ref: refOf(mover), anchor: refOf(other), placement: d.toIndex < d.fromIndex ? 'before' : 'after' };
        } else if (!kids.length) result = { kind: 'moveTo', ref: refOf(mover), anchor: null, container: refOf(toBox), placement: 'inside' };
        else if (d.toIndex < kids.length) result = { kind: 'moveTo', ref: refOf(mover), anchor: refOf(kids[d.toIndex]), container: refOf(toBox), placement: 'before' };
        else result = { kind: 'moveTo', ref: refOf(mover), anchor: refOf(kids[kids.length - 1]), container: refOf(toBox), placement: 'after' };
      }
      window.parent.postMessage({ type: 'sec-drag-end', history: d.history, reorder: result }, '*');
    }
    else if (d.type === 'studio-link-element' && el) {
      // A link on a whole element shows as a dotted mark; the page is not restructured here (that would disturb dragging and sizing).
      // The element is then written as a link with Save.
      if (d.url) { el.setAttribute('data-studio-link', d.url); el.setAttribute('data-studio-link-tab', d.newTab ? '1' : '0'); }
      else { el.removeAttribute('data-studio-link'); el.removeAttribute('data-studio-link-tab'); el.setAttribute('data-studio-link-removed', ''); }
      refresh();
    }
    else if (d.type === 'studio-bg-preview') {
      // A background chosen here shows behind the section at once; it is written into the website when Save is pressed.
      // It looks as it will after Save: the section's own background is see-through (as the saved layer makes it) and the shade is the same.
      // `through`: a video, which this frame cannot play. The studio plays it behind the frame, so the page itself is see-through too.
      var oldBg = document.getElementById('studio-bg-preview'); if (oldBg) oldBg.remove();
      var oldCss = document.getElementById('studio-bg-preview-css'); if (oldCss) oldCss.remove();
      Array.prototype.forEach.call(document.querySelectorAll('[data-veave-bg]'), function (layer) { layer.style.display = d.hideSaved ? 'none' : ''; });
      if (d.url || d.through) {
        var bgCss = document.createElement('style'); bgCss.id = 'studio-bg-preview-css';
        bgCss.textContent = 'body{position:relative;isolation:isolate}#studio-edit-root>*,#studio-edit-root>.veave-bg-host>*{background:transparent!important}' + (d.through ? 'html,body{background:transparent!important}' : '');
        document.head.appendChild(bgCss);
      }
      if (d.url) {
        var bgEl = document.createElement('div'); bgEl.id = 'studio-bg-preview'; bgEl.setAttribute('data-studio-ui', '');
        bgEl.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;z-index:-1;pointer-events:none;background:url("' + String(d.url).replace(/"/g, '%22') + '") center/cover no-repeat';
        if (d.shade) { var shade = document.createElement('div'); shade.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0'; shade.style.background = String(d.shade); bgEl.appendChild(shade); }
        document.body.insertBefore(bgEl, document.body.firstChild);
      }
    }
    else if (d.type === 'sec-layout' && el) { layoutAction(el, d); }
    else if (d.type === 'sec-snap') { snapCfg = window.__studioSnap = d.snap || { enabled: false }; sendGuides(); }
    else if (d.type === 'clear-selection') { select(null); }
    else if (d.type === 'refresh-selection') { refresh(); if (sel) window.parent.postMessage({ type: 'visual-element-selected', element: describe(sel) }, '*'); }
  });
  window.addEventListener('resize', place);
  window.addEventListener('load', function () { setTimeout(place, 50); });
  try { new ResizeObserver(place).observe(document.body); } catch (err) { /* older browsers */ }
  document.addEventListener('keydown', function (e) {
    var typingNow = document.querySelector('[data-studio-typing]');
    var mod = e.metaKey || e.ctrlKey;
    var ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (!typingNow && sel && ARROWS[e.key] && !mod && !e.altKey) {
      // Arrow keys: an absolute element moves 1px (10px with Shift), a grid item one cell. A flow element keeps its place in the flow.
      e.preventDefault();
      var step = e.shiftKey ? 10 : 1;
      layoutAction(sel, { action: 'nudge', dx: ARROWS[e.key][0] * step, dy: ARROWS[e.key][1] * step });
      return;
    }
    if (!typingNow && sel && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); window.parent.postMessage({ type: 'sec-key', key: 'delete' }, '*'); return; }
    if (!typingNow && mod && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); window.parent.postMessage({ type: 'sec-key', key: 'duplicate' }, '*'); return; }
    // Typing, but nothing typed since it started: the browser's own undo has nothing to undo, so Ctrl+Z steps back in the window's list.
    if (typingNow && mod && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && typingNow.__studioBefore === typingNow.innerHTML) { e.preventDefault(); typingNow.blur(); window.parent.postMessage({ type: 'sec-key', key: 'undo' }, '*'); return; }
    if (!typingNow && mod && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); window.parent.postMessage({ type: 'sec-key', key: e.shiftKey ? 'redo' : 'undo' }, '*'); return; }
    if (!typingNow && mod && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); window.parent.postMessage({ type: 'sec-key', key: 'redo' }, '*'); return; }
    if (e.key !== 'Escape') return;
    var typing = document.querySelector('[data-studio-typing]');
    if (typing) { typing.blur(); return; }
    if (drag) { cancelDrag(); return; }
    if (!sel) return;
    var up = chain(sel);
    if (up.length > 1) select(up[up.length - 2]); else select(null);
  });
}
