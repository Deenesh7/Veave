/**
 * Resizing and multi-selection inside the Section Edit window. Runs next to sectionVisualScript and, like it, is turned into text
 * and put into the sandboxed frame, so it must not use anything from outside the function.
 *
 * - The resize boxes of one selected element, or of a group.
 * - Shift+click adds or removes an element; Shift+drag (or a drag over empty background) selects everything inside the rectangle.
 * - A group is resized as a whole (sizes and spacing scale together) and moved as a whole.
 *
 * It listens on `window` in the capture phase, so it sees a mouse press before sectionVisualScript (which listens on `document`)
 * and keeps the ones that are its own. Changes are reported as the same "sec-op" messages, one history group per gesture.
 */
export function sectionResizeScript() {
  var root = document.getElementById('studio-edit-root');
  if (!root) return;
  var COLOR = '#2F7BFF';
  var HANDLES = [['nw', 'left:-11px;top:-11px;cursor:nwse-resize'], ['n', 'left:50%;margin-left:-6px;top:-11px;cursor:ns-resize'], ['ne', 'right:-11px;top:-11px;cursor:nesw-resize'], ['w', 'left:-11px;top:50%;margin-top:-6px;cursor:ew-resize'], ['e', 'right:-11px;top:50%;margin-top:-6px;cursor:ew-resize'], ['sw', 'left:-11px;bottom:-11px;cursor:nesw-resize'], ['s', 'left:50%;margin-left:-6px;bottom:-11px;cursor:ns-resize'], ['se', 'right:-11px;bottom:-11px;cursor:nwse-resize']];
  var group = [];        // two or more selected elements (one element alone belongs to sectionVisualScript)
  var gesture = null;
  var commits = 0;
  var ids = 0;

  function ui(css, parent) { var d = document.createElement('div'); d.setAttribute('data-studio-ui', ''); d.style.cssText = css; (parent || document.body).appendChild(d); return d; }
  var groupBox = ui('position:absolute;display:none;pointer-events:none;z-index:2147483002;border:2px solid ' + COLOR + ';box-sizing:border-box');
  groupBox.id = 'studio-vgroup';
  HANDLES.forEach(function (h) {
    var n = ui('position:absolute;width:12px;height:12px;background:#fff;border:2px solid ' + COLOR + ';border-radius:2px;pointer-events:auto;box-sizing:border-box;' + h[1], groupBox);
    n.setAttribute('data-studio-handle', h[0]);
  });
  var marquee = ui('position:absolute;display:none;pointer-events:none;z-index:2147483003;border:1px solid #2F7BFF;background:rgba(47,123,255,.12)');
  var outlines = [];

  function srcOf(el) { var raw = el && el.getAttribute ? el.getAttribute('data-veave-src') : ''; var p = raw ? raw.split(':') : []; if (p.length < 3) return null; var line = Number(p[p.length - 2]); var column = Number(p[p.length - 1]); var file = p.slice(0, -2).join(':'); return file && line > 0 ? { file: file, line: line, column: column > 0 ? column : null, raw: raw } : null; }
  function pick(node) {
    for (var n = node && node.nodeType === 1 ? node : node && node.parentElement; n && n !== root && root.contains(n); n = n.parentElement) { if (!n.ownerSVGElement && srcOf(n)) return n; }
    return null;
  }
  function chain(el) { var out = []; for (var n = el; n && n !== root; n = n.parentElement) { if (srcOf(n)) out.unshift(n); } return out; }
  function vid(el) { if (!el.getAttribute('data-studio-vid')) el.setAttribute('data-studio-vid', 'g' + (++ids)); return el.getAttribute('data-studio-vid'); }
  // The identity the preview stamped on the element (read from its attributes, so it also works on the copy shown in this window).
  function identityOf(el) {
    function a(name) { return el.getAttribute('data-veave-' + name) || null; }
    var chain = null;
    try { chain = JSON.parse(a('item-chain') || 'null'); } catch (err) { chain = null; }
    var s = srcOf(el);
    return { sourceFile: a('source-file') || (s && s.file), sourceLine: s && s.line, sourceColumn: s && s.column, elementId: a('element-id'), componentInstanceId: a('component-id'),
      repeatGroupId: a('repeat-group'), itemKey: a('item-key'), itemChain: chain || [], elementPath: a('element-path'), elementType: el.tagName.toLowerCase() };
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
  function send(message) { window.parent.postMessage(message, '*'); }
  function self(message) { window.postMessage(message, '*'); }
  function num(v) { return parseFloat(v) || 0; }
  function single() { return root.querySelector('[data-studio-selected]'); }
  function union(rects) {
    var u = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    rects.forEach(function (r) { u.left = Math.min(u.left, r.left); u.top = Math.min(u.top, r.top); u.right = Math.max(u.right, r.right); u.bottom = Math.max(u.bottom, r.bottom); });
    u.width = u.right - u.left; u.height = u.bottom - u.top;
    return u;
  }
  function frameAt(node, r) { node.style.display = 'block'; node.style.left = r.left + window.scrollX + 'px'; node.style.top = r.top + window.scrollY + 'px'; node.style.width = r.width + 'px'; node.style.height = r.height + 'px'; }

  function draw() {
    group = group.filter(function (el) { return document.contains(el); });
    var rects = group.map(function (el) { return el.getBoundingClientRect(); });
    for (var i = 0; i < Math.max(outlines.length, rects.length); i += 1) {
      if (!outlines[i]) { outlines[i] = ui('position:absolute;pointer-events:none;z-index:2147482999;border:2px solid ' + COLOR + ';box-sizing:border-box'); outlines[i].setAttribute('data-studio-outline', ''); }
      if (rects[i]) frameAt(outlines[i], rects[i]); else outlines[i].style.display = 'none';
    }
    if (group.length > 1) frameAt(groupBox, union(rects)); else groupBox.style.display = 'none';
  }

  // One element alone is selected by sectionVisualScript, at once: a message would arrive after a quick next click.
  function choose(el) { if (window.studioSelect) window.studioSelect(el); }

  // Never an element together with something inside it: resizing both would resize the inner one twice.
  function related(a, b) { return a === b || a.contains(b) || b.contains(a); }
  function setGroup(list) {
    var kept = [];
    list.forEach(function (el) { if (el && !kept.some(function (k) { return related(k, el); })) kept.push(el); });
    var was = group.length;
    if (kept.length > 1) {
      group = kept;
      choose(null);
      send({ type: 'sec-group', count: kept.length, items: kept.slice(0, 12).map(function (el) {
        var tag = el.tagName.toLowerCase(); var img = tag === 'img' ? el : el.querySelector('img');
        var what = img ? (img.getAttribute('alt') || String(img.getAttribute('src') || '').split('/').pop()) : String(el.textContent || '').replace(/\s+/g, ' ').trim();
        return { id: vid(el), tag: tag, label: String(what || '').slice(0, 60) };
      }) });
    } else {
      group = [];
      if (was) send({ type: 'sec-group', count: 0 });
      choose(kept[0] || null);
    }
    draw();
  }

  // What a Shift+click means: the element on the same level as the one already selected (the next card, not the text inside it).
  function peer(target, first) {
    if (!first) return target;
    var up = chain(target);
    for (var i = up.length - 1; i >= 0; i -= 1) { if (up[i] !== first && up[i].parentElement === first.parentElement) return up[i]; }
    var raw = first.getAttribute('data-veave-src');
    for (var j = up.length - 1; j >= 0; j -= 1) { if (up[j].tagName === first.tagName && up[j].getAttribute('data-veave-src') === raw) return up[j]; }
    return target;
  }
  function toggle(target) {
    var current = group.length ? group.slice() : (single() ? [single()] : []);
    // With only the section itself selected, a Shift+click inside it picks what was clicked.
    if (current.length === 1 && current[0] !== target && chain(current[0]).length === 1 && current[0].contains(target)) current = [];
    var member = current.filter(function (el) { return el === target || el.contains(target); })[0];
    if (member) { setGroup(current.filter(function (el) { return el !== member; })); return; }
    var el = peer(target, current[0]);
    setGroup(current.filter(function (k) { return !related(k, el); }).concat([el]));
  }
  function inside(area) {
    var found = Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (el) {
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= area.left - 1 && r.right <= area.right + 1 && r.top >= area.top - 1 && r.bottom <= area.bottom + 1;
    });
    var outer = found.filter(function (el) { return !found.some(function (other) { return other !== el && other.contains(el); }); });
    // A rectangle around a whole row also holds the box around that row: what was meant is the items in it.
    while (outer.length === 1) {
      var kids = found.filter(function (el) { return el !== outer[0] && outer[0].contains(el); });
      var next = kids.filter(function (el) { return !kids.some(function (other) { return other !== el && other.contains(el); }); });
      if (!next.length) break;
      outer = next;
    }
    return outer;
  }

  // ---- Sizes and places -------------------------------------------------------------------------------------------------------
  var TOUCHED = ['width', 'height', 'maxWidth', 'maxHeight', 'minWidth', 'minHeight', 'flexBasis', 'flexShrink', 'flexGrow', 'display', 'marginLeft', 'marginTop', 'marginRight', 'marginBottom', 'left', 'top', 'right', 'bottom', 'gridColumn', 'gridRow', 'objectFit'];
  var L = window.__studioLayout;
  function shift(el) {
    var parts = String(getComputedStyle(el).translate || '').split(' ');
    if (!parts[0] || parts[0] === 'none') return { x: 0, y: 0 };
    var read = function (v, size) { return !v ? 0 : (v.indexOf('%') >= 0 ? num(v) * size / 100 : num(v)); };
    return { x: read(parts[0], el.offsetWidth), y: read(parts[1], el.offsetHeight) };
  }
  function unit(el) {
    var prev = {};
    TOUCHED.forEach(function (p) { prev[p] = el.style[p] || ''; });
    // What the layout around it looked like when the gesture started: the next element of the flow and the parent (see keepRoom).
    var next = el.nextElementSibling;
    while (next && (L.isAbsolute(next) || getComputedStyle(next).display === 'none' || next.hasAttribute('data-studio-ui'))) next = next.nextElementSibling;
    var before = el.previousElementSibling;
    while (before && (L.isAbsolute(before) || getComputedStyle(before).display === 'none' || before.hasAttribute('data-studio-ui'))) before = before.previousElementSibling;
    var parent = el.parentElement;
    return { el: el, start: el.getBoundingClientRect(), shift: shift(el), prev: prev, changed: {}, info: L.infoOf(el), next: next, nextStart: next ? pageRect(next) : null, before: before, beforeStart: before ? pageRect(before) : null, parentStart: parent ? pageRect(parent) : null };
  }
  // An element made smaller keeps the room it took in the layout: the space it gave up becomes its own margin on the pulled side, so the
  // elements after it, its parent and everything below the parent stay exactly where they were (only the resized element changes).
  // Measured, not assumed (margins can collapse with a neighbour's): the margin grows until the next element and the parent are back
  // where they started. It never shrinks below what the element had: an element made bigger pushes what follows instead of covering it.
  // A box in page coordinates (the section may scroll during a gesture; the layout is compared, not the view).
  function pageRect(el) { var r = el.getBoundingClientRect(); return { left: r.left + window.scrollX, top: r.top + window.scrollY, right: r.right + window.scrollX, bottom: r.bottom + window.scrollY }; }
  function keepRoom(u, axis) {
    var margin = axis === 'y' ? 'marginBottom' : 'marginRight';
    var parent = u.el.parentElement;
    for (var i = 0; i < 8; i += 1) {
      var need = 0;
      if (u.next && u.next.isConnected) { var nr = pageRect(u.next); need = axis === 'y' ? u.nextStart.top - nr.top : u.nextStart.left - nr.left; }
      if (axis === 'y' && parent && u.parentStart) need = Math.max(need, u.parentStart.bottom - pageRect(parent).bottom);
      // In a row whose items share out the free space (flex-grow), the element before it would grow into the room given up.
      if (axis === 'x' && u.before && u.before.isConnected) need = Math.max(need, pageRect(u.before).right - u.beforeStart.right);
      if (need <= 0.5) return;
      set(u, margin, Math.round((num(getComputedStyle(u.el)[margin]) + need) * 10) / 10 + 'px');
    }
  }
  // Whether the element's width decides where its neighbours are (a row of a flexbox, an inline element); in a block or a grid cell it does not.
  function inRow(el) {
    var p = el.parentElement; if (!p) return false;
    var pcs = getComputedStyle(p);
    return (/flex/.test(pcs.display) && !/column/.test(pcs.flexDirection)) || /^inline/.test(getComputedStyle(el).display);
  }
  function set(u, prop, value) { u.el.style[prop] = value; u.changed[prop] = true; }

  // Gives one element a width or height, then lifts whatever in the page's own styles keeps it from taking that size.
  function size(u, axis, wanted) {
    var el = u.el; var wide = axis === 'width';
    var limit = wide ? Math.max(8, document.documentElement.clientWidth) : 20000;
    var value = Math.max(8, Math.min(limit, Math.round(wanted)));
    if (getComputedStyle(el).display === 'inline' && !/^(IMG|VIDEO|IFRAME|INPUT|TEXTAREA|SELECT|CANVAS)$/.test(el.tagName)) set(u, 'display', 'inline-block');
    // Without border-box sizing the CSS width leaves out padding and border, which the box on screen includes.
    var cs = getComputedStyle(el);
    var extra = cs.boxSizing === 'border-box' ? 0 : (wide ? num(cs.paddingLeft) + num(cs.paddingRight) + num(cs.borderLeftWidth) + num(cs.borderRightWidth) : num(cs.paddingTop) + num(cs.paddingBottom) + num(cs.borderTopWidth) + num(cs.borderBottomWidth));
    set(u, axis, Math.max(0, value - extra) + 'px');
    var got = function () { return el.getBoundingClientRect()[axis]; };
    // Along the direction of a flex row or column, flex-basis (class "flex-1") decides the size and width or height are ignored.
    var holder = el.parentElement ? getComputedStyle(el.parentElement) : null;
    if (holder && /flex/.test(holder.display) && /column/.test(holder.flexDirection) !== wide && Math.abs(got() - value) > 1) {
      set(u, 'flexBasis', Math.max(0, value - extra) + 'px');
      set(u, 'flexGrow', '0');
      set(u, 'flexShrink', '0');
    }
    if (got() < value - 1) {
      if (getComputedStyle(el)[wide ? 'maxWidth' : 'maxHeight'] !== 'none') set(u, wide ? 'maxWidth' : 'maxHeight', 'none');
      if (got() < value - 1 && el.parentElement && /flex/.test(getComputedStyle(el.parentElement).display)) set(u, 'flexShrink', '0');
    } else if (got() > value + 1) {
      set(u, wide ? 'minWidth' : 'minHeight', '0px');
      if (got() > value + 1 && el.parentElement && /flex/.test(getComputedStyle(el.parentElement).display)) set(u, 'flexGrow', '0');
    }
  }
  // One element keeps its opposite edge by its margin, so its neighbours move along with it. A margin that does not move it is put back.
  function holdEdge(u, margin, side, wanted) {
    var left = Infinity;
    for (var i = 0; i < 24; i += 1) {
      var r = u.el.getBoundingClientRect();
      var off = wanted(r) - r[side];
      if (Math.abs(off) < 0.5 || Math.abs(off) >= left - 0.1) return;
      left = Math.abs(off);
      var before = u.el.style[margin];
      set(u, margin, Math.round((num(getComputedStyle(u.el)[margin]) + off) * 10) / 10 + 'px');
      var after = u.el.getBoundingClientRect();
      if (Math.abs(wanted(after) - after[side]) >= left - 0.1) { u.el.style[margin] = before; return; }
    }
  }
  // Moves an absolutely placed element by (dx, dy) from where the gesture started, with left and top (never a transform).
  function moveBy(u, dx, dy) {
    if (u.info.mode !== 'absolute') return;
    var p = L.planAbsolute(u.el, u.start, dx, dy);
    set(u, 'left', p.left); set(u, 'top', p.top); set(u, 'right', 'auto'); set(u, 'bottom', 'auto');
  }
  // The room a child has: the content box of its parent (padding and border left out). Resizing never takes it outside.
  function roomOf(el) {
    var p = el.parentElement;
    while (p && p !== root && (getComputedStyle(p).display === 'contents' || !p.getBoundingClientRect().width)) p = p.parentElement;
    if (!p) return null;
    var pr = p.getBoundingClientRect(); var pcs = getComputedStyle(p);
    return { left: pr.left + num(pcs.paddingLeft) + num(pcs.borderLeftWidth), top: pr.top + num(pcs.paddingTop) + num(pcs.borderTopWidth), right: pr.right - num(pcs.paddingRight) - num(pcs.borderRightWidth), bottom: pr.bottom - num(pcs.paddingBottom) - num(pcs.borderBottomWidth) };
  }
  // After a parent changed size, its absolutely placed children are brought back inside its new content box. In-flow and grid children
  // are placed again by the layout itself, so nothing is written for them.
  function reclamp(parent) {
    var extra = [];
    Array.prototype.forEach.call(parent.querySelectorAll('[data-veave-src]'), function (kid) {
      if (!L.isFree(kid) || L.boxParent(kid) !== parent) return;
      var room = roomOf(kid); if (!room) return;
      var r = kid.getBoundingClientRect(); var dx = 0; var dy = 0;
      if (r.right > room.right + 0.5) dx = room.right - r.right;
      if (r.left + dx < room.left - 0.5) dx = room.left - r.left;
      if (r.bottom > room.bottom + 0.5) dy = room.bottom - r.bottom;
      if (r.top + dy < room.top - 0.5) dy = room.top - r.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      var u = unit(kid); moveBy(u, dx, dy); extra.push(u);
    });
    return extra;
  }
  // Grid mode: the handles change how many columns and rows the item spans (from the left or top handle, also where it starts). It
  // fills its cells; it can never span past the last column of its parent's grid.
  function resizeGrid(g, e) {
    var u = g.units[0]; var info = u.info; var grid = info.grid; var p0 = info.placement; var dir = g.dir;
    var dx = e.clientX - g.x; var dy = e.clientY - g.y; var r = u.start;
    var want = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    if (dir.indexOf('e') >= 0) want.right += dx; if (dir.indexOf('w') >= 0) want.left += dx;
    if (dir.indexOf('s') >= 0) want.bottom += dy; if (dir.indexOf('n') >= 0) want.top += dy;
    var hit = L.cellsOf(grid, want);
    var p = { col: /[ew]/.test(dir) ? hit.col : p0.col, colSpan: /[ew]/.test(dir) ? hit.colSpan : p0.colSpan, row: /[ns]/.test(dir) ? hit.row : p0.row, rowSpan: /[ns]/.test(dir) ? hit.rowSpan : p0.rowSpan };
    if (dir.indexOf('w') < 0) p.col = p0.col; if (dir.indexOf('n') < 0) p.row = p0.row;
    p = L.clampPlacement(grid, p);
    g.same = p.col === p0.col && p.colSpan === p0.colSpan && p.row === p0.row && p.rowSpan === p0.rowSpan;
    g.blocked = L.conflicts(grid, u.el, p).length > 0;
    TOUCHED.forEach(function (prop) { if (u.changed[prop]) u.el.style[prop] = u.prev[prop]; });
    u.changed = {};
    if (g.blocked) return;
    var css = L.placementCss(p);
    set(u, 'gridColumn', css.gridColumn); set(u, 'gridRow', css.gridRow);
    if (/[ew]/.test(dir) && p.colSpan !== p0.colSpan) { set(u, 'width', 'auto'); set(u, 'maxWidth', '100%'); }
    if (/[ns]/.test(dir) && p.rowSpan !== p0.rowSpan) { set(u, 'height', '100%'); if (u.el.tagName === 'IMG') set(u, 'objectFit', 'cover'); }
    if (u.el.tagName === 'IMG' && /[ew]/.test(dir)) set(u, 'width', '100%');
  }
  function resize(g, e) {
    if (g.units.length === 1 && g.units[0].info.mode === 'grid') {
      g.same = false;
      resizeGrid(g, e);
      // Still the same cells (a text or picture that fills its cell): it is resized freely, instead of staying put.
      if (!g.same || g.blocked) return;
    }
    var dir = g.dir; var box = g.box;
    var fromLeft = dir.indexOf('w') >= 0; var fromTop = dir.indexOf('n') >= 0;
    var dx = (e.clientX - g.x) * (fromLeft ? -1 : 1);
    var dy = (e.clientY - g.y) * (fromTop ? -1 : 1);
    // A side only changes once it is really pulled, so a sideways drag on a corner does not fix the height.
    g.wide = g.wide || (/[ew]/.test(dir) && Math.abs(dx) > 3);
    g.tall = g.tall || (/[ns]/.test(dir) && Math.abs(dy) > 3);
    if (!g.wide && !g.tall) return;
    var sx = g.wide ? Math.max(8, box.width + dx) / box.width : 1;
    var sy = g.tall ? Math.max(8, box.height + dy) / box.height : 1;
    var doX = g.wide; var doY = g.tall;
    var onlyImage = g.units.length === 1 && !!g.units[0].picture;
    g.units.forEach(function (u) { u.snap = g.units.length === 1 && !e.altKey; });
    // A picture is scaled as a whole by every handle, so it is never cut off or squashed (Alt frees it); any element keeps its proportions with Shift.
    var locked = e.shiftKey || (onlyImage && !e.altKey);
    if (locked) { // the side pulled furthest decides
      var s = !g.tall ? sx : !g.wide ? sy : (Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy);
      sx = s; sy = s; doX = true; doY = true;
      // The picture's own shape, so one that was cut off before shows whole again. A round one keeps the shape it has.
      var pic = g.units[0].el;
      var ratio = onlyImage && !e.altKey && !/%/.test(getComputedStyle(pic).borderTopLeftRadius) ? (pic.naturalWidth || pic.videoWidth) / (pic.naturalHeight || pic.videoHeight) : 0;
      if (ratio > 0 && isFinite(ratio)) sy = box.width * sx / ratio / box.height;
    }
    if (g.units.length === 1) {
      // The element cannot grow past its parent's content box (with its proportions kept, both sides shrink together).
      var room = roomOf(g.units[0].el);
      if (room) {
        var maxW = Math.max(8, fromLeft ? box.right - room.left : room.right - box.left);
        // A parent whose height follows its content grows with the element; only a fixed height is a limit.
        var maxH = g.units[0].growsY ? Infinity : Math.max(8, fromTop ? box.bottom - room.top : room.bottom - box.top);
        var fitX = maxW / box.width; var fitY = maxH / box.height;
        if (locked) { var fit = Math.min(1, fitX / sx, fitY / sy); sx *= fit; sy *= fit; }
        else { if (doX && sx > fitX) sx = fitX; if (doY && sy > fitY) sy = fitY; }
      }
    }
    g.units.forEach(function (u) {
      TOUCHED.forEach(function (p) { if (u.changed[p]) u.el.style[p] = u.prev[p]; });
      u.changed = {};
    });
    g.units.forEach(function (u) {
      if (doX) size(u, 'width', u.start.width * sx);
      if (doY) size(u, 'height', u.start.height * sy);
    });
    if (g.units.length === 1) {
      var one = g.units[0];
      if (one.info.mode === 'absolute') {
        // The opposite edge stays where it was: the element is moved by the amount it grew on the pulled side.
        var nowR = one.el.getBoundingClientRect();
        var mx = fromLeft ? (box.right - nowR.width) - box.left : 0; var my = fromTop ? (box.bottom - nowR.height) - box.top : 0;
        if (mx || my) moveBy(one, mx, my);
        return;
      }
      if (doX) holdEdge(one, 'marginLeft', 'left', function (r) { return fromLeft ? box.right - r.width : box.left; });
      if (doY) holdEdge(one, 'marginTop', 'top', function (r) { return fromTop ? box.bottom - r.height : box.top; });
      // Pulled from the right or the bottom (from the left or top the margin above already keeps the far edge, so nothing moves).
      if (doY && !fromTop) keepRoom(one, 'y');
      if (doX && !fromLeft && inRow(one.el)) keepRoom(one, 'x');
      return;
    }
    var left = fromLeft ? box.right - box.width * sx : box.left;
    var top = fromTop ? box.bottom - box.height * sy : box.top;
    // A group keeps its arrangement: absolutely placed members are moved to their place in the scaled group. In-flow and grid members
    // only change size; the layout places them.
    g.units.forEach(function (u) {
      if (u.info.mode !== 'absolute') return;
      moveBy(u, (left + (u.start.left - box.left) * sx) - u.start.left, (top + (u.start.top - box.top) * sy) - u.start.top);
    });
  }

  function commit(units) {
    var tag = 'g' + (++commits);
    var wrote = false;
    units.forEach(function (u) {
      Object.keys(u.changed).forEach(function (prop) {
        var next = u.el.style[prop] || '';
        if (next === u.prev[prop]) return;
        wrote = true;
        send({ type: 'sec-op', kind: 'style', elementId: vid(u.el), ref: refOf(u.el), property: prop, prev: u.prev[prop], next: next, drag: tag });
      });
    });
    if (!wrote) return;
    send({ type: 'sec-edit-height', height: Math.ceil(window.__secNatural ? window.__secNatural(root) : root.getBoundingClientRect().height) });
    send({ type: 'sec-drag-end', reorder: null });
  }

  // ---- Mouse ------------------------------------------------------------------------------------------------------------------
  function own(e) { e.preventDefault(); e.stopPropagation(); }
  window.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return;
    var t = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!t) return;
    var handle = t.closest('[data-studio-handle]');
    if (handle) {
      // A picture that fills a frame (a card's picture slot) is resized through that frame, so the picture keeps filling it and is never cut off.
      var els = group.length > 1 ? group : (single() ? [L.imageBlock(single())] : []);
      if (!els.length) return;
      own(e);
      var units = els.map(unit);
      // A picture (or the frame it fills) keeps its proportions when pulled by a corner.
      units.forEach(function (u) { u.picture = u.el !== single() || /^(IMG|PICTURE|VIDEO)$/.test(u.el.tagName); u.growsY = L.parentGrows(u.el); });
      if (window.__studioGridPulse) window.__studioGridPulse(true);
      gesture = { kind: 'resize', dir: handle.getAttribute('data-studio-handle'), x: e.clientX, y: e.clientY, units: units, box: union(units.map(function (u) { return u.start; })) };
      return;
    }
    if (t.closest('[data-studio-ui]') || t.closest('[data-studio-typing]') || t.closest('#studio-img-btn') || t.closest('[data-studio-pending-new]')) return;
    var el = pick(t);
    if (e.shiftKey) {
      own(e);
      var typing = document.querySelector('[data-studio-typing]');
      if (typing) typing.blur();
      gesture = { kind: 'marquee', x: e.clientX, y: e.clientY, target: el, add: true };
      return;
    }
    if (group.length > 1) {
      if (group.some(function (m) { return m.contains(t); })) {
        own(e);
        // Several elements are moved together only when all of them are freely placed; in a flow or grid, the layout decides their places.
        var units = group.map(unit);
        gesture = { kind: units.every(function (u) { return u.info.mode === 'absolute'; }) ? 'move' : 'hold', x: e.clientX, y: e.clientY, units: units, target: el };
        return;
      }
      group = []; draw(); send({ type: 'sec-group', count: 0 });
    }
    // A drag that starts on empty background (outside every element, or on the section itself) draws a selection rectangle.
    if (!el || (chain(el).length === 1 && el !== single())) {
      own(e);
      gesture = { kind: 'marquee', x: e.clientX, y: e.clientY, target: el, add: false };
    }
  }, true);

  window.addEventListener('mousemove', function (e) {
    if (!gesture) return;
    own(e);
    if (!(e.buttons & 1)) { finish(); return; }
    var dx = e.clientX - gesture.x; var dy = e.clientY - gesture.y;
    if (gesture.kind === 'resize') {
      resize(gesture, e);
      if (group.length > 1) draw(); else self({ type: 'refresh-selection' });
      return;
    }
    if (!gesture.moved && Math.abs(dx) + Math.abs(dy) <= 5) return;
    gesture.moved = true;
    if (gesture.kind === 'move') { gesture.units.forEach(function (u) { moveBy(u, dx, dy); }); draw(); return; }
    frameAt(marquee, { left: Math.min(e.clientX, gesture.x), top: Math.min(e.clientY, gesture.y), width: Math.abs(dx), height: Math.abs(dy) });
    gesture.area = { left: Math.min(e.clientX, gesture.x), top: Math.min(e.clientY, gesture.y), right: Math.max(e.clientX, gesture.x), bottom: Math.max(e.clientY, gesture.y) };
  }, true);

  function finish() {
    var g = gesture; gesture = null; marquee.style.display = 'none';
    if (window.__studioGridPulse) window.__studioGridPulse(false);
    if (!g) return;
    if (g.kind === 'resize') {
      if (g.blocked) g.units.forEach(function (u) { TOUCHED.forEach(function (prop) { if (u.changed[prop]) u.el.style[prop] = u.prev[prop]; }); u.changed = {}; });
      commit(g.units.concat(g.units.length === 1 ? reclamp(g.units[0].el) : []));
      if (group.length > 1) draw(); else self({ type: 'refresh-selection' });
    } else if (g.kind === 'move' || g.kind === 'hold') {
      if (g.moved && g.kind === 'move') { commit(g.units); draw(); } else if (!g.moved) setGroup([g.target]); // a plain click picks that one element out of the group
    } else if (g.moved) {
      var found = inside(g.area);
      var before = g.add ? (group.length ? group.slice() : (single() ? [single()] : [])) : [];
      setGroup(found.concat(before.filter(function (k) { return !found.some(function (f) { return related(f, k); }); })));
    } else if (g.add) { if (g.target) toggle(g.target); } else setGroup([g.target]);
  }
  window.addEventListener('mouseup', function (e) { if (gesture) { own(e); finish(); } }, true);
  window.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !group.length) return;
    own(e); gesture = null; setGroup([]);
  }, true);
  // Undo and redo arrive as messages: the outlines follow the elements. "select-copies" selects every copy of the selected box.
  // Distribute: with three or more elements selected, the spaces between them become equal (the first and last stay where they are).
  function distribute(axis) {
    if (group.length < 3) return;
    var horizontal = axis === 'x';
    var units = group.map(unit).filter(function (u) { return u.info.mode === 'absolute'; }).sort(function (a, b) { return horizontal ? a.start.left - b.start.left : a.start.top - b.start.top; });
    if (units.length < 3) { send({ type: 'sec-layout-problem', text: 'Distribute works on freely placed elements. Turn on Free position for them first.' }); return; }
    var first = units[0].start; var last = units[units.length - 1].start;
    var total = horizontal ? last.right - first.left : last.bottom - first.top;
    var used = units.reduce(function (sum, u) { return sum + (horizontal ? u.start.width : u.start.height); }, 0);
    var gap = (total - used) / (units.length - 1);
    var at = horizontal ? first.left : first.top;
    units.forEach(function (u) {
      var want = at; at += (horizontal ? u.start.width : u.start.height) + gap;
      var have = horizontal ? u.start.left : u.start.top;
      if (horizontal) moveBy(u, want - have, 0); else moveBy(u, 0, want - have);
    });
    commit(units); draw();
  }
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'sec-distribute') { distribute(e.data.axis); return; }
    if (e.data && e.data.type === 'select-copies' && single()) {
      var first = single();
      setGroup(Array.prototype.filter.call(root.querySelectorAll('[data-veave-src]'), function (n) { return n.tagName === first.tagName && n.getAttribute('data-veave-src') === first.getAttribute('data-veave-src'); }));
    } else if (group.length) setTimeout(draw, 0);
  });
  window.addEventListener('resize', draw);
}
