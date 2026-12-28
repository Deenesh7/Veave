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
const logger = require('../../utils/logger');
const { trackProjectEdit, commitTextChange, applyTextBatch } = require('./templateTextEditor');
const { createState, itemOf, mergeItems, clearItems, mapsAround, componentOf, isReused } = require('./templateItemStyles');
const resolver = require('./templateTargetResolver');
const responsive = require('./templateResponsiveStyles');
const { planMove, fallbackPlace, unitOf, propsForExtraction, nameOfTag } = require('./templateMovePlanner');

const MAX_OPS = 200;
const REACHABLE_DEPTH = 12;
const STRUCTURAL = new Set(['delete', 'move', 'reorder', 'moveTo', 'insert', 'extract']);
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
    copyIndex: count(raw.copyIndex), copyTotal: count(raw.copyTotal), repeatIndex: count(raw.repeatIndex), repeatTotal: count(raw.repeatTotal),
    // Which copy this is: where the element and each component around it were written, with their list positions.
    at: Array.isArray(raw.at) ? raw.at.slice(0, 8).map((step) => ({
      ...cleanRef({ file: step?.file, line: step?.line, column: step?.column }),
      items: Array.isArray(step?.items) ? step.items.slice(0, 6).map(count).filter((item) => item !== null) : [],
      // The React key of each of those items (the stable name of the data record), when the item has one.
      keys: Array.isArray(step?.keys) ? step.keys.slice(0, 6).map((key) => (key === null || key === undefined ? null : String(key).slice(0, 160))) : []
    })) : null,
    // The preview's identity of the rendered element: checked against the current source by the target resolver.
    identity: resolver.cleanIdentity(raw.identity)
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
    /** The pages that show this file (the page being edited included), so the owner sees what an "all instances" edit reaches. */
    pagesUsing: (path) => [page, ...otherPages].filter((item) => item.componentPath === path || reachable(item.componentPath).has(path)).map((item) => ({ name: item.name, route: item.route || null, current: item === page })),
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
/**
 * The array a .map() runs over: [...], a list (`cards`), a list kept in an object (`site.nav`), or a list inside each item of an outer
 * list (`item.children` in a dropdown menu). The last one needs `ref`, which names the outer item; `nested` then carries the item's place.
 */
function resolveList(ctx, path, ast, call, ref = null) {
  const source = call.callee.object;
  if (source.type === 'ArrayExpression') return { path, array: source };
  if (source.type === 'Identifier') {
    const found = declaredValue(ctx, path, ast, source.name, 'ArrayExpression');
    if (found) return { path: found.path, array: found.node };
    return derivedList(ctx, path, ast, source, 0);
  }
  if (source.type === 'CallExpression') return derivedList(ctx, path, ast, source, 0);
  const names = [];
  let base = source;
  while (base.type === 'MemberExpression' && !base.computed && base.property.type === 'Identifier') { names.unshift(base.property.name); base = base.object; }
  if (base.type !== 'Identifier' || !names.length) return null;

  const around = [];                                   // the .map() callbacks this .map() is written inside, outermost first
  walk(ast, (node, parents) => {
    if (node !== call) return;
    parents.forEach((parent, i) => {
      const outer = parents[i - 1];
      if (/^(Arrow)?FunctionExpression$/.test(parent.type) && outer?.type === 'CallExpression' && outer.arguments[0] === parent && outer.callee.property?.name === 'map') around.push({ call: outer, fn: parent });
    });
  });
  const depth = around.map((item) => item.fn.params[0]?.name).lastIndexOf(base.name);
  if (depth < 0) {
    const object = declaredValue(ctx, path, ast, base.name, 'ObjectExpression');
    const found = object && resolver.propertyAt(object.node, names);
    return found?.node?.type === 'ArrayExpression' ? { path: object.path, array: found.node } : null;
  }
  const outer = resolveList(ctx, path, ast, around[depth].call, ref);
  if (!outer || !ref) return null;
  const places = ref.at?.[0]?.items?.length ? ref.at[0].items : (ref.identity?.itemChain || []).map((link) => link.index);
  const record = outer.array.elements[places[depth]];
  const found = record && resolver.propertyAt(record, names);
  if (found?.node?.type !== 'ArrayExpression') return null;
  return { path: outer.path, array: found.node, nested: true, index: Number.isInteger(places[depth + 1]) ? places[depth + 1] : null };
}

const KEEPS_ITEMS = new Set(['filter', 'slice', 'sort', 'toSorted', 'reverse', 'toReversed']);

/**
 * The array a list is derived from when it is filtered, sorted or sliced before it is drawn
 * (const shown = items.filter(...); useMemo(() => items.filter(...), [...])): { path, array } of the written data, or null.
 * The items are the same records, so removing one from the data removes it from the page.
 */
function derivedList(ctx, path, ast, expr, depth) {
  if (!expr || depth > 6) return null;
  if (expr.type === 'ArrayExpression') return { path, array: expr };
  if (expr.type === 'Identifier') {
    const direct = declaredValue(ctx, path, ast, expr.name, 'ArrayExpression');
    if (direct) return { path: direct.path, array: direct.node };
    const call = declaredValue(ctx, path, ast, expr.name, 'CallExpression');
    return call ? derivedList(ctx, call.path, ctx.ast(call.path), call.node, depth + 1) : null;
  }
  if (expr.type === 'ParenthesizedExpression' || expr.type === 'TSAsExpression') return derivedList(ctx, path, ast, expr.expression, depth + 1);
  if (expr.type !== 'CallExpression') return null;
  const callee = expr.callee;
  if (callee.type === 'MemberExpression' && !callee.computed && KEEPS_ITEMS.has(callee.property.name)) return derivedList(ctx, path, ast, callee.object, depth + 1);
  const hook = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' ? callee.property?.name : null;
  const fn = expr.arguments[0];
  if (hook === 'useMemo' && fn && /^(Arrow)?FunctionExpression$/.test(fn.type)) {
    if (fn.body.type !== 'BlockStatement') return derivedList(ctx, path, ast, fn.body, depth + 1);
    const ret = fn.body.body.find((statement) => statement.type === 'ReturnStatement');
    return ret ? derivedList(ctx, path, ast, ret.argument, depth + 1) : null;
  }
  return null;
}

/** The value a name was declared with (here, or in the file it is imported from), when it is of the wanted kind: { path, node }. */
function declaredValue(ctx, path, ast, name, type) {
  const declared = (tree, wanted) => {
    let hit = null;
    walk(tree, (node) => {
      if (!hit && node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === wanted && node.init?.type === type) hit = node.init;
    });
    return hit;
  };
  const local = declared(ast, name);
  if (local) return { path, node: local };
  let imported = null;
  walk(ast, (node) => {
    if (node.type !== 'ImportDeclaration' || imported) return;
    const spec = node.specifiers.find((item) => item.local.name === name);
    if (spec) imported = { from: node.source.value, name: spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported?.name };
  });
  if (!imported) return null;
  const target = pageDistinctness.resolveImport(path, imported.from, ctx.byPath);
  if (!target) return null;
  const tree = ctx.ast(target);
  if (imported.name === 'default') {
    let hit = null;
    walk(tree, (node) => { if (!hit && node.type === 'ExportDefaultDeclaration' && node.declaration.type === type) hit = node.declaration; });
    return hit ? { path: target, node: hit } : null;
  }
  const value = declared(tree, imported.name);
  return value ? { path: target, node: value } : null;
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
  // The preview names the place that used this component for the clicked instance: when it is one plain place, that is the instance.
  const above = ref.at?.[1];
  const named = above ? usages.filter((use) => use.path === above.file && use.node.openingElement.loc.start.line === above.line) : [];
  if (named.length === 1 && !mapsAround(named[0].parents).length && !callbackParams(named[0].parents).size) {
    const use = named[0];
    return {
      hit: { path: use.path, ast: use.tree, node: use.node, parents: use.parents },
      ref: { ...ref, file: use.path, line: use.node.openingElement.loc.start.line, column: use.node.openingElement.loc.start.column + 1, tag: jsxName(use.node.openingElement.name), copyIndex: 0, copyTotal: 1, repeatIndex: 0, repeatTotal: 1 },
      via: root.name
    };
  }
  let total = 0;
  const counted = [];
  for (const use of usages) {
    const map = mapRootOf(use.node, use.parents);
    let count = null;
    let list = null;
    if (map) { list = resolveList(ctx, use.path, use.tree, map.call); count = list ? list.array.elements.length : null; }
    else if (!callbackParams(use.parents).size) count = 1;
    if (count === null) return none(`${root.name} is drawn from a list that is built in code, so it cannot be changed here.`);
    counted.push({ use, count, from: total, map, list });
    total += count;
  }
  // The item is named by its key when the list has one that can be read from the data; the counts and positions below are fallback.
  let keyed = null;
  if (ref.identity?.itemKey && counted.length === 1 && counted[0].list) {
    const [only] = counted;
    const found = resolver.itemIndexByKey(only.list.array.elements, resolver.keyBinding(only.map.fn, ctx.text(only.use.path)), ref.identity.itemKey, resolver.positionOf(ref, only.list.array.elements.length));
    if (found.by === 'key') keyed = found.index;
    else if (found.by === 'missing') return none(`The selected item (${ref.identity.itemKey}) is not in the list of ${root.name} in this revision any more.`);
    else if (found.by === 'duplicate') return none(`Several items of the list of ${root.name} have the key “${ref.identity.itemKey}”, so which one this is cannot be told.`);
  }
  if (keyed === null && ref.copyTotal !== null && ref.copyTotal !== total) return none(`The page shows ${root.name} ${ref.copyTotal} times but its code uses it ${total} times, so which one this is cannot be told.`);
  const index = keyed !== null ? keyed : ref.copyIndex === null ? (total === 1 ? 0 : null) : ref.copyIndex;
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
    const list = resolveList(ctx, path, ast, root.call, ref);
    if (!list) { info.reason = 'This item is drawn from a list that is built in code, so it cannot be copied, moved or removed here.'; return info; }
    const records = list.array.elements;
    // The key of the selected item decides which record it is; its position on the page only when the list has no readable key.
    const byKey = resolver.itemIndexByKey(records, resolver.keyBinding(root.fn, ctx.text(path)), ref.identity?.itemKey, resolver.positionOf(ref, records.length));
    const positional = ref.copyTotal === records.length ? ref.copyIndex : ref.repeatTotal === records.length ? ref.repeatIndex : null;
    const index = byKey.by === 'key' ? byKey.index : byKey.by === 'position' ? (list.nested ? list.index : positional) : null;
    info.kind = 'record';
    info.root = root;
    info.list = { path: list.path, array: list.array, total: records.length, index, resolvedBy: byKey.by === 'key' ? 'key' : 'position' };
    if (byKey.by === 'missing') { info.reason = `The selected item (${ref.identity.itemKey}) is not in this list any more: the website changed since it was selected.`; return info; }
    if (byKey.by === 'duplicate') { info.reason = `${byKey.indexes.length} items of this list have the key “${ref.identity.itemKey}”, so which one was selected cannot be told.`; info.list.index = null; info.list.candidates = byKey.indexes; return info; }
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
    // Shown under a condition: it travels together with that condition ({cond && <p />}), never alone.
    const unit = unitOf(node, parents);
    if (unit.kind === 'conditional') info.unit = unit;
    info.reason = 'This element appears only under a condition: it can be removed or moved (with its condition), not copied or reordered.';
    return info;
  }
  if (parent?.type === 'ConditionalExpression') {
    const unit = unitOf(node, parents);
    if (unit.kind === 'conditional') { info.unit = unit; info.reason = 'This element appears only under a condition: it can be moved (with its condition), not copied or reordered.'; return info; }
    info.reason = unit.reason || info.reason;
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
  if (!changes.length && !plan.items) return null;
  const attr = opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === 'style');
  const entries = [];
  if (attr) {
    const expression = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : null;
    if (expression?.type !== 'ObjectExpression') throw new ValidationError('The style of this element comes from a variable, so it cannot be changed here.');
    expression.properties.forEach((prop) => {
      const name = prop.type === 'ObjectProperty' && !prop.computed ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.value) : null;
      entries.push({ name, node: prop, text: content.slice(prop.start, prop.end), value: prop.type === 'ObjectProperty' ? content.slice(prop.value.start, prop.value.end) : null });
    });
  }
  // A change meant for every item also replaces the values single items were given before, or those would still win.
  if (plan.clear?.size) clearItems(entries, plan.clear, content);
  changes.forEach(([key, value]) => {
    const at = entries.findIndex((entry) => entry.name === key);
    if (value === null) { if (at >= 0) entries.splice(at, 1); return; }
    const text = `${key}: ${value}`;
    if (at >= 0) entries[at] = { name: key, text, value }; else entries.push({ name: key, text, value });
  });
  if (plan.items) {
    const write = (styles) => Object.fromEntries(Object.entries(styles).map(([name, value]) => [styleKey(name), value === null || value === '' ? null : styleValue(styleKey(name), value)]));
    mergeItems(entries, Object.fromEntries(Object.entries(plan.items).map(([expr, table]) => [expr, Object.fromEntries(Object.entries(table).map(([key, styles]) => [key, write(styles)]))])), content);
  }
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

