/**
 * Targeted, syntax-aware edits of project files: one node of the file changes and every other byte stays as it was.
 *
 *   jsx.setText        the words of one JSX element (its single text part, or the one string it shows)
 *   jsx.setAttribute   one attribute of one JSX element (alt, href, src, aria-label, ...): a written value is replaced, a missing one added
 *   jsx.setClasses     tokens added to / removed from one element's className, the other tokens kept in their order
 *   js.setString       one string literal of JS/TS code (a data file: titles, prices, image paths), found by position and checked by value
 *   css.setDeclaration one declaration of the one rule with this exact selector (and media query), every other rule untouched
 *   json.setValue      one value of a JSON document, spliced in place so the rest keeps its formatting
 *
 * The file is parsed strictly (Babel for JS/JSX/TS/TSX, PostCSS for CSS, Babel's expression parser for JSON, so every value has its
 * exact source range); the node is found by its position (and its tag or expected value); only that node's source range is
 * replaced; the result is parsed again and compared with the original: the same imports, the same exports and the same number of JSX
 * elements. Anything that cannot be done safely (the file does not parse, the node is missing or not unique, the value is worked
 * out by code instead of written, the result would not parse or would lose structure) refuses THAT edit with AstEditError, and the
 * file is left exactly as it was. Nothing is guessed.
 */
const { parse, parseExpression } = require('@babel/parser');
const postcss = require('postcss');
const { walk, jsxName } = require('../templateSites/templateDependencyGraph');
const { FileApplicationError } = require('../../utils/errors');

class AstEditError extends FileApplicationError {
  constructor(message) {
    super(message);
    this.code = 'AST_EDIT_REFUSED';
  }
}

const ACTIONS = ['jsx.setText', 'jsx.setAttribute', 'jsx.setClasses', 'js.setString', 'css.setDeclaration', 'json.setValue'];

function kindOf(filePath = '') {
  const ext = String(filePath).toLowerCase().match(/\.([a-z]+)$/)?.[1] || '';
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'js';
  if (ext === 'ts') return 'ts';
  if (ext === 'tsx') return 'tsx';
  if (ext === 'css') return 'css';
  if (ext === 'json') return 'json';
  return null;
}

/** The strict AST of a JS/JSX/TS/TSX file (the same plugins as the protocol's syntax check), or AstEditError. */
function parseCode(filePath, content) {
  const kind = kindOf(filePath);
  const plugins = kind === 'ts' ? ['typescript', 'decorators-legacy', 'classProperties', 'importAttributes']
    : kind === 'tsx' ? ['jsx', 'typescript', 'decorators-legacy', 'classProperties', 'importAttributes']
      : ['jsx', 'decorators-legacy', 'classProperties', 'importAttributes'];
  try {
    return parse(String(content), { sourceType: 'unambiguous', sourceFilename: filePath, plugins });
  } catch (error) {
    throw new AstEditError(`"${filePath}" cannot be parsed (${String(error.message).slice(0, 160)}), so it is not edited.`);
  }
}

const splice = (content, start, end, text) => content.slice(0, start) + text + content.slice(end);

/* ------------------------------------------------------------------ JSX ------------------------------------------------------------------ */

/** Every JSX element of an AST, in source order. */
function jsxElements(ast) {
  const out = [];
  walk(ast.program, (node) => { if (node.type === 'JSXElement') out.push(node); });
  return out.sort((a, b) => a.start - b.start);
}

/**
 * The one JSX element a target names: { line, column?, tag? } (line 1-based; column as the preview reports it, 1-based, or Babel's
 * 0-based column; tag as written: h1, Button, motion.div). Refused when no element or more than one matches.
 */
