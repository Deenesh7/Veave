/**
 * Follows the clicked element back to where its words are written. Starting at the JSX element the preview reported (file and line), it
 * works out what each rendered copy of that element shows: through .map() lists, component props, local constants and imports. Every
 * piece of a copy's text remembers the exact source span it came from, so an edit changes that span and not another with the same words.
 *
 * It only reads the source (nothing is executed). Whatever it cannot follow is left unknown, and the caller falls back to searching.
 */
const path = require('node:path');
const { parseSource, walk } = require('./templateDependencyGraph');

const EXTENSIONS = ['', '.jsx', '.js', '.tsx', '.ts', '.json', '/index.jsx', '/index.js', '/index.tsx', '/index.ts'];
const MAX_INSTANCES = 600;
const MAX_DEPTH = 40;
const UNKNOWN = { unknown: true };
// A value the code works out (a formatted price, a counter): it is shown, but not written anywhere as it reads.
const COMPUTED = { unknown: true, computed: true };
/** A list whose items are known but whose order or membership on screen is not (sorted, or filtered by what the visitor chose). */
const unordered = (items) => Object.assign([...items], { unordered: true });

const isFunction = (node) => /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node?.type || '');
const isElement = (node) => node?.type === 'JSXElement' || node?.type === 'JSXFragment';
const collapse = (text) => String(text || '').replace(/\s+/g, ' ').trim();

/** The text React renders for a piece of JSX text: line breaks and indentation around it do not count. */
function jsxTextValue(raw) {
  const lines = String(raw).split(/\r\n|\r|\n/);
  return lines
    .map((line, i) => {
      let out = line.replace(/\t/g, ' ');
      if (i > 0) out = out.replace(/^ +/, '');
      if (i < lines.length - 1) out = out.replace(/ +$/, '');
      return out;
    })
    .filter(Boolean)
    .join(' ');
}

