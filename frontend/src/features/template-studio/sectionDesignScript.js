/**
 * Group styling for the Section Edit window's Design tab. Runs in the sandboxed frame (it is turned into text like the other editing
 * scripts, so it must not use anything from outside the function).
 *
 * The Design tab needs "all headings", "all buttons", "all pictures" of the section to change together (colour, picture fit, corner radius).
 * Each element of a group is changed through the editor's own `apply-visual-style` message, so it behaves exactly like a style set on a
 * selected element: it shows at once, tablet and mobile keep their own values, it is part of undo, and Save writes it into the page code.
 *
 *   design-group-style { group, property, value, breakpoint }  change every element of the group
 *   design-group-read                                         report what the groups look like now (design-group-state)
 */
export function sectionDesignScript() {
  var root = document.getElementById('studio-edit-root');
  if (!root) return;
  var counter = 0;
  var SELECTORS = { headings: 'h1,h2,h3,h4,h5,h6', text: 'p,li,blockquote', buttons: 'button,[role="button"],a', images: 'img', gallery: '[data-image-grid],[data-image-extra]' };

  function visible(el) { var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
  function looksLikeButton(el) {
    if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') return true;
    if (el.tagName !== 'A') return false;
    var cs = window.getComputedStyle(el);
    var bg = cs.backgroundColor;
    var filled = bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)';
    var outlined = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none';
    return Boolean(filled || outlined);
  }
  function targets(group) {
    var list = Array.prototype.slice.call(root.querySelectorAll(SELECTORS[group] || 'nothing'));
    if (group === 'buttons') list = list.filter(looksLikeButton);
    if (group === 'text') list = list.filter(function (el) { return !el.querySelector('p,li,blockquote'); });
    return list.filter(function (el) { return group === 'gallery' || visible(el) || el.tagName === 'IMG'; });
  }
  function idOf(el) {
    var id = el.getAttribute('data-studio-vid');
    if (!id) { id = 'vd' + (++counter); el.setAttribute('data-studio-vid', id); }
    return id;
  }
  function hex(css) {
    var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(css || '');
    if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return '';
    return '#' + [m[1], m[2], m[3]].map(function (n) { var h = Number(n).toString(16); return h.length < 2 ? '0' + h : h; }).join('');
  }
  function describe(group) {
    var list = targets(group);
    if (!list.length) return null;
    var cs = window.getComputedStyle(list[0]);
    if (group === 'images') {
      var img = list[0];
      var box = img.getBoundingClientRect();
      return { count: list.length, fit: cs.objectFit === 'contain' ? 'contain' : 'cover', radius: Math.round(parseFloat(cs.borderTopLeftRadius) || 0), ratio: cs.aspectRatio && !/^auto/.test(cs.aspectRatio) ? cs.aspectRatio : '', width: Math.round(box.width) };
    }
    if (group === 'gallery') return { count: list.length, gap: Math.round(parseFloat(cs.columnGap) || parseFloat(cs.gap) || 0) };
    if (group === 'buttons') return { count: list.length, color: hex(cs.color), background: hex(cs.backgroundColor), radius: Math.round(parseFloat(cs.borderTopLeftRadius) || 0) };
    return { count: list.length, color: hex(cs.color) };
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d) return;
    if (d.type === 'design-group-read') {
      var state = {};
      Object.keys(SELECTORS).forEach(function (group) { var info = describe(group); if (info) state[group] = info; });
      window.parent.postMessage({ type: 'design-group-state', state: state }, '*');
    } else if (d.type === 'design-group-style' && SELECTORS[d.group] && typeof d.property === 'string') {
      var list = targets(d.group);
      list.forEach(function (el) {
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'apply-visual-style', elementId: idOf(el), property: d.property, value: d.value, breakpoint: d.breakpoint || undefined } }));
      });
    }
  });
}
