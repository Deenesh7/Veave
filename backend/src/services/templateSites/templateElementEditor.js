/**
 * Element-level visual edits for the Section Edit window: change the style or attributes of ONE element, duplicate it, delete it or
 * move it among its siblings, and write the result into the site's real source (JSX) so it survives a reload.
 *
 * The preview stamps every element with where it is written (file:line:column), the window sends that address back, and this finds
 * the exact JSX element in the file's syntax tree. Nothing is guessed: an element that cannot be found, a style or value that comes
 * from a variable, a delete that would remove a component's main element, or a copy of a shared file is refused with a reason.
 *
 * Elements drawn from a list (items.map(item => <Card />)) are changed through the list's data record, so a duplicate is a new
 * record and not invalid JSX. All edits of one request are worked out against the file as it was, then applied together.
 */
const TemplateRevision = require('../../models/TemplateRevision');
const TemplatePage = require('../../models/TemplatePage');
const pageDistinctness = require('../ai/pageDistinctness');
const store = require('./siteFileStore');
const { getPage } = require('./templateSiteService');
const { parseSource, walk } = require('./templateDependencyGraph');
const { assertNoRunningJob, changeFiles } = require('./templatePageService');
const { ValidationError, ConflictError } = require('../../utils/errors');
const { trackProjectEdit, commitTextChange } = require('./templateTextEditor');

const MAX_OPS = 200;
const REACHABLE_DEPTH = 12;
const STRUCTURAL = new Set(['delete', 'move']);
const ATTRIBUTES = new Set(['src', 'alt', 'href', 'title', 'target', 'rel', 'aria-label', 'placeholder', 'loading', 'srcSet', 'poster']);
const UNITLESS = new Set(['opacity', 'fontWeight', 'lineHeight', 'zIndex', 'flexGrow', 'flexShrink', 'order', 'zoom']);

const jsxName = (name) => {
  if (!name) return '';
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') return `${jsxName(name.object)}.${name.property.name}`;
  if (name.type === 'JSXNamespacedName') return `${name.namespace.name}:${name.name.name}`;
  return '';
};

function cleanRef(raw) {
  if (!raw || typeof raw !== 'object') throw new ValidationError('Select an element in the preview first.');
  const file = typeof raw.file === 'string' && /^[\w@./ -]{1,300}$/.test(raw.file) && !raw.file.includes('..') ? raw.file.replace(/^\/+/, '') : null;
  const line = Number(raw.line);
  const column = Number(raw.column);
  if (!file || !Number.isInteger(line) || line < 1 || line > 1e6) throw new ValidationError('This element is not linked to a place in the code, so it cannot be changed here.');
  const count = (value) => (Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) < 1e5 ? Number(value) : null);
  return {
    file, line, column: Number.isInteger(column) && column > 0 ? column : null,
    tag: /^[A-Za-z][\w.:-]{0,40}$/.test(String(raw.tag || '')) ? String(raw.tag) : null,
    copyIndex: count(raw.copyIndex), copyTotal: count(raw.copyTotal), repeatIndex: count(raw.repeatIndex), repeatTotal: count(raw.repeatTotal)
  };
}

const quote = (text) => `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\s*\n\s*/g, ' ')}'`;

