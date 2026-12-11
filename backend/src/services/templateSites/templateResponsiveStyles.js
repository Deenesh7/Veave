/**
 * Per-breakpoint styles written by the visual section editor.
 *
 * Inline JSX styles cannot hold a media query, so a tablet or mobile change is written as a rule in one managed stylesheet
 * (src/veave-editor.css) for a class (ve-xxxxxx) that the element carries. The desktop (base) styles stay where they are; a rule
 * only exists for the breakpoint that was edited, so changing mobile never overwrites desktop or tablet, and removing a value
 * resets that one override.
 */
const crypto = require('crypto');
const { ValidationError } = require('../../utils/errors');

const FILE = 'src/veave-editor.css';
const HEADER = '/* Managed by the Veave visual editor. Rules here are per element and per breakpoint. */';
const QUERIES = { base: null, tablet: '(max-width: 1023px)', mobile: '(max-width: 767px)' };
const ORDER = ['base', 'tablet', 'mobile'];
const CLASS = /^ve-[a-f0-9]{6}$/;
const KEYFRAMES = {
  've-fade': '@keyframes ve-fade { from { opacity: 0; } to { opacity: 1; } }',
  've-rise': '@keyframes ve-rise { from { opacity: 0; transform: translateY(24px); } to { opacity: 1; transform: none; } }'
};

const kebab = (name) => String(name).replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);

function cleanBreakpoint(raw) {
  const name = raw === undefined || raw === null || raw === '' || raw === 'desktop' ? 'base' : String(raw);
  if (!(name in QUERIES)) throw new ValidationError('That screen size is not supported. Use desktop, tablet or mobile.');
  return name;
}

function cleanProperty(raw) {
  const prop = kebab(raw);
  if (!/^[a-z][a-z-]{1,40}$/.test(prop)) throw new ValidationError(`“${String(raw).slice(0, 40)}” is not a style property.`);
  return prop;
}

function cleanValue(prop, raw) {
  const value = String(raw).replace(/\s*!important\s*$/i, '').trim();
  if (!value || value.length > 300 || /[;{}<>`\\]/.test(value) || /javascript:|expression\(|@import/i.test(value)) {
    throw new ValidationError(`The value “${value.slice(0, 40)}” cannot be used for ${prop}.`);
  }
  return value;
}

/** The class an element should carry: the one it already has, or a new one made from where the element is written. */
function classFor(existing, seed) {
  const found = String(existing || '').split(/\s+/).find((name) => CLASS.test(name));
  return found || `ve-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 6)}`;
}

/** The rules of the stylesheet: Map class -> { base: {prop: value}, tablet: {...}, mobile: {...} }. */
function parse(css) {
  const rules = new Map();
  const read = (cls, bp, body) => {
    const entry = rules.get(cls) || { base: {}, tablet: {}, mobile: {} };
    body.split(';').forEach((part) => {
      const at = part.indexOf(':');
      if (at < 0) return;
      const prop = part.slice(0, at).trim();
      const value = part.slice(at + 1).replace(/!important/i, '').trim();
      if (prop && value) entry[bp][prop] = value;
    });
    rules.set(cls, entry);
  };
  const media = Object.entries(QUERIES).filter(([, query]) => query);
  String(css || '').split('\n').forEach((row) => {
    const line = row.trim();
    let hit = /^\.(ve-[a-f0-9]{6}) \{([^}]*)\}$/.exec(line);
    if (hit) { read(hit[1], 'base', hit[2]); return; }
    for (const [bp, query] of media) {
      hit = new RegExp(`^@media ${query.replace(/[()]/g, '\\$&')} \\{ \\.(ve-[a-f0-9]{6}) \\{([^}]*)\\} \\}$`).exec(line);
      if (hit) { read(hit[1], bp, hit[2]); return; }
    }
  });
  return rules;
}

function render(rules) {
  const body = (styles) => Object.entries(styles).map(([prop, value]) => `${prop}: ${value} !important;`).join(' ');
  const rows = [];
  ORDER.forEach((bp) => {
    [...rules.entries()].sort(([a], [b]) => a.localeCompare(b)).forEach(([cls, entry]) => {
      if (!Object.keys(entry[bp]).length) return;
      rows.push(bp === 'base' ? `.${cls} { ${body(entry[bp])} }` : `@media ${QUERIES[bp]} { .${cls} { ${body(entry[bp])} } }`);
    });
  });
  if (!rows.length) return '';
  const used = Object.keys(KEYFRAMES).filter((name) => rows.some((row) => row.includes(name)));
  return `${[HEADER, ...used.map((name) => KEYFRAMES[name]), ...rows].join('\n')}\n`;
}

/**
 * @param css     the current stylesheet text ('' when it does not exist yet)
 * @param changes [{ cls, breakpoint, styles: { prop: value | null } }]; null removes that one override
 * @returns the new stylesheet text ('' when no rule is left)
 */
function apply(css, changes) {
  const rules = parse(css);
  changes.forEach(({ cls, breakpoint, styles }) => {
    if (!CLASS.test(cls)) throw new ValidationError('That element cannot take a responsive style.');
    const bp = cleanBreakpoint(breakpoint);
    const entry = rules.get(cls) || { base: {}, tablet: {}, mobile: {} };
    Object.entries(styles).forEach(([name, raw]) => {
      const prop = cleanProperty(name);
      if (raw === null || raw === undefined || raw === '') delete entry[bp][prop];
      else entry[bp][prop] = cleanValue(prop, raw);
    });
    rules.set(cls, entry);
  });
  [...rules.entries()].forEach(([cls, entry]) => { if (!ORDER.some((bp) => Object.keys(entry[bp]).length)) rules.delete(cls); });
  return render(rules);
}

/** The path (from `fromFile`) that imports the managed stylesheet. */
function importPath(fromFile) {
  const parts = fromFile.split('/').slice(0, -1);
  const target = FILE.split('/');
  while (parts.length && target.length > 1 && parts[0] === target[0]) { parts.shift(); target.shift(); }
  return `${parts.length ? '../'.repeat(parts.length) : './'}${target.join('/')}`;
}

/** The module that starts the site (named by index.html), or null. Falls back to the usual names. */
function entryFile(files) {
  const html = files.find((file) => file.path === 'index.html')?.content || '';
  const named = /<script[^>]+src=["']\/?([^"']+)["']/.exec(html)?.[1];
  const paths = new Set(files.map((file) => file.path));
  return [named, 'src/main.jsx', 'src/main.tsx', 'src/main.js', 'src/index.jsx', 'src/index.js'].find((path) => path && paths.has(path)) || null;
}

function ensureImport(content, fromFile) {
  const spec = importPath(fromFile);
  if (content.includes(`'${spec}'`) || content.includes(`"${spec}"`) || /veave-editor\.css/.test(content)) return content;
  return `import '${spec}';\n${content}`;
}

module.exports = { FILE, QUERIES, CLASS, cleanBreakpoint, classFor, parse, render, apply, importPath, entryFile, ensureImport };
