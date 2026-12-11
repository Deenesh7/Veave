/**
 * The structural movement planner of the template editor.
 *
 * Moving a JSX element is not a text operation: the element may use values that only exist where it is written (the parameter of a
 * .map() callback, a variable of its component, a loop variable). Before anything is written, the planner reads the syntax tree and
 * answers, for a source element and a destination:
 *
 *   - which JSX unit really travels (the element, or the whole `{cond && <el />}` slot when it is shown under a condition),
 *   - which names that unit uses and where each one comes from (a list item, a prop or variable of a component, a block, a module),
 *   - which of them the destination can still see, and which it cannot,
 *   - whether source and destination are in the same repeated item (.map callback), and whether the move enters or leaves a loop,
 *   - what can be done when something would be lost: stay inside the repeated item, extract the element into a component that
 *     receives the values as props, or move the list as a whole.
 *
 * It never writes anything and never guesses: a name it cannot place is reported, never dropped or replaced by text.
 */
const { walk } = require('./templateDependencyGraph');

const FUNCTION_NODE = /Function|Method/;
const MAP_LIKE = new Set(['map', 'flatMap', 'forEach', 'filter', 'reduce', 'find', 'some', 'every']);

/** The names a binding pattern declares (not the keys of a destructuring pattern, not the expressions of defaults). */
function patternNames(pattern, out = new Set()) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.add(pattern.name); break;
    case 'ObjectPattern': pattern.properties.forEach((prop) => patternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out)); break;
    case 'ArrayPattern': pattern.elements.forEach((item) => patternNames(item, out)); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    case 'TSParameterProperty': patternNames(pattern.parameter, out); break;
    default: break;
  }
  return out;
}

/** What one ancestor declares for everything written inside it. */
function declaredBy(node, child) {
  const names = new Set();
  if (FUNCTION_NODE.test(node.type)) {
    (node.params || []).forEach((param) => patternNames(param, names));
    if (node.type === 'FunctionExpression' && node.id) names.add(node.id.name);
  } else if (node.type === 'BlockStatement') {
    node.body.forEach((statement) => {
      if (statement.type === 'VariableDeclaration') statement.declarations.forEach((item) => patternNames(item.id, names));
      if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) names.add(statement.id.name);
    });
  } else if (node.type === 'ForOfStatement' || node.type === 'ForInStatement' || node.type === 'ForStatement') {
    const head = node.type === 'ForStatement' ? node.init : node.left;
    if (head && head.type === 'VariableDeclaration' && child !== head) head.declarations.forEach((item) => patternNames(item.id, names));
  } else if (node.type === 'CatchClause') {
    patternNames(node.param, names);
  }
  return names;
}

/** Is this function the callback of a list method, e.g. items.map((f) => ...)? */
function listCallback(fn, parent, text) {
  if (!parent || parent.type !== 'CallExpression' || !parent.arguments.includes(fn)) return null;
  const callee = parent.callee;
  if (callee.type !== 'MemberExpression' || callee.computed || !MAP_LIKE.has(callee.property.name)) return null;
  return { call: parent, method: callee.property.name, list: text ? text.slice(callee.object.start, callee.object.end) : null };
}

/** Is this function a component (named with a capital, declared or assigned at the top of the module)? */
function componentName(fn, parents, index) {
  if (fn.type === 'FunctionDeclaration' && fn.id && /^[A-Z]/.test(fn.id.name)) return fn.id.name;
  const holder = parents[index - 1];
  if (holder && holder.type === 'VariableDeclarator' && holder.id.type === 'Identifier' && /^[A-Z]/.test(holder.id.name)) return holder.id.name;
  if (fn.type === 'FunctionExpression' && fn.id && /^[A-Z]/.test(fn.id.name)) return fn.id.name;
  return null;
}

/**
 * The unit that travels with a JSX element. Normally the element. An element shown under a condition ({cond && <p />}) travels with its
 * condition, so the move never leaves `{cond && }` behind. An element that is the returned root of a list callback is a list item, not
 * a unit: it cannot be moved as markup.
 */