function findElement(filePath, ast, target = {}) {
  const line = Number(target.line);
  if (!Number.isInteger(line) || line < 1) throw new AstEditError(`The element to edit in "${filePath}" has no source line.`);
  const column = target.column === undefined || target.column === null || target.column === '' ? null : Number(target.column);
  const tag = target.tag ? String(target.tag) : null;
  const sameTag = (node) => {
    if (!tag) return true;
    const name = jsxName(node.openingElement.name);
    return /^[a-z]/.test(tag) ? name.toLowerCase() === tag.toLowerCase() : name === tag;
  };
  let found = jsxElements(ast).filter((node) => node.openingElement.loc.start.line === line && sameTag(node));
  if (found.length > 1 && column !== null) {
    const at = found.filter((node) => node.openingElement.loc.start.column === column || node.openingElement.loc.start.column === column - 1);
    if (at.length) found = at;
  }
  if (!found.length) throw new AstEditError(`No ${tag ? `<${tag}> ` : ''}element starts at line ${line} of "${filePath}".`);
  if (found.length > 1) throw new AstEditError(`${found.length} ${tag ? `<${tag}> ` : ''}elements start at line ${line} of "${filePath}"; the element to edit is not unique.`);
  return found[0];
}

const meaningful = (child) => !(child.type === 'JSXText' && !child.value.trim()) && !(child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression');
const literalValue = (node) => {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis.map((q) => q.value.cooked).join('');
  return null;
};

/** Words as JSX text when they can be written plainly, otherwise as a {"string"} expression (braces, angle brackets, edge spaces, line breaks). */
function jsxTextFor(value) {
  const text = String(value);
  if (!text || /[{}<>\n\r]/.test(text) || text !== text.trim() || /\s{2,}/.test(text)) return `{${JSON.stringify(text)}}`;
  return text;
}

/** A string literal written in the source's own quote style. */
function quoteLike(original, value) {
  const quote = original.startsWith("'") ? "'" : original.startsWith('`') ? '`' : '"';
  if (quote === '`') return `\`${String(value).replace(/[`\\]/g, '\\$&').replace(/\$\{/g, '\\${')}\``;
  const body = JSON.stringify(String(value)).slice(1, -1);
  return quote === '"' ? `"${body}"` : `'${body.replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

function setText(filePath, content, target, value) {
  const ast = parseCode(filePath, content);
  const el = findElement(filePath, ast, target);
  if (el.openingElement.selfClosing) throw new AstEditError(`<${jsxName(el.openingElement.name)}> at line ${el.loc.start.line} of "${filePath}" holds no text.`);
  const children = el.children.filter(meaningful);
  const texts = children.filter((child) => child.type === 'JSXText');
  if (texts.length > 1) throw new AstEditError(`The words of <${jsxName(el.openingElement.name)}> at line ${el.loc.start.line} of "${filePath}" are split into several parts, so where the new words go is not clear.`);
  if (texts.length === 1) {
    const node = texts[0];
    const raw = content.slice(node.start, node.end);
    const lead = raw.match(/^\s*/)[0];
    const trail = raw.slice(lead.length).match(/\s*$/)[0];
    return splice(content, node.start, node.end, `${lead}${jsxTextFor(value)}${trail}`);
  }
  const literals = children.filter((child) => child.type === 'JSXExpressionContainer' && literalValue(child.expression) !== null);
  if (literals.length === 1 && children.every((child) => child.type !== 'JSXExpressionContainer' || child === literals[0])) {
    const node = literals[0].expression;
    return splice(content, node.start, node.end, quoteLike(content.slice(node.start, node.end), value));
  }
  if (!children.length) return splice(content, el.openingElement.end, el.closingElement.start, jsxTextFor(value));
  throw new AstEditError(`The words of <${jsxName(el.openingElement.name)}> at line ${el.loc.start.line} of "${filePath}" are worked out by code, not written there.`);
}

const attributeOf = (el, name) => el.openingElement.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name?.name === name) || null;

function setAttribute(filePath, content, target, name, value) {
  if (!/^[A-Za-z_][\w:-]*$/.test(String(name || ''))) throw new AstEditError(`"${name}" is not an attribute name.`);
  if (/^on[A-Z]/.test(name)) throw new AstEditError(`Event handlers (${name}) are code and are not set as a value.`);
  const ast = parseCode(filePath, content);
  const el = findElement(filePath, ast, target);
  const attr = attributeOf(el, name);
  const written = JSON.stringify(String(value));
  if (!attr) {
    const opening = el.openingElement;
    const last = opening.attributes[opening.attributes.length - 1];
    const at = last ? last.end : opening.name.end;
    return splice(content, at, at, ` ${name}=${written}`);
  }
  if (!attr.value) return splice(content, attr.end, attr.end, `=${written}`); // <input disabled> -> disabled="..."
  if (attr.value.type === 'StringLiteral') return splice(content, attr.value.start, attr.value.end, quoteLike(content.slice(attr.value.start, attr.value.end), value));
  if (attr.value.type === 'JSXExpressionContainer' && literalValue(attr.value.expression) !== null) {
    const node = attr.value.expression;
    return splice(content, node.start, node.end, quoteLike(content.slice(node.start, node.end), value));
  }
  throw new AstEditError(`The ${name} of <${jsxName(el.openingElement.name)}> at line ${el.loc.start.line} of "${filePath}" is worked out by code, so it is not replaced by a fixed value.`);
}

function setClasses(filePath, content, target, { add = [], remove = [] } = {}) {
  const clean = (list) => (Array.isArray(list) ? list : []).map(String).filter((token) => /^[^\s"'`{}]+$/.test(token));
  const adding = clean(add);
  const removing = new Set(clean(remove));
  const ast = parseCode(filePath, content);
  const el = findElement(filePath, ast, target);
  const attr = attributeOf(el, 'className') || attributeOf(el, 'class');
  const current = attr ? (attr.value?.type === 'StringLiteral' ? attr.value.value : literalValue(attr.value?.expression)) : '';
  if (attr && current === null) throw new AstEditError(`The classes of <${jsxName(el.openingElement.name)}> at line ${el.loc.start.line} of "${filePath}" are worked out by code, so tokens are not changed there.`);
  const tokens = String(current).split(/\s+/).filter(Boolean).filter((token) => !removing.has(token));
  for (const token of adding) if (!tokens.includes(token)) tokens.push(token);
  return setAttribute(filePath, content, target, attr ? attr.name.name : 'className', tokens.join(' '));
}

