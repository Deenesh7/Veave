/** Shared steps that turn the drafts of any engine into the items of a page: ids, the heading each belongs to, captions, statistics. */
const { makeItem, oneLine, detectStat, plausibleStat } = require('./common');

const overlap = (a, b) => (a && b ? Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1])) : 0);
const area = (a) => (a ? Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]) : 0);
const iou = (a, b) => { const inter = overlap(a, b); return inter ? inter / (area(a) + area(b) - inter) : 0; };

/** Each picture gets the caption right under it (or above it, for a table or figure with a title line). */
function linkCaptions(items) {
  for (const image of items.filter((entry) => (entry.type === 'image' || entry.type === 'chart' || entry.type === 'diagram') && entry.bbox && !entry.caption)) {
    const caption = items.find((entry) => entry.type === 'caption' && !entry.forImage && entry.bbox && entry.bbox[1] >= image.bbox[3] - 0.015 && entry.bbox[1] - image.bbox[3] < 0.09 && Math.min(entry.bbox[2], image.bbox[2]) - Math.max(entry.bbox[0], image.bbox[0]) > 0.05);
    if (caption) { image.captionId = caption.id; image.caption = caption.text; caption.forImage = image.id; }
  }
}

/** Drafts (type, text, bbox, ...) -> items with ids, section links, captions and statistics. Order is kept (reading order). */
function buildItems(pageNumber, drafts, { engine, method = 'text-layer' } = {}) {
  const items = [];
  let heading = null;
  let seq = 0;
  for (const draft of drafts) {
    let fields = { ...draft };
    if (fields.type === 'paragraph' && !fields.forImage) {
      const stat = plausibleStat(detectStat(fields.text));
      if (stat) fields = { ...fields, type: 'stat', value: stat.value, label: stat.label };
    }
    seq += 1;
    const item = makeItem(pageNumber, seq, { engine, method, ...fields, ...(heading && fields.type !== 'heading' && fields.type !== 'metadata' && fields.type !== 'link' && !fields.under ? { under: heading.id } : {}) });
    if (item.type === 'heading') heading = item;
    items.push(item);
  }
  linkCaptions(items);
  return items;
}

module.exports = { buildItems, linkCaptions, iou, overlap, area };
