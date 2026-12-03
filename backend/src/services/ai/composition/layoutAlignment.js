/**
 * Alignment validation on what the browser really rendered (visualReview.PAGE_MEASURE collects `measure.align`; nothing here edits code).
 *
 *   layout-image-distorted    a picture drawn with a different proportion than the file (object-fit fill / none): stretched or squashed
 *   layout-image-crop         a picture of which less than about half is visible (object-fit cover in a very different frame), with the
 *                             default centred position: faces and subjects are cut off
 *   layout-overlap            two content blocks (text, buttons, pictures) of one section lying on top of each other
 *   layout-container-width    sections of one page whose content columns have clearly different widths or left edges (no shared container)
 *   layout-heading-edge       left-aligned headings that start at clearly different horizontal positions from section to section
 *   layout-section-spacing    vertical padding that jumps from section to section without the layout asking for it
 * The layouts are NOT forced to be the same: centred, split and full-bleed sections are each judged by their own alignment. Only a
 * departure that no layout would intend is reported, with the numbers and the correction.
 */
const num = (name, fallback) => { const value = Number.parseFloat(process.env[name]); return Number.isFinite(value) ? value : fallback; };
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0; };
const tolerance = () => ({
  distortion: num('ALIGN_DISTORTION', 0.08), visibleMin: num('ALIGN_VISIBLE_MIN', 0.45), edge: num('ALIGN_EDGE_PX', 28), width: num('ALIGN_WIDTH_PX', 96), spacing: num('ALIGN_SPACING_RATIO', 2.6)
});

function evaluateAlignment(align, viewport = 'desktop', { pageName = '', route = '/', vw = 0 } = {}) {
  if (!align) return [];
  const limit = tolerance();
  const where = `${pageName ? `${pageName} page (${route})` : route} at ${viewport} width`;
  const issues = [];
  const add = (kind, severity, heading, message) => issues.push({ kind, severity, viewport, route, heading: heading || '', message });

  // Pictures: proportion and crop.
  for (const image of align.images || []) {
    const natural = image.naturalWidth / image.naturalHeight;
    const drawn = image.width / image.height;
    const name = String(image.src).split('/').pop().split('?')[0];
    const heading = image.heading;
    if (['fill', '', 'none'].includes(image.fit) || !image.fit) {
      const error = Math.abs(drawn / natural - 1);
      if (image.fit !== 'none' && error > limit.distortion) {
        add('layout-image-distorted', 'blocking', heading, `On the ${where} the picture ${name}${heading ? ` in "${heading}"` : ''} is drawn ${Math.round(image.width)}x${Math.round(image.height)} but the file is ${image.naturalWidth}x${image.naturalHeight}, so it is stretched by ${Math.round(error * 100)}%. Give the <img> object-cover (or object-contain for a logo) with a fixed aspect-ratio frame (for example aspect-[4/3]) and w-full, and never set both a width and a height without object-fit.`);
      }
    } else if (image.fit === 'cover') {
      const visible = Math.min(drawn / natural, natural / drawn);
      const centred = /^50(?:\.0+)?% 50(?:\.0+)?%$/.test(image.position) || image.position === 'center center';
      if (visible < limit.visibleMin && centred) {
        add('layout-image-crop', 'advisory', heading, `On the ${where} only ${Math.round(visible * 100)}% of the picture ${name}${heading ? ` in "${heading}"` : ''} is visible (${image.naturalWidth}x${image.naturalHeight} shown in a ${Math.round(image.width)}x${Math.round(image.height)} frame, centred). Change the frame to a proportion closer to the picture, or set object-position (object-top for portraits and people, object-center for scenes) so the subject is not cut off.`);
      }
    }
  }

  // Overlaps of content blocks.
  for (const overlap of align.overlaps || []) {
    add('layout-overlap', overlap.share >= 40 ? 'blocking' : 'advisory', overlap.heading, `On the ${where} ${overlap.a} and ${overlap.b} overlap by ${overlap.share}% of the smaller one${overlap.heading ? ` in "${overlap.heading}"` : ''}. Put them in a grid or flex layout with a gap (and no negative margins or fixed heights that make one run into the other); only intentional overlays may be absolutely positioned.`);
  }

  // Containers: content columns of the sections share a width and a left edge, unless a section is deliberately full-bleed or centred and narrower.
  const sections = (align.sections || []).filter((section) => section.width >= 240);
  if (viewport !== 'mobile' && sections.length >= 3) {
    const lefts = sections.map((section) => section.left);
    const widths = sections.map((section) => section.width);
    const typicalLeft = median(lefts);
    const typicalWidth = median(widths);
    const off = sections.filter((section) => section.boxWidth > 0 && Math.abs(section.left - typicalLeft) > limit.width && Math.abs((section.left + section.right) / 2 - (typicalLeft + typicalWidth / 2)) > limit.width && section.width < section.boxWidth * 0.97);
    const wide = sections.filter((section) => section.width > typicalWidth + limit.width * 2 && section.width >= section.boxWidth * 0.97 && section.boxWidth <= (vw || 99999) && false);
    for (const section of [...off, ...wide].slice(0, 3)) {
      add('layout-container-width', 'advisory', section.heading, `On the ${where} the content of "${section.heading || 'a section'}" spans x=${section.left}..${section.right} (${section.width}px) while the page's other sections sit at x=${typicalLeft}..${typicalLeft + typicalWidth} (${typicalWidth}px). Use the same centred container (mx-auto max-w-* with the same horizontal padding) as the other sections unless this section is deliberately full-bleed.`);
    }
  }

  // Headings: left-aligned headings start at the same x unless their section is centred or a split layout puts them in another column.
  const lefts = (align.headings || []).filter((heading) => heading.align === 'left' || heading.align === 'start').map((heading) => heading.left);
  if (viewport !== 'mobile' && lefts.length >= 4) {
    const typical = median(lefts);
    const modal = lefts.filter((left) => Math.abs(left - typical) <= limit.edge).length;
    if (modal / lefts.length >= 0.6) {
      for (const heading of (align.headings || []).filter((item) => (item.align === 'left' || item.align === 'start') && Math.abs(item.left - typical) > limit.edge * 3 && item.left < typical).slice(0, 2)) {
        add('layout-heading-edge', 'advisory', heading.text, `On the ${where} the heading "${heading.text}" starts at x=${heading.left} while the page's headings start at x=${typical}. Give its section the same container and horizontal padding as the others (or centre every heading of that section).`);
      }
    }
  }

  // Vertical rhythm.
  const pads = (align.sections || []).filter((section) => section.height > 160).map((section) => section.paddingTop + section.paddingBottom).filter((value) => value > 0);
  if (pads.length >= 4) {
    const typical = median(pads);
    for (const section of (align.sections || []).filter((item) => item.height > 160 && typical && (item.paddingTop + item.paddingBottom) > typical * limit.spacing && item.paddingTop + item.paddingBottom > 200).slice(0, 2)) {
      add('layout-section-spacing', 'advisory', section.heading, `On the ${where} "${section.heading || 'a section'}" has ${Math.round(section.paddingTop + section.paddingBottom)}px of vertical padding while the page's sections use about ${Math.round(typical)}px. Use the same section padding scale (for example py-16 md:py-24) throughout.`);
    }
  }
  return issues;
}

module.exports = { evaluateAlignment, tolerance };