const isLiteralValue = (value) => !value || value.type === 'StringLiteral'
  || (value.type === 'JSXExpressionContainer' && (value.expression.type === 'StringLiteral' || (value.expression.type === 'TemplateLiteral' && !value.expression.expressions.length)));

/** The innermost list an element is drawn from: { call, fn } (the .map call and its callback). */
function innermostMap(parents) {
  const fns = mapsAround(parents);
  const fn = fns[fns.length - 1];
  return fn ? { fn, call: parents[parents.indexOf(fn) - 1] } : null;
}

/**
 * Whether an attribute of the element is read from the data record of its list ({ path } of fields), or is written by hand (null).
 * { problem } when it uses the list's data in a way that cannot be followed to one field.
 */
function bindingFor(ctx, hit, name) {
  const attr = hit.node.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === name);
  if (!attr || isLiteralValue(attr.value)) return null;
  const map = innermostMap(hit.parents);
  if (!map) return null;
  const path = resolver.memberPath(attr.value.expression, map.fn);
  if (path?.length) return { ...map, path, name };
  const used = bindingNames(attr.value);
  const params = callbackParams(hit.parents);
  if ([...used].some((identifier) => params.has(identifier))) return { problem: `The ${name} of this element comes from the repeated data of its list in a way that cannot be followed to one field, so it cannot be changed for one item alone.` };
  return null;
}

/** Writes a value into the field of one record: replaces what is there, or adds the field. */
function recordFieldEdit(ctx, list, index, path, raw) {
  const record = list.array.elements[index];
  const found = resolver.propertyAt(record, path);
  const value = quote(raw === null ? '' : raw);
  if (found?.prop) return { path: list.path, start: found.node.start, end: found.node.end, text: value };
  if (path.length !== 1 || record?.type !== 'ObjectExpression') throw resolver.ambiguous(`The item has no field “${path.join('.')}” that could be changed.`, { canApplyToAll: false });
  const last = record.properties[record.properties.length - 1];
  const key = /^[A-Za-z_$][\w$]*$/.test(path[0]) ? path[0] : quote(path[0]);
  if (!last) return { path: list.path, start: record.start + 1, end: record.end - 1, text: ` ${key}: ${value} ` };
  return { path: list.path, start: last.end, end: last.end, text: `, ${key}: ${value}` };
}

/** The item that was selected inside its list, from its key (or, when the list has no readable key, from its place on the page). */
function selectedItem(ctx, hit, ref, map, list) {
  const records = list.array.elements;
  const byKey = resolver.itemIndexByKey(records, resolver.keyBinding(map.fn, ctx.text(hit.path)), ref.identity?.itemKey, resolver.positionOf(ref, records.length));
  if (byKey.by === 'key') return byKey.index;
  if (byKey.by === 'missing') throw resolver.ambiguous(`The selected item (${ref.identity.itemKey}) is not in this list any more: the website changed since it was selected.`);
  if (byKey.by === 'duplicate') throw resolver.ambiguous(`${byKey.indexes.length} items of this list have the key “${ref.identity.itemKey}”, so which one was selected cannot be told.`, { candidates: byKey.indexes });
  const position = list.nested ? list.index : ref.copyTotal === records.length ? ref.copyIndex : ref.repeatTotal === records.length ? ref.repeatIndex : null;
  if (Number.isInteger(position) && records[position]) return position;
  throw resolver.ambiguous(`Could not tell which of the ${records.length} items of the list was selected, so nothing was changed.`, { candidates: records.map((_, index) => index) });
}

function dataEdits(ctx, plan, binding, raw) {
  const ast = ctx.ast(plan.path);
  const list = resolveList(ctx, plan.path, ast, binding.call, plan.ref);
  if (!list) throw resolver.ambiguous(`The ${binding.name} of this element comes from a list that is built in code, so it cannot be changed here.`);
  if (ctx.noteShared) ctx.noteShared(list.path);
  const records = list.array.elements;
  const indexes = plan.scope === 'all-instances' ? records.map((_, index) => index) : [selectedItem(ctx, plan, plan.ref, binding, list)];
  return indexes.map((index) => recordFieldEdit(ctx, list, index, binding.path, raw));
}


/** The text of a string written as an attribute value or a plain string expression, or undefined. */
const attrText = (value) => (!value ? undefined : value.type === 'StringLiteral' ? value.value : resolver.literal(value.expression));

/**
 * One copy's value of an attribute, written as { "b1": "new" }[veaveAt] ?? "original": the other copies keep the original and
 * the component stays reusable. A second edit of the same copy updates its entry; clearing the last entry restores the plain value.
 */
function itemAttrEdit(ctx, plan, name, changes) {
  // Several copies of the same element changed in one save: all of them go into the one table, in the order they were made.
  const item = changes[0].item;
  if (changes.some((entry) => entry.item.expr !== item.expr)) throw new ValidationError(`The copies of this element are told apart in different ways, so their ${name} cannot be changed in one save. Save one of them first.`);
  const { node, path } = plan;
  const content = ctx.text(path);
  const opening = node.openingElement;
  const attr = opening.attributes.find((entry) => entry.type === 'JSXAttribute' && entry.name.name === name);
  changes.forEach((entry) => { if (entry.raw !== null && entry.raw !== '') attributeValue(entry.raw); });
  let table = {};
  let fallback = null;
  if (attr) {
    if (isLiteralValue(attr.value) && attr.value) fallback = JSON.stringify(attrText(attr.value));
    else {
      const e = attr.value?.expression;
      const lookup = e?.type === 'LogicalExpression' && e.operator === '??' ? e.left : null;
      if (lookup && lookup.type === 'MemberExpression' && lookup.computed && lookup.object.type === 'ObjectExpression' && content.slice(lookup.property.start, lookup.property.end) === item.expr) {
        lookup.object.properties.forEach((prop) => { table[prop.key.value] = content.slice(prop.value.start, prop.value.end); });
        fallback = content.slice(e.right.start, e.right.end);
      } else {
        // The value is worked out by the code (a prop, a variable, a helper, an expression): it stays exactly as it is for every other copy
        // and becomes the fallback of this copy's own entry. The copy gets its value from the table, the code is not replaced or removed.
        const original = e ? content.slice(e.start, e.end) : null;
        if (!original || /[\r\n]\s*\/\/|\/\*/.test(original)) throw resolver.ambiguous(`The ${name} of this element is calculated by the code in a way that cannot be kept next to a value for this copy alone.`);
        fallback = /^[\w$.]+$/.test(original) ? original : `(${original})`;
      }
    }
  }
  changes.forEach((entry) => { if (entry.raw === null || entry.raw === '') delete table[entry.item.key]; else table[entry.item.key] = JSON.stringify(String(entry.raw)); });
  const start = attr ? attr.start : (opening.attributes.length ? opening.attributes[opening.attributes.length - 1].end : opening.name.end);
  const end = attr ? attr.end : start;
  const lead = attr ? '' : ' ';
  if (!Object.keys(table).length) {
    if (fallback === null) return { start: attr ? content.slice(0, attr.start).search(/\s*$/) : start, end, text: '' };
    const plain = fallback.startsWith('"') ? attributeValue(JSON.parse(fallback)) : `{${fallback}}`;
    return { start, end, text: `${lead}${name}=${plain}` };
  }
  const entries = Object.entries(table).map(([key, value]) => `${JSON.stringify(key)}: ${value}`).join(', ');
  return { start, end, text: `${lead}${name}={{ ${entries} }[${item.expr}] ?? ${fallback ?? 'undefined'}}` };
}

/**
 * Whether the field an attribute reads is also shown to the visitor (or is the item's key) inside the same repeated item. A picture's alt
 * text is often the item's caption (`alt={tile.label}` with `{tile.label}` printed on the card): writing a new alt into it would rewrite the
 * caption, so it is left alone when a picture is replaced.
 */
function fieldShownElsewhere(ctx, plan, binding) {
  const fn = binding.fn;
  const param = fn?.params?.[0]?.type === 'Identifier' ? fn.params[0].name : null;
  if (!param) return false;
  const body = ctx.text(plan.path).slice(fn.start, fn.end);
  const expression = `${param}.${binding.path.join('.')}`;
  const uses = body.split(expression).length - 1;
  return uses > 1;
}

const walkNodes = (node, visit) => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((item) => walkNodes(item, visit)); return; }
  if (typeof node.type === 'string') visit(node);
  Object.keys(node).forEach((key) => { if (key !== 'loc' && key !== 'tokens' && key !== 'comments' && node[key] && typeof node[key] === 'object') walkNodes(node[key], visit); });
};

/**
 * An attribute written as `item.field`, where `item` is `const item = list[index]` and `list` is an array of records in the same file
 * (a tab strip, a slider: one tag shows the chosen record). The picture belongs to ONE record: the one whose value is what the preview
 * showed. Its field is the edit. Returns an edit, 'keep' (a text field the picture change must not touch), null (another kind of
 * expression: handled as before) or throws when the record cannot be told apart.
 */
