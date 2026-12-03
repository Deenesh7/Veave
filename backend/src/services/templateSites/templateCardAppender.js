/**
 * Adds cards to a card section that the AI has built: after the first card is written, every further card (a picture with its name and text)
 * is one more record in the same data array, added by code in the order of the queue. Nothing is rewritten and no card can be repeated:
 * the array is found by the first card's picture, and each new record copies that record's own fields.
 */
const crypto = require('node:crypto');
const TemplatePage = require('../../models/TemplatePage');
const { getSite, idOf } = require('./templateSiteService');
const { assertNoRunningJob, changeFiles, undoFiles, bumpSite } = require('./templatePageService');
const { recordPageRevision } = require('./templateRevisionService');
const { ValidationError } = require('../../utils/errors');

const isSource = (file) => file.encoding !== 'base64' && /^src\/.+\.(jsx?|tsx?)$/.test(file.path);

const EXTENSIONS = ['', '.js', '.jsx', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'];

/** The page's own file and the files it imports (two levels), so the cards go into THIS page's data and never into another page that shows the same pictures. */
function pageFiles(files, componentPath) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const found = new Set();
  const visit = (path, depth) => {
    if (found.has(path)) return;
    const file = byPath.get(path);
    if (!file || !isSource(file)) return;
    found.add(path);
    if (depth >= 2) return;
    for (const match of file.content.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      let base = null;
      if (spec.startsWith('.')) base = require('node:path').posix.normalize(require('node:path').posix.join(require('node:path').posix.dirname(path), spec));
      else if (spec.startsWith('@/')) base = `src/${spec.slice(2)}`;
      if (!base) continue;
      const target = EXTENSIONS.map((extension) => base + extension).find((candidate) => byPath.has(candidate));
      if (target) visit(target, depth + 1);
    }
  };
  visit(componentPath, 0);
  return found;
}

/** The { ... } that holds `index` as [start, end), or null. */
function recordAround(source, index) {
  let depth = 0; let start = -1;
  for (let i = index; i >= 0 && index - i < 2500; i -= 1) {
    const ch = source[i];
    if (ch === '}') depth += 1; else if (ch === '{') { if (depth === 0) { start = i; break; } depth -= 1; }
  }
  if (start < 0) return null;
  depth = 0; let quote = '';
  for (let i = start; i < source.length && i - start < 4000; i += 1) {
    const ch = source[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1; else if (ch === '}') { depth -= 1; if (depth === 0) return [start, i + 1]; }
  }
  return null;
}

/** The [ ... ] that directly holds the record, as [start, end) where end is just after the closing bracket, or null. */
function arrayAround(source, record) {
  const before = source.slice(0, record[0]).replace(/[\s,]+$/, '');
  // The record must be an element: what precedes it is "[" or the end of another element.
  let depth = 0; let start = -1;
  for (let i = record[0] - 1; i >= 0 && record[0] - i < 40000; i -= 1) {
    const ch = source[i];
    if (ch === '}' || ch === ']' || ch === ')') depth += 1;
    else if (ch === '{' || ch === '[' || ch === '(') { if (depth === 0) { start = ch === '[' ? i : -1; break; } depth -= 1; }
  }
  if (start < 0 || !/[[}]$/.test(before)) return null;
  depth = 0; let quote = '';
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '[') depth += 1; else if (ch === ']') { depth -= 1; if (depth === 0) return [start, i + 1]; }
  }
  return null;
}

