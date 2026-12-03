/**
 * Turns what the owner selected from a document into work for the page writer: related pieces stay together (a heading, its text, its
 * pictures and their captions, its table), the pieces are split into a few parts when the selection is large, and every part gets its own
 * instruction. The parts are run one after another (a queue): each part is written onto the page the earlier parts already changed.
 */
const { oneLine } = require('./common');

const MAX_STEPS = Number.parseInt(process.env.DOCUMENT_QUEUE_MAX_STEPS, 10) || 6;
const STEP_CHARS = Number.parseInt(process.env.DOCUMENT_QUEUE_STEP_CHARS, 10) || 9000;
const pad = (n) => String(n).padStart(2, '0');

const weight = ({ item }) => (item.text ? item.text.length : 0) + (item.rows ? JSON.stringify(item.rows).length : 0) + (item.listItems ? item.listItems.join(' ').length : 0) + (item.imageId ? 300 : 0) + 60;

/**
 * Selected items (in document order, as { page, item }) -> groups [{ label, entries }]. A group is one heading with everything selected
 * under it; pieces with no heading are grouped by page; links and headers go with the group of their page. Small neighbours are merged and the
 * number of groups is limited, so the queue stays short.
 */
function groupSelection(entries) {
  const groups = [];
  const byKey = new Map();
  const keyOf = ({ page, item }) => (item.type === 'heading' ? `h:${item.id}` : item.under ? `h:${item.under}` : `p:${page.number}`);
  const labelOf = ({ page, item }) => (item.type === 'heading' ? item.text : `${page.kind === 'slide' ? 'Slide' : page.kind === 'sheet' ? 'Sheet' : 'Page'} ${page.number}`);
  let last = null;
  for (const entry of entries) {
    const loose = ['link', 'metadata'].includes(entry.item.type);
    let key = keyOf(entry);
    // A heading that is not itself selected still names the group of the items under it.
    if (loose && last && last.page === entry.page.number) key = last.key;
    let group = byKey.get(key);
    if (!group) {
      const heading = entry.item.type === 'heading' ? entry.item : entries.find((other) => other.item.id === entry.item.under)?.item || entry.page.items.find((other) => other.id === entry.item.under);
      group = { key, label: oneLine(heading?.text || labelOf(entry), 80), entries: [], page: entry.page.number };
      byKey.set(key, group);
      groups.push(group);
    }
    group.entries.push(entry);
    if (!loose) last = { key, page: entry.page.number };
  }
  const size = (group) => group.entries.reduce((sum, entry) => sum + weight(entry), 0);
  // Tiny groups (one short piece, no picture) join the group before them; then the smallest neighbours join until the queue is short enough.
  const merged = [];
  for (const group of groups) {
    const previous = merged[merged.length - 1];
    const tiny = group.entries.length <= 1 && !group.entries.some(({ item }) => item.imageId) && size(group) < 400;
    if (previous && tiny && size(previous) + size(group) <= STEP_CHARS) { previous.entries.push(...group.entries); previous.label = previous.label; continue; }
    merged.push(group);
  }
  while (merged.length > MAX_STEPS) {
    let best = 0; let bestSize = Infinity;
    for (let i = 0; i + 1 < merged.length; i += 1) { const total = size(merged[i]) + size(merged[i + 1]); if (total < bestSize) { bestSize = total; best = i; } }
    merged.splice(best, 2, { key: merged[best].key, label: `${merged[best].label} and ${merged[best + 1].label}`.slice(0, 90), entries: [...merged[best].entries, ...merged[best + 1].entries], page: merged[best].page });
  }
  // A group that is far too large for one change is cut by its pieces, in order.
  const out = [];
  for (const group of merged) {
    if (size(group) <= STEP_CHARS * 1.6 || group.entries.length < 2) { out.push(group); continue; }
    let part = { ...group, entries: [] }; let n = 1;
    for (const entry of group.entries) {
      if (part.entries.length && size(part) + weight(entry) > STEP_CHARS) { out.push(part); n += 1; part = { ...group, label: `${group.label} (${n})`, entries: [] }; }
      part.entries.push(entry);
    }
    if (part.entries.length) out.push(part);
  }
  return out.map((group, index) => ({ index, label: group.label || `Part ${index + 1}`, itemIds: group.entries.map(({ item }) => item.id), pages: [...new Set(group.entries.map(({ page }) => page.number))], entries: group.entries }));
}

