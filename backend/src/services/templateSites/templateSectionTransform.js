/**
 * Moves an EXISTING section to another layout template without touching its content.
 *
 * What it does, in order:
 *   1. Finds the section in the page's code (an inline <section>/<Section>, or the component the page renders) and the list of cards in it:
 *      either `ARRAY.map((item) => <card/>)` over a data array (a local const, or a file in src/data), or cards written out one after another.
 *   2. Reads every card into a neutral record: picture (src, alt, style), name, designation, texts, price, link, and anything else the card
 *      holds (kept as it is). Texts are kept as the exact JSX the card had, so inline formatting and `{item.field}` expressions survive.
 *   3. Writes the cards again with the chosen template (see templateSectionLayouts). Data files are never edited: a card still reads the same
 *      records, so picture URLs, order, names and fields stay where they were, and records the new layout shows fewer of are kept in the data.
 *   4. Audits the result: every picture address, link and piece of text the old cards held must be in the new code, and the file must still
 *      parse. If anything would be lost the change is refused and nothing is written.
 *
 * The section element itself (id, classes, heading, buttons, everything outside the list of cards) is not rewritten, so its identity,
 * position, settings and other content are the same afterwards.
 */
const path = require('node:path').posix;
const { parse } = require('@babel/parser');
const layouts = require('./templateSectionLayouts');
const { ValidationError } = require('../../utils/errors');

class Unsupported extends ValidationError {}
const no = (message) => { throw new Unsupported(message); };

// ---- parsing helpers --------------------------------------------------------------------------------------------------------------
const parseSource = (source) => parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'], errorRecovery: true });
const parsesCleanly = (source) => { try { return parseSource(source).errors.length === 0; } catch { return false; } };
const SKIP = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

function walk(node, visit, parents = []) {
  if (!node || typeof node.type !== 'string') return;
  if (visit(node, parents) === false) return;
  parents.push(node);
  for (const key of Object.keys(node)) {
    if (SKIP.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') walk(child, visit, parents); }
    else if (value && typeof value.type === 'string') walk(value, visit, parents);
  }
  parents.pop();
}

const nameOf = (n) => (!n ? '' : n.type === 'JSXIdentifier' ? n.name : n.type === 'JSXMemberExpression' ? `${nameOf(n.object)}.${n.property.name}` : n.type === 'JSXNamespacedName' ? `${n.namespace.name}:${n.name.name}` : '');
const tagOf = (el) => nameOf(el.openingElement.name);
const attrsOf = (el) => el.openingElement.attributes;
const attrOf = (el, ...names) => attrsOf(el).find((a) => a.type === 'JSXAttribute' && names.includes(a.name.name)) || null;
const isElement = (n) => n && n.type === 'JSXElement';
const blank = (n) => n.type === 'JSXText' && !n.value.trim();
const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const keyName = (prop) => (prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.type === 'StringLiteral' ? prop.key.value : null);

function attrString(attr) {
  if (!attr?.value) return null;
  if (attr.value.type === 'StringLiteral') return attr.value.value;
  const e = attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : null;
  if (e?.type === 'StringLiteral') return e.value;
  if (e?.type === 'TemplateLiteral' && !e.expressions.length) return e.quasis[0].value.cooked;
  return null;
}
const classTokens = (el) => String(attrString(attr(el, 'className', 'class')) || '').split(/\s+/).filter(Boolean);
const attr = (el, ...names) => attrOf(el, ...names);

// ---- evaluation of the simple expressions a card is made of (used for the preview and for reading data records) --------------------------
function literal(node) {
  if (!node) return undefined;
  switch (node.type) {
    case 'StringLiteral': case 'NumericLiteral': case 'BooleanLiteral': return node.value;
    case 'NullLiteral': return null;
    case 'TemplateLiteral': return node.expressions.length ? undefined : node.quasis.map((q) => q.value.cooked).join('');
    case 'ArrayExpression': return node.elements.map((e) => literal(e));
    case 'ObjectExpression': {
      const out = {};
      for (const prop of node.properties) { const key = prop.type === 'ObjectProperty' ? keyName(prop) : null; if (key) out[key] = literal(prop.value); }
      return out;
    }
    case 'TSAsExpression': case 'TSSatisfiesExpression': return literal(node.expression);
    default: return undefined;
  }
}

function evaluate(node, vars) {
  if (!node) return undefined;
  switch (node.type) {
    case 'StringLiteral': case 'NumericLiteral': case 'BooleanLiteral': return node.value;
    case 'NullLiteral': return null;
    case 'Identifier': return Object.prototype.hasOwnProperty.call(vars, node.name) ? vars[node.name] : undefined;
    case 'TemplateLiteral': {
      let out = '';
      for (let i = 0; i < node.quasis.length; i += 1) { out += node.quasis[i].value.cooked; if (i < node.expressions.length) { const v = evaluate(node.expressions[i], vars); if (v === undefined) return undefined; out += String(v ?? ''); } }
      return out;
    }
    case 'MemberExpression': case 'OptionalMemberExpression': {
      const obj = evaluate(node.object, vars);
      if (obj === undefined) return undefined;
      if (obj === null) return undefined;
      const prop = node.computed ? evaluate(node.property, vars) : node.property.name;
      return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, prop) ? obj[prop] : undefined;
    }
    case 'BinaryExpression': { if (node.operator !== '+') return undefined; const a = evaluate(node.left, vars); const b = evaluate(node.right, vars); return a === undefined || b === undefined ? undefined : a + b; }
    case 'LogicalExpression': { const a = evaluate(node.left, vars); if (a === undefined) return undefined; if (node.operator === '||') return a || evaluate(node.right, vars); if (node.operator === '&&') return a && evaluate(node.right, vars); return a ?? evaluate(node.right, vars); }
    case 'ConditionalExpression': { const t = evaluate(node.test, vars); return t === undefined ? undefined : evaluate(t ? node.consequent : node.alternate, vars); }
    case 'TSAsExpression': case 'TSNonNullExpression': case 'ParenthesizedExpression': return evaluate(node.expression, vars);
    default: return undefined;
  }
}

function textOfChildren(children, vars) {
  let out = '';
  for (const child of children || []) {
    if (child.type === 'JSXText') out += child.value;
    else if (child.type === 'JSXExpressionContainer') { const v = evaluate(child.expression, vars); if (typeof v === 'string' || typeof v === 'number') out += v; }
    else if (isElement(child)) out += ` ${textOfChildren(child.children, vars)} `;
  }
  return squash(out);
}

