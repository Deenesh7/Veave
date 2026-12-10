/**
 * The dependency graph of a template website: which page uses which component, which component uses which data, style and picture,
 * where each event handler and navigation link is, and (the reverse) which pages a change to one file reaches.
 *
 * It is built from the files of ONE revision and reuses the existing import and route readers (pageDistinctness), so a file is
 * resolved the same way here as everywhere else. Source is read with the same Babel parser as the data contract; a file that does not
 * parse is still placed in the graph by its imports (a regular expression read), never skipped.
 */
const { parse } = require('@babel/parser');
const pageDistinctness = require('../ai/pageDistinctness');

const SOURCE = /\.(?:jsx?|tsx?)$/i;
const STYLE = /\.(?:css|scss|sass|less)$/i;
const ASSET = /\.(?:png|jpe?g|webp|avif|gif|svg|ico|mp4|webm|woff2?|ttf|otf)$/i;
const CORE = /^(?:src\/(?:App|main)\.(?:jsx?|tsx?)|src\/index\.css|index\.html|package(?:-lock)?\.json|vite\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s|postcss\.config\.[cm]?[jt]s|tsconfig[^/]*\.json)$/;
const FRAME_NAME = /nav|header|menu|footer|topbar|sidebar|brand|layout/i;
const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');
const baseName = (path) => String(path).split('/').pop().replace(/\.[^.]+$/, '');

function parseSource(source) {
  try {
    return parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'], errorRecovery: true, allowReturnOutsideFunction: true });
  } catch {
    return null;
  }
}

/** Calls `visit(node, parents)` for every node of an AST (no traversal dependency needed). */
function walk(node, visit, parents = []) {
  if (!node || typeof node.type !== 'string') return;
  if (visit(node, parents) === false) return;
  const next = parents.concat(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (Array.isArray(value)) for (const item of value) walk(item, visit, next);
    else if (value && typeof value.type === 'string') walk(value, visit, next);
  }
}

const jsxName = (name) => {
  if (!name) return '';
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') return `${jsxName(name.object)}.${name.property.name}`;
  return '';
};

const stringOf = (node) => {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'JSXExpressionContainer') return stringOf(node.expression);
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis.map((q) => q.value.cooked).join('');
  return null;
};