const fieldsOf = (body) => {
  const out = [];
  for (const match of body.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(?:(["'`])((?:\\.|(?!\2).)*)\2|(-?\d+(?:\.\d+)?))/gs)) out.push({ key: match[1], value: match[2] !== undefined ? match[3].replace(/\\(['"`\\])/g, '$1') : Number(match[4]), isNumber: match[2] === undefined });
  return out;
};

/** The literal of a new record, with the fields of the template record. Throws when the template has no picture field and name field. */
function recordFor(template, anchor, card, number) {
  const fields = fieldsOf(template);
  const pathField = fields.find((field) => field.value === anchor.path);
  const nameField = fields.find((field) => /^(title|name|label|heading)$/.test(field.key)) || fields.find((field) => field.value === anchor.title && !/^(alt|altText)$/.test(field.key));
  if (!pathField || !nameField) throw new ValidationError('The card data could not be found on the page.');
  const parts = [];
  for (const field of fields) {
    let value;
    if (field.key === pathField.key) value = card.path;
    else if (field.key === nameField.key) value = card.title;
    else if (/^(alt|altText)$/.test(field.key)) value = card.alt || card.title;
    else if (/^(text|description|summary|body|caption|details|copy|blurb)$/.test(field.key) || (anchor.text && field.value === anchor.text)) value = card.text || '';
    else if (/^(id|key|slug)$/.test(field.key)) value = `card-${Date.now().toString(36)}-${number}`;
    else if (/^width$/i.test(field.key) && field.isNumber) value = card.width || field.value;
    else if (/^height$/i.test(field.key) && field.isNumber) value = card.height || field.value;
    else continue;
    parts.push(`${field.key}: ${typeof value === 'number' ? value : JSON.stringify(String(value))}`);
  }
  return `{ ${parts.join(', ')} }`;
}

/**
 * Adds `cards` ([{ path, title, text, alt, width, height }]) after the record that holds `anchor.path`.
 * Returns { added, skipped, path }. Throws when the data cannot be found, and then nothing is changed.
 */
async function appendCards({ user, siteId, pageId, anchor, cards }) {
  const site = await getSite(user, siteId);
  await assertNoRunningJob(site._id);
  const page = await TemplatePage.findOne({ _id: pageId, siteId: site._id });
  if (!page) throw new ValidationError('The page was not found.');
  let outcome = null;
  const change = await changeFiles(site, (files) => {
    const own = page.componentPath ? pageFiles(files, page.componentPath) : null;
    const next = files.map((file) => {
      if (outcome || !isSource(file) || (own && own.size && !own.has(file.path))) return file;
      let record = null; let array = null;
      // The picture may appear in several places; the card data is the occurrence that sits in a list of records with a picture and a name.
      for (let at = file.content.indexOf(anchor.path); at >= 0 && !array; at = file.content.indexOf(anchor.path, at + 1)) {
        const found = recordAround(file.content, at);
        const around = found && arrayAround(file.content, found);
        if (!around) continue;
        try { recordFor(file.content.slice(found[0] + 1, found[1] - 1), anchor, { path: '', title: '' }, 1); record = found; array = around; } catch { /* not the card data */ }
      }
      if (!record || !array) return file;
      const arrayText = file.content.slice(array[0], array[1]);
      const fresh = cards.filter((card) => !arrayText.includes(card.path));
      if (!fresh.length) { outcome = { added: 0, skipped: cards.length, path: file.path }; return file; }
      const lineStart = file.content.lastIndexOf('\n', record[0]) + 1;
      const indent = /^[ \t]*/.exec(file.content.slice(lineStart, record[0]))[0];
      const template = file.content.slice(record[0] + 1, record[1] - 1);
      const lines = fresh.map((card, index) => recordFor(template, anchor, card, index + 1));
      const head = file.content.slice(array[0], array[1] - 1).replace(/\s+$/, '');
      const comma = /,$/.test(head) || /\[$/.test(head) ? '' : ',';
      const closeAt = array[1] - 1;
      const lineBefore = file.content.slice(file.content.lastIndexOf('\n', closeAt) + 1, closeAt);
      const closing = /^\s*$/.test(lineBefore) ? lineBefore : '';
      const rebuilt = `${head}${comma}\n${lines.map((line) => `${indent}${line}`).join(',\n')},\n${closing}]`;
      outcome = { added: fresh.length, skipped: cards.length - fresh.length, path: file.path };
      return { ...file, content: file.content.slice(0, array[0]) + rebuilt + file.content.slice(array[1]) };
    });
    if (!outcome) throw new ValidationError('The cards of the section could not be found, so none were added.');
    return { files: next };
  });
  try {
    if (change.changed.length) await recordPageRevision({ site, page, userId: idOf(user), kind: 'regenerate', instruction: `Added ${outcome.added} card(s) from the document`, changed: change.changed, previous: change.previous, jobId: `cards_${crypto.randomBytes(6).toString('hex')}` });
  } catch (error) { await undoFiles(site, change); throw error; }
  if (change.changed.length) await bumpSite(site._id);
  return outcome;
}

module.exports = { appendCards, recordFor, recordAround, arrayAround, fieldsOf };