// ---- finding the section ----------------------------------------------------------------------------------------------------------
const EXT = ['', '.jsx', '.js', '.tsx', '.ts', '/index.jsx', '/index.js', '/index.tsx', '/index.ts'];
function resolveModule(files, fromPath, spec) {
  if (!/^\.{1,2}\//.test(spec)) return null;
  const base = path.normalize(path.join(path.dirname(fromPath), spec));
  for (const ext of EXT) { const found = files.find((file) => file.path === `${base}${ext}` && typeof file.content === 'string'); if (found) return found; }
  return null;
}

function importsOf(ast) {
  const map = new Map();
  for (const node of ast.program.body) {
    if (node.type !== 'ImportDeclaration') continue;
    for (const s of node.specifiers) map.set(s.local.name, { spec: node.source.value, imported: s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportSpecifier' ? (s.imported.name || s.imported.value) : '*' });
  }
  return map;
}

/** The top-level declaration of `name` in a module: its initializer node (a variable) or a function node. */
function topLevel(ast, name) {
  for (const node of ast.program.body) {
    const decl = node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration' ? node.declaration : node;
    if (!decl) continue;
    if (decl.type === 'VariableDeclaration') for (const d of decl.declarations) if (d.id.type === 'Identifier' && d.id.name === name) return d.init;
    if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name === name) return decl;
  }
  return null;
}
function defaultExport(ast) {
  for (const node of ast.program.body) {
    if (node.type !== 'ExportDefaultDeclaration') continue;
    const d = node.declaration;
    if (d.type === 'Identifier') return topLevel(ast, d.name);
    return d;
  }
  return null;
}

function rootJsx(fn) {
  if (!fn) return null;
  if (fn.type === 'CallExpression') return rootJsx(fn.arguments[0]); // memo(forwardRef(...))
  if (fn.type === 'ArrowFunctionExpression' && isElement(fn.body)) return fn.body;
  const body = fn.body?.type === 'BlockStatement' ? fn.body.body : [];
  const ret = [...body].reverse().find((s) => s.type === 'ReturnStatement' && isElement(s.argument));
  return ret ? ret.argument : null;
}

/** The section's element: { file, source, ast, node, sourceOf(n) }. */
function locate(files, page, item) {
  const pageFile = files.find((f) => f.path === page.componentPath);
  if (!pageFile || typeof pageFile.content !== 'string') no('The page file could not be read.');
  const ast = parseSource(pageFile.content);
  let node = null;
  walk(ast.program, (n) => { if (!node && isElement(n) && n.start === item.index) node = n; });
  if (!node) no('This section could not be found in the page code.');
  if (item.kind !== 'component') return { file: pageFile, source: pageFile.content, ast, node, shared: [] };
  const tag = tagOf(node);
  const bound = importsOf(ast).get(tag);
  const target = bound && resolveModule(files, pageFile.path, bound.spec);
  if (!target) no('This section is a component whose file could not be found, so its layout cannot be changed here.');
  const tast = parseSource(target.content);
  const fn = bound.imported === 'default' ? defaultExport(tast) : topLevel(tast, bound.imported);
  const root = rootJsx(fn);
  if (!root) no('The component of this section does not return a single block of markup that can be rearranged.');
  const stem = (p) => p.replace(/\.(?:jsx?|tsx?)$/, '').replace(/\/index$/, '');
  const shared = files.filter((f) => f.path !== page.componentPath && f.path !== target.path && /\.(?:jsx?|tsx?)$/.test(f.path) && typeof f.content === 'string' && [...importsOf(parseSource(f.content)).values()].some((i) => { const r = resolveModule(files, f.path, i.spec); return r && stem(r.path) === stem(target.path); })).map((f) => f.path);
  return { file: target, source: target.content, ast: tast, node: root, shared };
}

// ---- finding the cards ------------------------------------------------------------------------------------------------------------
const IMG_TAG = /^(?:img|Image|Img|LazyImage|ImageWithFallback|Picture|Photo|Avatar|SafeImage)$/;
const isImg = (el) => IMG_TAG.test(tagOf(el)) && Boolean(attr(el, 'src'));
const IMAGE_PROP = /^(image|img|photo|picture|pic|avatar|portrait|thumbnail|thumb|cover|src|imageUrl|imgUrl|photoUrl|headshot|logo|banner)$/i;
const isComponent = (el) => /^[A-Z]/.test(tagOf(el));

function hasImage(el) {
  let found = false;
  walk(el, (n) => { if (isElement(n) && (isImg(n) || (isComponent(n) && !n.children.some(isElement) && attrsOf(n).some((a) => a.type === 'JSXAttribute' && IMAGE_PROP.test(a.name.name))))) found = true; return !found; });
  return found;
}
const hasQuote = (el) => { let found = false; walk(el, (n) => { if (isElement(n) && tagOf(n) === 'blockquote') found = true; return !found; }); return found; };

function arrayOf(expr, ctx) {
  // `list.slice(0, 6)`, `list.filter(...)`: the records are those of `list`.
  let base = expr;
  while (base && (base.type === 'CallExpression' || base.type === 'OptionalCallExpression') && base.callee.type === 'MemberExpression' && /^(?:slice|filter|sort|reverse|concat|toSorted|toReversed)$/.test(base.callee.property.name || '')) base = base.callee.object;
  if (base?.type === 'ArrayExpression') return base;
  const resolveIn = (ast, file, name) => {
    const init = topLevel(ast, name);
    if (init?.type === 'ArrayExpression') return init;
    if (init?.type === 'TSAsExpression' && init.expression.type === 'ArrayExpression') return init.expression;
    return null;
  };
  const find = (identifier, member) => {
    const local = member ? topLevel(ctx.ast, identifier) : null;
    if (!member) {
      const found = resolveIn(ctx.ast, ctx.file, identifier);
      if (found) return found;
    } else if (local?.type === 'ObjectExpression') {
      const prop = local.properties.find((p) => p.type === 'ObjectProperty' && keyName(p) === member);
      if (prop?.value.type === 'ArrayExpression') return prop.value;
    }
    const bound = importsOf(ctx.ast).get(identifier);
    const target = bound && resolveModule(ctx.files, ctx.file.path, bound.spec);
    if (!target) return null;
    const tast = parseSource(target.content);
    const init = bound.imported === 'default' ? defaultExport(tast) : topLevel(tast, bound.imported);
    if (!member) return init?.type === 'ArrayExpression' ? init : null;
    const prop = init?.type === 'ObjectExpression' && init.properties.find((p) => p.type === 'ObjectProperty' && keyName(p) === member);
    return prop?.value.type === 'ArrayExpression' ? prop.value : null;
  };
  if (base?.type === 'Identifier') return find(base.name, null);
  if (base?.type === 'MemberExpression' && base.object.type === 'Identifier' && !base.computed && base.property.type === 'Identifier') return find(base.object.name, base.property.name);
  return null;
}

/** Every `LIST.map((item) => <card/>)` inside the section whose result is one element per record. */
function mapCandidates(section, ctx) {
  const out = [];
  walk(section, (node, parents) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.property.name !== 'map') return;
    const container = parents[parents.length - 1];
    if (container?.type !== 'JSXExpressionContainer' || container.expression !== node) return;
    const cb = node.arguments[0];
    if (!cb || (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression')) return;
    let card = null; let prelude = '';
    if (isElement(cb.body)) card = cb.body;
    else if (cb.body.type === 'BlockStatement') {
      const stmts = cb.body.body;
      const last = stmts[stmts.length - 1];
      if (last?.type === 'ReturnStatement' && isElement(last.argument)) { card = last.argument; prelude = stmts.slice(0, -1).map((s) => ctx.source.slice(s.start, s.end)).join('\n'); }
    }
    if (!card) return;
    const array = arrayOf(node.callee.object, ctx);
    const wrapper = [...parents].reverse().find(isElement) || null;
    out.push({ call: node, container, cb, card, prelude, array, wrapper, parents: [...parents] });
  });
  return out;
}

function staticGroups(section) {
  const best = { cards: [], container: null };
  walk(section, (node) => {
    if (!isElement(node)) return;
    const elements = node.children.filter(isElement);
    if (elements.length < 2) return;
    const byTag = new Map();
    for (const el of elements) byTag.set(tagOf(el), [...(byTag.get(tagOf(el)) || []), el]);
    for (const group of byTag.values()) {
      const cards = group.filter((el) => hasImage(el) || hasQuote(el));
      if (cards.length < 2 || cards.length < group.length - 1) continue;
      if (cards.length > best.cards.length) { best.cards = cards; best.container = node; }
    }
  });
  return best;
}

// ---- reading a card ---------------------------------------------------------------------------------------------------------------
const INLINE = new Set(['strong', 'em', 'b', 'i', 'br', 'span', 'u', 'small', 'mark', 'sup', 'sub', 'code', 'abbr', 'wbr', 'a', 'Link', 'NavLink', 's', 'del', 'cite', 'time']);
const ANCHOR = /^(?:a|Link|NavLink)$/;
const HEADING = /^h[1-6]$/;
const PRICE = /^\s*(?:[$£€₹¥]|rs\.?|inr|usd|eur|gbp|from\s+[$£€₹])\s*\d|^\s*\d[\d,.]*\s*(?:\/\s*\w+|per\s+\w+|usd|inr|eur)\b/i;
const KEYS = {
  image: ['image', 'img', 'photo', 'picture', 'pic', 'avatar', 'portrait', 'headshot', 'thumbnail', 'thumb', 'cover', 'imageUrl', 'imgUrl', 'photoUrl', 'src', 'logo', 'banner'],
  alt: ['alt', 'imageAlt', 'imgAlt', 'photoAlt', 'altText'],
  name: ['name', 'fullName', 'person', 'author', 'client', 'customer', 'title', 'heading', 'label'],
  role: ['role', 'designation', 'position', 'jobTitle', 'job', 'subtitle', 'tagline', 'category', 'department', 'company', 'organization', 'organisation', 'location', 'type', 'tag', 'byline'],
  text: ['text', 'quote', 'bio', 'description', 'desc', 'about', 'summary', 'content', 'body', 'message', 'review', 'testimonial', 'details', 'excerpt', 'blurb', 'feedback'],
  price: ['price', 'cost', 'amount', 'mrp', 'fee'],
  link: ['href', 'link', 'url', 'to', 'website', 'path'],
  linkLabel: ['cta', 'ctaLabel', 'linkLabel', 'buttonText', 'buttonLabel', 'linkText']
};

/** Which role each field name (of a data record or a component's props) has. Names are claimed in the order above; a second title is a designation. */
function assignKeys(keys) {
  const roles = {}; const used = new Set();
  const pick = (role, list) => { const k = list.find((c) => keys.includes(c) && !used.has(c)); if (k) { roles[role] = k; used.add(k); } };
  pick('image', KEYS.image); pick('alt', KEYS.alt);
  pick('name', ['name', 'fullName', 'person', 'author', 'client', 'customer']);
  pick('price', KEYS.price); pick('link', KEYS.link); pick('linkLabel', KEYS.linkLabel);
  pick('role', KEYS.role);
  if (!roles.name) pick('name', ['title', 'heading', 'label']);
  else if (!roles.role) pick('role', ['title', 'subtitle']);
  pick('text', KEYS.text);
  return { roles, rest: keys.filter((k) => !used.has(k)) };
}

const escAttr = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const jsxText = (v) => (/[{}<>]/.test(v) || v !== v.trim() ? `{${JSON.stringify(v)}}` : v);

function readCard(card, ctx) {
  const src = (n) => ctx.source.slice(n.start, n.end);
  const state = { image: null, leaves: [], link: null, extras: [], eventful: false, propKeys: null, spread: false };
  const unsupported = (why) => no(`A card of this section ${why}, so its layout is left as it is.`);

  const imageOf = (el) => {
    const srcAttr = attr(el, 'src');
    const altAttr = attr(el, 'alt');
    const styleAttr = attr(el, 'style');
    const cls = classTokens(el).filter((t) => /^(?:[a-z0-9-]+:)*(?:rounded[\w-]*|object-[\w-]+|grayscale|sepia|saturate-\d+|contrast-\d+|brightness-\d+|opacity-\d+|mix-blend-[\w-]+)$/.test(t));
    return { src: src(srcAttr), alt: altAttr ? src(altAttr) : null, style: styleAttr ? src(styleAttr) : null, cls, srcNode: srcAttr, altNode: altAttr };
  };
  const linkOf = (el) => {
    const hrefAttr = attr(el, 'href', 'to');
    if (!hrefAttr) return null;
    const name = hrefAttr.name.name;
    return { tag: tagOf(el) === 'a' ? 'a' : tagOf(el), attr: src(hrefAttr), name, node: hrefAttr, inner: null, children: null };
  };
  const inlineOnly = (el) => el.children.filter(isElement).every((c) => INLINE.has(tagOf(c)) && !c.children.some((x) => isElement(x) && !INLINE.has(tagOf(x))));
  const textual = (el) => el.children.some((c) => (c.type === 'JSXText' && c.value.trim()) || (c.type === 'JSXExpressionContainer' && c.expression.type !== 'JSXEmptyExpression' && !JSX_IN(c.expression)));
  const JSX_IN = (e) => { let has = false; walk(e, (n) => { if (isElement(n) || n.type === 'JSXFragment') has = true; return !has; }); return has; };
  const innerOf = (el) => (el.children.length ? ctx.source.slice(el.openingElement.end, el.closingElement.start) : '');
  const guard = (el) => {
    for (const a of attrsOf(el)) if (a.type === 'JSXAttribute' && /^on[A-Z]/.test(a.name.name)) state.eventful = true;
    if (/^(?:form|input|select|textarea|option|label)$/.test(tagOf(el))) state.eventful = true;
  };
  const carried = (el) => {
    const style = attr(el, 'style');
    const colours = classTokens(el).filter((t) => /^(?:[a-z0-9-]+:)*(?:text-(?!left$|center$|right$|justify$|start$|end$|xs$|sm$|base$|lg$|\d?xl$|ellipsis$|clip$|wrap$|nowrap$|balance$|pretty$)[\w/[\]#.%-]+|italic)$/.test(t));
    return { style: style ? src(style) : null, cls: colours };
  };

  const descend = (el) => {
    guard(el);
    const parts = [];
    for (const child of el.children) {
      if (isElement(child)) parts.push(child);
      else if (child.type === 'JSXExpressionContainer') {
        const e = child.expression;
        if (e.type === 'LogicalExpression' || e.type === 'ConditionalExpression') {
          // `{item.bio && <p>{item.bio}</p>}`: the element inside is the content; empty fields are skipped by the new card too.
          const found = [];
          walk(e, (n) => { if (isElement(n)) { found.push(n); return false; } });
          if (found.length) { parts.push(...found); continue; }
        }
        if (e.type !== 'JSXEmptyExpression') state.extras.push({ raw: src(child) });
      } else if (child.type === 'JSXText' && child.value.trim()) {
        state.extras.push({ raw: jsxText(squash(child.value)), text: squash(child.value) });
      }
    }
    for (const child of parts) visit(child);
  };

  const visit = (el) => {
    const tag = tagOf(el);
    guard(el);
    if (isImg(el)) { if (!state.image) state.image = imageOf(el); else state.extras.push({ raw: src(el) }); return; }
    if (ANCHOR.test(tag)) {
      const link = linkOf(el);
      const wraps = hasImage(el) || el.children.some((c) => isElement(c) && !INLINE.has(tagOf(c)));
      if (link && !wraps && textual(el) && inlineOnly(el)) {
        if (!state.link) state.link = { ...link, inner: innerOf(el), children: el.children };
        else if (!state.link.inner) { state.link.inner = innerOf(el); state.link.children = el.children; }
        else state.leaves.push({ tag: 'p', inner: innerOf(el), children: el.children, plain: textOfChildren(el.children, {}), ...carried(el) });
        return;
      }
      if (link && !state.link) state.link = link;
      descend(el);
      return;
    }
    if (isComponent(el) && !el.children.length) {
      // A component the card uses (an icon, a badge): kept exactly as written.
      state.extras.push({ raw: src(el) }); return;
    }
    if (/^(?:svg|video|audio|iframe|canvas|picture|hr)$/.test(tag)) { state.extras.push({ raw: src(el) }); return; }
    if (textual(el) && inlineOnly(el)) {
      const dataField = attrString(attr(el, 'data-field'));
      state.leaves.push({ tag, inner: innerOf(el), children: el.children, plain: textOfChildren(el.children, {}), role: dataField || null, ...carried(el) });
      return;
    }
    if (HEADING.test(tag) && el.children.some((c) => isElement(c) && ANCHOR.test(tagOf(c))) && inlineOnly(el) === false && el.children.filter(isElement).length === 1) {
      // <h3><a href>Name</a></h3>: the heading is the name and the link stays inside it.
      state.leaves.push({ tag, inner: innerOf(el), children: el.children, plain: textOfChildren(el.children, {}), ...carried(el) });
      return;
    }
    if (hasImage(el) || containsText(el)) { descend(el); return; }
    state.extras.push({ raw: src(el) });
  };
  const containsText = (el) => { let has = false; walk(el, (n) => { if (n.type === 'JSXText' && n.value.trim()) has = true; if (n.type === 'JSXExpressionContainer' && n.expression.type !== 'JSXEmptyExpression' && !JSX_IN(n.expression)) has = true; return !has; }); return has; };

  // A card that is one component with its content in props: <FeatureCard title={m.name} image={m.image} {...m} />.
  if (isComponent(card) && !card.children.some((c) => isElement(c) || (c.type === 'JSXText' && c.value.trim())) && !ANCHOR.test(tagOf(card))) {
    guard(card);
    const named = [];
    state.fromProps = true;
    for (const a of attrsOf(card)) {
      if (a.type === 'JSXSpreadAttribute') { state.spread = a.argument; continue; }
      const key = a.name.name;
      if (key === 'key' || /^on[A-Z]/.test(key)) continue;
      named.push({ key, attr: a });
    }
    const { roles } = assignKeys(named.map((n) => n.key));
    const byKey = new Map(named.map((n) => [n.key, n.attr]));
    const valueOf = (a) => (a.value?.type === 'StringLiteral' ? { literal: a.value.value, inner: jsxText(a.value.value), children: [{ type: 'JSXText', value: a.value.value }] }
      : a.value?.type === 'JSXExpressionContainer' ? { inner: src(a.value), children: [a.value], expr: a.value.expression } : null);
    for (const role of ['name', 'role', 'price', 'text']) {
      const a = roles[role] && byKey.get(roles[role]);
      const v = a && valueOf(a);
      if (v) state.leaves.push({ tag: 'p', role: role === 'text' ? null : role, inner: v.inner, children: v.children, plain: v.literal ?? '', propLiteral: v.literal ?? null, strongText: role === 'text' });
    }
    const imageAttr = roles.image && byKey.get(roles.image);
    if (imageAttr?.value) {
      const altAttr = roles.alt && byKey.get(roles.alt);
      state.image = { src: `src=${src(imageAttr.value)}`, alt: altAttr?.value ? `alt=${src(altAttr.value)}` : null, style: null, cls: [], srcNode: imageAttr, altNode: altAttr || null, fromProp: true };
    }
    const linkAttr = roles.link && byKey.get(roles.link);
    if (linkAttr?.value) {
      const labelAttr = roles.linkLabel && byKey.get(roles.linkLabel);
      const lv = labelAttr && valueOf(labelAttr);
      state.link = { tag: 'a', attr: `href=${src(linkAttr.value)}`, name: 'href', node: linkAttr, inner: lv ? lv.inner : null, children: lv ? lv.children : null };
    }
    return state;
  }

  guard(card);
  if (ANCHOR.test(tagOf(card))) state.link = linkOf(card);
  if (isImg(card)) state.image = imageOf(card);
  else descend(card);
  if (state.eventful) unsupported('has buttons, forms or click behaviour of its own');
  return state;
}

// ---- deciding the roles of a card's texts ------------------------------------------------------------------------------------------
function detectFamily(hints, cards) {
  const text = hints.toLowerCase();
  const any = (fn) => cards.some(fn);
  const prices = any((c) => c.leaves.some((l) => l.role === 'price' || PRICE.test(l.plain || '')));
  if (prices || /\b(?:products?|shop|store|catalog|catalogue|merch|pricing|buy)\b/.test(text)) return 'products';
  if (/\b(?:testimonials?|reviews?|feedback|what (?:our|people|students|parents|clients)|quotes?|alumni voices|success stories)\b/.test(text) || any((c) => c.blockquote)) return 'testimonials';
  if (/\b(?:team|leaders?|leadership|heads?|faculty|staff|people|management|board|chancellors?|directors?|principals?|members?|trustees?|advisors?|advisers?|founders?|speakers?|doctors?|professors?|officers?|dean|administration|governance)\b/.test(text)) return 'team';
  if (/\b(?:portfolio|projects?|works?|case stud(?:y|ies)|showcase|clients?|recent|campaigns?|research)\b/.test(text)) return 'portfolio';
  if (/\b(?:gallery|galleries|photos?|images?|pictures?|campus|moments?|glimpses?|album|memories|life)\b/.test(text)) return 'images';
  const named = cards.filter((c) => c.leaves.length).length / Math.max(1, cards.length);
  if (!any((c) => c.leaves.length)) return 'images';
  const withImage = cards.every((c) => c.image);
  const longest = Math.max(...cards.map((c) => Math.max(0, ...c.leaves.map((l) => (l.plain || '').length))));
  if (named > 0.5 && longest >= 110 && cards.some((c) => c.leaves.length <= 3)) return withImage ? 'portfolio' : 'testimonials';
  if (cards.every((c) => c.leaves.length >= 2) && withImage) return 'team';
  return withImage ? 'portfolio' : 'images';
}

const ALTERNATIVES = { team: ['portfolio', 'images'], portfolio: ['team', 'products', 'images'], products: ['portfolio', 'images'], testimonials: ['team'], images: ['portfolio', 'team'] };

/** Gives each text of a card its role (name, designation, price, text), unless the card already named it (component props, or our own markup). */
function assignRoles(card, family) {
  const leaves = card.leaves.map((l) => ({ ...l }));
  const fields = { name: null, role: null, price: null, texts: [] };
  const free = [];
  for (const l of leaves) {
    if (l.role && ['name', 'role', 'price'].includes(l.role) && !fields[l.role]) fields[l.role] = l;
    else if (l.strongText && (l.plain || '').length > 60) fields.texts.push(l);
    else if (l.role === 'text') fields.texts.push(l);
    else free.push(l);
  }
  const quote = family === 'testimonials';
  if (quote && !fields.texts.length) {
    const q = free.find((l) => l.tag === 'blockquote') || [...free].sort((a, b) => (b.plain || '').length - (a.plain || '').length)[0];
    if (q && (q.tag === 'blockquote' || (q.plain || '').length >= 30 || free.length === 1)) { fields.texts.push(q); free.splice(free.indexOf(q), 1); }
  }
  if (!fields.price) { const p = free.find((l) => PRICE.test(l.plain || '') && (l.plain || '').length < 40); if (p) { fields.price = p; free.splice(free.indexOf(p), 1); } }
  if (!fields.name) { const h = free.find((l) => HEADING.test(l.tag) || l.tag === 'cite' || l.tag === 'strong') || free[0]; if (h) { fields.name = h; free.splice(free.indexOf(h), 1); } }
  if (!fields.role && free.length) {
    const firstLong = free.findIndex((l) => (l.plain || '').length > 90);
    const limit = firstLong < 0 ? free.length : firstLong;
    const at = free.slice(0, limit).findIndex((l) => (l.plain || '').length <= 90);
    if (at >= 0 && (quote || free.length > 1 || (free[at].plain || '').length <= 60)) { fields.role = free[at]; free.splice(at, 1); }
  }
  fields.texts.push(...free);
  return fields;
}

// ---- writing a card ---------------------------------------------------------------------------------------------------------------
const merge = (base, extra) => {
  const group = (t) => { const u = t.replace(/^(?:[a-z0-9-]+:)*/, ''); const v = t.slice(0, t.length - u.length); return /^object-(?:cover|contain|fill|none|scale-down)$/.test(u) ? `${v}fit` : /^object-/.test(u) ? `${v}pos` : /^rounded/.test(u) ? `${v}rounded` : /^opacity-/.test(u) ? `${v}opacity` : null; };
  const taken = new Set(extra.map(group).filter(Boolean));
  return [...String(base).split(/\s+/).filter((t) => t && !taken.has(group(t))), ...extra].join(' ');
};

/** The code of the one `{expression}` a text consists of (null when it has fixed words or several parts). Synthetic nodes carry their own code. */
function singleExpression(field, source) {
  const kids = (field.children || []).filter((c) => !blank(c));
  if (kids.length !== 1 || kids[0].type !== 'JSXExpressionContainer' || kids[0].expression.type === 'JSXEmptyExpression') return null;
  return kids[0].code ?? source.slice(kids[0].expression.start, kids[0].expression.end);
}

function renderCard(tpl, card, roles, ctx, { key = '' } = {}) {
  const p = tpl.parts;
  const quote = layouts.FAMILIES[tpl.family].structure === 'quote';
  const keyAttr = key ? ` ${key}` : '';
  const text = (tag, cls, leaf, role, extraCls = '') => {
    const classes = [cls, extraCls, ...(leaf.cls || [])].filter(Boolean).join(' ');
    const style = leaf.style ? ` ${leaf.style}` : '';
    const open = `<${tag} data-field="${role}" className="${classes}"${style}>`;
    const e = singleExpression(leaf, ctx.source);
    if (e) return `{${e} ? ${open}{${e}}</${tag}> : null}`;
    return `${open}${leaf.inner}</${tag}>`;
  };
  const link = card.link;
  const wrapName = link && !link.inner;
  const named = (leaf, tag, cls, role) => {
    if (!leaf) return null;
    if (!wrapName) return text(tag, cls, leaf, role);
    const wrapped = { ...leaf, inner: `<${link.tag} ${link.attr}>${leaf.inner}</${link.tag}>`, children: null };
    return text(tag, cls, wrapped, role);
  };
  const imgCls = merge(p.img, card.image?.cls || []);
  const nameExpr = roles.name ? singleExpression(roles.name, ctx.source) : null;
  const alt = card.image && (card.image.alt || (nameExpr ? `alt={${nameExpr}}` : `alt="${escAttr(roles.name?.plain || '')}"`));
  const img = (cls) => (card.image ? `<img data-field="image" ${card.image.src} ${alt} loading="lazy" className="${cls}"${card.image.style ? ` ${card.image.style}` : ''} />` : null);
  const imgWrapped = (html) => (link && wrapName && !roles.name && html ? `<${link.tag} ${link.attr} className="block h-full w-full">${html}</${link.tag}>` : html);
  const linkEl = link && link.inner ? `<${link.tag} data-field="link" ${link.attr} className="${p.link}">${link.inner}</${link.tag}>` : null;
  const extras = card.extras.map((e) => (e.text ? `<p className="${p.extra}">${e.raw}</p>` : `<div className="${p.extra}">${e.raw}</div>`));

  if (quote) {
    const lines = [];
    const [first, ...rest] = roles.texts;
    const who = [named(roles.name, 'p', p.title, 'name'), roles.role ? text('p', p.sub, roles.role, 'role') : null, roles.price ? text('p', p.price, roles.price, 'price') : null].filter(Boolean);
    const avatar = img(p.img);
    const quoteEl = first ? text('blockquote', p.text, first, 'text') : null;
    const more = rest.map((leaf) => text('p', `mt-3 ${p.sub}`, leaf, 'text'));
    if (tpl.side) {
      lines.push(`<figure data-card${keyAttr} className="${p.card}">`);
      if (avatar) lines.push(`  ${imgWrapped(avatar)}`);
      lines.push('  <div>');
      if (quoteEl) lines.push(`    ${quoteEl}`);
      more.forEach((l) => lines.push(`    ${l}`));
      if (who.length) { lines.push(`    <figcaption className="${p.byline}"><div>`); who.forEach((l) => lines.push(`      ${l}`)); lines.push('    </div></figcaption>'); }
      if (linkEl) lines.push(`    ${linkEl}`);
      extras.forEach((l) => lines.push(`    ${l}`));
      lines.push('  </div>', '</figure>');
    } else {
      lines.push(`<figure data-card${keyAttr} className="${p.card}">`);
      lines.push('  <div>');
      if (quoteEl) lines.push(`    ${quoteEl}`);
      more.forEach((l) => lines.push(`    ${l}`));
      if (linkEl) lines.push(`    ${linkEl}`);
      extras.forEach((l) => lines.push(`    ${l}`));
      lines.push('  </div>');
      if (avatar || who.length) {
        lines.push(`  <figcaption className="${p.byline}">`);
        if (avatar) lines.push(`    ${imgWrapped(avatar)}`);
        if (who.length) { lines.push('    <div>'); who.forEach((l) => lines.push(`      ${l}`)); lines.push('    </div>'); }
        lines.push('  </figcaption>');
      }
      lines.push('</figure>');
    }
    return lines.join('\n');
  }

  const body = [
    named(roles.name, 'h3', p.title, 'name'),
    roles.role ? text('p', p.sub, roles.role, 'role') : null,
    roles.price ? text('p', p.price, roles.price, 'price') : null,
    ...roles.texts.map((leaf) => text('p', p.text, leaf, 'text')),
    linkEl, ...extras
  ].filter(Boolean);
  const lines = [`<article data-card${keyAttr} className="${p.card}">`];
  const picture = img(imgCls);
  if (picture) lines.push(`  <figure className="${p.media}">${imgWrapped(picture)}</figure>`);
  if (body.length) { lines.push(`  <div className="${p.body}">`); body.forEach((l) => lines.push(`    ${l}`)); lines.push('  </div>'); }
  lines.push('</article>');
  return lines.join('\n');
}

const indent = (block, pad) => String(block).split('\n').map((line, i) => (i === 0 || !line ? line : pad + line)).join('\n');
const SCROLL = (dir) => `onClick={(event) => event.currentTarget.parentElement.querySelector('[data-track]').scrollBy({ left: ${dir * 360}, behavior: 'smooth' })}`;

function renderContainer(tpl, inner, { margin = '', extraAttrs = '' } = {}) {
  const p = tpl.parts;
  const attrs = `data-section-layout="${tpl.id}"${tpl.carousel ? ' data-carousel' : ''}${extraAttrs}`;
  if (!tpl.carousel) return `<div ${attrs} className="${[margin, p.list].filter(Boolean).join(' ')}">\n${indent(inner, '  ').replace(/^/, '  ')}\n</div>`;
  return [`<div ${attrs} className="${['relative', margin, p.list].filter(Boolean).join(' ')}">`,
    `  <div data-track className="${p.track}">`, `${indent(inner, '    ').replace(/^/, '    ')}`, '  </div>',
    `  <button type="button" aria-label="Previous" ${SCROLL(-1)} className="${p.button} -left-3 lg:-left-5">‹</button>`,
    `  <button type="button" aria-label="Next" ${SCROLL(1)} className="${p.button} -right-3 lg:-right-5">›</button>`, '</div>'].join('\n');
}

// ---- analysing a section --------------------------------------------------------------------------------------------------------------
const MARGIN = /^(?:[a-z0-9-]+:)*-?m[trblxy]?-(?:\d+|px|auto|\[[^\]]+\])$/;
const classesOf = (el) => (el ? classTokens(el) : []);

/**
 * Reads the section: which cards it has and how they would be rewritten. Nothing is changed.
 * @returns {{ ok, reason?, family, families, count, mode, current, cards, records, ... }}
 */
function analyse(files, page, item, { family: forced = null } = {}) {
  let found;
  try { found = locate(files, page, item); } catch (error) { if (error instanceof Unsupported) return { ok: false, reason: error.message }; throw error; }
  const { file, source, ast, node: section } = found;
  if (ast.errors.length) return { ok: false, reason: 'This page has code errors, so its sections cannot be rearranged until they are fixed.' };
  const ctx = { files, file, source, ast };
  const marker = (() => { let value = null; walk(section, (n) => { if (!value && n.type === 'JSXAttribute' && n.name.name === 'data-section-layout') value = attrString(n); }); return value; })();
  const hints = [item.name, item.domId, source.slice(section.start, Math.min(section.end, section.start + 400)).match(/aria-label="([^"]*)"/)?.[1]].filter(Boolean).join(' ');

  try {
    const all = mapCandidates(section, ctx);
    const maps = all.filter((m) => !all.some((o) => o !== m && m.call.start >= o.cb.start && m.call.end <= o.cb.end)).filter((m) => hasImage(m.card) || hasQuote(m.card) || containsAnyText(m.card) || (isComponent(m.card) && attrsOf(m.card).some((a) => a.type === 'JSXSpreadAttribute')));
    const ranked = maps.map((m) => ({ m, n: m.array ? m.array.elements.filter(Boolean).length : 0, image: hasImage(m.card) })).filter((r) => r.n >= 2 || !r.m.array).sort((a, b) => (Number(b.image) - Number(a.image)) || (b.n - a.n));
    let plan;
    if (ranked.length && (ranked[0].image || ranked[0].n >= 2)) {
      const m = ranked[0].m;
      if (!m.array) no('The cards of this section come from data that is not written in the site files (it is built or fetched while the page runs), so their layout cannot be rearranged here.');
      const card = readCard(m.card, ctx);
      const cb = m.cb;
      const records = m.array.elements.filter(Boolean).map((el) => literal(el));
      const params = cb.params.map((param) => source.slice(param.start, param.end));
      const vars = (record, index) => {
        const vv = {};
        const p0 = cb.params[0]; const p1 = cb.params[1];
        if (p0?.type === 'Identifier') vv[p0.name] = record;
        else if (p0?.type === 'ObjectPattern') for (const prop of p0.properties) if (prop.type === 'ObjectProperty' && prop.value.type === 'Identifier' && keyName(prop)) vv[prop.value.name] = record && typeof record === 'object' ? record[keyName(prop)] : undefined;
        if (p1?.type === 'Identifier') vv[p1.name] = index;
        return vv;
      };
      if (card.spread && cb.params[0]?.type === 'Identifier' && card.spread.type === 'Identifier' && card.spread.name === cb.params[0].name) {
        // <Card {...member} />: the component takes every field of the record; name them by what each field is.
        const keys = [...new Set(records.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : [])))];
        const { roles } = assignKeys(keys);
        const param = cb.params[0].name;
        const access = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `${param}.${k}` : `${param}[${JSON.stringify(k)}]`);
        const add = (role, key) => { const e = access(key); card.leaves.push({ tag: 'p', role, inner: `{${e}}`, children: [{ type: 'JSXExpressionContainer', expression: parseExpr(e), code: e }], plain: '' }); };
        if (roles.image && !card.image) { const e = access(roles.image); card.image = { src: `src={${e}}`, alt: roles.alt ? `alt={${access(roles.alt)}}` : null, style: null, cls: [] }; }
        for (const role of ['name', 'role', 'price', 'text']) if (roles[role] && !card.leaves.some((l) => l.role === role)) add(role, roles[role]);
        if (roles.link && !card.link) card.link = { tag: 'a', attr: `href={${access(roles.link)}}`, inner: roles.linkLabel ? `{${access(roles.linkLabel)}}` : null, children: roles.linkLabel ? [{ type: 'JSXExpressionContainer', expression: parseExpr(access(roles.linkLabel)), code: access(roles.linkLabel) }] : null };
      } else if (card.spread) no('A card of this section receives its content in a way that cannot be rearranged here.');
      if (!card.image && !card.leaves.length) no('The cards of this section show no picture or text that can be rearranged.');
      card.blockquote = hasQuote(m.card);
      // The words each field really holds (from the first records), so a text can be told apart as a name, a designation or a quotation.
      for (const leaf of card.leaves) if (leaf.children && leaf.propLiteral == null) leaf.plain = records.slice(0, 4).map((r, i) => textOfChildren(leaf.children, vars(r, i))).sort((a, b) => b.length - a.length)[0] || leaf.plain;
      const family = forced || detectFamily(hints, [card]);
      plan = { mode: 'data', cards: [card], cardNodes: [m.card], ref: m, params, vars, records, family };
    } else {
      const group = staticGroups(section);
      if (group.cards.length < 2) no('This section does not have a list of pictures or cards (at least two) that can be rearranged. Choose a section that shows several images, people, quotations, projects or products.');
      let cardNodes = group.cards;
      let extraRow = null;
      // A section made from the old image library keeps the pictures its layout had no place for in a second row: they are cards too.
      walk(section, (n) => { if (!extraRow && isElement(n) && attr(n, 'data-image-extra')) extraRow = n; });
      if (extraRow && !cardNodes.includes(extraRow) && cardNodes[0].start < extraRow.start) cardNodes = [...cardNodes, ...extraRow.children.filter(isElement).filter((c) => hasImage(c))];
      else extraRow = null;
      const cards = cardNodes.map((c) => readCard(c, ctx));
      cards.forEach((c, i) => { c.blockquote = hasQuote(cardNodes[i]); });
      const family = forced || detectFamily(hints, cards);
      plan = { mode: 'static', cards, cardNodes, container: group.container, extraRow, family };
    }
    plan.rolesOf = plan.cards.map((c) => assignRoles(c, plan.family));
    return { ok: true, ...plan, marker, file, source, ast, ctx, section, shared: found.shared, hints };
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, reason: error.message };
    throw error;
  }
}