/* ------------------------------------------------------------- JS strings ------------------------------------------------------------- */

/** The string literals of code that are values (not import paths, not object keys), in source order. */
function stringLiterals(ast) {
  const out = [];
  walk(ast.program, (node, parents) => {
    const parent = parents[parents.length - 1];
    if (literalValue(node) === null || (node.type !== 'StringLiteral' && node.type !== 'TemplateLiteral')) return;
    if (parent && (parent.type === 'ImportDeclaration' || parent.type === 'ExportAllDeclaration' || parent.type === 'ExportNamedDeclaration')) return;
    if (parent && (parent.type === 'ObjectProperty' || parent.type === 'ObjectMethod') && parent.key === node && !parent.computed) return;
    if (parent && (parent.type === 'JSXAttribute')) return;
    if (parent && parent.type === 'CallExpression' && parent.callee?.name === 'require') return;
    out.push(node);
  });
  return out.sort((a, b) => a.start - b.start);
}

function setString(filePath, content, target, value) {
  const ast = parseCode(filePath, content);
  const line = Number(target?.line);
  const column = target?.column === undefined || target?.column === null ? null : Number(target.column);
  let found = stringLiterals(ast).filter((node) => node.loc.start.line === line);
  if (column !== null && found.length > 1) found = found.filter((node) => node.loc.start.column === column || node.loc.start.column === column - 1);
  if (typeof target?.expect === 'string') found = found.filter((node) => literalValue(node) === target.expect);
  if (!found.length) throw new AstEditError(`No string${typeof target?.expect === 'string' ? ` "${target.expect.slice(0, 60)}"` : ''} is written at line ${line} of "${filePath}".`);
  if (found.length > 1) throw new AstEditError(`${found.length} strings match at line ${line} of "${filePath}"; the one to edit is not unique.`);
  const node = found[0];
  return splice(content, node.start, node.end, quoteLike(content.slice(node.start, node.end), value));
}

/* ------------------------------------------------------------------ CSS ------------------------------------------------------------------ */

const squashSelector = (selector) => String(selector || '').split(',').map((part) => part.trim().replace(/\s+/g, ' ')).join(', ');
const mediaOf = (rule) => {
  const chain = [];
  for (let node = rule.parent; node && node.type !== 'root'; node = node.parent) if (node.type === 'atrule') chain.unshift(`@${node.name} ${node.params}`.trim().replace(/\s+/g, ' '));
  return chain.join(' ');
};

function parseCss(filePath, content) {
  try { return postcss.parse(String(content), { from: filePath }); } catch (error) { throw new AstEditError(`"${filePath}" cannot be parsed as CSS (${String(error.reason || error.message).slice(0, 120)}), so it is not edited.`); }
}