/** What one source file declares: exports, event handlers, navigation links and calls, styles and pictures it names. */
function describeSource(file) {
  const source = textOf(file);
  const out = { exports: [], handlers: [], navTargets: [], styles: [], assets: [], parsed: false };
  const ast = SOURCE.test(file.path) ? parseSource(source) : null;
  if (ast) {
    out.parsed = true;
    walk(ast.program, (node, parents) => {
      if (node.type === 'ExportDefaultDeclaration') out.exports.push('default');
      if (node.type === 'ExportNamedDeclaration') {
        if (node.declaration?.id?.name) out.exports.push(node.declaration.id.name);
        for (const declaration of node.declaration?.declarations || []) if (declaration.id?.name) out.exports.push(declaration.id.name);
        for (const specifier of node.specifiers || []) if (specifier.exported?.name) out.exports.push(specifier.exported.name);
      }
      if (node.type === 'JSXAttribute' && node.name?.name) {
        const attr = node.name.name;
        const element = parents[parents.length - 1];
        const tag = element?.type === 'JSXOpeningElement' ? jsxName(element.name) : '';
        const line = node.loc?.start.line || 0;
        if (/^on[A-Z]/.test(attr)) {
          const value = node.value?.expression;
          const handler = value?.type === 'Identifier' ? value.name : value?.type === 'MemberExpression' ? source.slice(value.start, value.end) : value ? 'inline' : '';
          out.handlers.push({ event: attr, handler, tag, line });
        }
        if ((attr === 'to' || attr === 'href') && ['Link', 'NavLink', 'a'].includes(tag)) {
          const target = stringOf(node.value);
          if (target) out.navTargets.push({ to: target, tag, line, via: 'link' });
          else out.navTargets.push({ to: null, tag, line, via: 'dynamic' });
        }
      }
      if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'navigate') {
        const target = stringOf(node.arguments[0]);
        out.navTargets.push({ to: target, tag: 'navigate', line: node.loc?.start.line || 0, via: target ? 'navigate' : 'dynamic' });
      }
      if (node.type === 'ObjectProperty' && ['to', 'path', 'href', 'link', 'route'].includes(node.key?.name || node.key?.value)) {
        const target = stringOf(node.value);
        if (target && target.startsWith('/')) out.navTargets.push({ to: target, tag: 'data', line: node.loc?.start.line || 0, via: 'data' });
      }
      if (node.type === 'StringLiteral' && ASSET.test(node.value) && !/^https?:/.test(node.value)) out.assets.push(node.value);
      return true;
    });
  } else {
    for (const match of source.matchAll(/export\s+default\b/g)) { out.exports.push('default'); break; }
    for (const match of source.matchAll(/\bon[A-Z]\w+\s*=\s*\{\s*([A-Za-z_$][\w$.]*)/g)) out.handlers.push({ event: 'on', handler: match[1], tag: '', line: 0 });
    for (const match of source.matchAll(/<(?:Link|NavLink|a)\b[^>]*?\b(?:to|href)\s*=\s*["'`]([^"'`]+)["'`]/g)) out.navTargets.push({ to: match[1], tag: 'Link', line: 0, via: 'link' });
  }
  for (const match of source.matchAll(/import\s+(?:[^'"]*\sfrom\s+)?['"]([^'"]+\.(?:css|scss|sass|less))['"]/g)) out.styles.push(match[1]);
  out.exports = [...new Set(out.exports)];
  out.assets = [...new Set(out.assets)];
  return out;
}

const cleanRoute = (value) => {
  const route = String(value || '').split(/[?#]/)[0];
  return route.length > 1 ? route.replace(/\/+$/, '') : route || '/';
};

/**
 * @param files  [{ path, content }] of one revision
 * @param pages  [{ _id, name, route, componentPath }] the site's pages
 */
function buildGraph(files = [], pages = []) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const nodes = new Map();
  const nodeOf = (path) => {
    if (!nodes.has(path)) nodes.set(path, { path, kind: 'other', imports: new Set(), importedBy: new Set(), exports: [], handlers: [], navTargets: [], styles: [], assets: [], parsed: false });
    return nodes.get(path);
  };
  const pagePaths = new Set(pages.map((page) => page.componentPath));
  for (const file of files) {
    const node = nodeOf(file.path);
    if (SOURCE.test(file.path)) {
      const described = describeSource(file);
      Object.assign(node, { exports: described.exports, handlers: described.handlers, navTargets: described.navTargets, assets: described.assets, parsed: described.parsed });
      const imported = new Set(pageDistinctness.importMap(file, byPath).values());
      const source = textOf(file);
      // side-effect and namespace imports ("import './x.css'", "import * as data from") are not in importMap
      for (const match of source.matchAll(/import\s+(?:[^'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/g)) {
        const target = pageDistinctness.resolveImport(file.path, match[1], byPath);
        if (target) imported.add(target);
      }
      for (const match of source.matchAll(/import\s+(?:[^'"]*?\sfrom\s+)?['"](\.[^'"]+\.(?:css|scss|sass|less))['"]/g)) {
        const parts = file.path.split('/').slice(0, -1);
        for (const part of match[1].split('/')) { if (part === '.' || !part) continue; if (part === '..') parts.pop(); else parts.push(part); }
        const target = parts.join('/');
        if (byPath.has(target)) { imported.add(target); node.styles.push(target); }
      }
      for (const target of imported) { if (target === file.path) continue; node.imports.add(target); nodeOf(target).importedBy.add(file.path); }
    }
  }
  const routes = pageDistinctness.extractRoutes(files);
  const routeOfPath = new Map(routes.filter((route) => route.target).map((route) => [route.target, route.path]));
  for (const node of nodes.values()) {
    if (CORE.test(node.path)) node.kind = 'core';
    else if (pagePaths.has(node.path) || routeOfPath.has(node.path)) node.kind = 'page';
    else if (STYLE.test(node.path)) node.kind = 'style';
    else if (ASSET.test(node.path)) node.kind = 'asset';
    else if (/^src\/(?:data|content)\//.test(node.path) || /\.json$/.test(node.path)) node.kind = 'data';
    else if (/^src\/components\//.test(node.path)) node.kind = 'component';
    else if (SOURCE.test(node.path)) node.kind = 'module';
  }

  const reach = new Map();
  const reachOf = (from, depth = 6) => {
    const key = `${from}:${depth}`;
    if (!reach.has(key)) reach.set(key, new Set(pageDistinctness.reachableFiles(from, byPath, depth)));
    return reach.get(key);
  };
  const shellFiles = files.filter((file) => /^src\/(?:App|components\/[A-Za-z]*Layout[A-Za-z]*)\.jsx?$/.test(file.path));
  const frame = new Set();
  for (const shell of shellFiles) {
    for (const target of nodeOf(shell.path).imports) {
      const node = nodes.get(target);
      if (node && node.kind === 'component' && !pagePaths.has(target)) frame.add(target);
    }
  }

  const graph = {
    nodes,
    routes,
    pages,
    frame,
    kindOf: (path) => nodes.get(path)?.kind || 'unknown',
    isCore: (path) => CORE.test(path),
    has: (path) => nodes.has(path),
    importsOf: (path) => [...(nodes.get(path)?.imports || [])],
    importersOf: (path) => [...(nodes.get(path)?.importedBy || [])],
    /** Every file that depends on `path`, directly or through other files. */
    dependentsOf(path) {
      const seen = new Set();
      const queue = [path];
      while (queue.length) {
        for (const parent of nodes.get(queue.pop())?.importedBy || []) if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
      }
      return [...seen];
    },
    /** The pages (of `pages`) whose component reaches `path`. A frame component is shown by every page. */
    pagesUsing(path) {
      if (frame.has(path) || (nodes.get(path)?.kind === 'component' && graph.dependentsOf(path).some((parent) => frame.has(parent)))) return pages.slice();
      return pages.filter((page) => reachOf(page.componentPath).has(path));
    },
    isShared: (path) => !pagePaths.has(path) && graph.kindOf(path) === 'component' && (frame.has(path) || graph.pagesUsing(path).length > 1),
    isFrame: (path) => frame.has(path),
    /** Files `path` needs: what it imports, to the given depth. */
    dependenciesOf(path, depth = 1) { return reachOf(path, depth) && [...reachOf(path, depth)].filter((item) => item !== path); },
    /** Files whose name is the component (header = Navbar when asked by role). */
    findComponent(name) {
      const wanted = squash(String(name || '').replace(/\.[jt]sx?$/, '').split('/').pop());
      if (wanted.length < 3) return [];
      return [...nodes.values()].filter((node) => SOURCE.test(node.path) && node.kind !== 'core' && (squash(baseName(node.path)) === wanted || (wanted.length >= 4 && squash(baseName(node.path)).includes(wanted)) || (squash(baseName(node.path)).length >= 4 && wanted.includes(squash(baseName(node.path)))))).map((node) => node.path);
    },
    /** The components that play a role the owner can name ("the header", "the menu", "the footer"), found from the app shell, not from a word list of one site. */
    frameByRole(role) {
      const wanted = squash(role);
      const synonyms = { header: ['header', 'navbar', 'nav', 'topbar', 'masthead'], navigation: ['nav', 'navbar', 'menu', 'navigation'], menu: ['nav', 'navbar', 'menu'], footer: ['footer'], sidebar: ['sidebar', 'aside'] };
      const keys = synonyms[wanted] || [wanted];
      return [...frame].filter((path) => keys.some((key) => squash(baseName(path)).includes(key)));
    },
    /** Where every link of the site leads, with the file it is written in. */
    navDestinations() {
      const out = [];
      for (const node of nodes.values()) for (const target of node.navTargets) if (target.to && target.to.startsWith('/')) out.push({ route: cleanRoute(target.to), file: node.path, line: target.line, via: target.via });
      return out;
    },
    registeredRoutes: () => [...new Set(routes.map((route) => cleanRoute(route.path)).concat(pages.map((page) => cleanRoute(page.route))))],
    /** Everything a change to `paths` reaches: dependent files, the pages that show them and the routes to test. */
    impact(paths = []) {
      const files = new Set(paths);
      const impactedPages = new Map();
      for (const path of paths) {
        for (const parent of graph.dependentsOf(path)) files.add(parent);
        for (const page of graph.pagesUsing(path)) impactedPages.set(String(page._id ?? page.componentPath), page);
        const own = pages.find((page) => page.componentPath === path);
        if (own) impactedPages.set(String(own._id ?? own.componentPath), own);
      }
      const everyPage = [...paths].some((path) => CORE.test(path) && path !== 'package.json');
      const reached = everyPage ? pages.slice() : [...impactedPages.values()];
      return { files: [...files], pages: reached, routes: [...new Set(reached.map((page) => page.route))], everyPage };
    },
    summary(paths = []) {
      return paths.map((path) => ({ path, kind: graph.kindOf(path), shared: graph.isShared(path), frame: graph.isFrame(path), usedBy: graph.pagesUsing(path).map((page) => page.name), imports: graph.importsOf(path).slice(0, 12), handlers: (nodes.get(path)?.handlers || []).length, links: (nodes.get(path)?.navTargets || []).filter((item) => item.to).slice(0, 12).map((item) => item.to) }));
    }
  };
  return graph;
}

module.exports = { buildGraph, describeSource, parseSource, walk, jsxName, stringOf, cleanRoute, squash, SOURCE, CORE, FRAME_NAME };
