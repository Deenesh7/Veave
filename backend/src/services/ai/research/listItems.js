/**
 * The independent items of a list a verified finding states ("IISc lists BS (Research), BTech, MTech, ... and PhD programmes";
 * "seven divisions: Biological Sciences, Chemical Sciences, Electrical, Electronics and Computer Sciences, ...").
 *
 * A finding is one claim with one quote, but a list in it is several things, and a website shows each of them (a card per programme, a row
 * per division). The knowledge base makes one record per item from what this module returns.
 *
 * Nothing is guessed:
 * - Only a real enumeration is split: three or more short, comma-separated entries after a list cue (a colon, "includes", "such as",
 *   "lists", "offers" ...). Prose ("it teaches science, and its campus is green") is never split: an entry that reads like a sentence
 *   cancels the split.
 * - Every item must be on the page the finding was verified against. A name that itself holds a comma or an "and" ("Electrical,
 *   Electronics and Computer Sciences"; "Physical and Mathematical Sciences") is kept whole when the page shows it as one entry (a list
 *   item, heading, link or table cell), and split only when the page shows its parts as separate entries.
 * - An entry the page does not show is not an item (it is reported as unmatched, never recorded). Too few matches cancel the split.
 */
const squash = (value) => String(value || '').toLowerCase().replace(/[\u2018\u2019\u201C\u201D"'`´]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// A list starts after one of these (the last one before the first comma). Weak words ("in", "as", "has") are not cues: "located in
// Bengaluru, Karnataka, India" is an address, not three things.
const CUE = /(?::\s+|\b(?:includ(?:e|es|ing)|such as|namely|compris(?:e|es|ing)|consists? of|lists?|listed|offers?|offering|provides?|are|were)\s+)/gi;
// An entry that reads like a sentence, not a name.
const PROSE = /\b(?:is|are|was|were|has|have|had|will|would|can|could|should|which|who|that|it|its|they|their|we|our)\b/i;
// "other programmes", "etc.", "and more": the end of a list, not an item.
const TAIL = /^(?:other|others|etc|and more|more|many more|several others?|various)\b/i;
const MAX_ITEMS = 60;

/*
 * Navigation and interface wording is not a thing a website shows as a record: "Research Highlights", "Featured Research", "About Us",
 * "Explore More", "Academics". An entry made only of such words (site-section names, calls to action, generic plurals) is a label.
 * Names are not: "Biological Sciences", "BTech", "Integrated PhD", "Tata IISc Medical School" each have a word of their own.
 */
const UI_WORDS = new Set(['about', 'us', 'home', 'contact', 'more', 'explore', 'read', 'view', 'all', 'see', 'click', 'here', 'learn', 'know', 'go', 'back', 'top', 'next', 'previous',
  'featured', 'highlights', 'highlight', 'quick', 'links', 'link', 'login', 'log', 'in', 'sign', 'search', 'menu', 'overview', 'resources', 'downloads', 'download', 'gallery', 'media',
  'news', 'events', 'event', 'updates', 'announcements', 'notices', 'careers', 'sitemap', 'faq', 'faqs', 'help', 'portal', 'apply', 'now', 'online', 'information', 'info', 'details',
  'research', 'academics', 'academic', 'admissions', 'admission', 'people', 'students', 'student', 'faculty', 'alumni', 'campus', 'life', 'institute', 'university', 'college',
  'departments', 'department', 'divisions', 'division', 'centres', 'centers', 'programmes', 'programs', 'courses', 'positions', 'publications', 'facilities', 'accolades', 'colloquia',
  'patenting', 'awards', 'achievements', 'initiatives', 'activities', 'services', 'offices', 'administration', 'governance', 'committees', 'policies', 'reports', 'documents',
  'the', 'and', 'of', 'for', 'our', 'your', 'a', 'an', 'to', 'at', 'with', 'new', 'latest', 'other', 'general', 'continuing', 'education']);
/** An entry made only of navigation / interface / generic section words. */
function isNavigationLabel(item) {
  const words = squash(item).split(' ').filter(Boolean);
  return words.length > 0 && words.every((word) => UI_WORDS.has(word));
}
/**
 * Keeps the meaningful items of a list: drops navigation / interface labels. A list that is mostly such labels is no list of things at all
 * (a menu copied into a sentence): nothing is kept. Being a menu link is NOT enough to drop an item: a university's menu lists its real
 * programmes and divisions too; only the wording decides.
 * @returns {{ items, dropped }}
 */
function meaningfulItems(items) {
  const dropped = items.filter((item) => isNavigationLabel(item));
  const kept = items.filter((item) => !dropped.includes(item));
  if (dropped.length * 2 >= items.length) return { items: [], dropped: items };
  return { items: kept, dropped };
}

/** A paren- and quote-aware split on commas and semicolons. */
function segments(text) {
  const out = [];
  let depth = 0; let current = '';
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    if ((char === ')' || char === ']') && depth) depth -= 1;
    if (!depth && (char === ',' || char === ';')) { out.push(current); current = ''; continue; }
    current += char;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

/** The entries a page shows on their own: list items, headings, links, table cells, short lines. Normalised. */
function pageUnits(page) {
  const units = new Set();
  const add = (value) => { const text = squash(value); if (text && text.length <= 160) units.add(text); };
  for (const line of String(page?.text || '').split('\n')) add(line.replace(/^\s*(?:[-*•]|#+)\s*/, ''));
  for (const heading of page?.headings || []) add(heading.text);
  for (const link of page?.links || []) add(link.text);
  for (const table of page?.tables || []) for (const row of [table.header || [], ...(table.rows || [])]) for (const cell of row) add(cell);
  return units;
}

/**
 * Is `item` shown on the page: as a whole entry, as an entry that is the item with a short label around it ("Division of Biological
 * Sciences", "Biological Sciences →"), or at least in the page's text (`loose`: for single entries, never for joins).
 */
function onPage(item, units, corpus, { loose = true } = {}) {
  const base = squash(item);
  if (!base) return false;
  // The claim's "programmes" is the page's "Programme" (and the other way round).
  const keys = [base, /s$/.test(base) ? base.replace(/s$/, '') : `${base}s`];
  return keys.some((key) => {
    if (units.has(key)) return true;
    for (const unit of units) if (unit.length <= key.length + 24 && ` ${unit} `.includes(` ${key} `)) return true;
    return loose && corpus.includes(` ${key} `);
  });
}

/**
 * @param claim the finding's claim; @param page the page it was verified against (a session page record)
 * @returns {{ items: string[], unmatched: string[] }} items in the claim's order, without duplicates; empty when the claim is not a list.
 */
function listItemsOf(claim, page, { quote = '' } = {}) {
  const none = { items: [], unmatched: [] };
  const text = String(claim || '').replace(/\s+/g, ' ').trim().replace(/[.;]+$/, '');
  const firstComma = text.search(/[,;]/);
  if (firstComma < 0 || !page) return none;
  // The list part: after the last cue that comes before the first comma (or after the claim's own colon).
  let start = -1;
  for (const match of text.matchAll(CUE)) { if (match.index >= firstComma) break; start = match.index + match[0].length; }
  if (start < 0) return none;
  const parts = segments(text.slice(start));
  if (parts.length < 3) return none;
  // The last entry carries the "and"/"or": "..., Mechanical Sciences and Physical and Mathematical Sciences" or "..., and PhD".
  const last = parts.length - 1;
  parts[last] = parts[last].replace(/^(?:and|or|as well as)\s+/i, '');
  if (parts.some((part) => part.split(/\s+/).length > 9 || part.length > 90 || PROSE.test(part))) return none;
  const units = pageUnits(page);
  const corpus = ` ${squash(`${page.title || ''} ${page.text || ''} ${(page.tables || []).map((table) => [table.header || [], ...(table.rows || [])].map((row) => row.join(' ')).join(' ')).join(' ')} ${quote}`)} `;
  const items = [];
  const unmatched = [];
  const push = (value) => { const item = value.replace(/^(?:the|a|an)\s+/i, '').trim(); if (item && !items.some((known) => squash(known) === squash(item))) items.push(item); };
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (TAIL.test(part)) continue;
    // A name with a comma: the longest run of entries the page shows as ONE entry.
    let joined = null;
    for (let span = Math.min(3, parts.length - index); span >= 2; span -= 1) {
      const run = parts.slice(index, index + span);
      const forms = [run.join(', '), `${run.slice(0, -1).join(', ')} and ${run[run.length - 1]}`];
      const hit = forms.find((form) => onPage(form, units, corpus, { loose: false }));
      if (hit) { joined = { text: hit, span }; break; }
    }
    if (joined) { push(joined.text); index += joined.span - 1; continue; }
    // A last entry "PhD and external registration programmes": two entries when the page shows the whole as no single entry.
    const pair = index === last && /\s(?:and|or)\s/i.test(part) && !onPage(part, units, corpus, { loose: false }) ? part.split(/\s+(?:and|or)\s+/i) : null;
    if (pair && pair.length === 2 && pair.some((half) => onPage(half, units, corpus))) {
      // Each half on its own: the one the page shows is an item, the other is reported, never recorded.
      for (const half of pair.filter((value) => !TAIL.test(value))) { if (onPage(half, units, corpus)) push(half); else unmatched.push(half); }
      continue;
    }
    if (onPage(part, units, corpus)) push(part);
    else unmatched.push(part);
  }
  // A split that the page does not support (most entries not on it) is no split at all.
  const considered = parts.filter((part) => !TAIL.test(part)).length;
  if (items.length < 3 || items.length < Math.ceil(considered * 0.6)) return { items: [], unmatched };
  // Menu entries and interface labels are not things: a list of them is not split, a stray one is left out.
  const meaningful = meaningfulItems(items);
  if (meaningful.items.length < 3) return { items: [], unmatched, navigation: meaningful.dropped };
  return { items: meaningful.items.slice(0, MAX_ITEMS), unmatched, ...(meaningful.dropped.length ? { navigation: meaningful.dropped } : {}) };
}

module.exports = { listItemsOf, pageUnits, segments, isNavigationLabel, meaningfulItems };