function unitOf(node, parents) {
  const parent = parents[parents.length - 1];
  if (parent && (parent.type === 'JSXElement' || parent.type === 'JSXFragment')) return { kind: 'element', node, holder: parent, element: node };
  let current = node;
  let i = parents.length - 1;
  while (i >= 0 && ['LogicalExpression', 'ConditionalExpression', 'ParenthesizedExpression'].includes(parents[i].type)) {
    const owner = parents[i];
    if (owner.type === 'LogicalExpression' && owner.right !== current) return { kind: 'blocked', reason: 'This element is the condition itself, not what the condition shows.' };
    if (owner.type === 'ConditionalExpression') {
      const other = owner.consequent === current ? owner.alternate : owner.consequent;
      const empty = other && (other.type === 'NullLiteral' || (other.type === 'Identifier' && other.name === 'undefined') || (other.type === 'BooleanLiteral' && other.value === false));
      if (!empty) return { kind: 'blocked', reason: 'This element is one of two alternatives (… ? <A /> : <B />), so it cannot be moved alone: the other alternative would be left behind.' };
    }
    current = owner;
    i -= 1;
  }
  const container = parents[i];
  const holder = parents[i - 1];
  if (container && container.type === 'JSXExpressionContainer' && holder && (holder.type === 'JSXElement' || holder.type === 'JSXFragment') && current !== node) {
    return { kind: 'conditional', node: container, holder, element: node, condition: current };
  }
  return { kind: 'blocked', reason: 'This is the main element of its component, or one item of a list, so it is moved with the component or the list.' };
}