/** A picture file used by several selected items is taken once (the first time); the pieces around it stay. Returns { entries, dropped }. */
function dedupeEntries(entries) {
  const seen = new Set();
  const kept = [];
  let dropped = 0;
  for (const entry of entries) {
    const id = entry.item.imageId;
    if (id && seen.has(id)) { dropped += 1; continue; }
    if (id) seen.add(id);
    kept.push(entry);
  }
  return { entries: kept, dropped };
}

/**
 * What the pieces of one part ARE, from their structure only, so the writer can pick a presentation that suits them (a card for each thing
 * that has a picture and a name, a table for rows, a strip for figures). A suggestion, never an order.
 */
function presentationHint(group) {
  const items = group.entries.map(({ item }) => item);
  const count = (test) => items.filter(test).length;
  const pictures = count((item) => item.imageId);
  const named = items.filter((item) => item.imageId && (item.caption || item.alt)).length;
  const figures = count((item) => item.type === 'stat');
  const tables = count((item) => item.type === 'table' || item.type === 'chart');
  const lists = count((item) => item.type === 'list');
  const text = count((item) => ['paragraph', 'quote'].includes(item.type));
  const hints = [];
  if (pictures >= 3 && named >= pictures - 1) hints.push(`${pictures} pictures that each have a name: a responsive grid of cards, one card per picture (the whole picture, then its name, then a one or two line description and, when the source gives them, its key details as small labels)`);
  else if (pictures >= 2) hints.push(`${pictures} pictures: a gallery or a pictured card grid`);
  else if (pictures === 1 && text >= 1) hints.push('one picture with text: an image and text split, picture on one side');
  if (figures >= 3) hints.push(`${figures} figures: a figures strip (big number, small label)`);
  if (tables) hints.push(`${tables} table(s): a responsive table that scrolls sideways on a phone`);
  if (lists && !pictures) hints.push('lists: feature cards or a tidy list with icons or numbers');
  if (!hints.length) hints.push('text: a heading, a short introduction and well-spaced paragraphs');
  return hints.join('; ');
}

const rangeOf = (numbers) => {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts = []; let start = sorted[0]; let prev = start;
  for (const n of [...sorted.slice(1), null]) { if (n === prev + 1) { prev = n; continue; } parts.push(start === prev ? `${start}` : `${start}-${prev}`); start = n; prev = n; }
  return parts.join(', ');
};

/**
 * The instruction of one part. The owner's own words come first and rule; the part says where in the page the content goes (one section, a
 * new section, or wherever it fits) and what the earlier parts already did.
 */
function stepInstruction({ docName, unit, group, groups, note = '', section = null, mode = 'append', already = 0 }) {
  const total = groups.length;
  const earlier = groups.slice(0, group.index).map((g) => `"${g.label}"`);
  const lead = section && section.number ? `In section ${pad(section.number)} ("${String(section.name).replace(/"/g, "'")}"): ` : '';
  // Only the first part may replace the page; the parts after it add to what the first part built.
  const replacing = mode === 'replace' && group.index === 0 && !(section && (section.number || section.mode === 'new'));
  const where = section?.mode === 'new'
    ? 'Add it as a NEW section after the existing sections (before the footer), built with the site\'s own components, spacing and typography. Do not change any existing section.'
    : section && section.number
      ? 'Put it into this section only, extending or reorganising what is in it; every other section stays exactly as it is, character for character.'
      : replacing
        ? 'Rewrite the whole page from this content: replace the page\'s current sections with sections built from it, and drop the old content this replaces. Keep the site\'s menu, footer, theme and routes, and keep the page\'s file and its default export.'
        : mode === 'replace'
          ? 'Add this part to the page the earlier parts rebuilt, after what they made; leave what they made as it is.'
          : 'Add this part as ONE section (a new section built in the site\'s style, or an extension of the single existing section that is about the same topic). Do not spread it over several sections and leave every other section exactly as it is.';
  const part = total > 1 ? ` This is part ${group.index + 1} of ${total} ("${group.label}").${earlier.length ? ` Earlier parts already added: ${earlier.join(', ')}. Keep what they added, build on it, and do not repeat it.` : ''}` : '';
  const owner = oneLine(note, 1500);
  const repeat = already ? ` ${already} of these pictures ${already === 1 ? 'is' : 'are'} already on the page (marked "already on this page" in the content): update the section that shows ${already === 1 ? 'it' : 'them'} with the new text instead of adding a second copy, and do not repeat a picture anywhere.` : '';
  const design = `Think about the design before you write code: decide what each thing in the content IS and choose the component that serves it (${presentationHint(group)}). Make it look professional: a clear heading with a short introduction, consistent card styling taken from the site (its radius, border, surface and text classes), generous spacing, a responsive grid (1 column on a phone, 2 to 4 on larger screens), a calm hover state, and nothing crowded. Show every picture WHOLE: keep its own proportions (set the frame to the picture's real width and height, object-contain on a neutral surface), never crop it with object-cover, and use each picture file once on the page.`;
  const code = 'Write it as a careful senior front-end developer would: reuse the site\'s existing components, classes and design tokens; keep the data in one array of records rendered with .map and a unique stable key; declare nothing that is not used; keep it accessible (real alt text, headings in order, landmarks); prefer a short heading and summary to pasting long text, but never change a fact.';
  return `${lead}${owner ? `My request: ${owner}\n\n` : ''}Use the content I selected from the document "${docName}" (${unit} ${rangeOf(group.pages)}) as the source material for this page.${part} ${where}${repeat} ${design} ${code} The selected content is given below as SOURCE DOCUMENT CONTENT.`.slice(0, 3950);
}