function containsAnyText(el) { let has = false; walk(el, (n) => { if (n.type === 'JSXText' && n.value.trim()) has = true; if (n.type === 'JSXExpressionContainer' && n.expression.type !== 'JSXEmptyExpression') has = true; return !has; }); return has; }
function parseExpr(code) { return parse(`(${code})`, { sourceType: 'module', plugins: ['jsx'] }).program.body[0].expression; }

/** What the studio shows in the picker: one preview record per card (all of the data's records for a mapped list). */
function previewRecords(analysis) {
  const out = [];
  const one = (card, roles, vars) => {
    const textOf = (leaf) => (leaf ? (leaf.propLiteral ?? textOfChildren(leaf.children, vars)) : '');
    const srcOf = (image) => {
      if (!image) return '';
      const a = image.srcNode?.value ? image.srcNode : null;
      const v = a ? (a.value.type === 'StringLiteral' ? a.value.value : evaluate(a.value.expression, vars)) : (image.src ? evaluate(parseExpr(image.src.replace(/^src=\{?/, '').replace(/\}?$/, '')), vars) : '');
      return typeof v === 'string' ? v : '';
    };
    const altOf = (image) => {
      if (!image?.altNode?.value) return '';
      const a = image.altNode;
      const v = a.value.type === 'StringLiteral' ? a.value.value : evaluate(a.value.expression, vars);
      return typeof v === 'string' ? v : '';
    };
    const linkValue = () => {
      const a = card.link?.node?.value;
      if (!a) return '';
      const v = a.type === 'StringLiteral' ? a.value : evaluate(a.expression, vars);
      return typeof v === 'string' ? v : '';
    };
    return { image: srcOf(card.image), alt: altOf(card.image), name: textOf(roles.name), role: textOf(roles.role), price: textOf(roles.price), texts: roles.texts.map(textOf).filter(Boolean), link: linkValue(), linkLabel: card.link?.children ? textOfChildren(card.link.children, vars) : '', extras: card.extras.length };
  };
  if (analysis.mode === 'static') analysis.cards.forEach((card, i) => out.push(one(card, analysis.rolesOf[i], {})));
  else analysis.records.forEach((record, i) => out.push(one(analysis.cards[0], analysis.rolesOf[0], analysis.vars(record, i))));
  return out;
}

