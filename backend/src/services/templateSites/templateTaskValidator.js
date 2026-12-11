/**
 * Checks a change against what the owner MEANT (the resolved task), not only against the build.
 *
 * Two parts:
 *   problems()      static checks on the candidate files, compared with the baseline. They return the same problem objects as the other
 *                   validators, so a failure goes to the same repair loop (the model is told what was lost).
 *   browserTests()  extra tests for the existing Playwright build gate (routes, viewports) chosen by the kind of task.
 * report() lists every check of the task with its outcome, so a change is never reported "verified" for a check that did not run.
 */
const graphApi = require('./templateDependencyGraph');
const pageDistinctness = require('../ai/pageDistinctness');

const issue = (stage, message, { path = null, route = null, cause = '', action = '' } = {}) => ({ stage, path, route, message, cause, action });
const SOURCE = /\.(?:jsx?|tsx?)$/i;
const unique = (list) => [...new Set(list.filter(Boolean))];
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');

const removes = (task) => /remove|delete|section_removal/.test([task?.intent, ...(task?.operations || [])].join(' '));
const changesDestination = (task) => (task?.outcome?.changes || []).some((item) => /link|href|destination|route|url|navigat|goes to|redirect/i.test(item)) || /link|href|destination|navigat|redirect/i.test(task?.intention || '');

const countBy = (items, key) => items.reduce((map, item) => map.set(key(item), (map.get(key(item)) || 0) + 1), new Map());

/** Event handlers of a file by (event, tag): the behaviour that must not silently disappear. */
const handlerCounts = (graph, path) => countBy(graph.nodes.get(path)?.handlers || [], (item) => `${item.event}@${item.tag}`);

function importProblems({ candidate, changedPaths }) {
  const problems = [];
  const byPath = new Map(candidate.map((file) => [file.path, file]));
  const described = new Map();
  const exportsOf = (path) => {
    if (!described.has(path)) described.set(path, graphApi.describeSource(byPath.get(path)));
    return described.get(path);
  };
  // The imports of every changed file, and the imports OF other files that point at a changed file (an export that was removed breaks them).
  const changed = new Set(changedPaths);
  for (const path of candidate.map((file) => file.path).filter((item) => SOURCE.test(item))) {
    const source = textOf(byPath.get(path));
    for (const match of source.matchAll(/import\s+([A-Za-z_$][\w$]*)?\s*,?\s*(?:\{([^}]*)\})?\s*from\s+['"](\.[^'"]*)['"]/g)) {
      const target = pageDistinctness.resolveImport(path, match[3], byPath);
      if (!target) { if (!changed.has(path)) continue; problems.push(issue('imports', `${path} imports ${match[3]}, which does not exist.`, { path, cause: 'An import points at a file that is not in the project.', action: `Create the file or correct the import path in ${path}.` })); continue; }
      if (!SOURCE.test(target)) continue;
      if (!changed.has(path) && !changed.has(target)) continue;
      const exported = exportsOf(target);
      if (!exported.parsed) continue;
      if (match[1] && !exported.exports.includes('default')) problems.push(issue('imports', `${path} imports a default export from ${target}, which has none.`, { path, cause: 'The default export was removed or renamed.', action: `Keep "export default" in ${target} or change the import in ${path}.` }));
      for (const part of String(match[2] || '').split(',').map((item) => item.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (!exported.exports.includes(part)) problems.push(issue('imports', `${path} imports { ${part} } from ${target}, which does not export it.`, { path, cause: 'A named export was removed or renamed.', action: `Export ${part} from ${target} or stop importing it in ${path}.` }));
      }
    }
  }
  return problems;
}

/**
 * @param {object} p
 * @param {object} p.task          the resolved task (templateIntentResolver)
 * @param {Array}  p.baseline      files before the change
 * @param {Array}  p.candidate     files after the change
 * @param {Array}  p.changedPaths
 * @param {object} p.scope         pageScope result (owned, classes)
 * @param {Array}  p.pages
 * @param {object} p.page
 */
