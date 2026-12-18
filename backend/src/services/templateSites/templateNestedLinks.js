/**
 * A link inside a link (<a> in <a>, Link in Link) is invalid HTML: React logs a validateDOMNesting error and the browser test fails the
 * page. A model that puts a source link inside a card that is already a link is fixed here, by code: the inner link becomes a <span>
 * (same classes, same text, no address), so the card keeps its single link.
 */
const LINKS = new Set(['a', 'Link', 'NavLink']);
const DROPPED_ATTRIBUTES = new Set(['href', 'to', 'target', 'rel', 'download']);

const nameOf = (node) => (node && node.type === 'JSXIdentifier' ? node.name : null);

const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/** The source (whitespace squashed) of every link that sits inside another link. */
function nestedElements(source) {
  let parser;
  try { parser = require('@babel/parser'); } catch { return []; }
  let ast;
  try { ast = parser.parse(source, { sourceType: 'module', plugins: ['jsx'], errorRecovery: true }); } catch { return []; }
  const found = [];
  const walk = (node, insideLink) => {
    if (!node || typeof node.type !== 'string') return;
    let inside = insideLink;
    if (node.type === 'JSXElement') {
      const name = nameOf(node.openingElement.name);
      if (name && LINKS.has(name)) { if (insideLink) found.push(squash(source.slice(node.start, node.end))); else inside = true; }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach((item) => walk(item, inside));
      else if (value && typeof value === 'object') walk(value, inside);
    }
  };
  walk(ast.program, false);
  return found;
}

function unnestLinks(source, baselineSource = '') {
  // A link that was already inside a link before the change belongs to the website as it was: it is not touched here.
  const inherited = baselineSource ? new Set(nestedElements(baselineSource)) : new Set();
  let parser;
  try { parser = require('@babel/parser'); } catch { return { content: source, count: 0 }; }
  let ast;
  try { ast = parser.parse(source, { sourceType: 'module', plugins: ['jsx'], errorRecovery: true }); } catch { return { content: source, count: 0 }; }
  const edits = [];
  const samples = [];
  const walk = (node, insideLink) => {
    if (!node || typeof node.type !== 'string') return;
    let inside = insideLink;
    if (node.type === 'JSXElement') {
      const name = nameOf(node.openingElement.name);
      if (name && LINKS.has(name)) {
        if (insideLink && inherited.has(squash(source.slice(node.start, node.end)))) {
          // kept as it was
        } else if (insideLink) {
          samples.push(`line ${node.loc?.start?.line}: ${source.slice(node.start, Math.min(node.end, node.start + 300)).replace(/\s+/g, ' ')}`);
          edits.push({ start: node.openingElement.name.start, end: node.openingElement.name.end, text: 'span' });
          for (const attribute of node.openingElement.attributes) {
            if (attribute.type === 'JSXAttribute' && DROPPED_ATTRIBUTES.has(attribute.name?.name)) edits.push({ start: attribute.start, end: attribute.end, text: '' });
          }
          if (node.closingElement) edits.push({ start: node.closingElement.name.start, end: node.closingElement.name.end, text: 'span' });
        } else inside = true;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach((item) => walk(item, inside));
      else if (value && typeof value === 'object') walk(value, inside);
    }
  };
  walk(ast.program, false);
  if (!edits.length) return { content: source, count: 0 };
  let content = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) content = content.slice(0, edit.start) + edit.text + content.slice(edit.end);
  return { content, count: edits.filter((edit) => edit.text === 'span').length / 2, samples };
}

/** Applies unnestLinks to the changed .jsx/.js files; returns { files, count }. */
function unnestLinksInFiles(files, changedPaths, baseline = []) {
  let count = 0;
  const next = files.map((file) => {
    if (!changedPaths.includes(file.path) || typeof file.content !== 'string' || !/\.jsx?$/.test(file.path)) return file;
    const fixed = unnestLinks(file.content, (baseline.find((item) => item.path === file.path) || {}).content || '');
    if (!fixed.count) return file;
    count += fixed.count;
    (unnestLinksInFiles.samples = unnestLinksInFiles.samples || []).push(...fixed.samples.map((item) => `${file.path} ${item}`));
    return { ...file, content: fixed.content };
  });
  return { files: next, count };
}

module.exports = { unnestLinks, unnestLinksInFiles };