function traceRecordField(ctx, plan, value, name, raw) {
  const e = value?.type === 'JSXExpressionContainer' ? value.expression : null;
  if (!e || e.type !== 'MemberExpression' || e.computed || e.object.type !== 'Identifier' || e.property.type !== 'Identifier') return null;
  const ast = ctx.ast(plan.path);
  let listName = null;
  walkNodes(ast, (node) => {
    if (!listName && node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === e.object.name
      && node.init?.type === 'MemberExpression' && node.init.computed && node.init.object.type === 'Identifier') listName = node.init.object.name;
  });
  if (!listName) return null;
  let array = null;
  walkNodes(ast, (node) => {
    if (!array && node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === listName && node.init?.type === 'ArrayExpression') array = node.init;
  });
  if (!array) return null;
  if (name !== 'src' && name !== 'srcSet') return name === 'alt' ? 'keep' : null;
  const field = (record) => (record?.type === 'ObjectExpression'
    ? record.properties.find((prop) => prop.type === 'ObjectProperty' && !prop.computed && (prop.key.name === e.property.name || prop.key.value === e.property.name) && prop.value.type === 'StringLiteral')
    : null);
  const before = String(plan.from?.[name] || '');
  const matches = array.elements.map(field).filter((prop) => prop && prop.value.value && before && (before === prop.value.value || before.endsWith(prop.value.value)));
  if (matches.length !== 1) {
    throw resolver.ambiguous(matches.length > 1
      ? `This picture is the same file for ${matches.length} entries of its list (${listName}), so changing it would change all of them. Give each entry its own picture first, then change it.`
      : `Which entry of the list (${listName}) this picture belongs to cannot be told, so nothing was changed.`);
  }
  return { start: matches[0].value.start, end: matches[0].value.end, text: JSON.stringify(raw) };
}

