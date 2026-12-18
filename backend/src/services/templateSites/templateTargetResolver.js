/**
 * Which rendered element did the owner select, and where does a change to it belong?
 *
 * The preview stamps every element with an identity (see window.__veaveIdentity.identity in the preview transformer):
 *   pageId, sourceFile/sourceLine, componentPath, componentInstanceId, repeatGroupId, itemKey (+ itemChain for lists inside lists),
 *   elementPath (inside the repeated item), elementType and, per request, propertyPath.
 * The identity is only a claim. This module checks it against the CURRENT project files and settles the target in the order
 *   page -> source file -> component -> repeated collection -> item (by its React key) -> child element -> where the change is written
 * and answers with one of three states:
 *   resolved  - exactly one place, with the kind of change (jsx | data | item-override | record);
 *   ambiguous - more than one possible place, or a shared template that a single item cannot be changed through;
 *   stale     - the identity no longer matches the project (the page, the file, the item or the element is gone).
 * An ambiguous or stale target is never replaced by a guess: callers refuse the change with the explanation.
 *
 * Scopes: `single-instance` (the default) changes only the selected rendered item; `all-instances` is the owner's explicit request to
 * change the shared design or every record of the list. A single-instance edit is never turned into a group edit on the way.
 *
 * The item is named by its React key whenever the list's key is a field of the data (key={card.id}). The array position is only
 * fallback evidence, for lists whose key cannot be read from the data (key={index}).
 */
const { ValidationError, ConflictError } = require('../../utils/errors');

const SCOPES = ['single-instance', 'all-instances'];
const DEFAULT_SCOPE = 'single-instance';

function cleanScope(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SCOPE;
  if (!SCOPES.includes(raw)) throw new ValidationError('The scope must be "single-instance" or "all-instances".');
  return raw;
}

/** The refusal for a target that cannot be settled. Carries what the window needs to explain it and to offer the group edit. */
function ambiguous(message, details = {}) {
  return new ConflictError(message, 'AMBIGUOUS_TARGET', { ambiguous: true, reason: message, canApplyToAll: false, ...details });
}

/** A change that would reach every item because the value is written once, in the shared template. */
function sharedTemplate(message, details = {}) {
  return new ConflictError(message, 'SHARED_TEMPLATE', { ambiguous: true, reason: message, canApplyToAll: true, ...details });
}

/** The project moved on since the preview was built: the identity may point at something else now. */
function assertRevision(expected, current) {
  if (expected === undefined || expected === null || expected === '') return;
  if (Number(expected) !== Number(current)) {
    throw new ConflictError('The website changed since this preview was loaded. Reload the preview and select the element again.', 'STALE_REVISION', { expected: Number(expected), current: Number(current) });
  }
}

/** The same check against the fingerprint of the site's source (see siteFileStore.sourceRevisionOf). */
function assertSourceRevision(expected, current) {
  if (expected === undefined || expected === null || expected === '') return;
  if (String(expected) !== String(current)) {
    throw new ConflictError('The website changed since this preview was loaded. Reload the preview and select the element again.', 'STALE_REVISION', { expected: String(expected), current: String(current) });
  }
}