function styleKey(raw) {
  const key = String(raw || '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  if (!/^[a-z][A-Za-z]{1,40}$/.test(key)) throw new ValidationError(`“${String(raw).slice(0, 40)}” is not a style property.`);
  return key;
}

function styleValue(key, raw) {
  const value = String(raw).trim();
  if (value.length > 300 || /[;{}<>`\\]/.test(value) || /javascript:|expression\(|@import/i.test(value)) throw new ValidationError(`The value “${value.slice(0, 40)}” cannot be used for ${key}.`);
  if (UNITLESS.has(key) && /^-?\d*\.?\d+$/.test(value)) return String(Number(value));
  return quote(value);
}

function attributeValue(raw) {
  const value = String(raw);
  if (value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) || /^\s*javascript:/i.test(value)) throw new ValidationError('That value cannot be used.');
  return /["{}\\\n<>]/.test(value) ? `{${JSON.stringify(value)}}` : `"${value}"`;
}

function lineIndent(content, position) {
  const start = content.lastIndexOf('\n', position - 1) + 1;
  return /^[ \t]*/.exec(content.slice(start, position))[0];
}

function wholeLines(content, start, end) {
  const lineStart = content.lastIndexOf('\n', start - 1) + 1;
  let lineEnd = content.indexOf('\n', end);
  if (lineEnd < 0) lineEnd = content.length;
  if (/^\s*$/.test(content.slice(lineStart, start)) && /^\s*$/.test(content.slice(end, lineEnd))) return { start: lineStart, end: Math.min(lineEnd + 1, content.length) };
  return { start, end };
}

/** A copy must not repeat the ids the original has: id="x" becomes id="x-copy" (then x-copy-2, ...). */
function freshIds(copy, content, pattern) {
  const used = new Set();
  return copy.replace(pattern, (match, name, open, value, close) => {
    if (!value) return match;
    let next = `${value}-copy`;
    for (let n = 2; content.includes(`${open}${next}${close}`) || used.has(next); n += 1) next = `${value}-copy-${n}`;
    used.add(next);
    return `${name}${open}${next}${close}`;
  });
}
const JSX_IDS = /\b(id=|key=)(["'])([^"']*)(\2)/g;
const RECORD_IDS = /\b((?:id|key|slug|uid)\s*:\s*)(["'])([^"']*)(\2)/g;

function bindingNames(node, out = new Set()) {
  walk(node, (inner) => { if (inner.type === 'Identifier') out.add(inner.name); });
  return out;
}

/** The names a repeated element's values come from: the parameters of every .map(...) callback around it. */
function callbackParams(parents) {
  const names = new Set();
  parents.forEach((parent, index) => {
    const call = parents[index - 1];
    if ((parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression') && call?.type === 'CallExpression' && call.arguments.includes(parent)) {
      parent.params.forEach((param) => bindingNames(param, names));
    }
  });
  return names;
}

function mapRootOf(node, parents) {
  for (let i = parents.length - 1; i >= 0; i -= 1) {
    const parent = parents[i];
    if (parent.type === 'ReturnStatement' || parent.type === 'BlockStatement' || parent.type === 'ParenthesizedExpression') continue;
    if (parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression') {
      const call = parents[i - 1];
      if (call?.type === 'CallExpression' && call.arguments[0] === parent && call.callee.type === 'MemberExpression' && !call.callee.computed && call.callee.property.name === 'map') return { call, fn: parent };
    }
    return null;
  }
  return null;
}

function createContext(files, page, otherPages, acceptShared) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const asts = new Map();
  const reach = new Map();
  const reachable = (path) => {
    if (!reach.has(path)) reach.set(path, new Set(byPath.get(path) ? pageDistinctness.reachableFiles(path, byPath, REACHABLE_DEPTH) : []));
    return reach.get(path);
  };
  const ctx = {
    byPath, page, acceptShared,
    reachable,
    text: (path) => {
      const file = byPath.get(path);
      if (!file || typeof file.content !== 'string' || file.encoding === 'base64') throw new ValidationError(`The file ${path} cannot be edited here.`);
      return file.content;
    },
    ast: (path) => {
      if (!asts.has(path)) {
        const tree = parseSource(ctx.text(path));
        if (!tree) throw new ValidationError(`The file ${path} could not be read.`);
        asts.set(path, tree);
      }
      return asts.get(path);
    },
    /** Who else uses this file: other pages of the site, or the site's layout (it is not part of this page). */
    sharing: (path) => {
      if (path === page.componentPath) return null;
      const usedBy = otherPages.filter((other) => other.componentPath === path || reachable(other.componentPath).has(path)).map((other) => other.name);
      const layout = !reachable(page.componentPath).has(path);
      return usedBy.length || layout ? { file: path, usedBy, layout } : null;
    }
  };
  return ctx;
}

function locate(ctx, ref) {
  const ast = ctx.ast(ref.file);
  const found = [];
  walk(ast, (node, parents) => {
    if (node.type === 'JSXElement' && node.openingElement.loc.start.line === ref.line) found.push({ node, parents });
  });
  let pool = ref.tag ? found.filter((item) => jsxName(item.node.openingElement.name).toLowerCase() === ref.tag.toLowerCase()) : found;
  if (!pool.length) pool = found;
  if (!pool.length) throw new ConflictError('This element is no longer where the preview says. Close this window and open the section again.', 'ELEMENT_NOT_FOUND');
  if (ref.column && pool.length > 1) pool.sort((a, b) => Math.abs(a.node.openingElement.loc.start.column + 1 - ref.column) - Math.abs(b.node.openingElement.loc.start.column + 1 - ref.column));
  return { path: ref.file, ast, node: pool[0].node, parents: pool[0].parents };
}

/** The list of data records an element drawn by .map() comes from: { path, array } or null. */
function resolveList(ctx, path, ast, call) {
  const source = call.callee.object;
  if (source.type === 'ArrayExpression') return { path, array: source };
  if (source.type !== 'Identifier') return null;
  const declared = (tree, name) => {
    let hit = null;
    walk(tree, (node) => {
      if (!hit && node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === name && node.init?.type === 'ArrayExpression') hit = node.init;
    });
    return hit;
  };
  const local = declared(ast, source.name);
  if (local) return { path, array: local };
  let imported = null;
  walk(ast, (node) => {
    if (node.type !== 'ImportDeclaration' || imported) return;
    const spec = node.specifiers.find((item) => item.local.name === source.name);
    if (spec) imported = { from: node.source.value, name: spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported?.name };
  });
  if (!imported) return null;
  const target = pageDistinctness.resolveImport(path, imported.from, ctx.byPath);
  if (!target) return null;
  const tree = ctx.ast(target);
  if (imported.name === 'default') {
    let hit = null;
    walk(tree, (node) => { if (!hit && node.type === 'ExportDefaultDeclaration' && node.declaration.type === 'ArrayExpression') hit = node.declaration; });
    return hit ? { path: target, array: hit } : null;
  }
  const array = declared(tree, imported.name);
  return array ? { path: target, array } : null;
}

const isComponentName = (name) => /^[A-Z]/.test(name || '');

/** The component this element is the returned main element of: { name, fn } or null. */
function componentRootOf(hit) {
  const { node, parents, path } = hit;
  for (let i = parents.length - 1; i >= 0; i -= 1) {
    const parent = parents[i];
    if (parent.type === 'ReturnStatement' || parent.type === 'BlockStatement' || parent.type === 'ParenthesizedExpression') continue;
    if (parent.type === 'FunctionDeclaration') return isComponentName(parent.id?.name) ? { name: parent.id.name, fn: parent } : null;
    if (parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression') {
      let holder = parents[i - 1];
      let up = i - 1;
      if (holder?.type === 'CallExpression' && !(holder.callee.type === 'MemberExpression' && holder.callee.property?.name === 'map')) { up -= 1; holder = parents[up]; if (holder?.type === 'CallExpression') { up -= 1; holder = parents[up]; } }
      if (holder?.type === 'VariableDeclarator' && holder.id.type === 'Identifier' && isComponentName(holder.id.name)) return { name: holder.id.name, fn: parent };
      return null;
    }
    return null;
  }
  void node; void path;
  return null;
}

/** The JSX written where a component is used on this page, and which of its uses the clicked copy is. */
function resolveUsage(ctx, hit, ref, root) {
  const reach = [...ctx.reachable(ctx.page.componentPath)].filter((path) => /\.[jt]sx?$/.test(path));
  const usages = [];
  reach.forEach((path) => {
    let tree;
    try { tree = ctx.ast(path); } catch { return; }
    const names = new Set();
    if (path === hit.path) names.add(root.name);
    walk(tree, (node) => {
      if (node.type !== 'ImportDeclaration') return;
      if (pageDistinctness.resolveImport(path, node.source.value, ctx.byPath) !== hit.path) return;
      node.specifiers.forEach((spec) => { if (spec.type === 'ImportDefaultSpecifier' || spec.imported?.name === root.name) names.add(spec.local.name); });
    });
    if (!names.size) return;
    walk(tree, (node, parents) => { if (node.type === 'JSXElement' && names.has(jsxName(node.openingElement.name))) usages.push({ path, tree, node, parents }); });
  });
  const none = (reason) => ({ reason });
  if (!usages.length) return none(`This is the main element of the component ${root.name}, which this page does not use directly.`);
  if (new Set(usages.map((use) => use.path)).size > 1) return none(`The component ${root.name} is used from several files, so which copy this is cannot be told.`);
  let total = 0;
  const counted = [];
  for (const use of usages) {
    const map = mapRootOf(use.node, use.parents);
    let count = null;
    if (map) { const list = resolveList(ctx, use.path, use.tree, map.call); count = list ? list.array.elements.length : null; }
    else if (!callbackParams(use.parents).size) count = 1;
    if (count === null) return none(`${root.name} is drawn from a list that is built in code, so it cannot be changed here.`);
    counted.push({ use, count, from: total });
    total += count;
  }
  if (ref.copyTotal !== null && ref.copyTotal !== total) return none(`The page shows ${root.name} ${ref.copyTotal} times but its code uses it ${total} times, so which one this is cannot be told.`);
  const index = ref.copyIndex === null ? (total === 1 ? 0 : null) : ref.copyIndex;
  const entry = index === null ? null : counted.find((item) => index >= item.from && index < item.from + item.count);
  if (!entry) return none(`Could not tell which of the ${total} copies of ${root.name} this is.`);
  const local = index - entry.from;
  const { use } = entry;
  return {
    hit: { path: use.path, ast: use.tree, node: use.node, parents: use.parents },
    ref: { ...ref, file: use.path, line: use.node.openingElement.loc.start.line, column: use.node.openingElement.loc.start.column + 1, tag: jsxName(use.node.openingElement.name), copyIndex: local, copyTotal: entry.count, repeatIndex: local, repeatTotal: entry.count },
    via: root.name
  };
}

/** What can be done with this element: edited in place, or (when it is a list item) through its data record. */
function describe(ctx, hit, ref, depth = 0) {
  const { node, parents, path, ast } = hit;
  const parent = parents[parents.length - 1];
  const info = { file: path, tag: jsxName(node.openingElement.name), kind: 'jsx', canDuplicate: false, canDelete: false, canMove: false, reason: '', hit, ref, via: null };
  const component = depth < 3 ? componentRootOf(hit) : null;
  if (component) {
    const usage = resolveUsage(ctx, hit, ref, component);
    if (usage.reason) { info.reason = usage.reason; return info; }
    const inner = describe(ctx, usage.hit, usage.ref, depth + 1);
    inner.via = inner.via || usage.via;
    inner.tag = info.tag;
    return inner;
  }
  const root = mapRootOf(node, parents);
  if (root) {
    const list = resolveList(ctx, path, ast, root.call);
    if (!list) { info.reason = 'This item is drawn from a list that is built in code, so it cannot be copied, moved or removed here.'; return info; }
    const records = list.array.elements;
    const index = ref.copyTotal === records.length ? ref.copyIndex : ref.repeatTotal === records.length ? ref.repeatIndex : null;
    info.kind = 'record';
    info.root = root;
    info.list = { path: list.path, array: list.array, total: records.length, index };
    if (index === null || index === undefined || !records[index]) { info.reason = `Could not tell which of the ${records.length} items of the list this is.`; return info; }
    info.canDuplicate = true;
    info.canDelete = records.length > 1;
    info.canMove = records.length > 1;
    if (!info.canDelete) info.reason = 'A list must keep at least one item.';
    return info;
  }
  if (parent?.type === 'JSXElement' || parent?.type === 'JSXFragment') {
    info.canDuplicate = true; info.canDelete = true;
    const siblings = parent.children.filter((child) => child.type === 'JSXElement');
    info.canMove = siblings.length > 1;
    info.siblings = siblings;
    info.parent = parent;
    return info;
  }
  const container = parents[parents.length - 2];
  if (parent?.type === 'LogicalExpression' && parent.right === node && container?.type === 'JSXExpressionContainer') {
    info.canDelete = true; info.container = container;
    info.reason = 'This element appears only under a condition: it can be removed, not copied or moved.';
    return info;
  }
  info.reason = 'This is the main element of its component. Copy, move or delete the component where it is used, or ask the AI.';
  return info;
}

function ensureShared(ctx, path, shared) {
  const use = ctx.sharing(path);
  if (use) shared.set(path, use);
}

function styleEdit(ctx, plan) {
  const { node, path } = plan;
  const content = ctx.text(path);
  const opening = node.openingElement;
  const changes = Object.entries(plan.styles).map(([key, value]) => [styleKey(key), value === null || value === '' ? null : styleValue(styleKey(key), value)]);
  if (!changes.length) return null;
  const attr = opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === 'style');
  const entries = [];
  if (attr) {
    const expression = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : null;
    if (expression?.type !== 'ObjectExpression') throw new ValidationError('The style of this element comes from a variable, so it cannot be changed here.');
    expression.properties.forEach((prop) => {
      const name = prop.type === 'ObjectProperty' && !prop.computed ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.value) : null;
      entries.push({ name, text: content.slice(prop.start, prop.end), value: prop.type === 'ObjectProperty' ? content.slice(prop.value.start, prop.value.end) : null });
    });
  }
  changes.forEach(([key, value]) => {
    const at = entries.findIndex((entry) => entry.name === key);
    if (value === null) { if (at >= 0) entries.splice(at, 1); return; }
    const text = `${key}: ${value}`;
    if (at >= 0) entries[at] = { name: key, text, value }; else entries.push({ name: key, text, value });
  });
  const body = entries.length ? `{ ${entries.map((entry) => entry.text).join(', ')} }` : null;
  if (attr) {
    if (body) return { start: attr.value.expression.start, end: attr.value.expression.end, text: body };
    const from = content.slice(0, attr.start).search(/\s*$/);
    return { start: from, end: attr.end, text: '' };
  }
  if (!body) return null;
  const last = opening.attributes[opening.attributes.length - 1];
  const at = last ? last.end : opening.name.end;
  return { start: at, end: at, text: ` style={${body}}` };
}

function attributeEdits(ctx, plan, params) {
  const { node, path } = plan;
  const content = ctx.text(path);
  const opening = node.openingElement;
  const edits = [];
  Object.entries(plan.attrs).forEach(([name, raw]) => {
    if (!ATTRIBUTES.has(name)) throw new ValidationError(`The attribute “${String(name).slice(0, 40)}” cannot be changed here.`);
    const attr = opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === name);
    const remove = raw === null || raw === '';
    if (attr) {
      const value = attr.value;
      const literal = !value || value.type === 'StringLiteral'
        || (value.type === 'JSXExpressionContainer' && (value.expression.type === 'StringLiteral' || (value.expression.type === 'TemplateLiteral' && !value.expression.expressions.length)));
      if (!literal) {
        const used = bindingNames(value);
        if ([...used].some((identifier) => params.has(identifier))) throw new ValidationError(`The ${name} of this element comes from the repeated data of its list, so it cannot be changed for this item alone.`);
      }
      if (remove) { edits.push({ start: content.slice(0, attr.start).search(/\s*$/), end: attr.end, text: '' }); return; }
      if (!attr.value) edits.push({ start: attr.end, end: attr.end, text: `=${attributeValue(raw)}` });
      else edits.push({ start: attr.value.start, end: attr.value.end, text: attributeValue(raw) });
      return;
    }
    if (remove) return;
    const last = opening.attributes[opening.attributes.length - 1];
    const at = last ? last.end : opening.name.end;
    edits.push({ start: at, end: at, text: ` ${name}=${attributeValue(raw)}` });
  });
  return edits;
}

function applyEdits(content, edits) {
  const list = edits.map((edit, order) => ({ ...edit, order })).sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const merged = [];
  list.forEach((edit) => {
    const last = merged[merged.length - 1];
    if (last && edit.start === edit.end && last.start === last.end && last.start === edit.start) { last.text += edit.text; return; }
    if (last && edit.start < last.end) throw new ConflictError('Two of the changes touch the same piece of code. Save one of them first.', 'EDIT_OVERLAP');
    merged.push({ ...edit });
  });
  let out = '';
  let at = 0;
  merged.forEach((edit) => { out += content.slice(at, edit.start) + edit.text; at = edit.end; });
  return { content: out + content.slice(at), merged };
}

function mapper(merged) {
  return (position) => merged.reduce((sum, edit) => (edit.end <= position && !(edit.start === edit.end && edit.start === position) ? sum + edit.text.length - (edit.end - edit.start) : sum), position);
}

function structuralEdit(ctx, op, info, map) {
  const hit = info.hit;
  const path = info.kind === 'record' ? info.list.path : hit.path;
  const text = (where, position) => map(where, position);
  const content = ctx.working.get(path);
  const range = (node) => ({ start: text(path, node.start), end: text(path, node.end) });
  const slice = (r) => content.slice(r.start, r.end);
  const refuse = (action) => new ValidationError(info.reason || `This element cannot be ${action} here.`);
  if (op.op === 'duplicate' && !info.canDuplicate) throw refuse('copied');
  if (op.op === 'delete' && !info.canDelete) throw refuse('deleted');
  if (op.op === 'move' && !info.canMove) throw refuse('moved');
  let items = null;
  let pattern;
  let selfIndex;
  if (info.kind === 'record') { items = info.list.array.elements; pattern = RECORD_IDS; selfIndex = info.list.index; }
  else if (info.parent) { items = info.siblings; pattern = JSX_IDS; selfIndex = items.indexOf(hit.node); }
  const edit = (start, end, replacement) => [{ path, start, end, text: replacement }];

  if (op.op === 'delete') {
    if (!items) { const r = wholeLines(content, text(hit.path, info.container.start), text(hit.path, info.container.end)); return edit(r.start, r.end, ''); }
    if (info.kind === 'record') {
      const here = range(items[selfIndex]);
      if (selfIndex + 1 < items.length) return edit(here.start, range(items[selfIndex + 1]).start, '');
      return edit(range(items[selfIndex - 1]).end, here.end, '');
    }
    const here = range(hit.node);
    const r = wholeLines(content, here.start, here.end);
    return edit(r.start, r.end, '');
  }
  if (op.op === 'duplicate') {
    const here = range(items[selfIndex]);
    const copy = freshIds(slice(here), content, pattern);
    const own = /^\s*$/.test(content.slice(content.lastIndexOf('\n', here.start - 1) + 1, here.start));
    if (info.kind === 'record') {
      const edits = [{ path, start: here.end, end: here.end, text: own ? `,\n${lineIndent(content, here.start)}${copy}` : `, ${copy}` }];
      // The copy has the same data, so a key made from it would repeat: the key then also uses the item's position.
      const keyAttr = hit.node.openingElement.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name.name === 'key');
      const fn = info.root.fn;
      if (keyAttr?.value?.type === 'JSXExpressionContainer' && fn.params.length) {
        const expression = keyAttr.value.expression;
        const used = bindingNames(expression);
        const second = fn.params[1];
        const usesData = fn.params.some((param) => [...bindingNames(param)].some((name) => used.has(name) && second?.name !== name));
        if (usesData && !(second && used.has(second.name))) {
          const taken = bindingNames(fn);
          const name = second?.type === 'Identifier' ? second.name : ['index', 'i', 'idx', 'itemIndex'].find((candidate) => !taken.has(candidate));
          const code = ctx.working.get(hit.path);
          const first = fn.params[0];
          if (!second) {
            const closes = /^\s*\)/.test(ctx.text(hit.path).slice(first.end, first.end + 4));
            edits.push(closes ? { path: hit.path, start: text(hit.path, first.end), end: text(hit.path, first.end), text: `, ${name}` } : { path: hit.path, start: text(hit.path, first.start), end: text(hit.path, first.end), text: `(${ctx.text(hit.path).slice(first.start, first.end)}, ${name})` });
          }
          const inner = code.slice(text(hit.path, expression.start), text(hit.path, expression.end));
          edits.push({ path: hit.path, start: text(hit.path, expression.start), end: text(hit.path, expression.end), text: '`${' + inner + '}-${' + name + '}`' });
        }
      }
      return edits;
    }
    return edit(here.end, here.end, own ? `\n${lineIndent(content, here.start)}${copy}` : ` ${copy}`);
  }
  const other = selfIndex + (op.direction === 'up' ? -1 : 1);
  if (!items[other]) throw new ValidationError(op.direction === 'up' ? 'It is already the first one.' : 'It is already the last one.');
  const a = range(items[Math.min(selfIndex, other)]);
  const b = range(items[Math.max(selfIndex, other)]);
  return edit(a.start, b.end, slice(b) + content.slice(a.end, b.start) + slice(a));
}

/**
 * @param files   the site's files
 * @param page    the page being edited ({ componentPath, name })
 * @param ops     [{ op: 'style'|'attr'|'duplicate'|'delete'|'move', ref, styles?, attrs?, direction? }]
 * @returns { files, path, results }
 */
function applyElementOps(files, page, ops, { otherPages = [], acceptShared = false } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new ValidationError('There is nothing to save.');
  if (ops.length > MAX_OPS) throw new ValidationError('Too many changes at once. Save fewer.');
  const ctx = createContext(files, page, otherPages, acceptShared);
  const shared = new Map();
  const plans = new Map();
  const results = [];
  let structural = null;

  ops.forEach((op) => {
    if (!op || typeof op !== 'object') throw new ValidationError('That change is not valid.');
    const ref = cleanRef(op.ref);
    const hit = locate(ctx, ref);
    if (op.op === 'style' || op.op === 'attr') {
      const key = `${hit.path}:${hit.node.start}`;
      const plan = plans.get(key) || { ...hit, ref, styles: {}, attrs: {} };
      if (op.op === 'style') Object.assign(plan.styles, op.styles && typeof op.styles === 'object' ? op.styles : {});
      else Object.assign(plan.attrs, op.attrs && typeof op.attrs === 'object' ? op.attrs : {});
      plans.set(key, plan);
      ensureShared(ctx, hit.path, shared);
      results.push({ op: op.op, file: hit.path, line: ref.line });
      return;
    }
    if (!STRUCTURAL.has(op.op)) throw new ValidationError(op.op === 'duplicate' ? 'Duplicating elements is not available.' : 'That kind of change is not supported.');
    if (structural) throw new ValidationError('Do one copy, move or delete at a time.');
    const info = describe(ctx, hit, ref);
    const allowed = { duplicate: info.canDuplicate, delete: info.canDelete, move: info.canMove }[op.op];
    if (!allowed) throw new ValidationError(info.reason || 'This element cannot be changed that way here.');
    ensureShared(ctx, info.hit.path, shared);
    if (info.kind === 'record') ensureShared(ctx, info.list.path, shared);
    structural = { op, info };
    results.push({ op: op.op, file: info.kind === 'record' ? info.list.path : info.hit.path, line: info.ref.line, record: info.kind === 'record', via: info.via });
  });

  if (shared.size && !acceptShared) {
    throw new ConflictError('Part of this is shared with other places of the site. Confirm to change it everywhere it is used.', 'SHARED_COMPONENT', { files: [...shared.values()] });
  }

  const edits = new Map();
  const push = (path, edit) => { if (edit) edits.set(path, [...(edits.get(path) || []), edit]); };
  plans.forEach((plan) => {
    const params = callbackParams(plan.parents);
    push(plan.path, styleEdit(ctx, plan));
    attributeEdits(ctx, plan, params).forEach((edit) => push(plan.path, edit));
  });

  const working = new Map();
  const merges = new Map();
  ctx.working = working;
  const structuralPaths = structural ? [structural.info.hit.path, structural.info.kind === 'record' ? structural.info.list.path : null] : [];
  [...new Set([...edits.keys(), ...structuralPaths].filter(Boolean))].forEach((path) => {
    const done = applyEdits(ctx.text(path), edits.get(path) || []);
    working.set(path, done.content);
    merges.set(path, mapper(done.merged));
  });
  if (structural) {
    const map = (path, position) => (merges.get(path) ? merges.get(path)(position) : position);
    const list = structuralEdit(ctx, structural.op, structural.info, map);
    new Set(list.map((item) => item.path)).forEach((path) => { working.set(path, applyEdits(working.get(path), list.filter((item) => item.path === path)).content); });
  }

  const next = files.map((file) => (working.has(file.path) && working.get(file.path) !== file.content ? { ...file, content: working.get(file.path) } : file));
  const first = next.find((file, index) => file !== files[index]);
  return { files: next, path: first?.path || null, results };
}

/** What the window may offer for the selected element (read only). */
function inspectElement(files, page, rawRef, { otherPages = [] } = {}) {
  const ref = cleanRef(rawRef);
  const ctx = createContext(files, page, otherPages, true);
  const hit = locate(ctx, ref);
  const info = describe(ctx, hit, ref);
  const sharing = [...new Set([hit.path, info.hit.path, info.kind === 'record' ? info.list.path : null].filter(Boolean))].map((path) => ctx.sharing(path)).filter(Boolean);
  return {
    file: info.hit.path, tag: info.tag, kind: info.kind, via: info.via,
    canDuplicate: info.canDuplicate, canDelete: info.canDelete, canMove: info.canMove, reason: info.reason,
    list: info.list ? { file: info.list.path, total: info.list.total, index: info.list.index } : null,
    shared: sharing.length ? sharing : null
  };
}

async function editElements({ user, siteId, pageId, ops, acceptShared = false }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const others = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).select('name componentPath').lean();
  return trackProjectEdit(site.projectId, async () => {
    await assertNoRunningJob(site._id, page._id);
    const change = await changeFiles(site, (files) => applyElementOps(files, page, ops, { otherPages: others, acceptShared: Boolean(acceptShared) }));
    if (!change.changed.length) return { changed: false, files: [], verified: true };
    const instruction = `Visual edit on ${page.name}: ${[...new Set(ops.map((op) => op.op))].join(', ')} (${ops.length} change${ops.length === 1 ? '' : 's'})`;
    const done = await commitTextChange({ site, user, change, instruction });
    // The change counts as saved only when the stored files really hold it.
    const after = await store.readSite(site);
    const stored = new Map(after.files.map((file) => [file.path, file.content]));
    const verified = change.changed.every((file) => stored.get(file.path) === file.content);
    if (!verified) throw new ConflictError('The change was written but could not be confirmed. Reload the preview and check it.', 'NOT_VERIFIED');
    return { ...done, files: change.changed.map((file) => file.path), verified, results: change.extra.results };
  });
}

async function inspect({ user, siteId, pageId, ref }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const others = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).select('name componentPath').lean();
  const { files } = await store.readSite(site);
  return inspectElement(files, page, ref, { otherPages: others });
}

module.exports = { applyElementOps, inspectElement, editElements, inspect };