/** Every name a unit reads from outside itself: references only (never property names, object keys, attribute names or html tags). */
function usedNames(unitNode, text) {
  const inner = new Set();
  walk(unitNode, (node) => {
    if (node.type === 'VariableDeclarator') patternNames(node.id, inner);
    if (FUNCTION_NODE.test(node.type) && node.params) node.params.forEach((param) => patternNames(param, inner));
    if (node.type === 'CatchClause') patternNames(node.param, inner);
  });
  const used = new Map();
  const add = (name, at) => { if (!inner.has(name) && !used.has(name)) used.set(name, at); };
  walk(unitNode, (node, parents) => {
    const parent = parents[parents.length - 1];
    if (node.type === 'Identifier') {
      if (parent && parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
      if (parent && parent.type === 'OptionalMemberExpression' && parent.property === node && !parent.computed) return;
      if (parent && (parent.type === 'ObjectProperty' || parent.type === 'ObjectMethod') && parent.key === node && !parent.computed && !parent.shorthand) return;
      if (parent && parent.type === 'LabeledStatement') return;
      if (/^TS/.test(parent ? parent.type : '')) return;
      add(node.name, node.start);
    } else if (node.type === 'JSXIdentifier') {
      // <Icon /> and <f.icon /> read a variable; <div /> and attribute names do not.
      if (parent && (parent.type === 'JSXAttribute' || parent.type === 'JSXNamespacedName')) return;
      const isTag = parent && (parent.type === 'JSXOpeningElement' || parent.type === 'JSXClosingElement');
      const isObject = parent && parent.type === 'JSXMemberExpression' && parent.object === node;
      if ((isTag && /^[A-Z]/.test(node.name)) || isObject) add(node.name, node.start);
    }
  });
  void text;
  return used;
}

/**
 * Where each used name comes from, looking outward from the source element: the innermost ancestor that declares it wins. Names that
 * nothing around the element declares are module-level or global (imports, constants, `Math`) and are visible everywhere in the file.
 */
function dependenciesOf(unitNode, sourceParents, text) {
  const used = usedNames(unitNode, text);
  const deps = [];
  used.forEach((at, name) => {
    for (let i = sourceParents.length - 1; i >= 0; i -= 1) {
      const scope = sourceParents[i];
      if (scope.type === 'Program') break;
      const child = sourceParents[i + 1] || unitNode;
      if (!declaredBy(scope, child).has(name)) continue;
      const dep = { name, scope, kind: 'local', from: 'a variable declared around it' };
      if (FUNCTION_NODE.test(scope.type)) {
        const cb = listCallback(scope, sourceParents[i - 1], text);
        const comp = componentName(scope, sourceParents, i);
        if (cb) Object.assign(dep, { kind: 'list-item', from: `the list item of ${cb.list ? `${cb.list}.${cb.method}(…)` : `a .${cb.method}(…) callback`}`, list: cb.list, method: cb.method });
        else if (comp) Object.assign(dep, { kind: 'component', from: `a prop or variable of the component ${comp}`, component: comp });
        else Object.assign(dep, { kind: 'function', from: 'a parameter of the function around it' });
      }
      deps.push(dep);
      return;
    }
  });
  return deps;
}

/** The list callbacks around a node, outermost first. */
function loopsAround(parents, text) {
  const out = [];
  parents.forEach((node, index) => {
    if (!FUNCTION_NODE.test(node.type)) return;
    const cb = listCallback(node, parents[index - 1], text);
    if (cb) out.push({ fn: node, ...cb });
  });
  return out;
}

const nameOfTag = (name) => {
  if (!name) return '';
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') return `${nameOfTag(name.object)}.${name.property.name}`;
  return '';
};

/**
 * Plans a move. `source` and `destination` are { node, parents } (the unit's JSX element and the ancestors of the place it goes to;
 * for "inside X", X itself is part of `parents`). Returns the structured answer; nothing is thrown.
 */
function planMove({ source, destinationParents, text = '' }) {
  const unit = unitOf(source.node, source.parents);
  if (unit.kind === 'blocked') return { valid: false, reason: unit.reason, unit: null, deps: [], lost: [], options: [] };
  const deps = dependenciesOf(unit.node, source.parents, text);
  const reachable = new Set(destinationParents);
  const lost = deps.filter((dep) => !reachable.has(dep.scope));
  const sourceLoops = loopsAround(source.parents, text);
  const targetLoops = loopsAround(destinationParents, text);
  const sameLoops = sourceLoops.length === targetLoops.length && sourceLoops.every((loop, index) => loop.fn === targetLoops[index].fn);
  const leaves = sourceLoops.filter((loop) => !targetLoops.some((other) => other.fn === loop.fn));
  const enters = targetLoops.filter((loop) => !sourceLoops.some((other) => other.fn === loop.fn));
  const scope = sameLoops ? (sourceLoops.length ? 'same-repeated-item' : 'same-flow') : leaves.length ? 'leaves-repeated-item' : 'enters-repeated-item';
  const plan = {
    valid: lost.length === 0, scope, unit: unit.kind, unitNode: unit.node,
    deps: deps.map(({ name, kind, from }) => ({ name, kind, from })),
    lost: lost.map(({ name, kind, from, list, method }) => ({ name, kind, from, list: list || null, method: method || null })),
    lostScopes: lost.map((dep) => dep.scope),
    sameCallback: sameLoops, leavesLoop: leaves.length > 0, entersLoop: enters.length > 0,
    requiresExtraction: lost.length > 0, options: [], reason: ''
  };
  if (plan.valid) {
    if (enters.length) plan.note = 'The element will be drawn once for every item of the list it moves into.';
    return plan;
  }
  const names = [...new Set(lost.map((dep) => `“${dep.name}”`))];
  const first = lost[0];
  plan.reason = `It shows data of its ${first.kind === 'list-item' ? 'list item' : 'component'} (${names.join(', ')}), so it has to stay there.`;
  // What can be done instead: never a silent change of the content.
  const loopFn = lost.find((dep) => dep.kind === 'list-item');
  plan.options.push({ id: 'keep-inside', label: 'Keep it inside the repeated item', detail: 'Move it to another place inside the same list item, where the data is available.' });
  const tag = nameOfTag(source.node.openingElement && source.node.openingElement.name);
  if (unit.kind !== 'blocked' && source.node.type === 'JSXElement') {
    plan.options.push({ id: 'extract', label: 'Make it a component', detail: `Turn this ${tag ? `<${tag}>` : 'element'} into its own component that receives ${names.join(', ')} as props. It stays where it is and keeps showing the same data.`, props: [...new Set(lost.map((dep) => dep.name))] });
  }
  if (loopFn) plan.options.push({ id: 'move-list', label: 'Move the whole list', detail: `Select the element that holds ${loopFn.list ? loopFn.list : 'the list'} and move that instead: every item goes with it.` });
  return plan;
}

/**
 * Where an element goes when the drop would take it away from its data: inside the root element of the innermost scope that holds a name
 * it uses (the card of a repeated list, the component's own markup), so it always keeps seeing that data. null when there is no such place.
 */
function fallbackPlace(plan, source) {
  const scopes = plan.lostScopes || [];
  if (!scopes.length) return null;
  const at = Math.max(...scopes.map((scope) => source.parents.indexOf(scope)));
  if (at < 0) return null;
  for (let i = at + 1; i < source.parents.length; i += 1) {
    const node = source.parents[i];
    if (node.type === 'JSXElement' && node !== source.node) return { node, parents: source.parents.slice(0, i) };
  }
  return null;
}

/** The props an extracted component needs: every name the unit reads that comes from the scopes around it. */
function propsForExtraction(node, parents, text) {
  return [...new Set(dependenciesOf(node, parents, text).map((dep) => dep.name))];
}

module.exports = { fallbackPlace, planMove, unitOf, dependenciesOf, usedNames, patternNames, loopsAround, propsForExtraction, nameOfTag };