const text = (value, max) => (typeof value === 'string' && value.length <= max && !/[\u0000-\u001f]/.test(value) ? value : null);
const id = (value) => (typeof value === 'string' && /^[\w:.@/#=-]{1,200}$/.test(value) ? value : null);
const whole = (value, max = 1e6) => (Number.isInteger(Number(value)) && value !== null && value !== '' && Number(value) >= 0 && Number(value) <= max ? Number(value) : null);

/** The well-formed part of an identity sent by the preview (null when there is none). Nothing in it is trusted yet. */
function cleanIdentity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file = typeof raw.sourceFile === 'string' && /^[\w@./ -]{1,300}$/.test(raw.sourceFile) && !raw.sourceFile.includes('..') ? raw.sourceFile.replace(/^\/+/, '') : null;
  const chain = Array.isArray(raw.itemChain)
    ? raw.itemChain.slice(0, 8).map((link) => ({ group: id(link?.group), key: text(String(link?.key ?? ''), 160), index: whole(link?.index) })).filter((link) => link.key !== null && link.key !== '')
    : [];
  const itemKey = text(String(raw.itemKey ?? ''), 160) || (chain.length ? chain[chain.length - 1].key : null);
  const out = {
    pageId: id(raw.pageId), sourceFile: file, sourceLine: whole(raw.sourceLine), sourceColumn: whole(raw.sourceColumn),
    componentPath: Array.isArray(raw.componentPath) ? raw.componentPath.slice(0, 16).map((part) => ({ id: id(part?.id), name: text(String(part?.name ?? ''), 80), file: text(String(part?.file ?? ''), 300) || null })) : [],
    componentInstanceId: id(raw.componentInstanceId), repeatGroupId: id(raw.repeatGroupId) || (chain.length ? chain[chain.length - 1].group : null),
    itemKey: itemKey || null, itemChain: chain, itemIndex: whole(raw.itemIndex, 1e5), itemCount: whole(raw.itemCount, 1e5),
    elementId: id(raw.elementId), elementPath: text(String(raw.elementPath ?? ''), 400) || null,
    elementType: /^[A-Za-z][\w.:-]{0,40}$/.test(String(raw.elementType || '')) ? String(raw.elementType) : null,
    propertyPath: text(String(raw.propertyPath ?? ''), 120) || null,
    sectionId: id(raw.sectionId), parentElementId: id(raw.parentElementId), instanceId: id(raw.instanceId) || id(raw.componentInstanceId),
    sourceNodeId: text(String(raw.sourceNodeId ?? ''), 320) || null, repeatedItemKey: text(String(raw.repeatedItemKey ?? ''), 160) || null,
    keyRenamed: raw.keyRenamed === true ? true : null
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== null && !(Array.isArray(value) && !value.length)));
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Reading the key of a list from its code and its data.

const unwrap = (node) => {
  let current = node;
  while (current && (current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression' || current.type === 'TSNonNullExpression')) current = current.expression;
  return current;
};

/** The JSX a .map() callback returns (what each item is drawn as), or null. */
function returnedElement(fn) {
  const body = unwrap(fn?.body);
  if (!body) return null;
  if (body.type === 'JSXElement') return body;
  if (body.type !== 'BlockStatement') return null;
  const last = [...body.body].reverse().find((statement) => statement.type === 'ReturnStatement');
  const value = unwrap(last?.argument);
  return value?.type === 'JSXElement' ? value : null;
}

const propertyName = (prop) => (prop.type === 'ObjectProperty' && !prop.computed ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.value) : null);

/**
 * `card.title.text` (or `title` when the callback destructures `{ title }`) as the path of fields it reads from the item: ['title', 'text'].
 * Null when the expression is anything else (a call, a computed key, a name from elsewhere). [] means the item itself.
 */
function memberPath(expression, fn) {
  const names = [];
  let node = unwrap(expression);
  while (node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression') {
    if (node.computed) {
      if (node.property.type !== 'StringLiteral') return null;
      names.unshift(node.property.value);
    } else names.unshift(node.property.name);
    node = unwrap(node.object);
  }
  if (node?.type !== 'Identifier') return null;
  const param = fn?.params?.[0];
  if (param?.type === 'Identifier') return param.name === node.name ? names : null;
  if (param?.type === 'ObjectPattern') {
    const prop = param.properties.find((item) => item.type === 'ObjectProperty' && !item.computed && item.value?.type === 'Identifier' && item.value.name === node.name)
      || param.properties.find((item) => item.type === 'ObjectProperty' && item.value?.type === 'AssignmentPattern' && item.value.left?.name === node.name);
    return prop ? [propertyName(prop), ...names] : null;
  }
  return null;
}

/** { path, expr } of the key of the items a callback draws (key={card.id}), or null when the key is not a field of the item. */
function keyBinding(fn, content) {
  const element = returnedElement(fn);
  const attr = element?.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === 'key');
  if (attr?.value?.type !== 'JSXExpressionContainer') return null;
  const path = memberPath(attr.value.expression, fn);
  if (!path) return null;
  return { path, expr: content.slice(attr.value.expression.start, attr.value.expression.end) };
}

const literal = (node) => {
  const value = unwrap(node);
  if (!value) return undefined;
  if (value.type === 'StringLiteral') return value.value;
  if (value.type === 'NumericLiteral' || value.type === 'BooleanLiteral') return String(value.value);
  if (value.type === 'TemplateLiteral' && !value.expressions.length) return value.quasis.map((quasi) => quasi.value.cooked).join('');
  return undefined;
};

/** The property node of an object literal record: valueAt(record, ['title']) -> { node } */
function propertyAt(record, path) {
  let node = unwrap(record);
  if (!path.length) return { node };
  let prop = null;
  for (const name of path) {
    if (node?.type !== 'ObjectExpression') return null;
    prop = node.properties.find((item) => propertyName(item) === name) || null;
    if (!prop) return null;
    node = unwrap(prop.value);
  }
  return { node, prop };
}

const valueAt = (record, path) => { const found = propertyAt(record, path); return found ? literal(found.node) : undefined; };

/**
 * Which record of the list the selected item is. By key when the list has a readable key; the position is fallback evidence only.
 * Returns { by: 'key', index } | { by: 'position' } (no readable key) | { by: 'missing' } | { by: 'duplicate', indexes }.
 *
 * A list's key is often a field the owner can edit (a card's title is its React key). Editing that field changes the key, so the key the
 * selection carries is no longer found. That is the item being renamed, not the item disappearing: when the list still has the same
 * number of items and the place the selected item had holds a record, that record is the item ({ by: 'key', renamed: true }).
 * `position` is { index, total }: where the selected item was in a list of how many.
 */
function itemIndexByKey(records, binding, itemKey, position = null) {
  if (!binding || itemKey === null || itemKey === undefined) return { by: 'position' };
  const values = records.map((record) => valueAt(record, binding.path));
  if (values.some((value) => value === undefined)) return { by: 'position' };
  const indexes = values.map((value, index) => (String(value) === String(itemKey) ? index : -1)).filter((index) => index >= 0);
  if (indexes.length === 1) return { by: 'key', index: indexes[0] };
  if (indexes.length) return { by: 'duplicate', indexes };
  if (position && Number.isInteger(position.index) && position.total === records.length && records[position.index]) return { by: 'key', index: position.index, renamed: true, now: values[position.index] };
  return { by: 'missing' };
}

/**
 * Where the selected item was among its siblings, from what the preview reported: { index, total } or null. Only given when the editor says
 * the item's key was renamed by an edit it made (identity.keyRenamed): a key that no record has is otherwise a different item, never guessed.
 */
function positionOf(ref, count) {
  if (ref?.identity?.keyRenamed !== true) return null;
  const chain = Array.isArray(ref.identity.itemChain) ? ref.identity.itemChain : [];
  const candidates = [[ref.copyIndex, ref.copyTotal], [ref.repeatIndex, ref.repeatTotal], [ref.identity.itemIndex, ref.identity.itemCount], [ref.srcIndex, ref.srcTotal], [chain.length ? chain[chain.length - 1].index : null, ref.repeatTotal ?? ref.identity.itemCount]];
  for (const [index, total] of candidates) if (Number.isInteger(index) && total === count) return { index, total };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The resolver.

const OPERATIONS = new Set(['style', 'attr', 'text', 'link', 'duplicate', 'delete', 'move', 'reorder', 'moveTo', 'insert', 'extract']);

/**
 * @param ctx   the editor's file context (createContext)
 * @param input { ref, operation, scope, page, attrs?, revision? } ref = { file, line, column, tag, identity, ... }
 * @returns { status, scope, operation, target?, reason?, candidates? } and never throws for an unresolvable selection
 */
function resolveTarget(ctx, { ref, operation, scope, page, attrs = null }) {
  const { locate, describe, bindingFor } = require('./templateElementEditor').internals;
  const { repeatedContext } = require('./templateItemStyles');
  const identity = ref.identity || null;
  const mode = cleanScope(scope);
  const op = typeof operation === 'string' ? operation : operation?.op;
  const base = { scope: mode, operation: op };
  const stale = (reason) => ({ ...base, status: 'stale', reason });
  const unclear = (reason, extra = {}) => ({ ...base, status: 'ambiguous', reason, canApplyToAll: false, candidates: [], ...extra });
  if (!OPERATIONS.has(op)) return unclear(`The change “${String(op).slice(0, 30)}” is not supported.`);

  // 1. the page
  if (identity?.pageId && page?.route && identity.pageId !== `page:${page.route}`) return stale(`The selection was made on ${identity.pageId.replace(/^page:/, '')}, not on ${page.route}.`);
  // 2. the source file
  const file = ctx.byPath.get(ref.file);
  if (!file || typeof file.content !== 'string') return stale(`The file ${ref.file} is not part of the current revision.`);
  if (identity?.sourceFile && identity.sourceFile !== ref.file) return stale('The selection names two different files.');
  // 3. the component and the element written in it
  let hit;
  try { hit = locate(ctx, ref); } catch (error) { if (error instanceof ConflictError) return stale(error.message); throw error; }
  const tag = require('./templateDependencyGraph').jsxName(hit.node.openingElement.name);
  if (identity?.elementType && tag && identity.elementType.toLowerCase() !== tag.toLowerCase() && !/^[A-Z]/.test(tag)) return stale(`The element at ${ref.file}:${ref.line} is a ${tag}, not the ${identity.elementType} that was selected.`);
  if (identity?.sourceNodeId) {
    const at = hit.node.openingElement.loc.start;
    const [nodeFile, nodeLine] = identity.sourceNodeId.split(':');
    if (nodeFile !== ref.file || (nodeLine && Number(nodeLine) !== at.line)) return stale(`The element at ${ref.file}:${ref.line} is not the node ${identity.sourceNodeId} that was selected.`);
  }
  // 4-6. the repeated collection, the item (by key) and the element in it
  const info = describe(ctx, hit, ref);
  // A component counts as reused when ANY page of the site uses it: what the selected page shows is one instance of it.
  // The main element of a component is changed where the component is used, so what counts is the place that is actually edited.
  const structuralOp = op === 'delete' || op === 'duplicate' || op === 'insert' || op === 'move' || op === 'reorder';
  const repeat = repeatedContext(ctx, structuralOp ? (info.hit || hit) : hit, null);
  const repeated = Boolean(repeat.maps || repeat.reused || info.kind === 'record');
  const target = {
    file: info.hit.path, line: info.hit.node.openingElement.loc.start.line, tag: info.tag, component: null,
    repeated, collection: null, itemKey: identity?.itemKey || null, elementPath: identity?.elementPath || null, change: 'jsx'
  };
  if (info.list) {
    target.collection = { file: info.list.path, total: info.list.total, index: info.list.index, resolvedBy: info.list.resolvedBy || 'position' };
    if ((op === 'duplicate' || op === 'delete' || op === 'move' || op === 'reorder') && (info.list.index === null || info.list.index === undefined)) return unclear(info.reason || 'Could not tell which item of the list this is.', { target, candidates: info.list.candidates || [] });
  }
  // 7. where the change belongs
  if (op === 'style') {
    if (mode === 'all-instances' || !repeated) target.change = 'jsx';
    else target.change = 'item-override';
  } else if (op === 'attr') {
    const names = Object.keys(attrs || {});
    const bound = names.map((name) => bindingFor(ctx, hit, name)).filter(Boolean);
    if (bound.length) {
      if (bound.some((item) => item.problem)) {
        // The value comes from the list's data through code that cannot be followed to one field: this item gets a value of its own
        // beside the code (see itemAttrEdit); the value the code works out stays for every other item. Not for "all items".
        if (repeated && mode === 'single-instance') target.change = 'item-override';
        else return unclear(bound.find((item) => item.problem).problem, { target });
      } else target.change = 'data';
    } else if (repeated && mode === 'single-instance' && names.length) {
      target.change = 'item-override';
    }
  } else if (op === 'text') {
    target.change = repeated ? 'data' : 'jsx';
  } else if (op === 'link') {
    // A link is written into the element's own code (or its wrapper); in a list or a shared component that code is shared.
    target.change = 'jsx';
  } else if (info.kind === 'record') {
    target.change = 'record';
    if (mode === 'all-instances') return unclear('Copying, moving or deleting works on one item at a time.', { target });
  } else if (repeated && mode === 'single-instance' && op !== 'moveTo' && op !== 'extract' && !info.reason) {
    // Removing, copying or adding an element for one instance is written as a condition on the instance (see guardEdit): nothing is shared.
    if (op === 'delete' || op === 'duplicate' || op === 'insert') target.change = 'instance-guard';
    else return unclear('The order of the elements inside a shared component is the same for every place that uses it, so moving one for this instance alone is not possible. Position it with margins or alignment instead, or choose All instances to reorder the shared component.', { target, canApplyToAll: true });
  }
  return { ...base, status: 'resolved', target, info, hit, identity };
}

module.exports = {
  SCOPES, DEFAULT_SCOPE, cleanScope, cleanIdentity, ambiguous, sharedTemplate, assertRevision, assertSourceRevision,
  returnedElement, memberPath, keyBinding, valueAt, propertyAt, literal, itemIndexByKey, positionOf, resolveTarget
};