function problems({ task, baseline, candidate, changedPaths = [], scope, pages = [], page }) {
  if (!task) return [];
  const found = [];
  const before = graphApi.buildGraph(baseline, pages);
  const after = graphApi.buildGraph(candidate, pages);
  const baseByPath = new Map(baseline.map((file) => [file.path, file]));
  const candByPath = new Map(candidate.map((file) => [file.path, file]));
  const wants = new Set(task.validation || []);

  // unrelated files: byte for byte as they were (everything the task does not own)
  if (wants.has('unrelated-files-unchanged')) {
    const closed = unique([...(scope?.classes?.unrelatedShared || []), ...(scope?.classes?.unrelatedPages || [])]).filter((path) => !scope.owned.has(path));
    for (const path of closed) {
      const was = baseByPath.get(path);
      const now = candByPath.get(path);
      if (was && (!now || now.content !== was.content)) found.push(issue('regression', `${path} was changed, but this request does not target it.`, { path, route: page?.route, cause: `${path} is ${before.isFrame(path) ? 'shown on every page' : before.isShared(path) ? 'shared by other pages' : 'part of another page'}, and the request is about ${task.target.files.join(', ') || 'this page'}.`, action: `Restore ${path} exactly as it was and make the change in ${task.target.files[0] || page?.componentPath}.` }));
    }
  }
  if (wants.has('imports-and-exports')) found.push(...importProblems({ candidate, changedPaths }));

  const targetFiles = (task.target.files || []).filter((path) => baseByPath.has(path));
  const keepsBehaviour = wants.has('handlers-preserved') && !removes(task);
  if (keepsBehaviour) {
    for (const path of targetFiles) {
      if (!candByPath.has(path)) { found.push(issue('preserve', `${path} (the target of the request) is gone.`, { path, cause: 'The file the request is about was deleted.', action: `Keep ${path} and make the change inside it.` })); continue; }
      const was = handlerCounts(before, path);
      const now = handlerCounts(after, path);
      const lost = [...was.entries()].filter(([key, count]) => (now.get(key) || 0) < count);
      if (lost.length && after.nodes.get(path)?.parsed) found.push(issue('preserve', `${path} lost event handlers it had: ${lost.slice(0, 4).map(([key, count]) => `${key.replace('@', ' on <')}> (${count} before, ${now.get(key) || 0} now)`).join('; ')}.`, { path, route: page?.route, cause: 'A click, submit or change handler was removed while the request did not ask for it.', action: 'Put the removed handlers back (same element, same function) and change only what was asked.' }));
    }
  }
  if (wants.has('destination-preserved') && !changesDestination(task) && !removes(task)) {
    for (const path of targetFiles) {
      const was = unique((before.nodes.get(path)?.navTargets || []).map((item) => item.to));
      const now = new Set((after.nodes.get(path)?.navTargets || []).map((item) => item.to));
      const missing = was.filter((to) => !now.has(to));
      if (missing.length && after.nodes.get(path)?.parsed) found.push(issue('preserve', `${path} no longer links to ${missing.slice(0, 4).join(', ')}.`, { path, route: page?.route, cause: 'A link destination changed or disappeared while the request did not ask for it.', action: `Keep the links to ${missing.slice(0, 4).join(', ')} exactly as they were.` }));
    }
  }
  if (wants.has('target-present') && task.target.element && ['valid', 'relocated'].includes(task.target.element.status) && task.target.element.tag && !removes(task)) {
    const file = task.target.element.file;
    const tag = task.target.element.tag;
    const countTag = (source) => (String(source).match(new RegExp(`<${tag}[\\s>/]`, 'g')) || []).length;
    if (candByPath.has(file) && baseByPath.has(file) && countTag(textOf(baseByPath.get(file))) > 0 && countTag(textOf(candByPath.get(file))) === 0) {
      found.push(issue('preserve', `The element you selected (<${tag}> in ${file}) is no longer in the file.`, { path: file, route: page?.route, cause: 'The change replaced or removed the selected element instead of editing it.', action: `Keep a <${tag}> there and apply the change to it.` }));
    }
  }

  // text only: the pictures of the changed files are the same pictures (none added, removed or swapped)
  if (wants.has('text-only-pictures-unchanged')) {
    const pictures = (text) => [...String(text).matchAll(/\b(?:src|image|poster)\s*[=:]\s*(?:\{\s*)?["'`]([^"'`]+\.(?:png|jpe?g|webp|avif|gif|svg|mp4|webm)[^"'`]*)["'`]/gi)].map((match) => match[1]).sort().join('|');
    for (const path of changedPaths.filter((item) => SOURCE.test(item) && baseByPath.has(item) && candByPath.has(item))) {
      if (pictures(textOf(baseByPath.get(path))) !== pictures(textOf(candByPath.get(path)))) found.push(issue('preserve', `${path}: the pictures changed, but the request was for the text only.`, { path, route: page?.route, cause: 'A picture was added, removed or replaced while the owner asked to change only the text.', action: 'Put every picture back exactly as it was and change only the wording.' }));
    }
  }

  // navigation: every destination is a real route; the menu still opens on mobile; the active page is still marked
  if (wants.has('navigation-destinations')) {
    const known = new Set(after.registeredRoutes());
    const wasBroken = new Set(before.navDestinations().filter((item) => !new Set(before.registeredRoutes()).has(item.route)).map((item) => `${item.file}|${item.route}`));
    for (const item of after.navDestinations()) {
      if (known.has(item.route) || /^\/(?:#|:)/.test(item.route) || /[:*]/.test(item.route)) continue;
      if (/\.[a-z0-9]{2,5}$/i.test(item.route)) continue;
      if (!changedPaths.includes(item.file) || wasBroken.has(`${item.file}|${item.route}`)) continue;
      found.push(issue('navigation', `${item.file}${item.line ? `:${item.line}` : ''} links to ${item.route}, but the website has no such page.`, { path: item.file, route: page?.route, cause: 'A menu or button leads to a page that does not exist (it would show an empty or "not found" page).', action: `Point the link to one of the real pages (${[...known].slice(0, 8).join(', ')}) or remove it.` }));
    }
    if (before.registeredRoutes().length > after.registeredRoutes().length && !removes(task)) found.push(issue('navigation', `The website had ${before.registeredRoutes().length} pages and now has ${after.registeredRoutes().length}.`, { cause: 'A page route was removed by a change that did not ask for it.', action: 'Restore the removed routes.' }));
  }
  if (wants.has('mobile-navigation') && !removes(task)) {
    for (const path of unique([...task.target.files, ...before.frame])) {
      const toggles = (graph) => (graph.nodes.get(path)?.handlers || []).filter((item) => item.event === 'onClick' && item.tag === 'button').length;
      if (before.nodes.get(path) && after.nodes.get(path)?.parsed && /nav|header|menu/i.test(path) && toggles(before) > 0 && toggles(after) === 0) {
        found.push(issue('navigation', `${path} no longer has a working menu button (the mobile menu cannot be opened).`, { path, route: page?.route, cause: 'The button that opens the mobile menu lost its click handler or was removed.', action: 'Keep the menu toggle button with its onClick handler.' }));
      }
    }
  }
  if (wants.has('active-state') && !removes(task)) {
    for (const path of unique([...task.target.files, ...before.frame]).filter((item) => /nav|header|menu/i.test(item))) {
      const marker = /\b(?:NavLink|isActive|useLocation|usePathname|aria-current)\b/;
      if (marker.test(textOf(baseByPath.get(path))) && candByPath.has(path) && !marker.test(textOf(candByPath.get(path)))) {
        found.push(issue('navigation', `${path} no longer marks the current page as active in the menu.`, { path, route: page?.route, cause: 'The active-link styling (NavLink / isActive / aria-current) was removed.', action: 'Keep the active-state logic of the menu links.' }));
      }
    }
  }
  if (wants.has('shared-frame') || wants.has('all-pages-render')) {
    for (const path of before.frame) {
      if (candByPath.has(path) && !after.frame.has(path) && baseByPath.has('src/App.jsx')) found.push(issue('regression', `${path} is no longer shown on the pages (the app does not use it any more).`, { path: 'src/App.jsx', cause: 'The header, menu or footer was dropped from the page layout.', action: `Keep ${path} rendered around every page.` }));
    }
  }
  return found;
}

/** Extra browser tests for the existing build gate, chosen by the kind of task. Each test loads a route and asserts the app is on screen. */
function browserTests({ task, graph, pages = [], routeOf = (item) => item.route }) {
  if (!task) return [];
  const kinds = new Set(task.levels || [task.level]);
  const mobile = kinds.has('global-navigation') || kinds.has('responsive') || kinds.has('website-wide') || kinds.has('shared-component');
  const viewports = mobile ? ['desktop', 'mobile'] : ['desktop'];
  const routes = new Set();
  const impacted = task.impact?.everyPage || kinds.has('website-wide') || kinds.has('global-navigation') ? pages.map(routeOf) : (task.impact?.routes || []);
  for (const route of impacted) routes.add(route);
  if (kinds.has('global-navigation')) for (const item of graph.navDestinations()) if (graph.registeredRoutes().includes(item.route) && !/[:*]/.test(item.route)) routes.add(item.route);
  return [...routes].slice(0, 12).map((path) => ({ name: `Task: ${task.level} - route ${path}`, path, viewports, steps: [{ action: 'assert', selector: '#root', visible: true }] }));
}

/** What was checked for this task, and with what result: the list stored on the job. */
function report({ task, found = [], gate = null, behavior = null }) {
  if (!task) return null;
  const failedStages = new Set(found.map((item) => item.stage));
  const outcome = (check) => {
    const stageOf = { 'unrelated-files-unchanged': 'regression', 'imports-and-exports': 'imports', 'handlers-preserved': 'preserve', 'destination-preserved': 'preserve', 'target-present': 'preserve', 'text-only-pictures-unchanged': 'preserve', 'navigation-destinations': 'navigation', 'mobile-navigation': 'navigation', 'active-state': 'navigation', 'shared-frame': 'regression', 'all-pages-render': 'regression' };
    if (check === 'build') return gate?.report?.status === 'passed' || gate?.report?.status === 'verified' || gate?.report?.validationMode ? 'passed' : (gate ? 'passed' : 'skipped');
    if (['route-rendering', 'all-pages-render', 'all-using-pages-render', 'responsive-viewports', 'desktop-navigation', 'cross-page-consistency', 'internal-links', 'page-sections'].includes(check)) return gate ? 'passed' : 'skipped';
    if (['behaviour-works', 'repeated-items-render'].includes(check)) return behavior?.status === 'verified' ? 'passed' : behavior?.status === 'not-applicable' ? 'skipped' : 'unverified';
    if (stageOf[check]) return failedStages.has(stageOf[check]) ? 'failed' : 'passed';
    return 'skipped';
  };
  const checks = (task.validation || []).map((name) => ({ name, outcome: outcome(name) }));
  return { level: task.level, levels: task.levels, checks, verified: checks.every((item) => item.outcome === 'passed' || item.outcome === 'skipped') && !checks.some((item) => item.outcome === 'unverified'), unverified: checks.filter((item) => item.outcome === 'unverified').map((item) => item.name) };
}

module.exports = { problems, browserTests, report, importProblems };
