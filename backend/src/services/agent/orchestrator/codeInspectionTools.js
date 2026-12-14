/**
 * Read-only tools that answer questions about the website's real source. They work on the project's file list (the same
 * [{ path, content }] every template job already holds), never on the server's disk: the project IS the root, so a path outside it
 * simply does not exist. Paths are validated, binary and oversized files are refused, and every answer is bounded.
 */
const { describeSource } = require('../../templateSites/templateDependencyGraph');

const LIMITS = { maxReadChars: 24000, maxSearchFileChars: 400000, maxSearchResults: 60, maxListed: 200, maxLineChars: 240, maxPatternLength: 160 };
const SOURCE = /\.(?:jsx?|tsx?|mjs|cjs)$/i;
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : null);
const str = { type: 'string' };

/** A path inside the project: relative, no traversal, no absolute or drive paths, no control characters. Returns the clean path or throws. */
function cleanPath(value) {
  const raw = String(value ?? '').trim().replace(/^\.\//, '');
  if (!raw) throw new Error('A path is required.');
  if (/[\0-\x1f]/.test(raw) || raw.includes('\\')) throw new Error('The path contains characters that are not allowed.');
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.startsWith('~')) throw new Error('Only paths inside the project are allowed (relative, such as src/App.jsx).');
  const parts = raw.split('/').filter(Boolean);
  if (parts.some((part) => part === '..' || part === '.')) throw new Error('Paths cannot leave the project folder.');
  return parts.join('/');
}

function createCodeContext({ files = [], pages = [], graph = null, limits = {} } = {}) {
  const lim = { ...LIMITS, ...limits };
  const byPath = new Map(files.map((file) => [file.path, file]));
  const read = new Set();
  let lazyGraph = graph;
  const getGraph = () => { if (!lazyGraph) lazyGraph = require('../../templateSites/templateDependencyGraph').buildGraph(files, pages); return lazyGraph; };
  const find = (path) => { const clean = cleanPath(path); const file = byPath.get(clean); if (!file) throw Object.assign(new Error(`No file "${clean}" in this project.`), { code: 'NOT_FOUND' }); return file; };
  const mark = (path) => read.add(path);
  /** Resolves a path or a component name ("Navbar") to one file. */
  const resolve = (value) => {
    try { return find(value); } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
      const matches = getGraph().findComponent(String(value)).filter((path) => byPath.has(path));
      if (matches.length === 1) return byPath.get(matches[0]);
      if (matches.length > 1) throw Object.assign(new Error(`"${value}" matches several files: ${matches.slice(0, 6).join(', ')}. Use the full path.`), { code: 'AMBIGUOUS' });
      throw error;
    }
  };
  return { files, pages, byPath, read, lim, getGraph, find, resolve, mark };
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const shortLine = (line, max) => (line.length > max ? `${line.slice(0, max)}…` : line);

