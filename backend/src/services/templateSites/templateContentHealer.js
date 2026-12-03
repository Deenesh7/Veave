/**
 * The self-healing engine for generated pages. A problem that code can fix safely is fixed by code, without another model call and without
 * failing the job; the caller re-runs EVERY check on the healed files and keeps the healing only when it brought no new problem.
 *
 *   unused        a top-level value or function nothing reads is deleted (found with a bracket- and string-aware scan, so a multi-line
 *                 object or arrow function is removed whole)
 *   stand-in text a heading, paragraph, list item, card line or data string that is a placeholder, or states a figure or a person that is
 *                 not in the research, is removed with its own element (never its section's siblings)
 *   pictures      an <img> without a real picture, with a placeholder, or whose file does not exist is removed: the layout stays, the frame goes
 *
 * What cannot be healed here (broken syntax, a missing import, a wrong behaviour) stays a problem for the model's repair.
 */
const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TEXT_TAGS = 'p|li|span|h[1-6]|dd|dt|td|th|figcaption|blockquote|small|strong|em|label|a|button|div';

/** Index just after the end of the declaration that starts at `start` (a statement of the top level of a module), or -1. */
function declarationEnd(source, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (quote === '`' && ch === '$' && source[i + 1] === '{') { depth += 1; i += 1; continue; }
      if (quote === '`' && ch === '}' && depth > 0) { depth -= 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); if (i < 0) return source.length; continue; }
    if (ch === '/' && source[i + 1] === '*') { const end = source.indexOf('*/', i + 2); if (end < 0) return -1; i = end + 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ';' && depth === 0) return i + 1;
    else if (ch === '\n' && depth === 0) {
      // A statement may continue on the next line (a chained call, an operator, a function body brace that closed): it ends when the next line starts a new statement.
      const rest = source.slice(i + 1);
      if (/^\s*(?:$|const |let |var |function |async function |export |import |class |\/\/|\/\*)/.test(rest) && !/[=,(\[{+\-*/&|?:]\s*$/.test(source.slice(start, i).trimEnd())) return i;
    }
  }
  return source.length;
}

/** The source without the top-level declaration of `name`, or null when it cannot be located safely. */
function removeDeclaration(source, name) {
  const match = new RegExp(`^(?:const|let|var|function|async function)\\s+${escape(name)}(?![\\w$])`, 'm').exec(source);
  if (!match) return null;
  const end = declarationEnd(source, match.index);
  if (end <= match.index) return null;
  // Exports and components are never "unused": a declaration with its own export is not touched.
  if (/^export\b/m.test(source.slice(Math.max(0, match.index - 7), match.index))) return null;
  const next = `${source.slice(0, match.index)}${source.slice(end).replace(/^[ \t]*\n/, '')}`;
  return next === source ? null : next;
}

/** The source without the smallest simple elements whose text holds one of `texts` (and without data strings that hold them). */
function removeTexts(source, texts) {
  let next = source;
  for (const raw of texts) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (text.length < 3) continue;
    const loose = escape(text).replace(/\\? /g, '\\s+');
    // 1. An element made only of that text (no child tags): the element goes.
    const element = new RegExp(`<(${TEXT_TAGS})\\b[^<>]*>\\s*[^<>]*${loose}[^<>]*<\\/\\1>[ \\t]*\\n?`, 'g');
    let changed = next.replace(element, '');
    // 2. A data string: an array entry goes, an object value becomes empty.
    if (changed === next) {
      changed = next.replace(new RegExp(`(\\s*)(["'\`])([^"'\`\\n]*${loose}[^"'\`\\n]*)\\2(\\s*,?)`, 'g'), (whole, lead, _q, _t, tail, offset) => {
        const before = next.slice(Math.max(0, offset - 40), offset);
        if (/[:=]\s*$/.test(before)) return `${lead}''${tail}`;
        if (/\{\s*$/.test(before) || /\bclass|href|src|to=|key=|id=/.test(before)) return whole;
        return '';
      });
    }
    next = changed;
  }
  return next;
}

/** Pictures with no real picture: no src, an empty or "#" src, a template slot or a placeholder image, or a path in `missing`. */
function removeFrames(source, missing = []) {
  const bad = (tag) => !/\bsrc\s*=\s*(?:\{[^}]+\}|"[^"]+"|'[^']+')/.test(tag) || /\bsrc\s*=\s*(?:"(?:#)?"|'(?:#)?')/.test(tag) || /\/images\/(?:slot-|card-\d|hero\.svg)|assets\/images\/placeholder|placeholder|placehold\.co/i.test(tag) || missing.some((ref) => tag.includes(ref));
  return source.replace(/<img\b[^>]*?\/?>[ \t]*\n?/gi, (tag) => (bad(tag) ? '' : tag));
}

/**
 * @param input { files, paths: the files that may be healed, problems }
 * @returns { files, changes: [{ path, what }] }
 */
function heal({ files, paths, problems }) {
  const allowed = new Set(paths);
  let current = files;
  const changes = [];
  const edit = (path, fn, what) => {
    const file = current.find((item) => item.path === path);
    if (!file || typeof file.content !== 'string' || !allowed.has(path)) return;
    const next = fn(file.content);
    if (next === null || next === file.content) return;
    current = current.map((item) => (item.path === path ? { ...item, content: next } : item));
    changes.push({ path, what });
  };
  for (const problem of problems) {
    const heal = problem.heal;
    if (!heal) continue;
    if (heal.kind === 'unused') edit(heal.path, (source) => removeDeclaration(source, heal.name), `removed the unused "${heal.name}"`);
    if (heal.kind === 'texts') for (const path of heal.paths?.length ? heal.paths : paths) edit(path, (source) => removeTexts(source, heal.texts), `removed ${heal.texts.length} stand-in or unresearched text(s)`);
    if (heal.kind === 'frames') for (const path of heal.paths?.length ? heal.paths : paths) edit(path, (source) => removeFrames(source, heal.missing || []), 'removed picture frame(s) without a real picture');
  }
  return { files: current, changes };
}

/** A problem that must never stop a page: it is advice about polish, not about what the page says or whether it works. */
const isSoft = (problem) => Boolean(problem?.soft) || ['asset', 'images'].includes(problem?.stage);

module.exports = { heal, isSoft, removeDeclaration, removeTexts, removeFrames, declarationEnd };