/** Every rule as "media | selector | declarations" (what the check after an edit compares). */
const ruleSignatures = (root) => {
  const out = [];
  root.walkRules((rule) => out.push(`${mediaOf(rule)} | ${squashSelector(rule.selector)} | ${rule.nodes.filter((n) => n.type === 'decl').map((d) => `${d.prop}:${d.value}${d.important ? '!' : ''}`).join(';')}`));
  return out;
};

function setDeclaration(filePath, content, target, property, value) {
  if (!/^-{0,2}[a-zA-Z][\w-]*$/.test(String(property || ''))) throw new AstEditError(`"${property}" is not a CSS property.`);
  if (/[{};]/.test(String(value))) throw new AstEditError(`"${String(value).slice(0, 40)}" is not a single CSS value.`);
  const root = parseCss(filePath, content);
  const selector = squashSelector(target?.selector);
  const media = String(target?.media || '').trim().replace(/\s+/g, ' ');
  const rules = [];
  root.walkRules((rule) => { if (squashSelector(rule.selector) === selector && mediaOf(rule) === media) rules.push(rule); });
  if (!rules.length) throw new AstEditError(`"${filePath}" has no rule "${selector}"${media ? ` inside ${media}` : ''}.`);
  if (rules.length > 1) throw new AstEditError(`"${filePath}" has ${rules.length} rules "${selector}"${media ? ` inside ${media}` : ''}; the one to edit is not unique.`);
  const decls = rules[0].nodes.filter((node) => node.type === 'decl' && node.prop === property);
  if (decls.length > 1) throw new AstEditError(`The rule "${selector}" in "${filePath}" sets ${property} ${decls.length} times; the one to edit is not unique.`);
  if (decls.length) decls[0].value = String(value);
  else rules[0].append({ prop: property, value: String(value) });
  return root.toString();
}

/* ------------------------------------------------------------------ JSON ------------------------------------------------------------------ */

function parseJsonDocument(filePath, content) {
  try { JSON.parse(content); } catch (error) { throw new AstEditError(`"${filePath}" is not valid JSON (${String(error.message).slice(0, 120)}), so it is not edited.`); }
  return parseExpression(String(content), { plugins: [] });
}