function createTracer(files, { excluded = new Set() } = {}) {
  const byPath = new Map(files.filter((file) => typeof file.content === 'string' && file.encoding !== 'base64').map((file) => [file.path, file]));
  const modules = new Map();
  const usageCache = new Map();

  function moduleOf(file) {
    if (modules.has(file)) return modules.get(file);
    const source = byPath.get(file)?.content;
    const ast = source === undefined || /\.json$/i.test(file) ? null : parseSource(source);
    const out = ast ? { file, ast, program: ast.program || ast } : null;
    modules.set(file, out);
    return out;
  }

  function resolveImport(from, spec) {
    let base;
    if (spec.startsWith('@/')) base = `src/${spec.slice(2)}`;
    else if (spec.startsWith('.')) base = path.posix.join(path.posix.dirname(from), spec);
    else if (spec.startsWith('/')) base = spec.slice(1);
    else return null;
    return EXTENSIONS.map((ext) => `${base}${ext}`).find((candidate) => byPath.has(candidate)) || null;
  }

  /** A value is a node together with the file and the names visible where it is written. */
  const ref = (node, file, scope) => ({ node, file, scope });

  const moduleScope = (file) => ({ file, vars: null, parent: null });
  const childScope = (scope, vars) => ({ file: scope.file, vars, parent: scope, unordered: scope.unordered });

  function lookup(name, scope, depth) {
    for (let current = scope; current; current = current.parent) {
      if (current.vars && current.vars.has(name)) return current.vars.get(name)(depth);
    }
    return topLevel(scope.file, name, depth);
  }

  function topLevel(file, name, depth) {
    if (depth > MAX_DEPTH) return UNKNOWN;
    const mod = moduleOf(file);
    if (!mod) return UNKNOWN;
    for (const statement of mod.program.body) {
      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type === 'VariableDeclaration') {
        for (const item of declaration.declarations) {
          const found = fromPattern(item.id, name, () => ref(item.init, file, moduleScope(file)), depth);
          if (found) return found;
        }
      }
      if (declaration?.type === 'FunctionDeclaration' && declaration.id?.name === name) return ref(declaration, file, moduleScope(file));
      if (statement.type === 'ImportDeclaration') {
        const specifier = statement.specifiers.find((item) => item.local.name === name);
        if (!specifier) continue;
        const target = resolveImport(file, statement.source.value);
        if (!target) return UNKNOWN;
        const imported = specifier.type === 'ImportDefaultSpecifier' ? 'default' : specifier.imported?.name || specifier.imported?.value;
        return exported(target, imported, depth + 1);
      }
    }
    return UNKNOWN;
  }

  function exported(file, name, depth) {
    if (/\.json$/i.test(file)) {
      const ast = parseSource(`export default ${byPath.get(file).content}`);
      const node = ast && (ast.program || ast).body[0]?.declaration;
      if (!node) return UNKNOWN;
      const whole = { ...ref(node, file, moduleScope(file)), offset: 'export default '.length };
      return name === 'default' ? whole : member(whole, name, depth);
    }
    const mod = moduleOf(file);
    if (!mod || depth > MAX_DEPTH) return UNKNOWN;
    for (const statement of mod.program.body) {
      if (name === 'default' && statement.type === 'ExportDefaultDeclaration') {
        const node = statement.declaration;
        if (node.type === 'Identifier') return topLevel(file, node.name, depth + 1);
        return ref(node, file, moduleScope(file));
      }
      if (statement.type === 'ExportNamedDeclaration') {
        for (const specifier of statement.specifiers || []) {
          if ((specifier.exported.name || specifier.exported.value) !== name) continue;
          if (!statement.source) return topLevel(file, specifier.local.name, depth + 1);
          const target = resolveImport(file, statement.source.value);
          return target ? exported(target, specifier.local.name, depth + 1) : UNKNOWN;
        }
      }
    }
    return name === 'default' ? UNKNOWN : topLevel(file, name, depth + 1);
  }

  /** The value `name` gets when `value` is destructured by `pattern`, or null when the pattern does not declare it. */
  function fromPattern(pattern, name, value, depth) {
    if (!pattern) return null;
    if (pattern.type === 'Identifier') return pattern.name === name ? value() : null;
    if (pattern.type === 'AssignmentPattern') return fromPattern(pattern.left, name, value, depth);
    if (pattern.type === 'ArrayPattern') {
      for (let i = 0; i < pattern.elements.length; i += 1) {
        const found = fromPattern(pattern.elements[i], name, () => member(value(), i, depth + 1), depth);
        if (found) return found;
      }
    }
    if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        if (property.type !== 'ObjectProperty') continue;
        const key = property.key.name ?? property.key.value;
        const found = fromPattern(property.value, name, () => member(value(), key, depth + 1), depth);
        if (found) return found;
      }
    }
    return null;
  }

  const patternNames = (pattern, out = []) => {
    if (!pattern) return out;
    if (pattern.type === 'Identifier') out.push(pattern.name);
    else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out);
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((item) => patternNames(item, out));
    else if (pattern.type === 'ObjectPattern') pattern.properties.forEach((item) => patternNames(item.value || item.argument, out));
    else if (pattern.type === 'RestElement') patternNames(pattern.argument, out);
    return out;
  };

  /** Follows names, member reads and brackets until reaching a literal, an object, a list, a function or JSX. */
  function resolve(value, depth = 0) {
    if (!value || value.unknown || !value.node || depth > MAX_DEPTH) return value?.pieces || value?.list || value?.props || value?.computed ? value : UNKNOWN;
    const { node, file, scope } = value;
    const next = (child) => resolve({ ...value, node: child }, depth + 1);
    switch (node.type) {
      case 'Identifier': return node.name === 'undefined' ? value : resolve(lookup(node.name, scope, depth + 1), depth + 1);
      case 'MemberExpression':
      case 'OptionalMemberExpression': {
        let key = node.property.name;
        if (node.computed) {
          const computed = resolve(ref(node.property, file, scope), depth + 1);
          key = computed.node?.value;
          if (key === undefined) return UNKNOWN;
        }
        return resolve(member(resolve(ref(node.object, file, scope), depth + 1), key, depth + 1), depth + 1);
      }
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression': return next(node.expression);
      case 'LogicalExpression': {
        const left = resolve({ ...value, node: node.left }, depth + 1);
        const truth = truthiness(left);
        if (node.operator === '&&') return truth === false ? left : next(node.right);
        if (truth === true) return left;
        return truth === false || left.unknown ? next(node.right) : left;
      }
      case 'ConditionalExpression': {
        const test = evaluate(node.test, scope, depth + 1);
        if (test !== undefined) return next(test ? node.consequent : node.alternate);
        return UNKNOWN;
      }
      case 'CallExpression':
      case 'OptionalCallExpression': {
        const hook = node.callee.name || node.callee.property?.name;
        const [first] = node.arguments;
        // What the page shows when it opens: the state's first value, and what useMemo works out from it.
        if (hook === 'useState' && first) return { list: [ref(isFunction(first) ? first.body : first, file, scope), UNKNOWN] };
        if (hook === 'useMemo' && isFunction(first)) {
          if (first.body.type !== 'BlockStatement') return next(first.body);
          const inner = declareBlock(first.body, scope);
          const returned = first.body.body.find((statement) => statement.type === 'ReturnStatement')?.argument;
          return returned ? resolve(ref(returned, file, inner), depth + 1) : UNKNOWN;
        }
        if (hook === 'join') return value;
        const items = listOf(value, depth + 1);
        return items ? { list: items } : COMPUTED;
      }
      default: return value;
    }
  }

  function truthiness(value) {
    if (value.list || value.props || value.pieces) return true;
    const node = value.node;
    if (!node) return undefined;
    if (node.type === 'StringLiteral' || node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') return Boolean(node.value);
    if (node.type === 'NullLiteral' || (node.type === 'Identifier' && node.name === 'undefined')) return false;
    if (node.type === 'ObjectExpression' || node.type === 'ArrayExpression' || isFunction(node) || isElement(node)) return true;
    return undefined;
  }

  /** A simple test such as item.id !== 'HS4'. Undefined when it cannot be known without running the code. */
  function evaluate(node, scope, depth) {
    if (!node || depth > MAX_DEPTH) return undefined;
    if (node.type === 'UnaryExpression' && node.operator === '!') {
      const inner = evaluate(node.argument, scope, depth + 1);
      return inner === undefined ? undefined : !inner;
    }
    if (node.type === 'BinaryExpression' && /^[!=]==?$|^[<>]=?$|^%$/.test(node.operator)) {
      const a = evaluate(node.left, scope, depth + 1);
      const b = evaluate(node.right, scope, depth + 1);
      if (a === undefined || b === undefined) return undefined;
      switch (node.operator) {
        case '===': case '==': return a === b;
        case '!==': case '!=': return a !== b;
        case '<': return a < b;
        case '>': return a > b;
        case '<=': return a <= b;
        case '>=': return a >= b;
        default: return a % b;
      }
    }
    if (node.type === 'LogicalExpression') {
      const a = evaluate(node.left, scope, depth + 1);
      if (a === undefined) return undefined;
      if (node.operator === '&&') return a ? evaluate(node.right, scope, depth + 1) : a;
      if (node.operator === '||') return a || evaluate(node.right, scope, depth + 1);
      return a ?? evaluate(node.right, scope, depth + 1);
    }
    const value = resolve(ref(node, scope.file, scope), depth + 1);
    const found = value.node;
    if (found && /^(?:StringLiteral|NumericLiteral|BooleanLiteral)$/.test(found.type)) return found.value;
    if (found?.type === 'NullLiteral' || (found?.type === 'Identifier' && found.name === 'undefined')) return null;
    return truthiness(value) === true ? true : undefined;
  }

  function member(value, key, depth) {
    if (!value || depth > MAX_DEPTH) return UNKNOWN;
    const object = value.list || value.props ? value : resolve(value, depth + 1);
    if (object.props) return object.props(key, depth + 1);
    if (key === 'length') return UNKNOWN;
    if (object.list) return object.list[key] || UNKNOWN;
    const { node, file, scope } = object;
    if (node?.type === 'ArrayExpression') return listOf(object, depth + 1)?.[key] || UNKNOWN;
    if (node?.type !== 'ObjectExpression') return UNKNOWN;
    for (let i = node.properties.length - 1; i >= 0; i -= 1) {
      const property = node.properties[i];
      if (property.type === 'SpreadElement') {
        const found = member(ref(property.argument, file, scope), key, depth + 1);
        if (!found.unknown) return { ...found };
        continue;
      }
      const name = property.key?.name ?? property.key?.value;
      if (String(name) !== String(key) || property.type !== 'ObjectProperty') continue;
      return { ...object, node: property.value };
    }
    // The object was read and has no such property: it is empty, not unknown.
    return { ...object, node: { type: 'Identifier', name: 'undefined' } };
  }

  /** The items of a list, in the order they are shown. Null when the value is not a list that can be followed. */
  function listOf(value, depth = 0) {
    if (!value || depth > MAX_DEPTH) return null;
    if (value.list) return value.list;
    const { node, file, scope } = value;
    if (!node) return null;
    if (node.type === 'ArrayExpression') {
      const out = [];
      let shuffled = false;
      for (const element of node.elements) {
        if (!element) continue;
        if (element.type !== 'SpreadElement') { out.push({ ...value, node: element }); continue; }
        const spread = listOf(resolve({ ...value, node: element.argument }, depth + 1), depth + 1);
        // `['All', ...new Set(…)]`: the written items are still followed when the rest cannot be.
        if (!spread) { shuffled = true; continue; }
        shuffled = shuffled || Boolean(spread.unordered);
        out.push(...spread);
      }
      return shuffled ? unordered(out) : out;
    }
    if ((node.type === 'CallExpression' || node.type === 'OptionalCallExpression') && node.callee.property) {
      const method = node.callee.property.name;
      const target = node.callee.object;
      if (target.type === 'Identifier' && target.name === 'Object') return null;
      const items = listOf(resolve(ref(target, file, scope), depth + 1), depth + 1);
      if (!items) return null;
      const args = node.arguments;
      if (method === 'slice') {
        const bounds = args.map((arg) => (arg.type === 'NumericLiteral' ? arg.value : arg.type === 'UnaryExpression' && arg.operator === '-' ? -arg.argument.value : NaN));
        return bounds.some(Number.isNaN) || items.unordered ? unordered(items) : items.slice(...bounds);
      }
      if (method === 'concat') {
        const rest = args.map((arg) => listOf(resolve(ref(arg, file, scope), depth + 1), depth + 1));
        return rest.some((list) => !list) ? null : items.concat(...rest);
      }
      // `raw.map((l) => ({ ...l, image: … }))`: data reshaped before it is shown still holds the written words.
      if (method === 'map' && isFunction(args[0])) {
        const fn = args[0];
        const block = fn.body.type === 'BlockStatement';
        const body = block ? fn.body.body.find((statement) => statement.type === 'ReturnStatement')?.argument : fn.body;
        if (!body) return null;
        const mapped = items.map((item, i) => {
          const inner = bindParams(fn, [item, literal(i, file)], childScope(scope, new Map()));
          return ref(body, file, block ? declareBlock(fn.body, inner) : inner);
        });
        return items.unordered ? unordered(mapped) : mapped;
      }
      if (method === 'reverse') return items.unordered ? items : [...items].reverse();
      if (method === 'sort' || method === 'toSorted') return unordered(items);
      if (method === 'filter' && isFunction(args[0])) {
        const fn = args[0];
        const body = fn.body.type === 'BlockStatement' ? fn.body.body.find((s) => s.type === 'ReturnStatement')?.argument : fn.body;
        const kept = [];
        for (let i = 0; i < items.length; i += 1) {
          const verdict = evaluate(body, bindParams(fn, [items[i], literal(i, file)], childScope(scope, new Map())), depth + 1);
          if (verdict === undefined) return unordered(items);
          if (verdict) kept.push(items[i]);
        }
        return items.unordered ? unordered(kept) : kept;
      }
      return null;
    }
    return null;
  }

  const literal = (n, file) => ({ node: { type: 'NumericLiteral', value: n, synthetic: true }, file, scope: moduleScope(file) });

  function bindParams(fn, values, scope) {
    fn.params.forEach((param, i) => {
      for (const name of patternNames(param)) {
        scope.vars.set(name, (depth) => {
          const value = values[i] || UNKNOWN;
          const found = fromPattern(param, name, () => value, depth || 0) || UNKNOWN;
          return withDefault(found, param, name, scope);
        });
      }
    });
    return scope;
  }

  /** `{ title = 'Contact us' }`: the default is used when nothing was passed. */
  function withDefault(found, pattern, name, scope) {
    const empty = found.node?.type === 'Identifier' && found.node.name === 'undefined';
    if (!empty) return found;
    const property = pattern.type === 'ObjectPattern' && pattern.properties.find((item) => item.value?.type === 'AssignmentPattern' && item.value.left.name === name);
    return property ? ref(property.value.right, scope.file, scope) : found;
  }

  function declareBlock(block, scope) {
    const vars = new Map();
    const inner = childScope(scope, vars);
    for (const statement of block.body) {
      if (statement.type !== 'VariableDeclaration') continue;
      for (const item of statement.declarations) {
        for (const name of patternNames(item.id)) {
          vars.set(name, (depth) => fromPattern(item.id, name, () => ref(item.init, scope.file, inner), depth || 0) || UNKNOWN);
        }
      }
    }
    return inner;
  }

  /** The component a function is, when it is declared at the top of its file. */
  function componentName(fn, parents) {
    const at = parents.indexOf(fn);
    let holder = parents[at - 1];
    // memo(function X…) / forwardRef((props, ref) => …)
    let i = at - 1;
    while (holder?.type === 'CallExpression') { i -= 1; holder = parents[i]; }
    const name = fn.id?.name || (holder?.type === 'VariableDeclarator' ? holder.id.name : null);
    if (name && /^[A-Z]/.test(name)) return name;
    return holder?.type === 'ExportDefaultDeclaration' ? 'default' : null;
  }

  function isDefaultExport(file, name) {
    return (moduleOf(file)?.program.body || []).some((statement) => (
      statement.type === 'ExportDefaultDeclaration' && (statement.declaration.id?.name === name || statement.declaration.name === name || name === 'default')
    ));
  }

  /** Every place the component is used, in the files this page can show. */
  function usagesOf(file, name) {
    const key = `${file}#${name}`;
    if (usageCache.has(key)) return usageCache.get(key);
    const usages = [];
    usageCache.set(key, usages);
    const isDefault = isDefaultExport(file, name);
    for (const candidate of byPath.keys()) {
      if (excluded.has(candidate) || !/\.[jt]sx?$/.test(candidate)) continue;
      const mod = moduleOf(candidate);
      if (!mod) continue;
      const locals = new Set(candidate === file ? [name] : []);
      for (const statement of mod.program.body) {
        if (statement.type !== 'ImportDeclaration' || resolveImport(candidate, statement.source.value) !== file) continue;
        for (const specifier of statement.specifiers) {
          if (specifier.type === 'ImportDefaultSpecifier' ? isDefault : specifier.imported?.name === name) locals.add(specifier.local.name);
        }
      }
      if (!locals.size) continue;
      walk(mod.ast, (node, parents) => {
        if (node.type === 'JSXElement' && locals.has(node.openingElement.name.name)) usages.push({ node, parents: [...parents], file: candidate });
      });
    }
    return usages;
  }

  /** What a component receives when used at `usage`, one entry for every copy of that usage. */
  function propsAt(usage, scope) {
    const { node, file } = usage;
    const read = (key, depth) => {
      if (key === 'children') return { pieces: () => piecesOf(node, file, scope, depth + 1) };
      const attributes = node.openingElement.attributes;
      for (let i = attributes.length - 1; i >= 0; i -= 1) {
        const attribute = attributes[i];
        if (attribute.type === 'JSXSpreadAttribute') {
          const found = member(ref(attribute.argument, file, scope), key, depth + 1);
          if (!found.unknown && found.node?.name !== 'undefined') return found;
          continue;
        }
        if (attribute.name.name !== key) continue;
        const raw = attribute.value;
        if (!raw) return UNKNOWN;
        if (raw.type === 'StringLiteral') return { ...ref(raw, file, scope), attribute: true };
        return ref(raw.type === 'JSXExpressionContainer' ? raw.expression : raw, file, scope);
      }
      return ref({ type: 'Identifier', name: 'undefined' }, file, scope);
    };
    return { props: read };
  }

  /** The scopes in which the node is rendered: one for each copy the page shows. */
  function scopesFor(node, parents, file, depth) {
    let scopes = [moduleScope(file)];
    const chain = [...parents, node];
    for (let i = 0; i < chain.length - 1; i += 1) {
      const current = chain[i];
      // `{item.tags && …}` / `{item.src ? … : null}`: copies whose condition is known to fail are not on the page.
      if ((current.type === 'LogicalExpression' && current.operator === '&&' && current.right === chain[i + 1])
        || (current.type === 'ConditionalExpression' && current.test !== chain[i + 1])) {
        const test = current.type === 'LogicalExpression' ? current.left : current.test;
        const wanted = current.type === 'LogicalExpression' || current.consequent === chain[i + 1];
        scopes = scopes.filter((scope) => {
          const verdict = evaluate(test, scope, depth + 1);
          return verdict === undefined || Boolean(verdict) === wanted;
        });
      }
      if (isFunction(current)) {
        const call = chain[i - 1];
        const method = call?.type?.endsWith('CallExpression') && call.arguments.includes(current) ? call.callee.property?.name : null;
        if (method === 'map' || method === 'flatMap') {
          scopes = scopes.flatMap((scope) => {
            const target = resolve(ref(call.callee.object, file, scope), depth + 1);
            // `item.tags?.map(…)` on an item without tags shows nothing.
            if (target.node?.name === 'undefined' || target.node?.type === 'NullLiteral') return [];
            const items = listOf(target, depth + 1);
            if (!items) return [bindParams(current, [], childScope(scope, new Map()))];
            return items.map((item, index) => Object.assign(bindParams(current, [item, literal(index, file)], childScope(scope, new Map())), { unordered: scope.unordered || items.unordered }));
          });
        } else {
          const name = componentName(current, chain);
          const usages = name && depth < 6 ? usagesOf(file, name) : [];
          if (usages.length) {
            scopes = usages.flatMap((usage) => scopesFor(usage.node, usage.parents, usage.file, depth + 1)
              .map((usageScope) => Object.assign(bindParams(current, [propsAt(usage, usageScope)], childScope(moduleScope(file), new Map())), { unordered: usageScope.unordered })));
          } else {
            scopes = scopes.map((scope) => bindParams(current, [], childScope(scope, new Map())));
          }
        }
      } else if (current.type === 'BlockStatement') {
        scopes = scopes.map((scope) => declareBlock(current, scope));
      }
      if (scopes.length > MAX_INSTANCES) return scopes.slice(0, MAX_INSTANCES);
    }
    return scopes;
  }

  /** The text of a value, as pieces that each know where they are written. */
  function valuePieces(value, depth) {
    if (depth > MAX_DEPTH) return [{ unknown: true }];
    if (value.pieces) return value.pieces();
    const resolved = resolve(value, depth);
    if (resolved.pieces) return resolved.pieces();
    const { node, file, scope } = resolved;
    if (!node) return [{ unknown: true, computed: resolved.computed }];
    const offset = resolved.offset || 0;
    if (node.type === 'StringLiteral') {
      return [{ value: node.value, file, start: node.start + 1 - offset, end: node.end - 1 - offset, kind: resolved.attribute ? 'attribute' : 'string' }];
    }
    if (node.type === 'NumericLiteral') {
      return node.synthetic ? [{ value: String(node.value) }] : [{ value: String(node.value), file, start: node.start - offset, end: node.end - offset, kind: 'number' }];
    }
    if (node.type === 'NullLiteral' || node.type === 'BooleanLiteral' || (node.type === 'Identifier' && node.name === 'undefined')) return [];
    if (node.type === 'TemplateLiteral') {
      return node.quasis.flatMap((quasi, i) => {
        const text = quasi.value.cooked ?? quasi.value.raw;
        const own = text ? [{ value: text, file, start: quasi.start, end: quasi.end, kind: 'template' }] : [];
        return i < node.expressions.length ? [...own, ...valuePieces(ref(node.expressions[i], file, scope), depth + 1)] : own;
      });
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const sides = [...valuePieces(ref(node.left, file, scope), depth + 1), ...valuePieces(ref(node.right, file, scope), depth + 1)];
      // `i + 1` counts; it does not join words.
      return sides.some((piece) => piece.value !== undefined && !piece.file) ? [{ unknown: true, computed: true }] : sides;
    }
    if (node.type.endsWith('CallExpression') && node.callee.property?.name === 'join') {
      const items = listOf(resolve(ref(node.callee.object, file, scope), depth + 1), depth + 1);
      const separator = node.arguments[0]?.type === 'StringLiteral' ? node.arguments[0].value : ',';
      if (!items || items.unordered) return [{ unknown: true, computed: true }];
      return items.flatMap((item, i) => [...(i ? [{ value: separator }] : []), ...valuePieces(item, depth + 1)]);
    }
    if (isElement(node)) return [{ breaks: true }];
    return [{ unknown: true, computed: /Expression$/.test(node.type) }];
  }

  /** What stands between an element's tags: text pieces, with `breaks` where a child element splits the text. */
  function piecesOf(element, file, scope, depth = 0) {
    const out = [];
    for (const child of element.children || []) {
      if (child.type === 'JSXText') {
        const value = jsxTextValue(child.extra?.raw ?? child.value);
        if (value) out.push({ value: jsxTextValue(child.value), file, start: child.start, end: child.end, kind: 'jsx' });
      } else if (child.type === 'JSXExpressionContainer') {
        if (child.expression.type !== 'JSXEmptyExpression') out.push(...valuePieces(ref(child.expression, file, scope), depth + 1));
      } else if (child.type === 'JSXFragment') out.push(...piecesOf(child, file, scope, depth + 1));
      else out.push({ breaks: true });
    }
    return out;
  }

  /** Every rendered copy of every element that opens on this line, as lists of text runs. Null when the line holds no element. */
  function copiesAt(file, line, column) {
    const mod = moduleOf(file);
    if (!mod) return null;
    const found = [];
    walk(mod.ast, (node, parents) => {
      if (node.type === 'JSXElement' && node.openingElement.loc.start.line === line) found.push({ node, parents: [...parents] });
    });
    if (!found.length) return null;
    const exact = found.filter((item) => item.node.openingElement.loc.start.column === column || item.node.openingElement.loc.start.column === column - 1);
    return (exact.length === 1 ? exact : found).map(({ node, parents }) => ({
      tag: node.openingElement.name.name,
      copies: scopesFor(node, parents, file, 0).map((scope) => {
        const runs = [[]];
        for (const piece of piecesOf(node, file, scope)) {
          if (piece.breaks) runs.push([]);
          else runs[runs.length - 1].push(piece);
        }
        const shown = runs.filter((run) => run.length && (run.some((piece) => piece.unknown) || collapse(run.map((piece) => piece.value).join(''))));
        return Object.assign(shown, { unordered: scope.unordered });
      })
    }));
  }

  return { copiesAt };
}

module.exports = { createTracer, collapse, jsxTextValue };
