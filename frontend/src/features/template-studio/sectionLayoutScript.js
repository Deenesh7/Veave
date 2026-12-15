/**
 * The layout model of the Section Edit window. Runs in the sandboxed frame before sectionVisualScript and sectionResizeScript (it is
 * turned into text like them, so it must not use anything from outside the function) and exposes window.__studioLayout.
 *
 * Every element is edited in the layout mode it really has, read from the computed CSS, never assumed:
 *  - "flow":     the parent is normal flow or flexbox. The element keeps its place in the flow; dragging reorders it.
 *  - "grid":     the parent is a CSS grid. Dragging changes the element's grid cell, resizing its column and row span.
 *  - "absolute": the element itself is position:absolute (because the site says so, or because the owner turned on Free position).
 *                Its left and top are relative to the parent that holds it.
 * All geometry is measured in the frame's own viewport coordinates (getBoundingClientRect), the same space the pointer events use,
 * and converted to the parent's local coordinates before anything is written.
 */
export function sectionLayoutScript() {
  var root = document.getElementById('studio-edit-root');
  // The studio can stretch the section to fill the window. Its own height (what the studio scales the page by) is measured without that stretch.
  window.__secNatural = function (node) {
    var min = node.style.minHeight;
    if (min) node.style.minHeight = '';
    var h = node.getBoundingClientRect().height;
    if (min) node.style.minHeight = min;
    return h;
  };
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'sec-fill' || !root) return;
    var h = Number(d.height) || 0;
    root.style.minHeight = h > 0 ? h + 'px' : '';
    root.style.display = h > 0 ? 'flex' : '';
    root.style.flexDirection = h > 0 ? 'column' : '';
    if (root.firstElementChild) root.firstElementChild.style.flex = h > 0 ? '1 0 auto' : '';
  });
  function num(v) { return parseFloat(v) || 0; }

  // Hover effects that move or zoom things (a card that lifts, a picture that grows on hover) are switched off while the section is
  // edited: the pointer is over what is being dragged or resized, so the effect would be on while measuring and would come and go as the
  // size changes, and the element would flash and be measured larger than it really is. Only the editing copy is changed.
  (function calmHover() {
    var MOTION = ['transform', 'translate', 'scale', 'rotate'];
    var walk = function (rules) {
      Array.prototype.forEach.call(rules || [], function (rule) {
        if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules); return; }
        if (!rule.style || !/:(hover|focus|focus-within|active)\b/.test(rule.selectorText || '')) return;
        MOTION.forEach(function (prop) { if (rule.style.getPropertyValue(prop)) rule.style.removeProperty(prop); });
      });
    };
    Array.prototype.forEach.call(document.styleSheets, function (sheet) { try { walk(sheet.cssRules); } catch (err) { /* a sheet from another site cannot be read */ } });
  })();

  // The parent that really has a box: a display:contents wrapper has none, so its own parent is used.
  function boxParent(el) {
    var p = el.parentElement;
    while (p && p !== root && p !== document.body && getComputedStyle(p).display === 'contents') p = p.parentElement;
    return p || root;
  }
  // Inside padding and border: where in-flow and grid children may be.
  function contentBox(p) {
    var r = p.getBoundingClientRect(); var cs = getComputedStyle(p);
    return { left: r.left + num(cs.borderLeftWidth) + num(cs.paddingLeft), top: r.top + num(cs.borderTopWidth) + num(cs.paddingTop), right: r.right - num(cs.borderRightWidth) - num(cs.paddingRight), bottom: r.bottom - num(cs.borderBottomWidth) - num(cs.paddingBottom) };
  }
  // Inside the border only: what left and top of an absolutely placed child are measured from.
  function paddingBox(p) {
    var r = p.getBoundingClientRect(); var cs = getComputedStyle(p);
    return { left: r.left + num(cs.borderLeftWidth), top: r.top + num(cs.borderTopWidth), right: r.right - num(cs.borderRightWidth), bottom: r.bottom - num(cs.borderBottomWidth) };
  }
  function isAbsolute(el) { var p = getComputedStyle(el).position; return p === 'absolute' || p === 'fixed'; }

  // The resolved track sizes of a grid ("120px 120px [name] 80px"): the browser reports every track, explicit or implicit, in px.
  function trackSizes(text) {
    var clean = String(text || '').replace(/\[[^\]]*\]/g, ' ').trim();
    if (!clean || clean === 'none') return [];
    return clean.split(/\s+/).map(num).filter(function (n) { return n >= 0; });
  }
  function lay(sizes, start, gap) { var out = []; var at = start; sizes.forEach(function (size) { out.push({ a: at, b: at + size }); at += size + gap; }); return out; }
  // The real grid of a container: its column and row lines in viewport coordinates, from its own computed styles.
  function gridOf(container) {
    if (!container || container.nodeType !== 1) return null;
    var cs = getComputedStyle(container);
    if (!/grid/.test(cs.display)) return null;
    var box = contentBox(container);
    var colGap = cs.columnGap === 'normal' ? 0 : num(cs.columnGap);
    var rowGap = cs.rowGap === 'normal' ? 0 : num(cs.rowGap);
    var colSizes = trackSizes(cs.gridTemplateColumns);
    var rowSizes = trackSizes(cs.gridTemplateRows);
    if (!colSizes.length) colSizes = [box.right - box.left];
    // justify-content and align-content can move the whole set of tracks inside the box.
    var usedW = colSizes.reduce(function (s, n) { return s + n; }, 0) + colGap * (colSizes.length - 1);
    var usedH = rowSizes.reduce(function (s, n) { return s + n; }, 0) + rowGap * Math.max(0, rowSizes.length - 1);
    var freeW = Math.max(0, box.right - box.left - usedW); var freeH = Math.max(0, box.bottom - box.top - usedH);
    var jx = /center/.test(cs.justifyContent) ? freeW / 2 : /end|right/.test(cs.justifyContent) ? freeW : 0;
    var jy = /center/.test(cs.alignContent) ? freeH / 2 : /end/.test(cs.alignContent) ? freeH : 0;
    var cols = lay(colSizes, box.left + jx, colGap);
    var rows = lay(rowSizes, box.top + jy, rowGap);
    // One row more than the grid has, so an item can be dropped below the last one (the grid grows by one row).
    var lastH = rows.length ? rows[rows.length - 1].b - rows[rows.length - 1].a : 80;
    var nextTop = rows.length ? rows[rows.length - 1].b + rowGap : box.top;
    return { el: container, box: box, cols: cols, rows: rows, extraRow: { a: nextTop, b: nextTop + Math.max(24, lastH) }, colGap: colGap, rowGap: rowGap, explicitCols: colSizes.length, inlineGrid: container.style.display === 'grid' };
  }
  // The track that holds a point (a point in a gap, or outside the grid, belongs to the nearest track).
  function trackAt(tracks, at) {
    var best = 0; var dist = Infinity;
    for (var i = 0; i < tracks.length; i += 1) {
      var t = tracks[i];
      if (at >= t.a && at <= t.b) return i;
      var d = at < t.a ? t.a - at : at - t.b;
      if (d < dist) { dist = d; best = i; }
    }
    return best;
  }
  // Which cells a box covers in a grid (1-based lines, like CSS): the tracks that hold its first and last pixel. An item aligned to the
  // end or centre of its cell is still in that cell.
  function cellsOf(grid, rect) {
    var rows = grid.rows.length ? grid.rows.concat([grid.extraRow]) : [grid.extraRow];
    var c0 = trackAt(grid.cols, rect.left + 1); var c1 = Math.max(c0, trackAt(grid.cols, rect.right - 1));
    var r0 = trackAt(rows, rect.top + 1); var r1 = Math.max(r0, trackAt(rows, rect.bottom - 1));
    return { col: c0 + 1, row: r0 + 1, colSpan: c1 - c0 + 1, rowSpan: r1 - r0 + 1 };
  }
  // Where an item is placed: the CSS says it exactly when it names a line or a span ("3 / span 5", Tailwind's col-span-8); only what it
  // leaves to the grid (auto) is read from where the item is on screen.
  function lineOf(start, end, fallback) {
    var a = parseInt(start, 10); var spanEnd = /span\s+(\d+)/.exec(end || ''); var spanStart = /span\s+(\d+)/.exec(start || ''); var b = parseInt(end, 10);
    var out = { at: fallback.at, span: fallback.span };
    if (a > 0) out.at = a;
    if (spanEnd) out.span = Number(spanEnd[1]); else if (spanStart) out.span = Number(spanStart[1]); else if (a > 0 && b > a) out.span = b - a;
    return out;
  }
  function placementOf(grid, el) {
    var seen = cellsOf(grid, el.getBoundingClientRect());
    var cs = getComputedStyle(el);
    var c = lineOf(cs.gridColumnStart, cs.gridColumnEnd, { at: seen.col, span: seen.colSpan });
    var r = lineOf(cs.gridRowStart, cs.gridRowEnd, { at: seen.row, span: seen.rowSpan });
    return clampPlacement(grid, { col: c.at, row: r.at, colSpan: c.span, rowSpan: r.span });
  }
  // A placement that fits: never past the last column, never more than one row below the last row.
  function clampPlacement(grid, p) {
    var n = grid.cols.length; var rmax = grid.rows.length + 1;
    var colSpan = Math.max(1, Math.min(n, p.colSpan)); var rowSpan = Math.max(1, Math.min(rmax, p.rowSpan));
    return { col: Math.max(1, Math.min(n - colSpan + 1, p.col)), row: Math.max(1, Math.min(rmax, p.row)), colSpan: colSpan, rowSpan: rowSpan };
  }
  function cellRect(grid, p) {
    var rows = grid.rows.concat([grid.extraRow]);
    var c0 = grid.cols[p.col - 1]; var c1 = grid.cols[Math.min(grid.cols.length, p.col + p.colSpan - 1) - 1];
    var r0 = rows[Math.min(rows.length, p.row) - 1]; var r1 = rows[Math.min(rows.length, p.row + p.rowSpan - 1) - 1] || r0;
    return { left: c0.a, top: r0.a, right: c1.b, bottom: r1.b, width: c1.b - c0.a, height: r1.b - r0.a };
  }
  function placementCss(p) { return { gridColumn: p.col + ' / span ' + p.colSpan, gridRow: p.row + ' / span ' + p.rowSpan }; }
  function placed(el) { var cs = getComputedStyle(el); return cs.gridColumnStart !== 'auto' || cs.gridRowStart !== 'auto'; }
  function overlaps(a, b) { return a.col < b.col + b.colSpan && b.col < a.col + a.colSpan && a.row < b.row + b.rowSpan && b.row < a.row + a.rowSpan; }
  // Placed siblings whose cells a placement would newly cover (auto-placed siblings move out of the way by themselves). A sibling the
  // element already overlaps is part of the design (a picture under a heading in an overlapping hero) and does not block it.
  function conflicts(grid, el, p) {
    var out = [];
    var now = el.parentElement ? placementOf(grid, el) : null;
    Array.prototype.forEach.call(grid.el.children, function (kid) {
      if (kid === el || isAbsolute(kid) || !placed(kid) || getComputedStyle(kid).display === 'none' || (kid.closest && kid.closest('[data-studio-ui]'))) return;
      var q = placementOf(grid, kid);
      if (now && overlaps(now, q)) return;
      if (overlaps(p, q)) out.push(kid);
    });
    return out;
  }

  function flowKind(parent) {
    var pcs = getComputedStyle(parent);
    if (/flex/.test(pcs.display)) return (pcs.flexWrap !== 'nowrap' ? 'wrap' : 'flex') + (/column/.test(pcs.flexDirection) ? '-column' : '-row');
    return 'block';
  }
  // The mode an element is edited in, and everything a drag or resize needs to know about it.
  function infoOf(el) {
    var parent = boxParent(el);
    var parentGrid = gridOf(parent);
    var mode = isAbsolute(el) ? 'absolute' : parentGrid ? 'grid' : 'flow';
    var out = { mode: mode, parent: parent, box: contentBox(mode === 'absolute' ? hostOf(el) : parent), flow: mode === 'flow' ? flowKind(parent) : null, ownGrid: gridOf(el) };
    if (mode === 'grid') { out.grid = parentGrid; out.placement = placementOf(parentGrid, el); out.explicit = placed(el); }
    if (mode === 'absolute') {
      // Free position the owner switched on is marked, so it can be switched off again; a site's own absolute elements are not.
      var anchor = el.offsetParent || document.body;
      out.anchor = anchor; out.free = el.hasAttribute('data-veave-free') || /(^|\s)veave-free(\s|$)/.test(el.getAttribute('class') || '') || el.style.position === 'absolute';
      var pb = paddingBox(parent); var r = el.getBoundingClientRect();
      out.local = { x: Math.round(r.left - pb.left), y: Math.round(r.top - pb.top), w: Math.round(r.width), h: Math.round(r.height) };
    }
    // An offset left by an older version of the editor (translate). It still shows; the panel offers to remove it.
    var t = String(getComputedStyle(el).translate || '');
    out.legacyOffset = !!t && t !== 'none' && t !== '0px' && t !== '0px 0px';
    return out;
  }
  // A plain description for the studio (no elements in it).
  function summary(el) {
    var i = infoOf(el);
    var g = i.grid; var own = i.ownGrid;
    return { mode: i.mode, flow: i.flow, free: !!i.free, legacyOffset: i.legacyOffset, local: i.local || null,
      placement: i.placement || null, explicit: !!i.explicit,
      parentGrid: g ? { columns: g.cols.length, rows: g.rows.length, colGap: Math.round(g.colGap), rowGap: Math.round(g.rowGap), inline: g.inlineGrid } : null,
      ownGrid: own ? { columns: own.cols.length, rows: own.rows.length, colGap: Math.round(own.colGap), rowGap: Math.round(own.rowGap), inline: own.inlineGrid } : null,
      container: el.children.length > 0 && !/^(IMG|SVG|VIDEO|IFRAME|INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName) };
  }

  /**
   * Turns a container into a CSS grid without moving what is in it more than it must: each child is placed in the cells nearest to
   * where it was (rows are read top to bottom; two children never share a cell). Returns the style changes, the caller writes them.
   */
  function planGrid(container, columns, gap, dry) {
    var kids = Array.prototype.filter.call(container.children, function (k) { return !isAbsolute(k) && getComputedStyle(k).display !== 'none' && !(k.closest && k.closest('[data-studio-ui]')); });
    var before = kids.map(function (k) { return { el: k, r: k.getBoundingClientRect() }; });
    var box = contentBox(container);
    var n = Math.max(1, Math.min(24, Math.round(columns)));
    // The container keeps its own look where a grid can: its gaps (a flex gap stays the gap) and how it aligns its children vertically.
    var ccs = getComputedStyle(container);
    var ownGap = ccs.columnGap === 'normal' ? 0 : num(ccs.columnGap); var ownRowGap = ccs.rowGap === 'normal' ? 0 : num(ccs.rowGap);
    var colGap = ownGap > 0 ? ownGap : gap; var rowGap = ownRowGap > 0 ? ownRowGap : (/flex/.test(ccs.display) ? colGap : 0);
    var align = /flex/.test(ccs.display) ? ({ center: 'center', 'flex-end': 'end', end: 'end', baseline: 'baseline' }[ccs.alignItems] || 'start') : 'start';
    gap = colGap;
    var changes = [[container, 'display', 'grid'], [container, 'gridTemplateColumns', 'repeat(' + n + ', minmax(0, 1fr))'], [container, 'columnGap', colGap + 'px'], [container, 'rowGap', rowGap + 'px'], [container, 'alignItems', align]];
    var cw = (box.right - box.left - gap * (n - 1)) / n;
    // Rows: children whose tops start below the bottom of the current row begin a new row.
    before.sort(function (a, b) { return a.r.top - b.r.top || a.r.left - b.r.left; });
    var row = 0; var rowBottom = -Infinity; var taken = {}; var bands = [];
    before.forEach(function (k) {
      if (k.r.top >= rowBottom - 1) { row += 1; rowBottom = k.r.bottom; bands[row - 1] = { top: k.r.top, bottom: k.r.bottom }; } else { rowBottom = Math.max(rowBottom, k.r.bottom); bands[row - 1].bottom = Math.max(bands[row - 1].bottom, k.r.bottom); }
      var col = Math.max(1, Math.min(n, Math.floor((k.r.left - box.left + gap / 2) / (cw + gap)) + 1));
      // It spans every column its box reaches into, so it is never squeezed into fewer cells than it needs.
      var reach = k.r.right - 1 - box.left; var li = Math.floor(reach / (cw + gap));
      if (reach - li * (cw + gap) > cw) li += 1; // its edge is in the gap after a column: it needs the next column too
      var last = Math.max(col - 1, Math.min(n - 1, li));
      var span = Math.max(1, Math.min(n - col + 1, last - col + 2));
      var r = row; var naturalCol = col;
      // Never two children in one cell: move right, then down.
      function free(c, rr, s) { for (var i = 0; i < s; i += 1) { if (taken[rr + ':' + (c + i)]) return false; } return true; }
      // A child that only reaches into a neighbour's first column (a flex layout does not line up with columns) spans one column less;
      // one that really sits where another is goes to the next free cells.
      while (!free(col, r, span)) {
        if (span > 1 && !taken[r + ':' + col] && free(col, r, span - 1)) { span -= 1; continue; }
        if (col + span <= n) col += 1; else { col = 1; r += 1; changes.pushed = true; }
      }
      // A child that had to leave its own column or row means the grid is too coarse for this box: more columns are tried first.
      if (col !== naturalCol || r !== row) changes.pushed = true;
      for (var i = 0; i < span; i += 1) taken[r + ':' + (col + i)] = true;
      changes.push([k.el, 'gridColumn', col + ' / span ' + span], [k.el, 'gridRow', r + ' / span 1']);
      if (r > row) { bands[r - 1] = bands[r - 1] || { top: k.r.top, bottom: k.r.bottom }; }
      // A fixed width wider than the cells would spill out of the grid: the child fills its cells instead.
      if (k.r.width > span * cw + (span - 1) * gap + 1 || k.el.style.width) {
        if (!dry) { remember(k.el, 'width'); remember(k.el, 'maxWidth'); }
        changes.push([k.el, 'width', 'auto'], [k.el, 'maxWidth', '100%']);
      }
    });
    // Each row keeps at least the height it had: a row that is emptied by a drag keeps its space, a row whose content grows grows with it.
    var heights = []; for (var b = 0; b < bands.length; b += 1) heights.push(bands[b] ? Math.max(1, Math.round(bands[b].bottom - bands[b].top)) : 1);
    if (heights.length) changes.splice(5, 0, [container, 'gridTemplateRows', heights.map(function (h) { return 'minmax(' + h + 'px, auto)'; }).join(' ')]);
    return changes;
  }
  // A container becomes a grid the first time something inside it is dragged, when that keeps its content intact: it is written in the
  // site's code (so the change can be saved), it is a real box (not inline, contents, a table or a list of text), and it holds no text
  // of its own between its children (a paragraph with a link in it stays a paragraph).
  function canBecomeGrid(container) {
    if (!container || container.nodeType !== 1 || !container.getAttribute('data-veave-src')) return false;
    var d = getComputedStyle(container).display;
    if (!/^(block|flex|flow-root|inline-block|inline-flex|list-item)$/.test(d)) return false;
    for (var c = container.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return false;
      if (c.nodeType === 1 && c.hasAttribute('data-studio-wrap')) return false;
    }
    return Array.prototype.some.call(container.children, function (k) { return !isAbsolute(k); });
  }
  // What a child had before its box became a grid is kept on it (in the editor only), so Back to flow can give it back.
  function remember(el, prop) {
    var was = {}; try { was = JSON.parse(el.getAttribute('data-studio-grid-was') || '{}') || {}; } catch (err) { was = {}; }
    if (!(prop in was)) { was[prop] = el.style[prop] || ''; el.setAttribute('data-studio-grid-was', JSON.stringify(was)); }
  }
  // The rectangles of a container's children before a change, to compare with afterwards.
  function childRects(container) {
    var out = [];
    Array.prototype.forEach.call(container.children, function (k) { if (!isAbsolute(k) && getComputedStyle(k).display !== 'none') out.push([k, k.getBoundingClientRect()]); });
    return out;
  }
  // After a container became a grid, every child keeps its size and, except the one being dragged, its place. The difference is
  // written relative to the child's own grid area (a width in %, a left margin in %), so it is exact at this screen size and scales with
  // the layout on the others; a vertical difference is a top margin in px. Applied at once; returns the changes with what they replace.
  function settle(before, skip) {
    var out = [];
    function put(el, prop, value) { remember(el, prop); out.push([el, prop, value, el.style[prop] || '']); el.style[prop] = value; }
    function pct(v) { return Math.round(v * 1000) / 1000 + '%'; }
    for (var pass = 0; pass < 2; pass += 1) {
      before.forEach(function (pair) {
        var k = pair[0]; var o = pair[1];
        if (!document.contains(k)) return;
        var grid = gridOf(boxParent(k)); if (!grid) return;
        var area = cellRect(grid, placementOf(grid, k)); var aw = Math.max(1, area.width);
        var r = k.getBoundingClientRect(); var cs = getComputedStyle(k);
        if (Math.abs(r.width - o.width) > 0.5) {
          var extra = cs.boxSizing === 'border-box' ? 0 : num(cs.paddingLeft) + num(cs.paddingRight) + num(cs.borderLeftWidth) + num(cs.borderRightWidth);
          if (cs.justifySelf !== 'start') put(k, 'justifySelf', 'start');
          if (cs.maxWidth !== 'none') put(k, 'maxWidth', 'none');
          put(k, 'width', pct((o.width - extra) / aw * 100));
          r = k.getBoundingClientRect(); cs = getComputedStyle(k);
        }
        // The dragged element keeps its size; where it goes is decided by the drop.
        if (k === skip) return;
        var dx = o.left - r.left; var dy = o.top - r.top;
        if (Math.abs(dx) > 0.5) put(k, 'marginLeft', pct((num(cs.marginLeft) + dx) / aw * 100));
        if (Math.abs(dy) > 0.5) put(k, 'marginTop', Math.round((num(cs.marginTop) + dy) * 10) / 10 + 'px');
      });
    }
    return out;
  }
  // About one column per 96px of width (at least 2), and a gap that grows with the width.
  function gridSizeFor(container) {
    var b = contentBox(container); var w = Math.max(1, b.right - b.left);
    return { columns: Math.max(2, Math.min(12, Math.round(w / 96))), gap: Math.round(Math.max(8, Math.min(24, w / 60))) };
  }
  // The grid a box gets on its first drag: the default size, with more columns (up to 24) when its children would not all keep their
  // own column and row with fewer (two narrow children side by side in a small box need more than its default columns).
  function planFirstGrid(container, dry) {
    var size = gridSizeFor(container);
    for (var n = size.columns; n <= 24; n += 1) {
      var plan = planGrid(container, n, size.gap, true);
      if (!plan.pushed || n === 24) return dry ? plan : planGrid(container, n, size.gap);
    }
    return planGrid(container, size.columns, size.gap, dry);
  }
  // The grid a box will get on its first drag, without changing anything: its column and row tracks, to be drawn before the drag.
  function previewGrid(container) {
    if (!canBecomeGrid(container)) return null;
    var plan = planFirstGrid(container, true);
    var get = function (prop) { var c = plan.filter(function (x) { return x[0] === container && x[1] === prop; })[0]; return c ? c[2] : ''; };
    var n = Number((/repeat\((\d+)/.exec(get('gridTemplateColumns')) || [])[1]) || 1;
    var colGap = num(get('columnGap')); var rowGap = num(get('rowGap'));
    var box = contentBox(container);
    var cw = (box.right - box.left - colGap * (n - 1)) / n;
    var cols = []; for (var i = 0; i < n; i += 1) cols.push({ a: box.left + i * (cw + colGap), b: box.left + i * (cw + colGap) + cw });
    var heights = (get('gridTemplateRows').match(/minmax\(([\d.]+)px/g) || []).map(function (m) { return num(m.replace('minmax(', '')); });
    var rows = []; var at = box.top;
    heights.forEach(function (h) { rows.push({ a: at, b: at + h }); at += h + rowGap; });
    return { el: container, box: box, cols: cols, rows: rows, preview: true };
  }
  // The box whose children are the section's main blocks: the first box below the section that holds more than one of them.
  function mainContainer() {
    var n = root.firstElementChild;
    for (var depth = 0; n && depth < 6; depth += 1) {
      var kids = Array.prototype.filter.call(n.children, function (k) { return !isAbsolute(k) && getComputedStyle(k).display !== 'none' && k.getBoundingClientRect().height > 0; });
      if (kids.length !== 1) return n;
      n = kids[0];
    }
    return n;
  }
  // What a picture's resize handles act on: the frame it fills (a fixed-shape box with the picture covering it, often clipped), or the
  // picture itself when it has no such frame. A frame may also hold absolutely placed things on top of the picture (a caption card).
  function imageBlock(el) {
    if (!el || !/^(IMG|PICTURE|VIDEO)$/.test(el.tagName)) return el;
    var t = el;
    var sized = el; // what is compared with the frame: the picture itself while only inline wrappers (a link around it) are passed
    for (var depth = 0; depth < 5; depth += 1) {
      var p = boxParent(t);
      if (!p || p === root || !p.getAttribute('data-veave-src')) break;
      var kids = Array.prototype.filter.call(p.children, function (k) { return !isAbsolute(k) && getComputedStyle(k).display !== 'none' && (k.offsetWidth > 0 || k === t); });
      // An inline wrapper (<a> around the picture) has no box of its own: it is looked through, to the frame that holds it.
      if (kids.length === 1 && kids[0] === t && getComputedStyle(p).display === 'inline') { t = p; continue; }
      // Layout sizes, not what is on screen: a hover zoom (transform: scale) makes the picture look larger than its frame.
      if (kids.length !== 1 || kids[0] !== t || Math.abs(sized.offsetWidth - p.clientWidth) > 3 || Math.abs(sized.offsetHeight - p.clientHeight) > 3) break;
      t = p; sized = p;
    }
    // A link left as the outermost wrapper is not a frame: the picture itself is what moves then.
    return getComputedStyle(t).display === 'inline' ? el : t;
  }
  // Whether a parent's height comes from its content (it grows with a child that grows) rather than being fixed. Checked by growing the
  // child for a moment.
  function parentGrows(el) {
    var p = boxParent(el); if (!p) return true;
    var before = p.getBoundingClientRect().height; var old = el.style.minHeight;
    el.style.minHeight = (el.getBoundingClientRect().height + 40) + 'px';
    var grew = p.getBoundingClientRect().height > before + 20;
    el.style.minHeight = old;
    return grew;
  }
  // A grid with a new number of columns: children placed past the last column are brought back inside it.
  function planColumns(container, columns) {
    var n = Math.max(1, Math.min(24, Math.round(columns)));
    var changes = [[container, 'gridTemplateColumns', 'repeat(' + n + ', minmax(0, 1fr))']];
    Array.prototype.forEach.call(container.children, function (k) {
      var m = /^\s*(\d+)\s*\/\s*span\s+(\d+)\s*$/.exec(k.style.gridColumn || '');
      if (!m) return;
      var span = Math.min(n, Number(m[2])); var col = Math.min(Number(m[1]), n - span + 1);
      if (col !== Number(m[1]) || span !== Number(m[2])) changes.push([k, 'gridColumn', col + ' / span ' + span]);
    });
    return changes;
  }
  // Free position: the element leaves the flow and keeps exactly where it is, measured from its own parent (which becomes its anchor).
  // Does this ancestor take part in positioning a freely placed child (is it the box left/top are measured from)?
  function makesContainingBlock(n) {
    var cs = getComputedStyle(n);
    return cs.position !== 'static' || (cs.transform && cs.transform !== 'none') || (cs.perspective && cs.perspective !== 'none') || (cs.filter && cs.filter !== 'none') || /paint|layout|strict|content/.test(cs.contain || '') || /transform|filter|perspective/.test(cs.willChange || '');
  }
  function planFree(el, anchorEl) {
    var holder = boxParent(el);
    var changes = [];
    // The element is placed relative to the box the browser will really measure from. With an anchor (the section's content area) the
    // wrappers in between that are only "position: relative" (and hold nothing else positioned) are set to static, so the element can
    // go anywhere in the section; wrappers that do more than that (a transform, positioned children) keep being the anchor.
    var parent = anchorEl && anchorEl !== el && anchorEl.contains(el) ? anchorEl : holder;
    if (parent !== holder) {
      for (var n = holder; n && n !== parent; n = n.parentElement) {
        if (!makesContainingBlock(n)) continue;
        var cs = getComputedStyle(n);
        var plain = cs.position === 'relative' && cs.transform === 'none' && cs.filter === 'none' && cs.perspective === 'none' && !/paint|layout|strict|content/.test(cs.contain || '')
          && !Array.prototype.some.call(n.querySelectorAll('*'), function (k) { return k !== el && !el.contains(k) && getComputedStyle(k).position === 'absolute' && k.offsetParent === n; });
        if (plain) changes.push([n, 'position', 'static']); else { parent = n; break; }
      }
    }
    var r = el.getBoundingClientRect();
    // The page's own grid stays as it is: when the element leaves a CSS grid, the other items keep their cells (they would otherwise flow
    // into the empty one) and the rows keep their sizes.
    var holderGrid = gridOf(holder);
    if (holderGrid) {
      Array.prototype.forEach.call(holder.children, function (k) {
        if (k === el || isAbsolute(k) || getComputedStyle(k).display === 'none' || (k.closest && k.closest('[data-studio-ui]')) || placed(k)) return;
        var css = placementCss(placementOf(holderGrid, k));
        changes.push([k, 'gridColumn', css.gridColumn], [k, 'gridRow', css.gridRow]);
        k.setAttribute('data-studio-free-pin', '');
      });
      var rowsNow = getComputedStyle(holder).gridTemplateRows;
      if (holderGrid.rows.length && rowsNow && rowsNow !== 'none' && !holder.style.gridTemplateRows) { changes.push([holder, 'gridTemplateRows', rowsNow]); holder.setAttribute('data-studio-free-rows', ''); }
    }
    if (getComputedStyle(parent).position === 'static') changes.push([parent, 'position', 'relative']);
    var pb = paddingBox(parent);
    var pw = Math.max(1, pb.right - pb.left);
    var was = {}; ['position', 'left', 'top', 'right', 'bottom', 'width', 'height', 'margin', 'gridColumn', 'gridRow'].forEach(function (p) { was[p] = el.style[p] || ''; });
    el.setAttribute('data-studio-free-was', JSON.stringify(was));
    // An element that names a grid area is positioned inside that area (of the grid around it), not relative to the section: it leaves it.
    var ecs = getComputedStyle(el);
    if (ecs.gridColumnStart !== 'auto' || ecs.gridRowStart !== 'auto' || ecs.gridColumnEnd !== 'auto' || ecs.gridRowEnd !== 'auto') changes.push([el, 'gridColumn', 'auto'], [el, 'gridRow', 'auto']);
    // Taking the element out of the flow must not make its parent shrink (and move, in a centred row): the parent keeps its height.
    var hcs = getComputedStyle(holder);
    var ph = holder.getBoundingClientRect().height - (hcs.boxSizing === 'border-box' ? 0 : num(hcs.paddingTop) + num(hcs.paddingBottom) + num(hcs.borderTopWidth) + num(hcs.borderBottomWidth));
    // (not for a picture or text just added: its own space is not worth keeping, it would stay behind as an empty area)
    if (ph > 0 && !holder.style.minHeight && holder !== root && !el.hasAttribute('data-studio-pending-new')) { changes.push([holder, 'minHeight', Math.round(ph) + 'px']); holder.setAttribute('data-studio-free-minh', ''); }
    changes.push([el, 'position', 'absolute'], [el, 'left', Math.round((r.left - pb.left) / pw * 10000) / 100 + '%'], [el, 'top', Math.round(r.top - pb.top) + 'px'], [el, 'width', Math.round(el.offsetWidth || r.width) + 'px'], [el, 'margin', '0px']);
    // A picture styled "height: 100%" (filling its card) would, once absolute, fill the whole section instead: it keeps its own size.
    if (/^(IMG|PICTURE|VIDEO|CANVAS|SVG|IFRAME)$/i.test(el.tagName) && r.height > 0) changes.push([el, 'height', Math.round(el.offsetHeight || r.height) + 'px']);
    return changes;
  }
  // Back into the flow: what Free position and dragging wrote is taken off again (what the element had before, when that is known).
  function planUnfree(el) {
    var was = null; try { was = JSON.parse(el.getAttribute('data-studio-free-was') || 'null'); } catch (err) { was = null; }
    el.removeAttribute('data-studio-free-was');
    var props = ['position', 'left', 'top', 'right', 'bottom', 'margin'].concat(was ? ['width', 'height', 'gridColumn', 'gridRow'] : []);
    var out = props.map(function (p) { return [el, p, was ? was[p] || '' : '']; });
    // The parent gets its own height back when no other element is freely placed in it.
    var holder = boxParent(el);
    // The cells and rows pinned when the element left its grid are released again (when no other element is freely placed in it).
    if (!Array.prototype.some.call(holder.querySelectorAll('[data-studio-free-was]'), function (n) { return n !== el && boxParent(n) === holder; })) {
      Array.prototype.forEach.call(holder.querySelectorAll('[data-studio-free-pin]'), function (k) { if (k.parentElement === holder) { k.removeAttribute('data-studio-free-pin'); out.push([k, 'gridColumn', ''], [k, 'gridRow', '']); } });
      if (holder.hasAttribute('data-studio-free-rows')) { holder.removeAttribute('data-studio-free-rows'); out.push([holder, 'gridTemplateRows', '']); }
    }
    if (holder.hasAttribute('data-studio-free-minh') && !Array.prototype.some.call(holder.querySelectorAll('[data-studio-free-was]'), function (n) { return n !== el && boxParent(n) === holder; })) { holder.removeAttribute('data-studio-free-minh'); out.push([holder, 'minHeight', '']); }
    return out;
  }
  // New left/top for an absolutely placed element moved by (dx, dy) on screen, kept inside its parent's content box. The values are
  // written in the units the element already uses (a percentage stays a percentage of the anchor's width).
  // The box a freely placed element is measured from and kept inside: its positioned ancestor within the section (else its parent).
  function hostOf(el) { var a = el.offsetParent; return a && a !== root && root.contains(a) ? a : boxParent(el); }
  function planAbsolute(el, start, dx, dy) {
    var host = hostOf(el); var box = paddingBox(host);
    var nx = start.left + dx; var ny = start.top + dy;
    // A box that is as wide as the element (a picture filling its frame) differs from it by a fraction of a pixel: it still fits, and the
    // element must not be allowed out of it (a clipping box would cut off what leaves it, and the picture would vanish).
    nx = Math.max(box.left, Math.min(Math.max(box.left, box.right - start.width), nx));
    ny = Math.max(box.top, Math.min(Math.max(box.top, box.bottom - start.height), ny));
    var anchor = el.offsetParent || document.body;
    var ab = anchor === document.body || anchor === document.documentElement ? { left: -window.scrollX, top: -window.scrollY, right: window.innerWidth, bottom: 0 } : paddingBox(anchor);
    var cs = getComputedStyle(el);
    var leftPct = /%$/.test(el.style.left || '');
    var x = nx - ab.left - num(cs.marginLeft); var y = ny - ab.top - num(cs.marginTop);
    var aw = Math.max(1, ab.right - ab.left);
    return { x: nx, y: ny, left: leftPct ? Math.round(x / aw * 10000) / 100 + '%' : Math.round(x) + 'px', top: Math.round(y) + 'px' };
  }

  window.__studioLayout = { hostOf: hostOf, placementOf: placementOf, trackAt: trackAt, boxParent: boxParent, contentBox: contentBox, paddingBox: paddingBox, gridOf: gridOf, cellsOf: cellsOf, clampPlacement: clampPlacement, cellRect: cellRect, placementCss: placementCss, conflicts: conflicts, infoOf: infoOf, summary: summary, planGrid: planGrid, childRects: childRects, settle: settle, canBecomeGrid: canBecomeGrid, gridSizeFor: gridSizeFor, planFirstGrid: planFirstGrid, previewGrid: previewGrid, mainContainer: mainContainer, imageBlock: imageBlock, parentGrows: parentGrows, planColumns: planColumns, planFree: planFree, planUnfree: planUnfree, planAbsolute: planAbsolute, isAbsolute: isAbsolute };
}
