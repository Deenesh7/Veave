/**
 * Size and place of ONE box. A card drawn by items.map(...), or an element inside a component that is used several times, is one
 * JSX element in the code, so a plain inline style would resize every copy. The size and place of a single copy are written as
 *   style={{ ...{ 2: { width: '300px' } }[veaveIndex] }}                    one item of a list
 *   style={{ ...{ 'b1-2': { width: '300px' } }[veaveAt + '-' + veaveIndex] }}  inside a component used several times
 * where the place that uses the component names itself (<SectionHeading veaveAt="b1" />). Colours and text styles stay shared.
 *
 * The preview says which copy was changed (`ref.at`): the JSX that drew the element, then the JSX that used its component, and so
 * on up to the page, each with the list items it sits in. React knows these, so nothing is counted on screen.
 *
 * An item is named by its React key whenever the list's key is a plain field of its data (key={card.id}): the style is then looked up
 * with { 'a1': {...} }[card.id], so deleting or moving other items never moves it onto a different card. The position is only the
 * fallback for lists whose key cannot be read from the data (key={i}).
 */
const pageDistinctness = require('../ai/pageDistinctness');
const { walk } = require('./templateDependencyGraph');
const { keyBinding } = require('./templateTargetResolver');

const PER_ITEM = new Set(['width', 'height', 'maxWidth', 'maxHeight', 'minWidth', 'minHeight', 'flexBasis', 'flexShrink', 'flexGrow', 'display', 'marginLeft', 'marginTop', 'translate', 'gridColumn', 'gridRow', 'justifySelf', 'alignSelf', 'position', 'left', 'top', 'right', 'bottom', 'margin', 'objectFit']);
const AT = 'veaveAt';
const MAX_LEVELS = 8;

const isFunction = (node) => /^(ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node?.type);
const isMapCallback = (fn, call) => isFunction(fn) && call?.type === 'CallExpression' && call.arguments[0] === fn
  && call.callee.type === 'MemberExpression' && !call.callee.computed && call.callee.property.name === 'map';
const mapsAround = (parents) => parents.filter((node, i) => isMapCallback(node, parents[i - 1]));

/** The key expression of a list's items (`card.id`) when it is a plain, safe-to-embed field of the item, else null. */
function keyExpression(content, fn) {
  const binding = keyBinding(fn, content);
  return binding && /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(binding.expr) ? binding.expr : null;
}
const SAFE_KEY = /^[\w.:@-]{1,80}$/;

/** The component this JSX is written in: { name, fn } (the nearest function with a component's name), or null. */
function componentOf(parents) {
  for (let i = parents.length - 1; i >= 0; i -= 1) {
    const fn = parents[i];
    if (!isFunction(fn)) continue;
    let up = i - 1;
    while (parents[up]?.type === 'CallExpression' && !isMapCallback(fn, parents[up])) up -= 1; // memo(...), forwardRef(...)
    const name = fn.id?.name || (parents[up]?.type === 'VariableDeclarator' ? parents[up].id.name : null);
    if (/^[A-Z]/.test(name || '')) return { name, fn };
  }
  return null;
}

const elementName = (node) => (node.openingElement.name.type === 'JSXIdentifier' ? node.openingElement.name.name : null);

/** Every place in the site where this component is written as JSX. */
function usagesOf(ctx, path, name, within = null) {
  const tree = ctx.ast(path);
  const isDefault = tree.program.body.some((node) => node.type === 'ExportDefaultDeclaration' && (node.declaration.id?.name === name || node.declaration.name === name || node.declaration.arguments?.[0]?.name === name));
  const found = [];
  ctx.byPath.forEach((file, other) => {
    if (!/\.(jsx|tsx|js)$/.test(other) || typeof file.content !== 'string' || file.encoding === 'base64' || (within && !within.has(other))) return;
    let ast;
    try { ast = ctx.ast(other); } catch { return; }
    const names = new Set(other === path ? [name] : []);
    ast.program.body.forEach((node) => {
      if (node.type !== 'ImportDeclaration' || pageDistinctness.resolveImport(other, node.source.value, ctx.byPath) !== path) return;
      node.specifiers.forEach((spec) => { if (spec.type === 'ImportDefaultSpecifier' ? isDefault : spec.imported?.name === name) names.add(spec.local.name); });
    });
    if (names.size) walk(ast, (node, parents) => { if (node.type === 'JSXElement' && names.has(elementName(node))) found.push({ path: other, node, parents: [...parents] }); });
  });
  return found;
}

