/**
 * Which files an edit of a project is about. It runs the existing selectors (language server, then hybrid code search, then keyword
 * rules) and corrects their answer with two things they do not use: the reading of the request (intentUnderstandingService, already made
 * once for the job, never asked again here) and the routes and menu of this project.
 *
 *   - a named existing page ("... on the home page") is an edit of that page, not a request to create one;
 *   - every page the request names is a target, not only the first;
 *   - "the menu" is the component that renders it, plus the file its links and texts are written in when those change;
 *   - a request the reading says is about the whole website reaches every page, also when it is not worded in English.
 *
 * A file the selectors chose for a reason is never removed. Only a guess ("nothing named, so the page being viewed") is replaced, and it
 * then stays in the prompt as read-only context. CONTEXT_TARGETING=off gives the selectors' own answer.
 */
const { normalizeRoute } = require('../layout/editRoute');

const enabled = () => String(process.env.CONTEXT_TARGETING || 'on').toLowerCase() !== 'off';
const CONFIDENT = 0.5;
const MAX_SITE_FILES = 40;
const SOURCE = /\.(?:jsx?|tsx?)$/i;
const HOME = new Set(['home', 'homepage', 'landing', 'index', 'front']);
const NOT_A_PAGE = new Set(['the', 'this', 'that', 'these', 'those', 'all', 'every', 'each', 'both', 'other', 'new', 'my', 'our', 'your', 'web', 'two', 'three', 'same', 'whole', 'entire', 'full', 'current', 'and', 'or', 'on', 'in', 'of', 'to', 'for', 'from', 'a', 'an']);
const LINK_RECORD = /\b(?:to|href|path|url|link|route)\s*:\s*['"`](?:\/|#|https?:)/g;

const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');
const unique = (list) => [...new Set(list.filter(Boolean))];

/** The reading, only when a model made it and it is sure enough to act on. */
function usableReading(result) {
  if (!result?.intent || result.source === 'rules-fallback') return null;
  return Number(result.intent.confidence) >= CONFIDENT ? result.intent : null;
}

/** The project's pages: route -> the file that renders it. */
function pagesOf(files) {
  const routes = require('../ai/pageDistinctness').extractRoutes(files);
  const pages = new Map();
  for (const route of routes) {
    if (!route.target || !route.path?.startsWith('/') || /[*:]/.test(route.path)) continue;
    const path = normalizeRoute(route.path);
    if (path && !pages.has(path)) pages.set(path, { route: path, name: route.component || path, componentPath: route.target });
  }
  return [...pages.values()];
}

/** One name ("about", "services", "home") as a page of this project, or null. An exact name only: a near name is not evidence. */
function pageByName(name, pages) {
  const wanted = squash(String(name || '').replace(/\b(?:page|screen)s?\b/gi, ''));
  if (!wanted) return null;
  if (HOME.has(wanted)) return pages.find((page) => page.route === '/') || null;
  const same = (value) => { const own = squash(value).replace(/page$/, ''); return own === wanted || own === `${wanted}s` || `${own}s` === wanted; };
  return pages.find((page) => same(page.route.split('/').pop()) || same(page.componentPath.split('/').pop().replace(/\.[^.]+$/, ''))) || null;
}

/** Every page the words name: "the about page", "the about and services pages", "home, about & contact pages". */
function pagesNamed(prompt, pages) {
  const found = [];
  const text = String(prompt || '').toLowerCase();
  for (const match of text.matchAll(/((?:[a-z][\w-]*(?:\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+|\s*&\s*))*[a-z][\w-]*)\s+(?:page|screen)s?\b/g)) {
    const list = match[1].split(/\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+|\s*&\s*/).map((item) => item.trim());
    for (const word of list) if (word && !NOT_A_PAGE.has(word)) found.push(pageByName(word, pages));
  }
  return unique(found);
}

/** "make the hero bigger on the home page", "make the about page blue": the page exists, so it is changed, not created. */
function editsExistingPage(prompt, pages) {
  const text = String(prompt || '').toLowerCase();
  if (/\b(?:new|another|separate|own|additional|extra|multi-?page)\s+(?:[\w-]+\s+){0,3}(?:pages?|routes?|screens?|views?)\b/.test(text)) return false;
  if (/\b(?:add|create|build|generate)\s+(?:a|an|one|two|three|some)\s+(?:[\w-]+\s+){0,3}(?:pages?|routes?|screens?|views?)\b/.test(text)) return false;
  if (/\b(?:add|create|build|generate|make)\b[^.\n]{0,80}\b(?:routes?|views?)\b/.test(text)) return false;
  // Every page the words mention must be one of the project's: one unknown page may be a page to create.
  const mentions = [...text.matchAll(/\b([a-z][\w-]*)\s+(?:page|screen)s?\b/g)].map((match) => match[1]).filter((word) => !NOT_A_PAGE.has(word));
  return mentions.length > 0 && mentions.every((word) => pageByName(word, pages)) && pagesNamed(text, pages).length > 0;
}

/** What the request says about the shared frame of the site: 'menu', 'header', 'footer'. */
function framePartsNamed(prompt, reading, pages) {
  const parts = new Set();
  const said = [String(prompt || ''), ...(reading ? [reading.normalized_instruction, reading.target_ref?.name, ...(reading.target || [])] : [])].join(' \n ').toLowerCase();
  // A restaurant's "menu" is a page of dishes, not the navigation.
  const foodMenu = pages.some((page) => /menu/i.test(`${page.route} ${page.componentPath}`)) || /\b(?:food|dish(?:es)?|dinner|lunch|drinks?|restaurant|price[sd]?)\b/.test(said) || /\bmenu\s+(?:page|section|items?\s+price|card)\b/.test(said);
  if (/\b(?:nav|navbar|navigation|nav\s?bar|menu\s?bar|hamburger)\b/.test(said) || (/\bmenu\b/.test(said) && !foodMenu)) parts.add('menu');
  if (/\bheader\b/.test(said.replace(/\b(?:section|table|card|column|modal|form|page|hero|row|list)\s+headers?\b/g, ''))) parts.add('header');
  if (/\bfooter\b/.test(said)) parts.add('footer');
  return [...parts];
}

/** The files that render a frame part, from the app shell; a site whose shell holds its own <nav> or <footer> is read by its tags. */
function frameFiles(part, graph, files) {
  const byName = graph.frameByRole(part === 'menu' ? 'navigation' : part);
  if (byName.length) return byName;
  const tag = part === 'footer' ? /<footer\b/ : part === 'header' ? /<header\b/ : /<nav\b/;
  const shell = files.filter((file) => SOURCE.test(file.path) && (graph.isFrame(file.path) || /(?:^|\/)App\.[jt]sx?$/.test(file.path) || /layout/i.test(file.path)) && tag.test(textOf(file)));
  return shell.map((file) => file.path);
}

/** Where the links of these components are written, when they are read from a data file. */
function linkSources(paths, graph, byPath) {
  return unique(paths.flatMap((path) => graph.importsOf(path))).filter((path) => !paths.includes(path) && ['data', 'module'].includes(graph.kindOf(path)) && (textOf(byPath.get(path)).match(LINK_RECORD) || []).length >= 2);
}

// Links and wording of the frame are often records of a data file; a colour or a size never is.
const changesContent = (prompt, reading) => /\b(?:links?|items?|entry|entries|options?|labels?|text|wording|tagline|copyright|address|phone|e-?mail|add|remove|delete|rename|reorder|order|move)\b/i.test(`${prompt} ${reading?.normalized_instruction || ''}`);

/** Did the selectors choose this without evidence for a part (so it may give way to one that is named)? */
const isGuess = (selection) => selection.source === 'heuristic' || (selection.reasons || []).some((reason) => /no part named/i.test(reason));
const isBroad = (selection) => /project-wide, global or page-creation/.test(selection.fallbackReason || '');

/**
 * Corrects one selection. Pure: no model, no database.
 * @returns the selection, with `intentTargets: { added, demoted, reasons, supporting }` when it was changed
 */
function refine({ selection, prompt, reading: result = null, files, pages, selectedElement = null }) {
  // What the user clicked decides the target; nothing here outranks it.
  if (selectedElement?.sourceFile || selection.unresolved) return selection;
  const reading = usableReading(result);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const broad = isBroad(selection);
  const required = [];
  const reasons = [];
  let certain = true; // every required file was named by the user (false: it only widens what the selectors chose)
  const need = (paths, why) => {
    const usable = unique(paths).filter((path) => textOf(byPath.get(path)));
    if (usable.length) { required.push(...usable); reasons.push(`${why} -> ${usable.join(', ')}`); }
    return usable;
  };

  const named = unique([...pagesNamed(prompt, pages), ...(reading?.scope === 'multiple_pages' ? (reading.target || []).map((name) => pageByName(name, pages)) : [])]);
  if (named.length) need(named.map((page) => page.componentPath), `the request names ${named.length > 1 ? `${named.length} pages` : `the page ${named[0].route}`}`);

  const parts = framePartsNamed(prompt, reading, pages);
  let frameFound = [];
  const supporting = []; // data files opened for their own records only: the many files that import them are not opened by it
  if (parts.length) {
    const graph = require('../templateSites/templateDependencyGraph').buildGraph(files.filter((file) => textOf(file)), pages);
    for (const part of parts) {
      const owners = need(frameFiles(part, graph, files), `the ${part} of the site`);
      frameFound.push(...owners);
      if (owners.length && changesContent(prompt, reading)) supporting.push(...need(linkSources(owners, graph, byPath), `the links and texts of the ${part} are written in`));
    }
  }

  const wholeSite = reading && !broad && !frameFound.length && (reading.scope === 'entire_website' || (reading.scope === 'multiple_pages' && named.length < 2));
  if (wholeSite) { certain = false; need(pages.map((page) => page.componentPath).slice(0, MAX_SITE_FILES), `the request is about ${reading.scope === 'entire_website' ? 'the whole website' : 'several pages'}`); }

  if (!required.length) return selection;
  const before = selection.targets.map((file) => file.path);
  const wanted = unique(required);
  // A broad request keeps its wide selection; what is named is only put first (it must not be the part that a budget leaves out).
  const replaced = !broad && certain && isGuess(selection);
  const order = unique([...wanted, ...(replaced ? [] : before)]);
  const added = order.filter((path) => !before.includes(path));
  const demoted = before.filter((path) => !order.includes(path));
  if (!added.length && !demoted.length && order.every((path, index) => path === before[index])) return selection;
  const inOrder = new Set(order);
  return {
    ...selection,
    targets: order.map((path) => selection.targets.find((file) => file.path === path) || byPath.get(path)),
    readOnly: unique([...(selection.readOnly || []), ...(replaced ? demoted.slice(0, 4) : [])]).filter((path) => !inOrder.has(path)),
    blocks: (selection.blocks || []).filter((block) => !inOrder.has(block.path)),
    source: selection.source === 'heuristic' && !broad ? 'intent' : selection.source,
    fallbackReason: broad ? selection.fallbackReason : null,
    reasons: [...(replaced ? [] : selection.reasons || []), ...reasons],
    intentTargets: { added, demoted, reasons, supporting: unique(supporting).filter((path) => added.includes(path)) }
  };
}

/** Names a rewording must not lose: quoted text, CamelCase identifiers, classes and paths. */
const literals = (text) => String(text || '').match(/"[^"]+"|'[^'\s][^']*'|\b[A-Z][a-z]+[A-Z]\w*\b|\.[a-z][\w-]{2,}|\b[\w-]+\/[\w/.-]+/g) || [];

/**
 * The whole selection for one edit. `editor` is incrementalEditor (injected, so nothing here requires it back).
 * `args` are the selectors' own: { prompt, files, conversation, selectedElement, projectKey, viewingRoute, signal }.
 */
async function selectTargets({ editor, args, reading = null, buffers = null, useLsp, useSearch, manager = null, embedder = null }) {
  const active = enabled();
  const files = active ? args.files.map(editor.normalizeFile).filter(Boolean) : args.files;
  const pages = active ? pagesOf(files) : [];
  const run = async (prompt) => {
    const own = { ...args, prompt, existingPage: active && editsExistingPage(prompt, pages) };
    let selection = null;
    // 1) language server (symbols/references), 2) hybrid code search when it could not resolve the request, 3) keyword rules.
    if (useLsp) selection = await editor.selectTargetFilesLsp({ ...own, buffers });
    if (useSearch && (!selection || selection.source !== 'lsp')) {
      const searched = await editor.selectTargetFilesHybrid({ ...own, ...(manager ? { manager } : {}), ...(embedder ? { embedder } : {}) });
      if (searched.source === 'hybrid' || searched.unresolved || !selection) selection = searched;
    }
    return selection;
  };
  let selection = await run(args.prompt);
  if (!active) return selection;
  const read = usableReading(reading);
  const meaning = String(read?.normalized_instruction || '').trim();
  // Search the corrected English wording only when the typed words found nothing solid: a good match on the user's own words is kept.
  if (meaning && meaning.toLowerCase() !== String(args.prompt).trim().toLowerCase() && !args.selectedElement?.sourceFile && !isBroad(selection)
    && (selection.unresolved || isGuess(selection)) && literals(args.prompt).every((item) => meaning.includes(item.replace(/^["']|["']$/g, '')))) {
    const again = await run(meaning);
    if (!again.unresolved && !isGuess(again)) selection = { ...again, reasons: [`searched as "${meaning.slice(0, 160)}"`, ...(again.reasons || [])] };
  }
  return refine({ selection, prompt: args.prompt, reading, files, pages, selectedElement: args.selectedElement });
}

module.exports = { enabled, selectTargets, refine, usableReading, pagesOf, pageByName, pagesNamed, editsExistingPage, framePartsNamed };