function registerCodeInspectionTools(registry, code) {
  const { lim } = code;
  const common = { access: 'read', phases: ['INSPECT', 'PLAN', 'REPAIR'] };

  registry.register({
    ...common, name: 'list_files',
    description: 'List the files of the website project (optionally only one folder or one extension), with size and kind. Use it to find where things live.',
    parameters: { type: 'object', properties: { directory: { type: 'string', description: 'a folder such as src/components' }, extension: { type: 'string', description: 'for example .jsx' }, limit: { type: 'integer', minimum: 1, maximum: lim.maxListed } } },
    handler({ directory = '', extension = '', limit = 120 }) {
      const dir = directory ? cleanPath(directory).replace(/\/$/, '') : '';
      const graph = code.getGraph();
      const list = code.files.filter((file) => (!dir || file.path === dir || file.path.startsWith(`${dir}/`)) && (!extension || file.path.toLowerCase().endsWith(String(extension).toLowerCase())));
      return { total: list.length, files: list.slice(0, limit).map((file) => ({ path: file.path, kind: graph.kindOf(file.path), bytes: file.encoding === 'base64' ? undefined : String(file.content || '').length })), truncated: list.length > limit };
    }
  });

  registry.register({
    ...common, name: 'search_code',
    description: 'Search the source for text (or a regular expression). Returns file, line and the matching line. Use it to find a label, class, handler, route or data key before editing.',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: lim.maxPatternLength }, regex: { type: 'boolean' }, case_sensitive: { type: 'boolean' }, directory: str, max_results: { type: 'integer', minimum: 1, maximum: lim.maxSearchResults } }, required: ['query'] },
    handler({ query, regex = false, case_sensitive = false, directory = '', max_results = 25 }) {
      const dir = directory ? cleanPath(directory).replace(/\/$/, '') : '';
      let pattern;
      try { pattern = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), case_sensitive ? 'g' : 'gi'); } catch (error) { return { error: `The pattern is not a valid regular expression: ${error.message}` }; }
      const hits = [];
      let scanned = 0;
      for (const file of code.files) {
        if (dir && !(file.path === dir || file.path.startsWith(`${dir}/`))) continue;
        const text = textOf(file);
        if (text === null || text.length > lim.maxSearchFileChars) continue;
        scanned += 1;
        const lines = text.split('\n');
        for (let index = 0; index < lines.length && hits.length < max_results; index += 1) {
          // Very long lines (minified data) are not scanned with a user pattern: it keeps a bad expression from stalling the server.
          if (lines[index].length > 2000) continue;
          pattern.lastIndex = 0;
          if (pattern.test(lines[index])) hits.push({ path: file.path, line: index + 1, text: shortLine(lines[index].trim(), lim.maxLineChars) });
        }
        if (hits.length >= max_results) break;
      }
      return { query, matches: hits, files_scanned: scanned, truncated: hits.length >= max_results };
    }
  });

  registry.register({
    ...common, name: 'read_file',
    description: 'Read a source file with line numbers. Long files are read in slices with start_line and end_line. Read the file you are going to change before you plan the change.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'a path in the project or a component name' }, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } }, required: ['path'] },
    handler({ path, start_line = 1, end_line }) {
      const file = code.resolve(path);
      const text = textOf(file);
      if (text === null) return { error: `${file.path} is a binary file and cannot be read as text.` };
      const lines = text.split('\n');
      const from = Math.max(1, start_line);
      let to = Math.min(lines.length, end_line || lines.length);
      if (to < from) return { error: 'end_line is before start_line.' };
      let out = '';
      let last = from - 1;
      for (let n = from; n <= to; n += 1) {
        const row = `${n}: ${lines[n - 1]}\n`;
        if (out.length + row.length > lim.maxReadChars) break;
        out += row;
        last = n;
      }
      code.mark(file.path);
      return { path: file.path, total_lines: lines.length, start_line: from, end_line: last, content: out, truncated: last < to || last < lines.length, next_start_line: last < lines.length ? last + 1 : null };
    }
  });

  registry.register({
    ...common, name: 'find_references',
    description: 'Find where a symbol (component, function, variable, data key) is defined and used, or which files import a given file. Use it before changing something other files may depend on.',
    parameters: { type: 'object', properties: { symbol: { type: 'string', maxLength: 80 }, path: { type: 'string', description: 'a file: list the files that import it' }, max_results: { type: 'integer', minimum: 1, maximum: lim.maxSearchResults } } },
    handler({ symbol, path, max_results = 30 }) {
      if (!symbol && !path) return { error: 'Give a symbol or a path.' };
      const out = {};
      if (path) {
        const file = code.resolve(path);
        const graph = code.getGraph();
        out.file = file.path;
        out.imported_by = graph.importersOf(file.path);
        out.shown_on_pages = graph.pagesUsing(file.path).map((page) => `${page.name} (${page.route})`);
      }
      if (symbol) {
        if (!/^[A-Za-z_$][\w$.-]*$/.test(symbol)) return { error: 'The symbol must be an identifier or a name such as "Navbar" or "site.phone".' };
        const word = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`);
        const definition = new RegExp(`(?:function|const|let|var|class)\\s+${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b|export\\s+(?:default\\s+)?(?:function|class)\\s+${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        const definitions = [];
        const uses = [];
        for (const file of code.files) {
          const text = textOf(file);
          if (text === null || text.length > lim.maxSearchFileChars) continue;
          text.split('\n').forEach((line, index) => {
            if (!word.test(line)) return;
            const entry = { path: file.path, line: index + 1, text: shortLine(line.trim(), lim.maxLineChars) };
            (definition.test(line) ? definitions : uses).push(entry);
          });
        }
        out.symbol = symbol;
        out.definitions = definitions.slice(0, 10);
        out.usages = uses.slice(0, max_results);
        out.total_usages = uses.length;
      }
      return out;
    }
  });

  registry.register({
    ...common, name: 'inspect_routes',
    description: 'Show the website\'s routes: which path renders which page file, the pages of the site, every link and where it leads, and links that point to a route that does not exist.',
    parameters: { type: 'object', properties: {} },
    handler() {
      const graph = code.getGraph();
      const registered = graph.registeredRoutes();
      const destinations = graph.navDestinations();
      const broken = destinations.filter((item) => !registered.some((route) => route === item.route || (route.includes(':') && item.route.startsWith(route.split(':')[0])))).slice(0, 20);
      const menu = [...graph.frame].map((path) => ({ file: path, links: (graph.nodes.get(path)?.navTargets || []).filter((item) => item.to).map((item) => item.to).slice(0, 20) }));
      return {
        routes: graph.routes.map((route) => ({ path: route.path, component: route.component || undefined, file: route.target || undefined, defined_in: route.file })).slice(0, 60),
        pages: code.pages.map((page) => ({ name: page.name, route: page.route, file: page.componentPath })),
        frame_components: [...graph.frame], menu_links: menu,
        link_count: destinations.length, links_to_missing_routes: broken
      };
    }
  });

  registry.register({
    ...common, name: 'inspect_component',
    description: 'Describe one component or page file: its exports, imports, who imports it, the pages that show it, whether it is shared, its event handlers, links, props and a short outline of its markup.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'a path or a component name such as Navbar' } }, required: ['path'] },
    handler({ path }) {
      const file = code.resolve(path);
      const text = textOf(file);
      if (text === null) return { error: `${file.path} is not a source file.` };
      const graph = code.getGraph();
      const node = graph.nodes.get(file.path) || describeSource(file);
      const props = (text.match(/function\s+[A-Z]\w*\s*\(\s*\{([^}]*)\}/) || text.match(/const\s+[A-Z]\w*\s*=\s*\(\s*\{([^}]*)\}/) || [])[1];
      const outline = [...text.matchAll(/<(h[1-6]|button|a|Link|NavLink|form|nav|header|footer|section|Section|img|input)\b[^>]*>([^<{]{0,60})/g)].slice(0, 30).map((match) => ({ tag: match[1], line: lineOf(text, match.index), text: match[2].trim() || undefined }));
      code.mark(file.path);
      return {
        path: file.path, kind: graph.kindOf(file.path), lines: text.split('\n').length, shared: graph.isShared(file.path), frame: graph.isFrame(file.path),
        exports: node.exports, props: props ? props.split(',').map((item) => item.trim()).filter(Boolean) : [],
        imports: graph.importsOf(file.path), imported_by: graph.importersOf(file.path), shown_on_pages: graph.pagesUsing(file.path).map((page) => page.name),
        handlers: (node.handlers || []).slice(0, 25), links: (node.navTargets || []).filter((item) => item.to).slice(0, 25), styles: node.styles, assets: (node.assets || []).slice(0, 15), outline
      };
    }
  });

  registry.register({
    ...common, name: 'inspect_dependencies',
    description: 'Show what a file depends on and everything that depends on it, with the pages and routes a change to it would reach. Without a path: the packages the project installs.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'integer', minimum: 1, maximum: 4 } } },
    handler({ path, depth = 2 }) {
      const graph = code.getGraph();
      if (!path) {
        const pkg = code.byPath.get('package.json');
        let parsed = {};
        try { parsed = JSON.parse(textOf(pkg) || '{}'); } catch { /* an unreadable manifest is reported as empty */ }
        const importedMost = [...graph.nodes.values()].filter((node) => node.importedBy.size).sort((a, b) => b.importedBy.size - a.importedBy.size).slice(0, 10).map((node) => ({ path: node.path, imported_by: node.importedBy.size }));
        return { dependencies: parsed.dependencies || {}, dev_dependencies: parsed.devDependencies || {}, most_imported_files: importedMost };
      }
      const file = code.resolve(path);
      const impact = graph.impact([file.path]);
      return { path: file.path, imports: graph.dependenciesOf(file.path, depth).slice(0, 60), dependents: graph.dependentsOf(file.path).slice(0, 60), affected_pages: impact.pages.map((page) => page.name), affected_routes: impact.routes, reaches_every_page: impact.everyPage };
    }
  });

  registry.register({
    ...common, name: 'inspect_project_structure',
    description: 'A map of the whole project: folders and what they hold, the entry and shell files, the pages, the shared frame (header, menu, footer), the styling and design-token files. Start here for a request that reaches many pages.',
    parameters: { type: 'object', properties: {} },
    handler() {
      const graph = code.getGraph();
      const folders = new Map();
      for (const file of code.files) {
        const folder = file.path.includes('/') ? file.path.split('/').slice(0, -1).join('/') : '.';
        folders.set(folder, (folders.get(folder) || 0) + 1);
      }
      const tokens = code.files.filter((file) => /(?:tailwind\.config|index\.css|theme|tokens)\.[a-z]+$/i.test(file.path)).map((file) => file.path);
      const cssVars = [...(textOf(code.byPath.get('src/index.css')) || '').matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]).slice(0, 30);
      return {
        files: code.files.length, folders: [...folders.entries()].sort().slice(0, 40).map(([path, count]) => ({ path, files: count })),
        entry_files: code.files.filter((file) => graph.isCore(file.path)).map((file) => file.path),
        pages: code.pages.map((page) => ({ name: page.name, route: page.route, file: page.componentPath })),
        frame_components: [...graph.frame], shared_components: [...graph.nodes.keys()].filter((path) => graph.isShared(path) && !graph.isFrame(path)).slice(0, 30),
        data_files: [...graph.nodes.values()].filter((node) => node.kind === 'data').map((node) => node.path).slice(0, 30), design_token_files: tokens, css_variables: cssVars
      };
    }
  });

  return registry;
}

module.exports = { registerCodeInspectionTools, createCodeContext, cleanPath, LIMITS };