function setValue(filePath, content, target, value) {
  const path = Array.isArray(target?.path) ? target.path : null;
  if (!path || !path.length) throw new AstEditError(`The JSON value to edit in "${filePath}" has no path.`);
  if (value === undefined || typeof value === 'function') throw new AstEditError('The new JSON value is not JSON.');
  let node = parseJsonDocument(filePath, content);
  for (const step of path) {
    if (node.type === 'ObjectExpression') {
      const props = node.properties.filter((prop) => prop.type === 'ObjectProperty' && (prop.key.value ?? prop.key.name) === String(step));
      if (props.length !== 1) throw new AstEditError(`"${filePath}" has ${props.length ? 'several' : 'no'} "${step}" at ${path.join('.')}; nothing is added or guessed.`);
      node = props[0].value;
    } else if (node.type === 'ArrayExpression') {
      const index = Number(step);
      if (!Number.isInteger(index) || index < 0 || index >= node.elements.length) throw new AstEditError(`"${filePath}" has no item ${step} at ${path.join('.')}.`);
      node = node.elements[index];
    } else throw new AstEditError(`"${filePath}" has no ${path.join('.')} (it goes through a plain value).`);
  }
  const lineStart = content.lastIndexOf('\n', node.start - 1) + 1;
  const indentOf = content.slice(lineStart).match(/^[ \t]*/)[0];
  const unit = content.match(/\n([ \t]+)["}\]]/)?.[1] || '';
  const text = JSON.stringify(value, null, unit || undefined).replace(/\n/g, `\n${indentOf}`);
  return splice(content, node.start, node.end, text);
}

/* --------------------------------------------------------------- checks after --------------------------------------------------------------- */

/** What an edit may never change in a code file: its imports, its exports and how many JSX elements it has. */
function structureOf(filePath, content) {
  const ast = parseCode(filePath, content);
  const imports = [];
  const exports = [];
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') imports.push(`${node.source.value}:${node.specifiers.map((s) => `${s.imported?.name || s.imported?.value || s.type}>${s.local.name}`).join(',')}`);
    if (node.type === 'ExportDefaultDeclaration') exports.push('default');
    if (node.type === 'ExportNamedDeclaration') {
      for (const s of node.specifiers || []) exports.push(s.exported.name || s.exported.value);
      const d = node.declaration;
      if (d?.id?.name) exports.push(d.id.name);
      for (const v of d?.declarations || []) if (v.id?.name) exports.push(v.id.name);
    }
    if (node.type === 'ExportAllDeclaration') exports.push(`*:${node.source.value}`);
  }
  return { imports: imports.join('|'), exports: exports.sort().join('|'), elements: jsxElements(ast).length };
}

function verify(filePath, before, after) {
  const kind = kindOf(filePath);
  if (kind === 'css') {
    const a = ruleSignatures(parseCss(filePath, before));
    const b = ruleSignatures(parseCss(filePath, after));
    const changed = b.filter((sig, i) => sig !== a[i]).length;
    if (a.length !== b.length || changed > 1) throw new AstEditError(`The edit of "${filePath}" would change more than the one rule it names.`);
    return;
  }
  if (kind === 'json') {
    try { JSON.parse(after); } catch (error) { throw new AstEditError(`The edit of "${filePath}" would leave invalid JSON (${error.message}).`); }
    return;
  }
  let next;
  try { next = structureOf(filePath, after); } catch (error) { throw new AstEditError(`The edit of "${filePath}" would leave code that does not parse, so it is refused. ${error.message}`); }
  const prev = structureOf(filePath, before);
  if (prev.imports !== next.imports) throw new AstEditError(`The edit of "${filePath}" would change its imports, so it is refused.`);
  if (prev.exports !== next.exports) throw new AstEditError(`The edit of "${filePath}" would change its exports, so it is refused.`);
  if (prev.elements !== next.elements) throw new AstEditError(`The edit of "${filePath}" would add or remove elements, so it is refused.`);
}

/**
 * Applies one targeted edit to one file's content and returns the new content (the original is never modified).
 * op: { action, target, value, name?, classes? }   See ACTIONS and the functions above for each action's target.
 */
function apply(filePath, content, op = {}) {
  if (typeof content !== 'string') throw new AstEditError(`"${filePath}" has no text content to edit.`);
  const action = String(op.action || '');
  const kind = kindOf(filePath);
  const codeKinds = ['js', 'ts', 'tsx'];
  const needs = { 'jsx.setText': codeKinds, 'jsx.setAttribute': codeKinds, 'jsx.setClasses': codeKinds, 'js.setString': codeKinds, 'css.setDeclaration': ['css'], 'json.setValue': ['json'] };
  if (!needs[action]) throw new AstEditError(`Unknown edit "${action.slice(0, 40)}". Use one of: ${ACTIONS.join(', ')}.`);
  if (!needs[action].includes(kind)) throw new AstEditError(`"${action}" cannot edit "${filePath}".`);
  let after;
  if (action === 'jsx.setText') after = setText(filePath, content, op.target, op.value);
  else if (action === 'jsx.setAttribute') after = setAttribute(filePath, content, op.target, op.name, op.value);
  else if (action === 'jsx.setClasses') after = setClasses(filePath, content, op.target, op.classes || {});
  else if (action === 'js.setString') after = setString(filePath, content, op.target, op.value);
  else if (action === 'css.setDeclaration') after = setDeclaration(filePath, content, op.target, op.name, op.value);
  else after = setValue(filePath, content, op.target, op.value);
  verify(filePath, content, after);
  return after;
}

/* ------------------------------------------------- a patch written as an AST edit ------------------------------------------------- */

const attributeName = (attr) => (attr.name?.type === 'JSXNamespacedName' ? `${attr.name.namespace.name}:${attr.name.name.name}` : attr.name?.name);
const isTextPart = (child) => child.type === 'JSXText' || (child.type === 'JSXExpressionContainer' && literalValue(child.expression) !== null);
/** What an element is made of, for comparing two versions of it: its tag, attributes (by name), other children and own words. */
function describeElement(el, src) {
  const children = el.children.filter(meaningful);
  const textParts = children.filter(isTextPart);
  const attrs = new Map(el.openingElement.attributes.map((attr) => [attr.type === 'JSXAttribute' ? attributeName(attr) : `...${src.slice(attr.start, attr.end)}`, attr]));
  return {
    tag: jsxName(el.openingElement.name),
    selfClosing: Boolean(el.openingElement.selfClosing),
    attrs,
    attrSource: new Map([...attrs].map(([name, attr]) => [name, src.slice(attr.start, attr.end)])),
    others: children.filter((child) => !isTextPart(child)).map((child) => src.slice(child.start, child.end)),
    childrenSource: el.closingElement ? src.slice(el.openingElement.end, el.closingElement.start) : '',
    // JSX renders a run of text with its line breaks and indentation collapsed to single spaces.
    text: textParts.length === 1 ? (textParts[0].type === 'JSXText' ? textParts[0].value.replace(/\s+/g, ' ').trim() : literalValue(textParts[0].expression)) : textParts.length ? null : ''
  };
}
const attributeValue = (attr) => {
  if (!attr?.value) return null;
  if (attr.value.type === 'StringLiteral') return attr.value.value;
  if (attr.value.type === 'JSXExpressionContainer') return literalValue(attr.value.expression);
  return null;
};
/** The meaning of a described element: attribute values rather than how they are quoted. */
const meaningOf = (d) => JSON.stringify([d.tag, d.selfClosing, [...d.attrs].map(([name, attr]) => [name, attributeValue(attr) ?? d.attrSource.get(name)]).sort(), d.others, d.text]);

/**
 * The same change as a patch (`before` -> `after`), written as one AST edit of the target element, when the patch changes only that
 * element's own words or one plain attribute value of it, and the AST edit gives the same element (its tag, attributes, other children
 * and words; the AST edit keeps the original formatting). null for any other change, which then stays a patch.
 * @returns {{ op: object, content: string } | null}
 */
function astOperationFor(filePath, before, after, target = {}) {
  if (!['js', 'ts', 'tsx'].includes(kindOf(filePath)) || typeof before !== 'string' || typeof after !== 'string' || before === after) return null;
  let el; let next;
  try {
    el = findElement(filePath, parseCode(filePath, before), target);
    const prefix = before.slice(0, el.start); const suffix = before.slice(el.end);
    // Everything around the element is unchanged: the patch changed this element and nothing else.
    if (after.length < prefix.length + suffix.length || !after.startsWith(prefix) || !after.endsWith(suffix)) return null;
    next = jsxElements(parseCode(filePath, after)).find((node) => node.start === el.start && node.end === after.length - suffix.length);
  } catch { return null; }
  if (!next) return null;
  const was = describeElement(el, before); const now = describeElement(next, after);
  if (was.tag !== now.tag || was.selfClosing !== now.selfClosing) return null;
  const at = { line: el.loc.start.line, column: el.loc.start.column, tag: was.tag };
  const sameAttributes = was.attrSource.size === now.attrSource.size && [...was.attrSource].every(([name, source]) => now.attrSource.get(name) === source);
  let op = null;
  if (sameAttributes && JSON.stringify(was.others) === JSON.stringify(now.others) && now.text !== null && now.text !== was.text) {
    op = { action: 'jsx.setText', target: at, value: now.text };
  } else if (!sameAttributes && was.childrenSource === now.childrenSource) {
    const names = [...new Set([...was.attrSource.keys(), ...now.attrSource.keys()])].filter((name) => was.attrSource.get(name) !== now.attrSource.get(name));
    if (names.length !== 1 || names[0].startsWith('...') || !now.attrs.has(names[0])) return null;
    const value = attributeValue(now.attrs.get(names[0]));
    if (value === null) return null;
    op = { action: 'jsx.setAttribute', target: at, name: names[0], value };
  }
  if (!op) return null;
  let content;
  try { content = apply(filePath, before, op); } catch { return null; }
  const result = jsxElements(parseCode(filePath, content)).find((node) => node.start === el.start);
  if (!result || meaningOf(describeElement(result, content)) !== meaningOf(now)) return null;
  return { op, content };
}

module.exports = { apply, ACTIONS, AstEditError, kindOf, parseCode, jsxElements, findElement, stringLiterals, literalValue, structureOf, astOperationFor };
