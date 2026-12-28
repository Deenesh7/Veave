// How the visual editor's saved style overrides and deletions are written into the project's files. Pure functions (no React, no
// network), so they are tested on their own (test/visualSaveOps.test.mjs).

export const OVERRIDE_START = '/* [VEAVE Visual Editor Overrides] */';
export const OVERRIDE_END = '/* [/VEAVE Visual Editor Overrides] */';

const PROPERTY_LINE = /^\s+([a-z-]+)\s*:\s*(.+?)\s*!important;\s*$/;
const SELECTOR_LINE = /^(\S[^{};]*?)\s*\{\s*$/;

function parseRules(lines) {
  const rules = new Map();
  let selector = null;
  for (const line of lines) {
    const open = line.match(SELECTOR_LINE);
    if (!selector && open) { selector = open[1]; if (!rules.has(selector)) rules.set(selector, new Map()); continue; }
    const property = selector && line.match(PROPERTY_LINE);
    if (property) { rules.get(selector).set(property[1], property[2]); continue; }
    if (selector && line.trim() === '}') selector = null;
  }
  return rules;
}

/**
 * Splits a stylesheet into what comes before the managed override block, the block's rules (selector -> property -> value) and what
 * comes after it. A block written by an older version has no end marker: it ends at the first line that is not part of a generated
 * rule, so CSS written after it is kept (it used to be cut off on every save).
 */
export function readOverrides(css = '') {
  const at = css.indexOf(OVERRIDE_START);
  if (at < 0) return { found: false, before: css, rules: new Map(), after: '' };
  const before = css.slice(0, at);
  const rest = css.slice(at + OVERRIDE_START.length);
  const end = rest.indexOf(OVERRIDE_END);
  if (end >= 0) return { found: true, before, rules: parseRules(rest.slice(0, end).split('\n')), after: rest.slice(end + OVERRIDE_END.length) };
  const lines = rest.split('\n');
  let index = lines[0].trim() === '' ? 1 : 0;
  let lastComplete = index;
  let inRule = false;
  for (; index < lines.length; index += 1) {
    const line = lines[index];
    if (!inRule && SELECTOR_LINE.test(line)) { inRule = true; continue; }
    if (inRule && PROPERTY_LINE.test(line)) continue;
    if (inRule && line.trim() === '}') { inRule = false; lastComplete = index + 1; continue; }
    break;
  }
  const blockLines = lines.slice(0, lastComplete);
  const afterLines = lines.slice(lastComplete);
  return { found: true, before, rules: parseRules(blockLines), after: afterLines.length ? `\n${afterLines.join('\n')}` : '' };
}

const kebab = (property) => String(property).replace(/([A-Z])/g, '-$1').toLowerCase();

/** The style changes of a history, last value per selector and property: Map(selector -> Map(property -> value)). */
export function styleEditsOf(actions = []) {
  const edits = new Map();
  for (const action of actions) {
    if (action?.type !== 'style' || !action.selector || !action.property || action.newVal === undefined) continue;
    if (!edits.has(action.selector)) edits.set(action.selector, new Map());
    edits.get(action.selector).set(kebab(action.property), action.newVal);
  }
  return edits;
}

function renderBlock(rules) {
  let css = `${OVERRIDE_START}\n`;
  for (const [selector, properties] of rules) {
    if (!properties.size) continue;
    css += `${selector} {\n`;
    for (const [property, value] of properties) css += `  ${property}: ${value} !important;\n`;
    css += '}\n';
  }
  return `${css}${OVERRIDE_END}`;
}

const isCss = (file) => file && file.encoding !== 'base64' && /\.css$/i.test(file.path || '');

/**
 * Writes style changes into ONE stylesheet's managed block (src/index.css, else another index.css, else App.css, else a new
 * src/index.css). Earlier overrides in the block are kept and updated; everything outside the block is left exactly as it is.
 */
export function applyStyleOverrides(files, edits) {
  if (!edits?.size) return files;
  const target = files.find((file) => isCss(file) && file.path === 'src/index.css')
    || files.find((file) => isCss(file) && /(^|\/)index\.css$/i.test(file.path))
    || files.find((file) => isCss(file) && /(^|\/)App\.css$/i.test(file.path));
  const current = target ? String(target.content || '') : '';
  const { before, rules, after } = readOverrides(current);
  for (const [selector, properties] of edits) {
    const merged = new Map(rules.get(selector) || []);
    for (const [property, value] of properties) merged.set(property, value);
    rules.set(selector, merged);
  }
  const head = before.trimEnd();
  const content = `${head ? `${head}\n\n` : ''}${renderBlock(rules)}${after ? (after.startsWith('\n') ? after : `\n${after}`) : '\n'}`;
  if (!target) return [...files, { path: 'src/index.css', content, language: 'css' }];
  return files.map((file) => (file === target ? { ...file, content } : file));
}

const SOURCE = /\.(?:jsx?|tsx?|html?|vue|svelte)$/i;

/**
 * Removes the elements the user deleted. Each deletion is placed in exactly one line of exactly one file: the element's own source file
 * when it is known, otherwise the one source file that contains its text. When the text is in several files, or on several lines of the
 * file, the deletion is not guessed: it is left out and reported in `problems`, and no other file or line is touched.
 */
export function applyDeletes(files, deletes = [], problems = []) {
  let next = files;
  for (const edit of deletes) {
    const text = String(edit?.text || '').trim();
    if (text.length < 2) { problems.push('An element without text could not be found in the code, so its deletion was not saved.'); continue; }
    const holds = (file) => file && file.encoding !== 'base64' && typeof file.content === 'string' && SOURCE.test(file.path || '') && file.content.includes(text);
    const owner = edit.sourceFile ? next.find((file) => file.path === edit.sourceFile && holds(file)) : null;
    const candidates = owner ? [owner] : next.filter(holds);
    if (candidates.length !== 1) {
      problems.push(candidates.length
        ? `"${text.slice(0, 40)}" appears in ${candidates.length} files, so its deletion was not saved (the element could not be told apart).`
        : `"${text.slice(0, 40)}" was not found in the code, so its deletion was not saved.`);
      continue;
    }
    const file = candidates[0];
    const lines = file.content.split('\n');
    const matching = lines.map((line, index) => (line.includes(text) ? index : -1)).filter((index) => index >= 0);
    if (matching.length !== 1) {
      problems.push(`"${text.slice(0, 40)}" appears on ${matching.length} lines of ${file.path}, so its deletion was not saved (the element could not be told apart).`);
      continue;
    }
    lines.splice(matching[0], 1);
    const content = lines.join('\n');
    next = next.map((item) => (item === file ? { ...item, content } : item));
  }
  return next;
}