/** Whether the component is on screen more than once somewhere: used twice, used in a list, or inside such a component. */
function isReused(ctx, path, name, seen = new Set(), within = null) {
  const key = `${path}#${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  const uses = usagesOf(ctx, path, name, within);
  if (uses.length !== 1) return uses.length > 1;
  if (mapsAround(uses[0].parents).length) return true;
  const outer = componentOf(uses[0].parents);
  return Boolean(outer) && isReused(ctx, uses[0].path, outer.name, seen, within);
}

/** The name a list's callback gives the position, adding one when it has none. */
function indexName(state, path, content, fn, depth) {
  if (fn.params[1]) return fn.params[1].type === 'Identifier' ? fn.params[1].name : null;
  const name = depth ? `veaveIndex${depth + 1}` : 'veaveIndex';
  const first = fn.params[0];
  if (!first) {
    const open = content.indexOf('(', fn.start) + 1;
    state.add(path, { start: open, end: open, text: `_, ${name}` });
  } else if (!content.slice(fn.start, first.start).includes('(')) state.add(path, { start: first.start, end: first.end, text: `(${content.slice(first.start, first.end)}, ${name})` });
  else state.add(path, { start: first.end, end: first.end, text: `, ${name}` });
  return name;
}

/** The expression under which a component reads which of its uses it is, adding the parameter when it is not taken yet. */
function atParam(state, path, content, fn) {
  const first = fn.params[0];
  const param = first?.type === 'AssignmentPattern' ? first.left : first;
  if (param?.type === 'Identifier') return `${param.name}.${AT}`;
  if (param && param.type !== 'ObjectPattern') return null;
  if (!param) {
    const open = content.indexOf('(', fn.start) + 1;
    state.add(path, { start: open, end: open, text: `{ ${AT} = '' }` });
    return AT;
  }
  if (param.properties.some((prop) => prop.type === 'ObjectProperty' && prop.key.name === AT)) return AT;
  const rest = param.properties.find((prop) => prop.type === 'RestElement');
  const last = param.properties[param.properties.length - 1];
  if (rest) state.add(path, { start: rest.start, end: rest.start, text: `${AT} = '', ` });
  else if (last) state.add(path, { start: last.end, end: last.end, text: `, ${AT} = ''` });
  else state.add(path, { start: param.start + 1, end: param.start + 1, text: ` ${AT} = '' ` });
  return AT;
}

/** The value a place that uses a reused component passes to name itself; the attribute is added the first time. */
function nameUsage(ctx, state, hit, base) {
  const content = ctx.text(hit.path);
  const key = `${hit.path}:${hit.node.start}`;
  const attr = hit.node.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === AT);
  let id = state.ids.get(key) || (attr && content.slice(attr.start, attr.end).match(/b\d+/g)?.pop());
  if (!id) {
    state.next += 1;
    id = `b${state.next}`;
    const at = hit.node.openingElement.name.end;
    state.add(hit.path, { start: at, end: at, text: base.exprs.length ? ` ${AT}={${[...base.exprs, `'${id}'`].join(" + '-' + ")}}` : ` ${AT}="${id}"` });
  }
  state.ids.set(key, id);
  return [...base.values, id].join('-');
}

/**
 * Which copy of the JSX at this level was meant: { exprs, values } to look it up with (both empty when there is only one copy),
 * or null when it cannot be told, in which case the change applies to every copy as a normal style does.
 */
function instanceOf(ctx, state, locate, ref, level, hit) {
  const content = ctx.text(hit.path);
  const maps = mapsAround(hit.parents);
  let items = [];
  let keys = [];
  if (maps.length) {
    // The preview names the list items of every level (ref.at); an element selected on the page itself only has its own identity.
    const own = !ref.at?.[level] && level === 0 && ref.identity?.itemChain?.length ? ref.identity.itemChain : null;
    items = (ref.at?.[level]?.items || (own ? own.map((link) => link.index) : [])).slice(-maps.length);
    keys = (ref.at?.[level]?.keys || (own ? own.map((link) => link.key) : [])).slice(-maps.length);
    if (items.length !== maps.length) {
      keys = [];
      // Without the preview's positions, the place on screen is only trustworthy for a single list.
      const [index, total] = ref.copyTotal > 1 ? [ref.copyIndex, ref.copyTotal] : [ref.repeatIndex, ref.repeatTotal];
      if (level || maps.length !== 1 || !(total > 1) || !Number.isInteger(index) || index >= total) return null;
      items = [index];
    }
  }
  const out = { exprs: [], values: [] };
  const component = componentOf(hit.parents);
  if (component && isReused(ctx, hit.path, component.name)) {
    const above = ref.at?.[level + 1];
    if (!above || level + 1 >= MAX_LEVELS) return null;
    const use = locate(ctx, { ...above, tag: null });
    if (!usagesOf(ctx, hit.path, component.name).some((item) => item.path === use.path && item.node.start === use.node.start)) return null;
    const base = instanceOf(ctx, state, locate, ref, level + 1, use);
    if (!base) return null;
    const expr = atParam(state, hit.path, content, component.fn);
    if (!expr) return null;
    out.exprs.push(expr);
    out.values.push(nameUsage(ctx, state, use, base));
  }
  for (let i = 0; i < maps.length; i += 1) {
    const keyed = keys.length === maps.length && keys[i] != null && SAFE_KEY.test(String(keys[i])) ? keyExpression(content, maps[i]) : null;
    if (keyed) {
      out.exprs.push(keyed);
      out.values.push(String(keys[i]));
      continue;
    }
    const name = indexName(state, hit.path, content, maps[i], i);
    if (!name) return null;
    out.exprs.push(name);
    out.values.push(items[i]);
  }
  return out;
}

/** One per save: the edits that give copies their names, without writing the same one twice. */
function createState(files) {
  const state = {
    edits: new Map(), ids: new Map(),
    next: Math.max(0, ...files.flatMap((file) => (typeof file.content === 'string' ? [...file.content.matchAll(/veaveAt=[^>]*?\bb(\d+)\b/g)].map((match) => Number(match[1])) : []))),
    add: (path, edit) => {
      const list = state.edits.get(path) || [];
      if (!list.some((item) => item.start === edit.start && item.end === edit.end && item.text === edit.text)) list.push(edit);
      state.edits.set(path, list);
    }
  };
  return state;
}

/** Whether this JSX is drawn more than once: inside a list, or in a component that is used several times. */
function repeatedContext(ctx, hit, within = null) {
  const maps = mapsAround(hit.parents).length;
  const component = componentOf(hit.parents);
  return { maps, reused: Boolean(component) && isReused(ctx, hit.path, component.name, new Set(), within) };
}

/** { expr, key } to write this copy's style under, null when a plain style is right (one copy, or it cannot be told apart). */
function itemOf(ctx, state, locate, ref, hit) {
  const found = instanceOf(ctx, state, locate, ref, 0, hit);
  if (!found?.exprs.length) return null;
  return { expr: found.exprs.join(" + '-' + "), key: found.values.join('-') };
}

const writtenKey = (key) => (/^(0|[1-9]\d*)$/.test(key) ? key : `'${key}'`);

/** A spread written here before: its table { '2': { width: "'300px'" } } and the expression it is looked up with. */
function readSpread(property, content) {
  const lookup = property?.type === 'SpreadElement' ? property.argument : null;
  if (lookup?.type !== 'MemberExpression' || !lookup.computed || lookup.object.type !== 'ObjectExpression') return null;
  const table = {};
  for (const item of lookup.object.properties) {
    if (item.type !== 'ObjectProperty' || !/^(NumericLiteral|StringLiteral)$/.test(item.key.type) || item.value.type !== 'ObjectExpression') return null;
    table[item.key.value] = {};
    for (const style of item.value.properties) {
      if (style.type !== 'ObjectProperty' || style.computed) return null;
      table[item.key.value][style.key.name || style.key.value] = content.slice(style.value.start, style.value.end);
    }
  }
  return { table, expr: content.slice(lookup.property.start, lookup.property.end) };
}

const spreadText = (table, expr) => `...{ ${Object.entries(table).map(([key, styles]) => `${writtenKey(key)}: { ${Object.entries(styles).map(([name, value]) => `${name}: ${value}`).join(', ')} }`).join(', ')} }[${expr}]`;

/** A change meant for every copy: the per-copy values of these properties are dropped, or they would still win over the shared one. */
function clearItems(entries, names, content) {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const spread = entries[at].node ? readSpread(entries[at].node, content) : null;
    if (!spread) continue;
    let touched = false;
    Object.keys(spread.table).forEach((key) => {
      names.forEach((name) => { if (name in spread.table[key]) { delete spread.table[key][name]; touched = true; } });
      if (!Object.keys(spread.table[key]).length) delete spread.table[key];
    });
    if (!touched) continue;
    if (Object.keys(spread.table).length) entries[at] = { name: null, text: spreadText(spread.table, spread.expr) };
    else entries.splice(at, 1);
  }
}

/**
 * Merges the per-copy changes into the entries of a style object ({ name, text, node }). `changes` maps a lookup expression to
 * { key: { property: written value, or null to remove } }. The lookups stay last so that they win over the shared values.
 */
function mergeItems(entries, changes, content) {
  Object.entries(changes).forEach(([expr, byKey]) => {
    const at = entries.findIndex((entry) => readSpread(entry.node, content)?.expr === expr);
    const table = at >= 0 ? readSpread(entries[at].node, content).table : {};
    Object.entries(byKey).forEach(([key, styles]) => {
      const own = { ...table[key] };
      Object.entries(styles).forEach(([name, value]) => { if (value === null) delete own[name]; else own[name] = value; });
      if (Object.keys(own).length) table[key] = own; else delete table[key];
    });
    if (at >= 0) entries.splice(at, 1);
    if (Object.keys(table).length) entries.push({ name: null, text: spreadText(table, expr) });
  });
}

module.exports = { PER_ITEM, createState, itemOf, instanceOf, mergeItems, clearItems, repeatedContext, mapsAround, isMapCallback, componentOf, isReused, usagesOf };
