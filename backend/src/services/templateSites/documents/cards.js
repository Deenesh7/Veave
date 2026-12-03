/**
 * Pictures with their words: when a selection holds several named pictures (equipment, people, places, products...), each picture and the text
 * that belongs to it become ONE card, and the cards are added one after another. The text of a picture is found by its name: a table row, a list
 * line or a caption that carries the same words, else the paragraph right after it. Nothing is invented: a card with no text has only its name.
 */
const { oneLine } = require('./common');

const norm = (value) => oneLine(value, 400).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tokens = (value) => new Set(norm(value).split(' ').filter((word) => word.length > 2));
const share = (a, b) => {
  const left = tokens(a); const right = tokens(b);
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const word of left) if (right.has(word)) hit += 1;
  return hit / Math.min(left.size, right.size);
};
const MATCH = 0.6;
const ICON_SIZE = Number.parseInt(process.env.DOCUMENT_ICON_SIZE, 10) || 320; // a picture this small is an icon, not a card
const MIN_CARDS = Number.parseInt(process.env.DOCUMENT_CARDS_MIN, 10) || 3;
const MAX_CARDS = Number.parseInt(process.env.DOCUMENT_CARDS_MAX, 10) || 60;

const FILE_NAME = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?)$|^(img|image|picture|media)[\\/_-]?\d*$/i;
/** A name is words; a file name ("preencoded.png", "img/cover.jpg") is not a name. */
const nameOf = (item) => {
  for (const value of [item.caption, item.alt, item.title, item.description]) {
    const text = oneLine(value || '', 160);
    if (text && !FILE_NAME.test(text) && /\p{L}{2}/u.test(text)) return text;
  }
  return '';
};

/** Selected entries -> { intro, cards } or null when the selection is not "pictures with names". */
function buildCards(entries, sizes = {}) {
  const sizeOf = (item) => sizes[item.imageId] || { width: item.width || 0, height: item.height || 0 };
  const isIcon = (item) => { const { width, height } = sizeOf(item); return width > 0 && height > 0 && Math.max(width, height) <= ICON_SIZE; };
  const images = entries.filter(({ item }) => item.imageId && nameOf(item) && !isIcon(item) && !(item.flags || []).includes('full-page-scan') && !(item.flags || []).includes('site-chrome'));
  if (images.length < MIN_CARDS) return null;
  const consumed = new Set(); // item ids (whole items) and `${id}#row` / `${id}#line` markers
  const tableRows = new Map(); // table id -> Set of rows used
  const listLines = new Map();
  const used = (map, id, at) => { if (!map.has(id)) map.set(id, new Set()); map.get(id).add(at); };
  const cards = [];
  images.slice(0, MAX_CARDS).forEach((entry, index) => {
    const { item, page } = entry;
    const title = nameOf(item);
    const own = [entry];
    let text = '';
    // A caption belongs to its picture (and is its name when the picture has none of its own).
    for (const other of entries) if (other.item.forImage === item.id || (item.captionId && other.item.id === item.captionId)) { own.push(other); consumed.add(other.item.id); }
    // A row of a table whose first words are the picture's name.
    for (const { item: other } of entries) {
      if (text || other.type !== 'table' || !other.rows?.length) continue;
      const header = other.headerRow !== false ? other.rows[0] : null;
      other.rows.forEach((row, at) => {
        if (text || (header && at === 0)) return;
        if (tableRows.get(other.id)?.has(at)) return;
        if (share(title, row[0] || '') >= MATCH || share(title, row.join(' ')) >= 0.8) {
          const rest = row.slice(1).map((cell, k) => (header && header[k + 1] ? `${oneLine(header[k + 1], 40)}: ${oneLine(cell, 300)}` : oneLine(cell, 300))).filter(Boolean);
          text = rest.length === 1 && header && header.length === 2 ? oneLine(row[1], 500) : rest.join('. ');
          used(tableRows, other.id, at);
        }
      });
    }
    // A line of a list that carries the name.
    if (!text) for (const { item: other } of entries) {
      if (text || !other.listItems?.length) continue;
      other.listItems.forEach((line, at) => {
        if (text || listLines.get(other.id)?.has(at)) return;
        if (share(title, line) >= MATCH) { text = oneLine(line.replace(new RegExp(`^\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:\\-–—]*\\s*`, 'i'), ''), 500) || ''; used(listLines, other.id, at); }
      });
    }
    // Else the paragraph that follows the picture on its page, before the next picture.
    if (!text) {
      const at = entries.indexOf(entry);
      for (let k = at + 1; k < entries.length; k += 1) {
        const next = entries[k];
        if (next.page !== page || next.item.imageId || next.item.type === 'heading') break;
        if (next.item.type === 'paragraph' && !consumed.has(next.item.id) && next.item.text.length >= 20 && next.item.text.length <= 600) { text = oneLine(next.item.text, 500); consumed.add(next.item.id); own.push(next); break; }
      }
    }
    cards.push({ index, imageItemId: item.id, imageId: item.imageId, title, alt: oneLine(item.alt || title, 200), text, width: sizeOf(item).width, height: sizeOf(item).height, page: page.number, itemIds: own.map(({ item: part }) => part.id), entries: own });
  });
  const cardItems = new Set(cards.flatMap((card) => card.itemIds));
  // What is left over (the heading, the introduction, tables and lists that are not card text) is the section's own words.
  const intro = entries.filter(({ item }) => {
    if (cardItems.has(item.id) || consumed.has(item.id)) return false;
    if (item.imageId && images.some(({ item: image }) => image.imageId === item.imageId)) return false;
    if (item.type === 'table' && tableRows.has(item.id)) return false;
    if (item.listItems?.length && listLines.has(item.id)) return false;
    return true;
  });
  return { intro, cards };
}

module.exports = { buildCards, nameOf, share, MIN_CARDS, MAX_CARDS };