/**
 * The instruction of the FIRST step of a card queue: the AI designs the section and writes the first card; every other card is added to the
 * same data array by code afterwards (one picture with its name and text each, in order).
 */
function cardsInstruction({ docName, unit, intro, first, cardCount, note = '', section = null, mode = 'append', pages = [] }) {
  const lead = section && section.number ? `In section ${pad(section.number)} ("${String(section.name).replace(/"/g, "'")}"): ` : '';
  const replacing = mode === 'replace' && !(section && (section.number || section.mode === 'new'));
  const where = section?.mode === 'new'
    ? 'Add it as a NEW section after the existing sections (before the footer). Do not change any existing section.'
    : section && section.number
      ? 'Put it into this section only; every other section stays exactly as it is.'
      : replacing
        ? 'Rewrite the whole page around this section: replace the page\'s current sections, keep the site\'s menu, footer, theme and routes, and keep the page\'s file and its default export.'
        : 'Add it as ONE new section (or extend the single existing section about the same topic); leave every other section exactly as it is.';
  const owner = oneLine(note, 1500);
  const record = `{ id, src: "${first.path}", alt: ${JSON.stringify(first.alt)}, title: ${JSON.stringify(first.title)}, text: ${JSON.stringify(first.text || '')}, width: ${first.width || 0}, height: ${first.height || 0} }`;
  return `${lead}${owner ? `My request: ${owner}\n\n` : ''}Build ONE showcase section of ${cardCount} cards from the document "${docName}" (${unit} ${rangeOf(pages)}): each card is one picture with its name and its own text. In this step write the section (a heading and a short introduction, from the source material when it has them) and the FIRST card only: ${record}. The other ${cardCount - 1} cards are added to the same data array by code when you finish, so: keep ALL cards in ONE top-level array of records with exactly these fields (id, src, alt, title, text, width, height); render it with .map and a unique key; never write a card by hand in the JSX; design the grid for many cards. ${where} Design: a grid of 1 column on a phone, 2 on a tablet and 3 to 4 on a desktop (grid gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4), a card in the site's own surface, border, radius and text tokens, a picture frame of one fixed, roomy ratio for every card (aspect-[4/3], so the cards line up) with the picture inside it at h-full w-full object-contain on a soft surface with padding (the whole picture, never cropped, never stretched), the name as a heading, the text in two to four lines, a calm hover (shadow and a small lift). If a card has no text, show only its name: never invent text. Write it as a careful senior front-end developer would: reuse the site's components, nothing declared that is not used, accessible alt text and heading order. The source material is given below as SOURCE DOCUMENT CONTENT.`.slice(0, 3950);
}

/** One more card, for the case that adding it by code is not possible: the AI adds the record to the existing array. */
function oneCardInstruction({ docName, card, index, total, section = null }) {
  const lead = section && section.number ? `In section ${pad(section.number)} ("${String(section.name).replace(/"/g, "'")}"): ` : '';
  return `${lead}Add ONE more card to the showcase section that is already on the page (card ${index + 1} of ${total}, from the document "${docName}"): a new record in the same data array, { src: "${card.path}", alt: ${JSON.stringify(card.alt)}, title: ${JSON.stringify(card.title)}, text: ${JSON.stringify(card.text || '')}, width: ${card.width || 0}, height: ${card.height || 0} }, with the same fields as the other records. Keep every other card and section exactly as they are, show the whole picture (object-contain), and do not invent text.`.slice(0, 3000);
}

module.exports = { cardsInstruction, oneCardInstruction, groupSelection, stepInstruction, dedupeEntries, presentationHint, rangeOf, MAX_STEPS };