// ---- applying a template -----------------------------------------------------------------------------------------------------------
const OUR_ATTR = /^(?:id|aria-[\w-]+|role)$/;
function wrapperExtras(el, source) {
  if (!el) return { margin: '', extraAttrs: '' };
  const margin = classTokens(el).filter((t) => MARGIN.test(t)).join(' ');
  const extra = attrsOf(el).filter((a) => a.type === 'JSXAttribute' && OUR_ATTR.test(a.name.name) && a.value).map((a) => ` ${source.slice(a.start, a.end)}`);
  return { margin, extraAttrs: extra.join('') };
}

function textsIn(node) {
  const texts = []; const addresses = [];
  walk(node, (n) => {
    if (n.type === 'JSXText' && squash(n.value).length >= 2) texts.push(squash(n.value));
    if (n.type === 'JSXAttribute' && /^(?:src|href|to)$/.test(n.name.name)) { const v = attrString(n); if (v) addresses.push(v); }
  });
  return { texts, addresses };
}

/**
 * The new source of the file with the section moved to `templateId`. Throws when the section cannot be moved without losing content.
 * @returns {{ content, kept, hidden }}
 */
function transform(analysis, templateId) {
  const tpl = layouts.getTemplate(templateId);
  if (!tpl || tpl.engine === 'classic') no('Choose one of the layouts offered for this section.');
  const { source, section, ctx } = analysis;
  const pad = (at) => (/(^|\n)([ \t]*)[^\n]*$/.exec(source.slice(0, at)) || [])[2] || '';
  let start; let end; let wrapperNode = null; let oldNodes; let cardsCode;
  const edits = [];

  if (analysis.mode === 'data') {
    const m = analysis.ref; const cb = m.cb; const card = analysis.cards[0]; const roles = analysis.rolesOf[0];
    const keyNode = attr(m.card, 'key');
    const params = [...analysis.params];
    let key = keyNode ? source.slice(keyNode.start, keyNode.end) : '';
    if (!key) { if (params.length < 2) params.push('index'); key = `key={${cb.params[1]?.type === 'Identifier' ? cb.params[1].name : 'index'}}`; }
    const cardCode = renderCard(tpl, card, roles, ctx, { key });
    const arrow = `(${params.join(', ')}) =>`;
    const list = source.slice(m.call.callee.object.start, m.call.callee.object.end);
    cardsCode = m.prelude
      ? `{${list}.map(${arrow} {\n  ${indent(m.prelude, '  ')}\n  return (\n    ${indent(cardCode, '    ')}\n  );\n})}`
      : `{${list}.map(${arrow} (\n  ${indent(cardCode, '  ')}\n))}`;
    const only = m.wrapper && m.wrapper !== section && m.wrapper.children.filter((c) => !blank(c)).length === 1;
    if (only) { start = m.wrapper.start; end = m.wrapper.end; wrapperNode = m.wrapper; } else { start = m.container.start; end = m.container.end; }
    oldNodes = [m.card];
  } else {
    const cards = analysis.cardNodes;
    const container = analysis.container;
    const first = cards[0]; const last = cards[cards.length - 1];
    const mixed = container.children.some((c) => c.start >= first.start && c.end <= last.end && !blank(c) && !cards.includes(c) && c.type !== 'JSXText');
    if (mixed) no('The cards of this section are mixed with other content, so their layout is left as it is.');
    cardsCode = cards.map((c, i) => renderCard(tpl, analysis.cards[i], analysis.rolesOf[i], ctx)).join('\n');
    const only = container !== section && container.children.every((c) => blank(c) || cards.includes(c));
    if (only) { start = container.start; end = container.end; wrapperNode = container; } else { start = first.start; end = last.end; }
    oldNodes = cards;
  }

  // A section already moved to one of these layouts: the whole container written then is replaced (not a new one put inside it).
  let own = null;
  walk(section, (n) => { if (isElement(n) && n !== section && attr(n, 'data-section-layout') && n.start <= start && n.end >= end && (!own || n.start < own.start)) own = n; });
  if (own) { start = own.start; end = own.end; wrapperNode = own; }

  const { margin, extraAttrs } = wrapperExtras(wrapperNode, source);
  const replaced = indent(renderContainer(tpl, cardsCode, { margin, extraAttrs }), pad(start));
  edits.push({ start, end, text: replaced });

  // The pictures a section made from the old image library kept in a second row are cards too (they were read above); that row goes.
  const extraRow = analysis.extraRow;
  if (extraRow) {
    const lead = /\s*$/.exec(source.slice(0, extraRow.start))[0].length;
    edits.push({ start: extraRow.start - lead, end: extraRow.end, text: '' });
    oldNodes = [...oldNodes];
  }
  // A section made from the old image library carries its own marker; once its pictures are in another layout the marker no longer holds.
  const open = source.slice(section.start, section.openingElement.end);
  if (/\sdata-image-layout="/.test(open)) edits.push({ start: section.start, end: section.openingElement.end, text: open.replace(/\s*data-image-layout="[^"]*"/, '') });

  let content = source;
  for (const edit of [...edits].sort((x, y) => y.start - x.start)) content = `${content.slice(0, edit.start)}${edit.text}${content.slice(edit.end)}`;

  // The audit: nothing the old cards held may be missing, and the file must still be valid code.
  if (!parsesCleanly(content)) no('The new layout could not be written safely for this section, so nothing was changed.');
  const written = squash(replaced.replace(/<[^>]+>/g, ' '));
  const lost = [];
  for (const node of oldNodes) {
    const { texts, addresses } = textsIn(node);
    for (const t of texts) if (!written.includes(t) && !squash(replaced).includes(t)) lost.push(t);
    for (const a of addresses) if (!replaced.includes(a)) lost.push(a);
  }
  if (analysis.mode === 'static' && (replaced.match(/data-card\b/g) || []).length !== analysis.cards.length) no('The new layout could not keep every card of this section, so nothing was changed.');
  if (lost.length) no(`Some content of this section (“${String(lost[0]).slice(0, 60)}”) could not be placed in the new layout, so nothing was changed.`);
  return { content, kept: analysis.mode === 'static' ? analysis.cards.length : analysis.records.length };
}

module.exports = { analyse, transform, previewRecords, detectFamily, ALTERNATIVES, Unsupported, parsesCleanly, locate };