function attributeEdits(ctx, plan, params) {
  const { node, path } = plan;
  const content = ctx.text(path);
  const opening = node.openingElement;
  const edits = [];
  Object.entries(plan.attrs).forEach(([name, raw]) => {
    if (plan.itemAttrs?.[name]) {
      if (!ATTRIBUTES.has(name)) throw new ValidationError(`The attribute “${String(name).slice(0, 40)}” cannot be changed here.`);
      edits.push(itemAttrEdit(ctx, plan, name, plan.itemAttrs[name]));
      return;
    }
    if (!ATTRIBUTES.has(name)) throw new ValidationError(`The attribute “${String(name).slice(0, 40)}” cannot be changed here.`);
    const attr = opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === name);
    const remove = raw === null || raw === '';
    // A picture inside <picture>: its <source> variants would still win over the new <img src>, so they name the new picture too.
    if (name === 'src' && !remove && jsxName(opening.name) === 'img') {
      const picture = [...(plan.parents || [])].reverse().find((parent) => parent.type === 'JSXElement' && jsxName(parent.openingElement.name) === 'picture');
      (picture?.children || []).filter((child) => child.type === 'JSXElement' && jsxName(child.openingElement.name) === 'source').forEach((source) => {
        const set = source.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && (item.name.name === 'srcSet' || item.name.name === 'srcset'));
        if (set?.value && isLiteralValue(set.value)) edits.push({ start: set.value.start, end: set.value.end, text: attributeValue(raw) });
      });
    }
    if (attr) {
      const value = attr.value;
      if (!isLiteralValue(value)) {
        const bound = bindingFor(ctx, { ...plan }, name);
        if (bound?.problem) throw resolver.ambiguous(bound.problem);
        // A value read from the item's data record is changed in that record, for the selected item only (or every item on request).
        if (bound && name === 'alt' && plan.attrs.src !== undefined && fieldShownElsewhere(ctx, plan, bound)) { plan.keptAlt = true; return; }
        if (bound) { dataEdits(ctx, plan, bound, remove ? '' : String(raw)).forEach((edit) => edits.push(edit)); return; }
        // Read from one record of a data array (const item = list[active], then item.field): that record is changed, never the shared tag.
        const traced = traceRecordField(ctx, plan, value, name, remove ? '' : String(raw));
        if (traced === 'keep') { plan.keptAlt = true; return; }
        if (traced) { edits.push(traced); return; }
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
  void params;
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

/** The part of a plan the window may see (no syntax-tree nodes). */
function publicPlan(plan) {
  return { valid: plan.valid, scope: plan.scope || null, unit: plan.unit || null, sameCallback: Boolean(plan.sameCallback), leavesLoop: Boolean(plan.leavesLoop), entersLoop: Boolean(plan.entersLoop), requiresExtraction: Boolean(plan.requiresExtraction), deps: plan.deps || [], lost: plan.lost || [], options: plan.options || [], reason: plan.reason || '', note: plan.note || '', adjusted: Boolean(plan.adjusted) };
}

/** Takes the element out of its parent and writes it into another container of the same file, before, after or inside something. */
function moveToEdit(ctx, op, info, map) {
  const source = info.hit;
  const path = source.path;
  let target = op.target;
  const targetHit = target.kind === 'inside' ? target.hit : target.other.hit;
  if (targetHit.path !== path) throw new ValidationError('The two places are written in different files (components), so the element cannot be moved between them here.');
  let holder = target.kind === 'inside' ? target.hit.node : target.other.parent;
  // What really travels: the element, or {condition && element} when it is only shown under a condition.
  const plan0 = planMove({ source: { node: source.node, parents: source.parents }, destinationParents: target.kind === 'inside' ? target.hit.parents : target.other.hit.parents, text: ctx.text(path) });
  const unitNode = plan0.unitNode || source.node;
  const home = info.parent || info.unit?.holder;
  let plan = plan0;
  if (!plan0.valid) {
    // The drop would take the element away from the data it shows: it is placed inside the nearest place that still sees that data.
    const place = plan0.unit ? fallbackPlace(plan0, source) : null;
    if (!place || !place.node.closingElement) {
      const error = new ValidationError(plan0.reason || 'This element cannot be moved there.');
      error.code = 'MOVE_SCOPE';
      error.details = { plan: publicPlan(plan0) };
      throw error;
    }
    target = { kind: 'inside', hit: { path, node: place.node, parents: place.parents } };
    holder = place.node;
    plan = { ...plan0, valid: true, adjusted: true, lost: [], requiresExtraction: false, options: [], note: 'It shows data of its list item, so it was kept inside that item.' };
  }
  if (unitNode.start <= holder.start && holder.end <= unitNode.end) throw new ValidationError('An element cannot be moved into itself.');
  if (target.kind === 'beside' && target.other.hit.node === source.node) throw new ValidationError('That is the element itself.');
  if (holder === home && !plan.adjusted) throw new ValidationError('It is already inside that container: move it among its neighbours instead.');
  if (target.kind === 'inside' && !holder.closingElement) throw new ValidationError('That element has no inside to put something into.');
  ctx.movePlan = publicPlan(plan);
  const sourceRange = unitNode;

  const content = ctx.working.get(path);
  const at = (position) => map(path, position);
  const start = at(sourceRange.start);
  const end = at(sourceRange.end);
  const sourceIndent = lineIndent(content, start);
  const raw = content.slice(start, end);
  const copyFor = (indent) => raw.split('\n').map((row, index) => (index === 0 ? row : (row.startsWith(sourceIndent) ? indent + row.slice(sourceIndent.length) : row))).join('\n');
  const gone = wholeLines(content, start, end);
  const removal = { path, start: gone.start, end: gone.end, text: '' };
  let insertion;
  if (target.kind === 'inside') {
    const openEnd = at(holder.openingElement.end);
    const closeStart = at(holder.closingElement.start);
    const parentIndent = lineIndent(content, at(holder.start));
    const childIndent = `${parentIndent}  `;
    const inner = content.slice(openEnd, closeStart);
    insertion = inner.trim() === ''
      ? { path, start: openEnd, end: closeStart, text: `\n${childIndent}${copyFor(childIndent)}\n${parentIndent}` }
      : { path, start: openEnd, end: openEnd, text: `\n${childIndent}${copyFor(childIndent)}` };
  } else {
    const anchor = target.other.hit.node;
    const anchorStart = at(anchor.start);
    const anchorEnd = at(anchor.end);
    const indent = lineIndent(content, anchorStart);
    const own = /^\s*$/.test(content.slice(content.lastIndexOf('\n', anchorStart - 1) + 1, anchorStart));
    if (op.placement === 'before') {
      const lineStart = content.lastIndexOf('\n', anchorStart - 1) + 1;
      insertion = own ? { path, start: lineStart, end: lineStart, text: `${indent}${copyFor(indent)}\n` } : { path, start: anchorStart, end: anchorStart, text: `${copyFor(indent)} ` };
    } else {
      insertion = { path, start: anchorEnd, end: anchorEnd, text: own ? `\n${indent}${copyFor(indent)}` : ` ${copyFor(indent)}` };
    }
  }
  return [removal, insertion];
}

const pascal = (text) => String(text || '').replace(/[^A-Za-z0-9]+(.)?/g, (_, ch) => (ch ? ch.toUpperCase() : '')).replace(/^[a-z]/, (ch) => ch.toUpperCase());

/**
 * Turns one element into its own component. Every value the element reads from where it is written (a list item, a variable or a prop
 * of the component around it) becomes a prop of the new component, and the element is replaced by <Name prop={prop} />, so it keeps
 * showing exactly the same data in the same place. Nothing is hardcoded and no variable is left undefined.
 */
function extractEdit(ctx, op, info, map) {
  const source = info.hit;
  const path = source.path;
  const content = ctx.working.get(path);
  const at = (position) => map(path, position);
  const props = propsForExtraction(source.node, source.parents, ctx.text(path));
  const taken = (name) => new RegExp(`\\b${name}\\b`).test(content);
  const tag = nameOfTag(source.node.openingElement.name).replace(/\..*/, '');
  let base = pascal(op.name) || `${pascal(tag) || 'Block'}Block`;
  if (!/^[A-Z][A-Za-z0-9]*$/.test(base)) throw new ValidationError('A component name starts with a capital letter and uses letters and digits only.');
  let name = base;
  for (let n = 2; taken(name); n += 1) name = `${base}${n}`;
  const start = at(source.node.start);
  const end = at(source.node.end);
  const sourceIndent = lineIndent(content, start);
  const raw = content.slice(start, end);
  const body = raw.split('\n').map((row, index) => (index === 0 ? row : (row.startsWith(sourceIndent) ? `    ${row.slice(sourceIndent.length)}` : `    ${row.trimStart()}`))).join('\n');
  const component = `function ${name}(${props.length ? `{ ${props.join(', ')} }` : ''}) {\n  return (\n    ${body}\n  );\n}\n\n`;
  const statement = source.parents.find((node, index) => source.parents[index - 1]?.type === 'Program');
  if (!statement) throw new ValidationError('Where to write the new component could not be found in this file.');
  ctx.movePlan = { valid: true, scope: 'extract', unit: 'element', deps: props.map((prop) => ({ name: prop })), lost: [], options: [], reason: '', note: `${name} receives ${props.length ? props.join(', ') : 'no values'} as props.`, component: name, props };
  return [
    { path, start, end, text: `<${name}${props.map((prop) => ` ${prop}={${prop}}`).join('')} />` },
    { path, start: at(statement.start), end: at(statement.start), text: component }
  ];
}

const SVG_PLACEHOLDER = "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='500'%3E%3Crect width='100%25' height='100%25' fill='%23e5e1d8'/%3E%3C/svg%3E";

// A new picture gets a size of its own: at its natural size a photo covers everything around it. In a header or footer it is logo-sized.
const NEW_IMAGE_STYLE = {
  compact: "{{ height: 40, width: 'auto', maxWidth: 160, objectFit: 'contain' }}",
  normal: "{{ width: '100%', maxWidth: 480, height: 'auto' }}"
};

/** New JSX for the Text and Image buttons of the editor. */
// What the owner did to a new picture in the editor (resized it, placed it, rounded it) is written as its style, on top of the default one.
const NEW_IMAGE_STYLE_KEYS = new Set(['width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight', 'position', 'left', 'top', 'right', 'bottom', 'margin', 'marginLeft', 'marginTop', 'marginRight', 'marginBottom', 'objectFit', 'objectPosition', 'borderRadius', 'aspectRatio', 'zIndex', 'flex', 'flexBasis', 'flexGrow', 'flexShrink', 'gridColumn', 'gridRow', 'display']);
function newImageStyle(op) {
  const base = op.compact ? { height: 40, width: 'auto', maxWidth: 160, objectFit: 'contain' } : { width: '100%', maxWidth: 480, height: 'auto' };
  for (const [key, raw] of Object.entries(op.style || {})) {
    if (!NEW_IMAGE_STYLE_KEYS.has(key)) continue;
    const value = String(raw ?? '').trim();
    if (value === '') { delete base[key]; continue; }
    if (!/^[\w\s%.,()#/+-]{1,80}$/.test(value)) continue;
    base[key] = /^-?\d+(\.\d+)?px$/.test(value) ? Number.parseFloat(value) : value;
  }
  const body = Object.entries(base).map(([key, value]) => `${key}: ${typeof value === 'number' ? value : `'${String(value).replace(/'/g, '')}'`}`).join(', ');
  return `{{ ${body} }}`;
}

// "//assets/x.png" is read by the browser as the address of another website ("assets"): a picture of this site is always "/assets/x.png".
// A real protocol-relative address names a host (it has a dot, or is localhost) and is left alone.
function localAddress(src) {
  const m = /^\/\/+([^/?#]*)(.*)$/.exec(src);
  if (!m) return src;
  return /\.|^localhost(?::\d+)?$/i.test(m[1]) ? src : `/${m[1]}${m[2]}`;
}

function newMarkup(op) {
  if (op.kind === 'image') {
    const src = op.src === undefined || op.src === null || op.src === '' ? SVG_PLACEHOLDER : localAddress(String(op.src));
    const style = op.style && typeof op.style === 'object' ? newImageStyle(op) : NEW_IMAGE_STYLE[op.compact ? 'compact' : 'normal'];
    return `<img src=${attributeValue(src)} alt=${attributeValue(op.alt || '')} style=${style} />`;
  }
  if (op.kind !== 'text') throw new ValidationError('Only text and images can be added here.');
  const text = String(op.text || 'New text').slice(0, 2000).replace(/\s*\n\s*/g, ' ');
  return `<p>${/[{}<>]/.test(text) ? `{${JSON.stringify(text)}}` : text}</p>`;
}

/** Writes a new element next to the selected one (after it) or inside it (as its last child), keeping the surrounding formatting. */
function insertEdit(ctx, op, info, map, guard = null) {
  if (info.kind !== 'jsx') throw new ValidationError('Items of a list are added by copying an item. Select the container around the list to add something next to it.');
  const path = info.hit.path;
  const content = ctx.working.get(path);
  const at = (position) => map(path, position);
  const raw = newMarkup(op);
  const markup = guard ? `{${keyList([guard.key])}.includes(${guard.expr}) && ${raw}}` : raw;
  if (op.placement === 'inside') {
    const holder = info.hit.node;
    if (!holder.closingElement) throw new ValidationError('That element has no inside to put something into.');
    const openEnd = at(holder.openingElement.end);
    const closeStart = at(holder.closingElement.start);
    const parentIndent = lineIndent(content, at(holder.start));
    const childIndent = `${parentIndent}  `;
    return [content.slice(openEnd, closeStart).trim() === ''
      ? { path, start: openEnd, end: closeStart, text: `\n${childIndent}${markup}\n${parentIndent}` }
      : { path, start: closeStart - (content.slice(openEnd, closeStart).length - content.slice(openEnd, closeStart).trimEnd().length), end: closeStart - (content.slice(openEnd, closeStart).length - content.slice(openEnd, closeStart).trimEnd().length), text: `\n${childIndent}${markup}` }];
  }
  if (!info.parent) throw new ValidationError('Nothing can be added next to this element. Select its container and add inside it.');
  if (op.placement === 'before') {
    const from = at(info.hit.node.start);
    const lineStart = content.lastIndexOf('\n', from - 1) + 1;
    const lead = content.slice(lineStart, from);
    return [{ path, start: from, end: from, text: /^\s*$/.test(lead) ? `${markup}\n${lead}` : `${markup} ` }];
  }
  const end = at(info.hit.node.end);
  const start = at(info.hit.node.start);
  const indent = lineIndent(content, start);
  const own = /^\s*$/.test(content.slice(content.lastIndexOf('\n', start - 1) + 1, start));
  return [{ path, start: end, end, text: own ? `\n${indent}${markup}` : ` ${markup}` }];
}


/**
 * Removing, copying or adding an element for ONE instance of a shared component is written as a condition on the instance:
 *   {!["b1"].includes(veaveAt) && <h2>…</h2>}      removed for instance b1 only
 *   {["b1"].includes(veaveAt) && <h2>…</h2>}       a copy (or a new element) that only instance b1 shows
 * so the shared markup is kept and every other instance renders exactly what it did before.
 */
function guardOf(ctx, path, container, expr) {
  const e = container?.type === 'JSXExpressionContainer' ? container.expression : null;
  if (e?.type !== 'LogicalExpression' || e.operator !== '&&') return null;
  const negative = e.left.type === 'UnaryExpression' && e.left.operator === '!';
  const call = negative ? e.left.argument : e.left;
  const list = call?.type === 'CallExpression' && call.callee.type === 'MemberExpression' && call.callee.property.name === 'includes' ? call.callee.object : null;
  const content = ctx.text(path);
  if (list?.type !== 'ArrayExpression' || call.arguments.length !== 1 || content.slice(call.arguments[0].start, call.arguments[0].end) !== expr) return null;
  if (!list.elements.every((item) => item.type === 'StringLiteral')) return null;
  return { negative, keys: list.elements.map((item) => item.value), expr: e, list, container };
}

const keyList = (keys) => `[${keys.map((key) => JSON.stringify(key)).join(', ')}]`;

function guardEdit(ctx, op, info, map, guard) {
  const hit = info.hit;
  const path = hit.path;
  const content = ctx.working.get(path);
  const at = (position) => map(path, position);
  const node = hit.node;
  const parent = hit.parents[hit.parents.length - 1];
  const container = hit.parents[hit.parents.length - 2];
  const own = guardOf(ctx, path, container, guard.expr);
  if (op.op === 'delete') {
    if (!info.parent && info.container) {
      if (!own || own.negative) throw new ValidationError('This element is shown under a condition of its own, so it cannot be removed for one instance alone.');
      const r = wholeLines(content, at(info.container.start), at(info.container.end));
      return [{ path, start: r.start, end: r.end, text: '' }];
    }
    if (parent?.type === 'LogicalExpression' && own?.negative) {
      if (own.keys.includes(guard.key)) return [];
      return [{ path, start: at(own.list.start), end: at(own.list.end), text: keyList([...own.keys, guard.key]) }];
    }
    return [{ path, start: at(node.start), end: at(node.end), text: `{!${keyList([guard.key])}.includes(${guard.expr}) && ${content.slice(at(node.start), at(node.end))}}` }];
  }
  if (op.op === 'duplicate') {
    const start = at(node.start);
    const end = at(node.end);
    const copy = freshIds(content.slice(start, end), content, JSX_IDS);
    const indent = lineIndent(content, start);
    const alone = /^\s*$/.test(content.slice(content.lastIndexOf('\n', start - 1) + 1, start));
    const text = `{${keyList([guard.key])}.includes(${guard.expr}) && ${copy}}`;
    return [{ path, start: end, end, text: alone ? `\n${indent}${text}` : ` ${text}` }];
  }
  throw new ValidationError('That change cannot be limited to one instance.');
}


/**
 * A copy of an element that names an instance (veaveAt="b1") is a NEW instance: it gets a name of its own, and (see cloneInstances)
 * whatever the original instance was given (its styles, texts, removed or added elements) is copied under that name, so the copy
 * starts out looking like the original and can then be edited independently.
 */
function renameInstances(ctx, text) {
  if (!ctx.copies || !/veaveAt=/.test(text)) return text;
  return text.replace(/veaveAt=(?:"(b\d+)"|\{[^{}]*\})/g, (whole) => whole.replace(/\bb(\d+)\b/g, (name) => {
    if (!ctx.renamed.has(name)) { ctx.copies.next += 1; ctx.renamed.set(name, `b${ctx.copies.next}`); }
    return ctx.renamed.get(name);
  }));
}

/** Copies the entries kept under an instance name to the name of its copy, in every file that holds them. */
function cloneInstances(files, renamed) {
  if (!renamed.size) return files;
  return files.map((file) => {
    if (typeof file.content !== 'string' || file.encoding === 'base64' || !/\.[jt]sx?$/.test(file.path) || !/veaveAt|includes\(/.test(file.content)) return file;
    let ast;
    try { ast = parseSource(file.content); } catch { return file; }
    if (!ast) return file;
    const edits = [];
    walk(ast, (node, parents) => {
      const parent = parents[parents.length - 1];
      if (node.type === 'ObjectProperty' && !node.computed && (node.key.type === 'StringLiteral') && renamed.has(node.key.value)) {
        const object = parent;
        const lookup = parents[parents.length - 2];
        if (object?.type === 'ObjectExpression' && lookup?.type === 'MemberExpression' && lookup.computed && lookup.object === object) {
          edits.push({ start: node.end, end: node.end, text: `, ${JSON.stringify(renamed.get(node.key.value))}: ${file.content.slice(node.value.start, node.value.end)}` });
        }
      }
      if (node.type === 'StringLiteral' && renamed.has(node.value) && parent?.type === 'ArrayExpression') {
        const call = parents[parents.length - 2];
        if (call?.type === 'MemberExpression' && call.object === parent && call.property.name === 'includes') {
          edits.push({ start: node.end, end: node.end, text: `, ${JSON.stringify(renamed.get(node.value))}` });
        }
      }
    });
    return edits.length ? { ...file, content: applyEdits(file.content, edits).content } : file;
  });
}

function structuralEdit(ctx, op, info, map) {
  if (op.op === 'moveTo') return moveToEdit(ctx, op, info, map);
  if (op.op === 'extract') return extractEdit(ctx, op, info, map);
  if (op.guard && op.op === 'insert') return insertEdit(ctx, op, info, map, op.guard);
  if (op.guard) return guardEdit(ctx, op, info, map, op.guard);
  if (op.op === 'insert') return insertEdit(ctx, op, info, map);
  const hit = info.hit;
  const path = info.kind === 'record' ? info.list.path : hit.path;
  const text = (where, position) => map(where, position);
  const content = ctx.working.get(path);
  const range = (node) => ({ start: text(path, node.start), end: text(path, node.end) });
  const slice = (r) => content.slice(r.start, r.end);
  const refuse = (action) => new ValidationError(info.reason || `This element cannot be ${action} here.`);
  if (op.op === 'duplicate' && !info.canDuplicate) throw refuse('copied');
  if (op.op === 'delete' && !info.canDelete) throw refuse('deleted');
  if ((op.op === 'move' || op.op === 'reorder') && !info.canMove) throw refuse('moved');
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
    const copy = renameInstances(ctx, freshIds(slice(here), content, pattern));
    const own = /^\s*$/.test(content.slice(content.lastIndexOf('\n', here.start - 1) + 1, here.start));
    if (info.kind === 'record') {
      const edits = [{ path, start: here.end, end: here.end, text: own ? `,\n${lineIndent(content, here.start)}${copy}` : `, ${copy}` }];
      // The copy has the same data, so a key made from it would repeat: the key then also uses the item's position.
      const keyAttr = hit.node.openingElement.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name.name === 'key');
      const fn = info.root.fn;
      // A key that is the record's own id stays a plain field: the copy got a new id above, so the key is unique and stays readable.
      const binding = resolver.keyBinding(fn, ctx.text(hit.path));
      const ownId = binding && /^(id|key|slug|uid)$/.test(binding.path[binding.path.length - 1] || '') && copy !== slice(here);
      if (!ownId && keyAttr?.value?.type === 'JSXExpressionContainer' && fn.params.length) {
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
  let to;
  if (op.op === 'reorder') {
    const target = op.anchorIndex + (op.placement === 'after' ? 1 : 0);
    to = selfIndex < target ? target - 1 : target;
  } else {
    to = selfIndex + (op.direction === 'up' ? -1 : 1);
    if (!items[to]) throw new ValidationError(op.direction === 'up' ? 'It is already the first one.' : 'It is already the last one.');
  }
  if (to === selfIndex) return [];
  // The elements between the old and the new place are written again in their new order; what stood between them (spaces, commas, other code) stays where it was.
  const lo = Math.min(selfIndex, to);
  const hi = Math.max(selfIndex, to);
  const ranges = items.map(range);
  const order = items.map((_, index) => index);
  order.splice(to, 0, order.splice(selfIndex, 1)[0]);
  let out = '';
  for (let k = lo; k <= hi; k += 1) {
    out += slice(ranges[order[k]]);
    if (k < hi) out += content.slice(ranges[k].end, ranges[k + 1].start);
  }
  return edit(ranges[lo].start, ranges[hi].end, out);
}

/**
 * For a text the owner selected: which record of its list the item is, found from its key. { by: 'key', index, total } |
 * { by: 'missing' | 'duplicate' | 'position' } | null when the element is not drawn from a list written in the site's code.
 */
function itemOfSource(files, page, source) {
  const ctx = createContext(files, page, [], true);
  const places = [{ file: source.file, line: source.line, column: source.column, tag: source.tag }]
    .concat([...(source.trail || [])].reverse().filter((part) => part.usageFile && part.usageLine).map((part) => ({ file: part.usageFile, line: part.usageLine })));
  for (const place of places) {
    let hit;
    try { hit = locate(ctx, cleanRef(place)); } catch { continue; }
    const map = innermostMap(hit.parents);
    if (!map) continue;
    const list = resolveList(ctx, hit.path, ctx.ast(hit.path), map.call);
    if (!list) return null;
    const records = list.array.elements;
    return { ...resolver.itemIndexByKey(records, resolver.keyBinding(map.fn, ctx.text(hit.path)), source.identity.itemKey, resolver.positionOf(source, records.length)), total: records.length };
  }
  return null;
}


const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/** The steps of `ref.at` a preview sent (where the element is written, then every place that used its component), cleaned. */
function cleanAt(raw) {
  if (!Array.isArray(raw)) return null;
  const count = (value) => (Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) < 1e5 ? Number(value) : null);
  try {
    return raw.slice(0, 8).map((step) => ({
      ...cleanRef({ file: step?.file, line: step?.line, column: step?.column }),
      items: Array.isArray(step?.items) ? step.items.slice(0, 6).map(count).filter((item) => item !== null) : [],
      keys: Array.isArray(step?.keys) ? step.keys.slice(0, 6).map((key) => (key === null || key === undefined ? null : String(key).slice(0, 160))) : []
    }));
  } catch { return null; }
}

/**
 * The words of ONE rendered instance of an element that is written once but drawn several times (a component used on several pages
 * or places, or a card of a list). The words are not changed where they are written. The element's content becomes
 *   { "b1": "New" }[veaveAt] ?? <the original>
 * where veaveAt names the place that uses the component (and the item's key names a list item), so every other instance keeps what it
 * had and the component stays reusable. The instance is found from the `at` path the preview stamped on the clicked element (where
 * it is written, then each place that used its component, with list keys).
 *
 * Plain words written in the element are replaced in place. With `wrapExpressions` the content may also be a prop, a data value or
 * any expression: it is then kept as the fallback (<>…</>) of the override. Null when the element is not drawn more than once, or
 * its content cannot be wrapped (it holds other elements).
 */
function instanceText(files, page, oldText, newText, source, { otherPages = [], wrapExpressions = false } = {}) {
  if (!source?.file || !source?.line) return null;
  const ctx = createContext(files, page, otherPages, true);
  if (!ctx.byPath.get(source.file) || !/\.[jt]sx$/.test(source.file)) return null;
  let hit;
  try { hit = locate(ctx, cleanRef({ file: source.file, line: source.line, column: source.column, tag: source.tag })); } catch { return null; }
  const component = componentOf(hit.parents);
  const inList = mapsAround(hit.parents).length > 0;
  if (!(component && isReused(ctx, hit.path, component.name)) && !inList) return null;
  const content = ctx.text(hit.path);
  const from = squash(oldText);
  const opening = hit.node.openingElement;
  const step = (source.trail || []).find((item) => item.file === hit.path && item.usageFile && item.usageLine && item.usageFile !== hit.path);
  const at = (cleanAt(source.at)?.length ? cleanAt(source.at) : null)
    || [{ file: hit.path, line: opening.loc.start.line, items: [], keys: [] }, ...(step ? [{ file: step.usageFile, line: step.usageLine, items: [], keys: [] }] : [])];
  const ref = {
    file: hit.path, line: opening.loc.start.line, column: opening.loc.start.column + 1, tag: null, at,
    identity: source.identity || null,
    copyIndex: Number.isInteger(source.srcIndex) ? source.srcIndex : null, copyTotal: Number.isInteger(source.srcTotal) ? source.srcTotal : null,
    repeatIndex: Number.isInteger(source.repeatIndex) ? source.repeatIndex : null, repeatTotal: Number.isInteger(source.repeatTotal) ? source.repeatTotal : null
  };
  const state = createState(files);
  const item = itemOf(ctx, state, locate, ref, hit);
  if (!item) throw resolver.sharedTemplate(`Which ${inList ? 'item' : 'instance'} of “${from.slice(0, 60)}” was clicked could not be told, so changing it would change every one. Select the text again, or choose All instances on purpose.`, { target: { file: hit.path, repeated: true, change: 'jsx' } });

  const children = hit.node.children;
  const lookupOf = (child) => {
    const e = child.type === 'JSXExpressionContainer' ? child.expression : null;
    const lookup = e?.type === 'LogicalExpression' && e.operator === '??' ? e.left : null;
    if (!lookup || lookup.type !== 'MemberExpression' || !lookup.computed || lookup.object.type !== 'ObjectExpression' || content.slice(lookup.property.start, lookup.property.end) !== item.expr) return null;
    const table = {};
    lookup.object.properties.forEach((prop) => { table[prop.key.value] = resolver.literal(prop.value); });
    return { table, fallbackSrc: content.slice(e.right.start, e.right.end), fallback: resolver.literal(e.right) };
  };
  const own = children.map((child) => (child.type === 'JSXExpressionContainer' ? { child, ...(lookupOf(child) || {}) } : null)).find((entry) => entry && entry.table);
  const next = squash(newText);
  const put = (table, fallbackSrc, lead = '', tail = '') => {
    if (next) table[item.key] = next; else delete table[item.key];
    const entries = Object.entries(table).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ');
    return Object.keys(table).length ? `${lead}{{ ${entries} }[${item.expr}] ?? ${fallbackSrc}}${tail}` : null;
  };
  let edit = null;
  if (own) {
    const shown = own.table[item.key] ?? own.fallback;
    if (shown !== undefined && squash(shown) !== from) return null;
    const written = put(own.table, own.fallbackSrc);
    if (written) edit = { start: own.child.start, end: own.child.end, text: written };
    else edit = { start: own.child.start, end: own.child.end, text: own.fallback !== undefined ? (/[{}<>]|&#?\w+;/.test(own.fallback) ? `{${JSON.stringify(own.fallback)}}` : own.fallback) : `{${own.fallbackSrc}}` };
  } else {
    const plain = children.filter((child) => child.type === 'JSXText' && squash(child.value) === from);
    if (plain.length === 1 && children.filter((child) => child.type !== 'JSXText' || squash(child.value)).length === 1) {
      const child = plain[0];
      const lead = /^\s*/.exec(child.value)[0];
      const tail = /\s*$/.exec(child.value)[0];
      const written = put({}, JSON.stringify(squash(child.value)), lead, tail);
      edit = written ? { start: child.start, end: child.end, text: written } : null;
    } else if (wrapExpressions && opening.selfClosing !== true && children.length && !children.some((child) => child.type === 'JSXElement' || child.type === 'JSXFragment') && children.some((child) => child.type === 'JSXExpressionContainer' || squash(child.value))) {
      const first = children[0];
      const last = children[children.length - 1];
      const original = content.slice(first.start, last.end).trim();
      const lead = /^\s*/.exec(content.slice(first.start, last.end))[0];
      const tail = /\s*$/.exec(content.slice(first.start, last.end))[0];
      const written = put({}, `(<>${original}</>)`, lead, tail);
      edit = written ? { start: first.start, end: last.end, text: written } : null;
    }
  }
  if (!edit) return null;
  const edits = new Map([[hit.path, [edit]]]);
  state.edits.forEach((list, path) => edits.set(path, [...(edits.get(path) || []), ...list]));
  const out = files.map((file) => (edits.has(file.path) ? { ...file, content: applyEdits(ctx.text(file.path), edits.get(file.path)).content, blob: null } : file));
  return { files: out, path: hit.path, instance: item.key };
}

/** Whether a change to these files would reach other pages: a component file (not data) that another page also shows. */
function reachesOtherPages(files, page, changedPaths, otherPages) {
  const ctx = createContext(files, page, otherPages, true);
  return changedPaths.some((path) => /\.[jt]sx$/.test(path) && path !== page.componentPath && ctx.pagesUsing(path).length > 1);
}

/** What the window and the logs may know about a resolved target (no syntax tree). */
function publicTarget(target) {
  if (!target) return null;
  return { file: target.file, line: target.line, tag: target.tag, repeated: target.repeated, itemKey: target.itemKey, elementPath: target.elementPath, change: target.change, collection: target.collection };
}

/** The ve- class an element already carries (its screen-size styles live under it), or ''. */
function existingClass(node) {
  const attr = node.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === 'className');
  if (!attr || !isLiteralValue(attr.value) || !attr.value) return '';
  const value = attr.value.type === 'StringLiteral' ? attr.value.value : (attr.value.expression.type === 'StringLiteral' ? attr.value.expression.value : attr.value.expression.quasis.map((quasi) => quasi.value.cooked).join(''));
  return String(value).split(/\s+/).find((name) => responsive.CLASS.test(name)) || '';
}

/** Writes the managed stylesheet for the screen-size styles and makes sure the site imports it. */
function writeStylesheet(files, page, changes) {
  const current = files.find((file) => file.path === responsive.FILE);
  const css = responsive.apply(current?.content || '', changes);
  let next = files;
  if (current) next = next.map((file) => (file === current ? { ...file, content: css } : file));
  else if (css) next = [...next, { path: responsive.FILE, content: css, language: 'css' }];
  if (!css) return next;
  const entry = responsive.entryFile(next) || page.componentPath;
  return next.map((file) => (file.path === entry && typeof file.content === 'string' ? { ...file, content: responsive.ensureImport(file.content, entry) } : file));
}

/** Makes sure the element carries its ve- class (for the managed stylesheet). Returns the class; the edit is written once per element. */
function classEdit(ctx, hit, done) {
  const { node, path } = hit;
  const key = `${path}:${node.start}`;
  if (done.has(key)) return done.get(key).cls;
  const content = ctx.text(path);
  const opening = node.openingElement;
  const attr = opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === 'className');
  let existing = '';
  if (attr) {
    if (!isLiteralValue(attr.value) || !attr.value) throw new ValidationError('The class of this element is built in code, so a screen-size style cannot be added to it here.');
    const raw = attr.value.type === 'StringLiteral' ? attr.value.value : (attr.value.expression.type === 'StringLiteral' ? attr.value.expression.value : attr.value.expression.quasis.map((quasi) => quasi.value.cooked).join(''));
    existing = raw;
  }
  const cls = responsive.classFor(existing, `${path}:${opening.loc.start.line}:${opening.loc.start.column}`);
  let edit = null;
  if (!existing.split(/\s+/).includes(cls)) {
    if (attr) edit = { start: attr.value.start, end: attr.value.end, text: attributeValue(`${existing.trim()} ${cls}`.trim()) };
    else {
      const last = opening.attributes[opening.attributes.length - 1];
      const at = last ? last.end : opening.name.end;
      edit = { start: at, end: at, text: ` className="${cls}"` };
    }
  }
  void content;
  done.set(key, { cls, edit, path });
  return cls;
}


// ---- links on any element --------------------------------------------------------------------------------------------------------
const LINK_TAGS = new Set(['a', 'Link', 'NavLink']);
const ROUTER_LINKS = new Set(['Link', 'NavLink']);

/**
 * The edits that make one selected element a link (or take its link away), written against the code as it is now:
 *  - the element is a link itself, or sits inside one: that link's address is changed (a link is never put inside a link);
 *  - a button: it becomes a link (same classes and styles, only the tag changes);
 *  - anything else (picture, icon, number, card, container): the element is wrapped in <a> that takes no space of its own,
 *    so the element keeps its look and its place. A list item's key moves to the wrapper, where React needs it.
 * An empty `url` removes the link.
 */
function linkEdits(content, hit, url, newTab) {
  const node = hit.node;
  const opening = node.openingElement;
  const name = jsxName(opening.name);
  const attrOf = (open, wanted) => open.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name?.name === wanted);
  const dropRange = (attr) => { let start = attr.start; while (start > 0 && /\s/.test(content[start - 1])) start -= 1; return { start, end: attr.end }; };
  // Sets (string) or removes (null) the named attributes of an opening tag in one go.
  const rewrite = (open, wanted) => {
    const edits = [];
    let added = '';
    Object.entries(wanted).forEach(([attrName, value]) => {
      const found = attrOf(open, attrName);
      if (found && value === null) { const r = dropRange(found); edits.push({ start: r.start, end: r.end, text: '' }); }
      else if (found) edits.push({ start: found.start, end: found.end, text: `${attrName}="${value}"` });
      else if (value !== null) added += ` ${attrName}="${value}"`;
    });
    if (added) { const last = open.attributes[open.attributes.length - 1]; const at = last ? last.end : open.name.end; edits.push({ start: at, end: at, text: added }); }
    return edits;
  };
  const rename = (element, to) => {
    const edits = [{ start: element.openingElement.name.start, end: element.openingElement.name.end, text: to }];
    if (element.closingElement) edits.push({ start: element.closingElement.name.start, end: element.closingElement.name.end, text: to });
    return edits;
  };
  const external = /^(?:https?:)?\/\//i.test(url) || /^(?:mailto|tel):/i.test(url);
  const targetAttrs = newTab ? { target: '_blank', rel: 'noopener noreferrer' } : { target: null, rel: null };
  const inside = (element) => { let found = false; walk(element, (child) => { if (child !== element && child.type === 'JSXElement' && LINK_TAGS.has(jsxName(child.openingElement.name))) found = true; return !found; }); return found; };

  let anchor = LINK_TAGS.has(name) ? node : null;
  if (!anchor) for (let i = hit.parents.length - 1; i >= 0 && !anchor; i -= 1) { const up = hit.parents[i]; if (up.type === 'JSXElement' && LINK_TAGS.has(jsxName(up.openingElement.name))) anchor = up; }

  if (anchor) {
    const open = anchor.openingElement;
    if (!url) {
      if (!anchor.closingElement) return [{ start: anchor.start, end: anchor.end, text: '' }];
      return [{ start: anchor.start, end: open.end, text: '' }, { start: anchor.closingElement.start, end: anchor.end, text: '' }];
    }
    const tag = jsxName(open.name);
    if (ROUTER_LINKS.has(tag) && (external || newTab)) {
      // A router link cannot open outside addresses or a new tab: it becomes a plain link with the same classes.
      return [...rename(anchor, 'a'), ...rewrite(open, { href: url, to: null, ...targetAttrs })];
    }
    const own = ROUTER_LINKS.has(tag) ? 'to' : 'href';
    return rewrite(open, { [own]: url, ...(ROUTER_LINKS.has(tag) ? {} : targetAttrs) });
  }
  if (!url) throw new ValidationError('This element has no link to remove.');
  if (inside(node)) throw new ValidationError('This element already contains a link. Select that link to change it, or remove it first.');
  if (name === 'button') {
    const type = attrOf(opening, 'type');
    return [...rename(node, 'a'), ...rewrite(opening, { href: url, ...targetAttrs }), ...(type ? [{ start: dropRange(type).start, end: type.end, text: '' }] : [])];
  }
  const edits = [];
  let keyText = '';
  const root = mapRootOf(node, hit.parents);
  const key = root ? attrOf(opening, 'key') : null;
  if (key) { keyText = ` ${content.slice(key.start, key.end)}`; const r = dropRange(key); edits.push({ start: r.start, end: r.end, text: '' }); }
  const open = `<a href="${url}"${newTab ? ' target="_blank" rel="noopener noreferrer"' : ''}${keyText} style={{ display: 'contents', color: 'inherit', textDecoration: 'inherit' }}>`;
  edits.push({ start: node.start, end: node.start, text: open }, { start: node.end, end: node.end, text: '</a>' });
  return edits;
}

/**
 * @param files   the site's files
 * @param page    the page being edited ({ componentPath, name })
 * @param ops     [{ op: 'style'|'attr'|'duplicate'|'delete'|'move', ref, styles?, attrs?, direction? }]
 * @returns { files, path, results }
 */
function applyElementOps(files, page, ops, { otherPages = [], acceptShared = false, scope: requestScope } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new ValidationError('There is nothing to save.');
  if (ops.length > MAX_OPS) throw new ValidationError('Too many changes at once. Save fewer.');
  const ctx = createContext(files, page, otherPages, acceptShared);
  const shared = new Map();
  ctx.noteShared = (path) => ensureShared(ctx, path, shared);
  const plans = new Map();
  const results = [];
  // Copies, moves and deletes may be saved together: each one is worked out against the same original code (no change moves another's
  // position), and two that touch the same piece of code are refused as a conflict. Making a component rewrites more than one place, so it stays alone.
  const structurals = [];
  const copies = createState(files);
  ctx.copies = copies;
  ctx.renamed = new Map();
  const responsiveChanges = [];
  const classEdits = new Map();
  const linkList = [];
  const linkNodes = [];

  const applyOne = (op) => {
    if (!op || typeof op !== 'object') throw new ValidationError('That change is not valid.');
    const ref = cleanRef(op.ref);
    const scope = resolver.cleanScope(op.scope ?? requestScope);
    // Copying is only offered for the items of a list (a new record); a single element is not copied.
    if (op.op !== 'style' && op.op !== 'attr' && op.op !== 'link' && op.op !== 'duplicate' && !STRUCTURAL.has(op.op)) throw new ValidationError('That kind of change is not supported.');
    // Which exact element, item and place is meant, and where the change is written. An unclear target is refused, never guessed.
    const resolved = resolver.resolveTarget(ctx, { ref, operation: op.op, scope, page, attrs: op.attrs });
    if (resolved.status === 'stale') throw new ConflictError(resolved.reason, 'ELEMENT_NOT_FOUND', { stale: true, reason: resolved.reason });
    if (resolved.status === 'ambiguous') {
      throw (resolved.canApplyToAll ? resolver.sharedTemplate : resolver.ambiguous)(resolved.reason, { candidates: resolved.candidates, target: publicTarget(resolved.target) });
    }
    const hit = resolved.hit;
    const where = publicTarget(resolved.target);
    const breakpoint = op.op === 'style' ? responsive.cleanBreakpoint(op.breakpoint) : 'base';
    if (op.op === 'style' && (breakpoint !== 'base' || op.managed)) {
      const entries = Object.entries(op.styles && typeof op.styles === 'object' ? op.styles : {});
      if (!entries.length) return;
      const removing = entries.every(([, value]) => value === null || value === undefined || value === '');
      if (removing && !existingClass(hit.node)) return;
      const cls = classEdit(ctx, hit, classEdits);
      responsiveChanges.push({ cls, breakpoint, styles: Object.fromEntries(entries) });
      ensureShared(ctx, hit.path, shared);
      results.push({ op: 'style', file: hit.path, line: ref.line, scope, breakpoint, responsiveClass: cls, reachesAllItems: resolved.target.repeated, target: where });
      return;
    }
    if (op.op === 'link') {
      const address = String(op.url ?? '').trim();
      if (address.length > 2000 || /[\s"'`{}<>\\]/.test(address) || /^(?:javascript|data|vbscript):/i.test(address)) throw new ValidationError('That address has characters that can\'t be used in a link.');
      // In a list or a component used in several places the link is written once, so it reaches every item: only on a yes.
      if (resolved.target.repeated && scope !== 'all-instances') {
        throw resolver.sharedTemplate('This element is drawn from a list or a shared component, so a link on it would reach every item. Confirm to link all of them.', { target: where });
      }
      ensureShared(ctx, hit.path, shared);
      const code = ctx.text(hit.path);
      linkEdits(code, hit, address, Boolean(op.newTab)).forEach((edit) => linkList.push({ path: hit.path, ...edit }));
      linkNodes.push({ path: hit.path, start: hit.node.start, end: hit.node.end });
      results.push({ op: 'link', file: hit.path, line: ref.line, scope, target: where });
      return;
    }
    if (op.op === 'style' || op.op === 'attr') {
      // One plan per element in the code. A value that lives in a list item's data record belongs to THAT item: the same <img> of a list
      // is drawn from many records, so each item gets its own plan. (One plan per node folded three pictures of three items into one:
      // the last value was written to the first item, and the other two were lost.)
      const perItem = resolved.target.change === 'data' && scope !== 'all-instances';
      const itemSuffix = perItem ? `|${ref.identity?.itemKey ?? ''}|${ref.identity?.itemIndex ?? ''}|${ref.repeatIndex ?? ''}|${ref.copyIndex ?? ''}` : '';
      const key = `${hit.path}:${hit.node.start}${itemSuffix}`;
      const plan = plans.get(key) || { ...hit, ref, scope, styles: {}, attrs: {}, clear: new Set() };
      if (op.op === 'style') {
        const entries = Object.entries(op.styles && typeof op.styles === 'object' ? op.styles : {});
        // One item of a repeated collection keeps its own values: they are written under the item's key, not in the shared JSX.
        const item = resolved.target.change === 'item-override' && entries.length ? itemOf(ctx, copies, locate, ref, hit) : null;
        if (resolved.target.change === 'item-override' && entries.length && !item) {
          throw resolver.sharedTemplate('Which copy of this element was selected cannot be told, so the change would reach every copy. Choose to change all items, or select the element again.', { target: where });
        }
        entries.forEach(([name, value]) => {
          if (!item) {
            plan.styles[name] = value;
            plan.everywhere = true;
            if (scope === 'all-instances') plan.clear.add(styleKey(name));
            return;
          }
          plan.items = plan.items || {};
          const table = plan.items[item.expr] || (plan.items[item.expr] = {});
          table[item.key] = { ...table[item.key], [name]: value };
        });
      }
      else {
        const attrs = op.attrs && typeof op.attrs === 'object' ? op.attrs : {};
        Object.assign(plan.attrs, attrs);
        // What the preview showed before the change (an address): it tells which record of a data array a picture belongs to.
        if (op.from && typeof op.from === 'object') plan.from = { ...(plan.from || {}), ...Object.fromEntries(Object.entries(op.from).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v.slice(0, 2000)])) };
        if (resolved.target.change === 'item-override' && Object.keys(attrs).length) {
          const item = itemOf(ctx, copies, locate, ref, hit);
          if (!item) throw resolver.sharedTemplate('Which copy of this element was selected cannot be told, so the change would reach every copy. Choose to change all instances, or select the element again.', { target: where });
          plan.itemAttrs = plan.itemAttrs || {};
          Object.keys(attrs).forEach((name) => { (plan.itemAttrs[name] = plan.itemAttrs[name] || []).push({ item, raw: attrs[name] }); });
        }
      }
      plans.set(key, plan);
      // A change that stays with one copy does not reach the other places a shared file is used.
      if (resolved.target.change !== 'data' && ((op.op === 'attr' && resolved.target.change !== 'item-override') || plan.everywhere || (!plan.items && op.op !== 'attr'))) ensureShared(ctx, hit.path, shared);
      results.push({ op: op.op, file: hit.path, line: ref.line, scope, change: resolved.target.change, target: where });
      return;
    }
    if (structurals.length && (op.op === 'extract' || structurals.some((item) => item.op.op === 'extract'))) throw new ValidationError('Make a component on its own: save the other changes first, then make the component.');
    const info = resolved.info;
    const allowed = { duplicate: info.canDuplicate, delete: info.canDelete, move: info.canMove, reorder: info.canMove, moveTo: info.kind === 'jsx' && Boolean(info.parent || info.unit), extract: info.kind === 'jsx' && info.hit.node.type === 'JSXElement' && Boolean(info.parent || info.unit), insert: info.kind === 'jsx' && (op.placement === 'inside' ? Boolean(info.hit.node.closingElement) : Boolean(info.parent)) }[op.op];
    if (!allowed) throw new ValidationError(op.op === 'moveTo' && info.kind === 'record' ? 'The items of a list stay in their list: move them among their neighbours.' : (info.reason || 'This element cannot be changed that way here.'));
    if (resolved.target.change !== 'instance-guard') ensureShared(ctx, info.hit.path, shared);
    if (info.kind === 'record') ensureShared(ctx, info.list.path, shared);
    let moved = op;
    if (op.op === 'reorder') {
      if (op.placement !== 'before' && op.placement !== 'after') throw new ValidationError('Say whether it goes before or after the other element.');
      const other = describe(ctx, locate(ctx, cleanRef(op.anchor)), cleanRef(op.anchor));
      const same = info.kind === 'record' ? info.list.array === other.list?.array : Boolean(info.parent) && info.parent === other.parent;
      if (!same) throw new ValidationError('These two elements are not next to each other in the code, so one cannot be placed beside the other here.');
      const anchorIndex = info.kind === 'record' ? other.list.index : other.siblings.indexOf(other.hit.node);
      if (anchorIndex === null || anchorIndex < 0 || anchorIndex === undefined) throw new ValidationError('Could not tell where the other element is.');
      moved = { ...op, anchorIndex };
    }
    if (op.op === 'moveTo') {
      if (!['before', 'after', 'inside'].includes(op.placement)) throw new ValidationError('Say whether it goes before, after or inside the other element.');
      if (op.placement === 'inside') moved = { ...op, target: { kind: 'inside', hit: locate(ctx, cleanRef(op.container)) } };
      else {
        const anchorRef = cleanRef(op.anchor);
        const other = describe(ctx, locate(ctx, anchorRef), anchorRef);
        if (other.kind !== 'jsx' || !other.parent) throw new ValidationError('The element next to the drop place belongs to a list or is the main element of a component, so nothing can be placed beside it here.');
        moved = { ...op, target: { kind: 'beside', other } };
        ensureShared(ctx, other.hit.path, shared);
      }
    }
    if (resolved.target.change === 'instance-guard') {
      const item = itemOf(ctx, copies, locate, ref, hit);
      if (!item) throw resolver.sharedTemplate('Which instance of this element was selected cannot be told, so the change would reach every instance. Select the element again, or choose All instances on purpose.', { target: where });
      moved = { ...moved, guard: item };
    }
    structurals.push({ op: moved, info });
    results.push({ op: op.op, file: info.kind === 'record' ? info.list.path : info.hit.path, line: info.ref.line, record: info.kind === 'record', via: info.via, scope, change: resolved.target.change, target: where });
  };
  // A change that cannot be placed names itself (which kind, on which element), so the editor can say which one failed and keep it.
  ops.forEach((op, opIndex) => {
    try { applyOne(op); } catch (error) {
      if (error && typeof error === 'object' && !error.details?.item) error.details = { ...(error.details || {}), item: { kind: 'op', op: op?.op || null, index: opIndex, tag: op?.ref?.tag || null, line: op?.ref?.line || null } };
      throw error;
    }
  });

  const edits = new Map();
  const push = (path, edit) => { if (edit) edits.set(path, [...(edits.get(path) || []), edit]); };
  plans.forEach((plan) => {
    const params = callbackParams(plan.parents);
    push(plan.path, styleEdit(ctx, plan));
    attributeEdits(ctx, plan, params).forEach((edit) => push(edit.path || plan.path, edit));
  });
  // Two links in one save must not end up inside each other (a card and a picture in it): that would be a link inside a link.
  linkNodes.forEach((one, index) => linkNodes.forEach((other, at) => {
    if (index !== at && one.path === other.path && one.start <= other.start && other.end <= one.end && !(one.start === other.start && one.end === other.end)) throw new ValidationError('A link cannot sit inside another link: link either the outer element or the one inside it.');
  }));
  linkList.forEach((edit) => push(edit.path, { start: edit.start, end: edit.end, text: edit.text }));
  copies.edits.forEach((list, path) => list.forEach((edit) => push(path, edit)));
  classEdits.forEach((item) => { if (item.edit) push(item.path, item.edit); });

  if (shared.size && !acceptShared) {
    throw new ConflictError('Part of this is shared with other places of the site. Confirm to change it everywhere it is used.', 'SHARED_COMPONENT', { files: [...shared.values()] });
  }

  const working = new Map();
  const merges = new Map();
  ctx.working = working;
  const structuralPaths = structurals.flatMap((item) => [item.info.hit.path, item.info.kind === 'record' ? item.info.list.path : null]);
  [...new Set([...edits.keys(), ...structuralPaths].filter(Boolean))].forEach((path) => {
    const done = applyEdits(ctx.text(path), edits.get(path) || []);
    working.set(path, done.content);
    merges.set(path, mapper(done.merged));
  });
  if (structurals.length) {
    const map = (path, position) => (merges.get(path) ? merges.get(path)(position) : position);
    const list = structurals.flatMap((item) => structuralEdit(ctx, item.op, item.info, map));
    if (ctx.movePlan) { const entry = results.find((item) => item.op === 'moveTo' || item.op === 'extract'); if (entry) entry.movePlan = ctx.movePlan; }
    // Deleting an element and something inside it in one save (a logo's picture and the box around it) is one deletion, not an overlap.
    const withoutNested = (items) => items.filter((edit, index) => !(edit.text === '' && edit.end > edit.start && items.some((other, at) => at !== index && other.text === '' && other.start <= edit.start && edit.end <= other.end && (other.start < edit.start || edit.end < other.end))));
    new Set(list.map((item) => item.path)).forEach((path) => { working.set(path, applyEdits(working.get(path), withoutNested(list.filter((item) => item.path === path))).content); });
  }

  let next = files.map((file) => (working.has(file.path) && working.get(file.path) !== file.content ? { ...file, content: working.get(file.path) } : file));
  // A picture change is never reported as saved unless the new picture really is in the code (a lost picture was once reported as saved).
  ops.forEach((op, opIndex) => {
    const wanted = op?.op === 'attr' && op.attrs && typeof op.attrs.src === 'string' ? op.attrs.src : '';
    if (!wanted) return;
    const present = [...working.values()].some((text) => text.includes(wanted) || text.includes(JSON.stringify(wanted).slice(1, -1)));
    if (!present) throw Object.assign(new ConflictError('The new picture could not be written into the page, so nothing was saved. Your changes are all still here: select the picture itself and replace it again.', 'PICTURE_NOT_APPLIED'), { details: { item: { kind: 'op', op: 'attr', index: opIndex, tag: op.ref?.tag || null, line: op.ref?.line || null } } });
  });
  if (ctx.renamed.size) next = cloneInstances(next, ctx.renamed);
  if (responsiveChanges.length) next = writeStylesheet(next, page, responsiveChanges);
  const first = next.find((file, index) => file !== files[index]);
  results.forEach((item) => { if (item.op === 'attr' && [...plans.values()].some((plan) => plan.keptAlt && plan.path === item.file)) item.altKept = true; });
  return { files: next, path: first?.path || null, results };
}

/**
 * Where a change to the selected element would be written, without making it: the target resolver's answer in a form the window can show.
 * { status: 'resolved' | 'ambiguous' | 'stale', scope, operation, target, reason, canApplyToAll, candidates }
 */
function resolveElement(files, page, rawRef, { operation = 'style', scope, otherPages = [], attrs = null } = {}) {
  const ref = cleanRef(rawRef);
  const ctx = createContext(files, page, otherPages, true);
  const answer = resolver.resolveTarget(ctx, { ref, operation, scope: resolver.cleanScope(scope), page, attrs });
  return { status: answer.status, scope: answer.scope, operation: answer.operation, target: publicTarget(answer.target), reason: answer.reason || null, canApplyToAll: Boolean(answer.canApplyToAll), candidates: answer.candidates || [] };
}


/**
 * Who the selected element is, and what an edit of it reaches. `scope` is always "instance" first: the element is edited alone.
 * `shared` is set when its JSX lives in a component shown by several places, with the pages that show it.
 */
function instanceInfo(ctx, hit, info, ref, files, page) {
  const path = info.hit.path;
  const at = info.hit.node.openingElement.loc.start;
  const component = componentOf(info.hit.parents);
  const reused = Boolean(component) && isReused(ctx, path, component.name);
  const pages = ctx.pagesUsing(path);
  let key = null;
  try { const found = itemOf(ctx, createState(files), locate, ref, hit); key = found ? found.key : null; } catch { key = null; }
  const sharedByPages = pages.length > 1 && path !== page.componentPath;
  const sourceNodeId = `${path}:${at.line}:${at.column + 1}`;
  // The component instance path: the place where the element is written, then every place that used its component, up to the page.
  const componentInstancePath = (ref.at && ref.at.length ? ref.at : [{ file: path, line: at.line, keys: [] }]).map((step) => `${step.file}:${step.line}${step.keys?.length ? `[${step.keys.join(',')}]` : ''}`).join(' < ');
  const identity = ref.identity || {};
  return {
    scope: 'instance',
    identity: {
      siteId: null, pageId: page.id || identity.pageId || null, route: page.route || null, sectionId: identity.sectionId || null,
      componentName: component?.name || null, sourceFile: path, sourceLine: at.line, elementTag: info.tag,
      elementInstanceId: `${page.route || ''}|${componentInstancePath}|${key || ''}|${identity.elementId || sourceNodeId}`,
      parentInstanceId: identity.parentElementId || null, repeatedItemKey: identity.itemKey || null, componentInstancePath
    },
    sourceNodeId,
    instanceKey: key,
    instanceKnown: !(reused || sharedByPages) || key !== null,
    repeatedItemKey: ref.identity?.itemKey || null,
    shared: reused || sharedByPages ? { file: path, component: component?.name || null, pages, count: pages.length } : null
  };
}

/** What the window may offer for the selected element (read only). */
function inspectElement(files, page, rawRef, { otherPages = [] } = {}) {
  const ref = cleanRef(rawRef);
  const ctx = createContext(files, page, otherPages, true);
  const hit = locate(ctx, ref);
  const info = describe(ctx, hit, ref);
  const cls = existingClass(info.hit.node);
  const sheet = files.find((file) => file.path === responsive.FILE)?.content || '';
  const overrides = cls ? responsive.parse(sheet).get(cls) || null : null;
  const sharing = [...new Set([hit.path, info.hit.path, info.kind === 'record' ? info.list.path : null].filter(Boolean))].map((path) => ctx.sharing(path)).filter(Boolean);
  return {
    file: info.hit.path, tag: info.tag, kind: info.kind, via: info.via,
    canDuplicate: info.canDuplicate, canDelete: info.canDelete, canMove: info.canMove, reason: info.reason,
    list: info.list ? { file: info.list.path, total: info.list.total, index: info.list.index, resolvedBy: info.list.resolvedBy || null } : null,
    shared: sharing.length ? sharing : null,
    responsive: overrides,
    instance: instanceInfo(ctx, hit, info, ref, files, page),
    scope: resolver.DEFAULT_SCOPE,
    resolution: resolveElement(files, page, rawRef, { operation: 'style', otherPages })
  };
}

/**
 * One save of the section editor: the typed texts, the style / attribute / structural changes and the links, all worked out against the
 * same files in memory, validated once, written once (conditional on the project revision just read) and recorded as ONE revision.
 * A failure anywhere writes nothing. `expectedSourceRevision` is the fingerprint of the code the editor was built from.
 */
async function editElements({ user, siteId, pageId, ops = [], texts = [], links = [], acceptShared = false, scope, expectedRevision, expectedSourceRevision }) {
  if (!Array.isArray(ops) || !Array.isArray(texts) || !Array.isArray(links)) throw new ValidationError('That change is not valid.');
  if (ops.length + texts.length + links.length > MAX_OPS) throw new ValidationError('Too many changes at once. Save fewer.');
  if (!ops.length && !texts.length && !links.length) throw new ValidationError('There is nothing to save.');
  const { site, page } = await getPage(user, siteId, pageId);
  const others = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).select('name route componentPath').lean();
  // One line per save, so a change that did not land can be traced afterwards (what was asked, never the content).
  logger.info(`Visual edit on ${page.name} (site ${site._id}): ${texts.length} text(s), ${links.length} link(s), ops [${ops.map((op) => `${op?.op}${op?.attrs ? `(${Object.keys(op.attrs).join('+')})` : op?.styles ? `(${Object.keys(op.styles).join('+')})` : ''}@${op?.ref?.tag || '?'}:${op?.ref?.line || '?'}`).join(', ')}]`);
  return trackProjectEdit(site.projectId, async () => {
    await assertNoRunningJob(site._id, page._id);
    const compute = (files) => {
      const typed = texts.length ? applyTextBatch(files, page, { texts, scope, others }) : { files };
      const styled = ops.length ? applyElementOps(typed.files, page, ops, { otherPages: others, acceptShared: Boolean(acceptShared), scope }) : { files: typed.files, path: typed.path, results: [] };
      const linked = links.length ? applyTextBatch(styled.files, page, { links, others }) : { files: styled.files };
      return { files: linked.files, path: linked.path || styled.path || typed.path || null, results: styled.results };
    };
    const change = await changeFiles(site, compute, { expectedRevision, expectedSourceRevision, record: { kind: 'template_edit', userId: user?._id || user?.id || null, label: `Edited ${page.name}`, meta: { pageId: String(page._id) } } });
    if (!change.changed.length) return { changed: false, files: [], verified: true, sourceRevision: store.sourceRevisionOf(change.before) };
    const kinds = [...new Set([...(texts.length ? ['text'] : []), ...ops.map((op) => op.op), ...(links.length ? ['link'] : [])])];
    const total = ops.length + texts.length + links.length;
    const instruction = `Visual edit on ${page.name}: ${kinds.join(', ')} (${total} change${total === 1 ? '' : 's'})`;
    const done = await commitTextChange({ site, user, change, instruction, page });
    // The change counts as saved only when the stored files really hold it.
    const after = await store.readSite(site);
    const stored = new Map(after.files.map((file) => [file.path, file.content]));
    const verified = change.changed.every((file) => stored.get(file.path) === file.content);
    if (!verified) throw new ConflictError('The change was written but could not be confirmed. Reload the preview and check it.', 'NOT_VERIFIED');
    return { ...done, files: change.changed.map((file) => file.path), verified, results: change.extra.results, sourceRevision: store.sourceRevisionOf(after.files) };
  });
}


/**
 * Undo or redo one saved visual edit by its revision number. Only the files that edit changed are put back, and only when they still
 * hold exactly what that edit wrote (or, for redo, what it replaced): a later change to them is never overwritten. The step is
 * itself saved as a new revision, so history only grows.
 */
async function stepRevision({ user, siteId, pageId, number, direction, expectedRevision, expectedSourceRevision }) {
  if (direction !== 'undo' && direction !== 'redo') throw new ValidationError('Say whether to undo or redo.');
  const { site, page } = await getPage(user, siteId, pageId);
  return trackProjectEdit(site.projectId, async () => {
    await assertNoRunningJob(site._id, page._id);
    const rev = await TemplateRevision.findOne({ siteId: site._id, number: Number(number), kind: 'text-edit' }).lean();
    if (!rev) throw new ConflictError('That change is not in the history any more.', 'REVISION_NOT_FOUND');
    const undo = direction === 'undo';
    const expectNow = new Map((undo ? rev.files : rev.before).map((file) => [file.path, file]));
    const target = new Map((undo ? rev.before : rev.files).map((file) => [file.path, file]));
    const change = await changeFiles(site, (files) => {
      const byPath = new Map(files.map((file) => [file.path, file]));
      expectNow.forEach((file, path) => {
        const now = byPath.get(path);
        if ((now ? now.content : null) !== (file.deleted ? null : file.content)) throw new ConflictError('This part of the site was changed again after that edit, so it cannot be undone without losing the later change.', 'HISTORY_CONFLICT');
      });
      const touched = new Set([...expectNow.keys(), ...(undo ? rev.files : rev.before).map((file) => file.path)]);
      const next = files.filter((file) => !touched.has(file.path) || target.has(file.path)).map((file) => (target.has(file.path) ? { ...file, content: target.get(file.path).content, blob: null } : file));
      target.forEach((file, path) => { if (!byPath.has(path) && !file.deleted) next.push({ path, content: file.content, language: file.language || 'plaintext' }); });
      return { files: next, path: [...touched][0] };
    }, { expectedRevision, expectedSourceRevision });
    if (!change.changed.length) return { changed: false, files: [] };
    const done = await commitTextChange({ site, user, change, instruction: `${undo ? 'Undid' : 'Redid'} visual edit ${rev.number} on ${page.name}`, page });
    return { ...done, files: change.changed.map((file) => file.path), step: direction, of: rev.number, sourceRevision: store.sourceRevisionOf(change.after) };
  });
}

async function resolve({ user, siteId, pageId, ref, operation, scope, attrs }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const others = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).select('name route componentPath').lean();
  const { files, projectRevision } = await store.readSite(site);
  return { ...resolveElement(files, page, ref, { operation, scope, otherPages: others, attrs }), projectRevision, siteRevision: site.revision };
}

async function inspect({ user, siteId, pageId, ref }) {
  const { site, page } = await getPage(user, siteId, pageId);
  const others = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).select('name route componentPath').lean();
  const { files, projectRevision } = await store.readSite(site);
  const out = inspectElement(files, page, ref, { otherPages: others });
  out.instance.identity.siteId = String(site._id);
  out.instance.identity.pageId = String(page._id);
  return { ...out, projectRevision, sourceRevision: store.sourceRevisionOf(files) };
}

module.exports = { applyElementOps, stepRevision, instanceText, reachesOtherPages, cleanAt, itemOfSource, inspectElement, resolveElement, editElements, inspect, resolve, internals: { createContext, locate, describe, bindingFor } };
