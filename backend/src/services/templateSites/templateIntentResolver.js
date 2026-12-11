/**
 * Turns "what the owner said" into "what this task is and where it lives in the code".
 *
 * The meaning of the request comes from the existing language reading (ai/intentUnderstandingService: a model call that returns the
 * intent, scope, named components, changes and constraints). This resolver adds what that reading cannot know: the code. It checks the
 * element the owner clicked against the current source (templatePageService.identifyElement), places every named target in the dependency
 * graph (templateDependencyGraph), and decides from that evidence which kind of task this is:
 *
 *   element | component | section | page | shared-component | global-navigation | website-wide | functional-bug-fix | responsive
 *
 * The selected section and element are CONTEXT: they are evidence of what "this" means, never a limit on how far the task reaches.
 * Nothing here edits a file. The result (the task) goes to the scope policy (templateValidationService.taskScope), the prompt
 * (templatePromptBuilder), the validators (templateTaskValidator) and the job record.
 */
const graphApi = require('./templateDependencyGraph');

const LEVELS = ['element', 'component', 'section', 'page', 'shared-component', 'global-navigation', 'website-wide', 'functional-bug-fix', 'responsive'];
const NAVIGATION_ROLE = /nav|menu|header|topbar|masthead|breadcrumb/i;

const unique = (list) => [...new Set(list.filter(Boolean))];
const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');

/** Is this file a navigation component by what it contains (links to routes, a menu toggle), not only by its name? */
function isNavigationFile(graph, path) {
  const node = graph.nodes.get(path);
  if (!node) return false;
  const routeLinks = node.navTargets.filter((item) => item.to && item.to.startsWith('/')).length;
  const nameSays = NAVIGATION_ROLE.test(path.split('/').pop());
  return (routeLinks >= 2 && graph.isFrame(path)) || (nameSays && routeLinks >= 1) || (nameSays && graph.isFrame(path));
}

/** Files the language reading named: component names it chose from the site's list, plus roles ("the header") found in the app shell. */
function namedFiles(reading, graph) {
  const names = unique([].concat(reading?.components || [], reading?.target_ref?.kind === 'named' ? [reading.target_ref.name] : []));
  const found = [];
  const byName = new Map();
  for (const name of names) {
    const all = graph.findComponent(name).filter((path) => graph.kindOf(path) === 'component');
    const wanted = graphApi.squash(name);
    const exactName = all.filter((path) => graphApi.squash(path.split('/').pop().replace(/\.[^.]+$/, '')) === wanted);
    const exact = exactName.length ? exactName : all;
    const byRole = graph.frameByRole(name);
    const list = unique([...byRole, ...exact]);
    if (list.length) { found.push(...list); byName.set(name, list); }
  }
  // targets the reading named that are components rather than sections ("Navbar", "Footer")
  for (const name of reading?.target || []) {
    // a section title ("Section 3", "Management education...") is not a component: only an exact component name counts here
    const wantedName = graphApi.squash(name);
    const exact = graph.findComponent(name).filter((path) => graph.kindOf(path) === 'component' && (graph.isFrame(path) || graph.isShared(path)) && graphApi.squash(path.split('/').pop().replace(/\.[^.]+$/, '')) === wantedName);
    if (exact.length === 1) { found.push(...exact); byName.set(name, exact); }
  }
  return { files: unique(found), byName };
}

function expectedOutcome(reading, instruction) {
  const changes = (reading?.changes || []).filter((item) => item && (item.property || item.value)).slice(0, 6).map((item) => `${item.target ? `${item.target}: ` : ''}${item.property || item.aspect || 'change'}${item.value ? ` -> ${item.value}` : ''}`);
  const sentence = reading?.normalized_instruction || reading?.reasoning_summary || String(instruction || '').replace(/\n\nPAGE (?:CONTEXT|CONTENT)[\s\S]*$/, '').trim();
  return { statement: String(sentence).slice(0, 400), changes };
}

/** What must survive the change, from what the owner said and from what the code does now. */
function preservationOf(reading, { graph, targetFiles, element }) {
  const preserve = [];
  const notes = reading?.constraints?.notes || [];
  for (const note of notes.slice(0, 6)) preserve.push(`Owner constraint: ${note}`);
  if (reading?.constraints?.preserve_layout || reading?.preserve_existing_layout) preserve.push('The existing layout and design system stay as they are.');
  if (reading?.constraints?.preserve_content || reading?.preserve_existing_content) preserve.push('Existing wording that the request does not name stays word for word.');
  if (reading?.constraints?.preserve_unrelated !== false) preserve.push('Every section, component and file the request does not name stays as it is.');
  if (reading?.text_only) preserve.push('Text only: pictures, layout, styling and structure stay exactly as they are; only the wording changes.');
  if (reading?.preserve_functionality !== false) preserve.push('Existing behaviour (click handlers, links, forms, routes) keeps working.');
  const handlers = unique(targetFiles.flatMap((path) => (graph.nodes.get(path)?.handlers || []).map((item) => `${item.event}${item.handler && item.handler !== 'inline' ? `=${item.handler}` : ''}`))).slice(0, 10);
  if (handlers.length) preserve.push(`Event handlers in the target files stay wired: ${handlers.join(', ')}.`);
  if (element?.handlers?.length) preserve.push(`The selected element keeps its ${element.handlers.join(', ')} behaviour.`);
  const links = unique(targetFiles.flatMap((path) => (graph.nodes.get(path)?.navTargets || []).map((item) => item.to).filter(Boolean))).slice(0, 14);
  if (links.length) preserve.push(`Links keep their destinations: ${links.join(', ')}.`);
  return unique(preserve);
}

/** The checks that apply to this kind of task (executed by templateTaskValidator and the browser plan). */
function validationFor(level, secondary, { hasElement, repeated, intentTextOnly = false }) {
  const checks = ['build', 'unrelated-files-unchanged', 'imports-and-exports'];
  const add = (...items) => checks.push(...items);
  const kinds = [level, ...secondary];
  if (kinds.includes('global-navigation') || kinds.includes('website-wide')) add('handlers-preserved', 'destination-preserved');
  if (kinds.includes('global-navigation')) add('navigation-destinations', 'desktop-navigation', 'mobile-navigation', 'active-state', 'route-rendering');
  if (kinds.includes('element') || kinds.includes('component')) add('target-present', 'handlers-preserved', 'destination-preserved');
  if (kinds.includes('shared-component')) add('target-present', 'handlers-preserved', 'all-using-pages-render');
  if (kinds.includes('section')) add('section-lock', 'target-present');
  if (kinds.includes('page')) add('page-sections', 'internal-links', 'responsive-viewports');
  if (kinds.includes('website-wide')) add('all-pages-render', 'shared-frame', 'navigation-destinations', 'cross-page-consistency');
  if (kinds.includes('functional-bug-fix')) add('behaviour-works', 'handlers-preserved');
  if (kinds.includes('responsive')) add('responsive-viewports', 'mobile-navigation');
  if (intentTextOnly) add('text-only-pictures-unchanged');
  if (hasElement) add('target-present');
  if (repeated) add('repeated-items-render');
  return unique(checks);
}

/**
 * @param {object} p
 * @param {string} p.instruction
 * @param {object|null} p.reading     the result of intentUnderstandingService.understand ({ intent, source, ... }) or null
 * @param {object|null} p.focusSource the element the owner clicked (cleaned by templatePageService.cleanSource)
 * @param {string} p.focusSection     the section the owner opened
 * @param {Array} p.files
 * @param {object} p.page
 * @param {Array} p.pages
 * @param {object} p.graph            buildGraph(files, pages)
 */
function resolveTask({ instruction, reading = null, focusSource = null, focusSection = '', files = [], page, pages = [], graph = null, ticked = false } = {}) {
  const dependency = graph || graphApi.buildGraph(files, pages);
  const intent = reading?.intent || reading || null;
  const evidence = [];
  const pageFile = page?.componentPath;

  // 1) the element the owner clicked, checked against the current source
  let element = null;
  if (focusSource) {
    try { element = require('./templatePageService').identifyElement(files, page, focusSource, { graph: dependency }); } catch (error) { evidence.push(`the selected element could not be checked: ${error.message}`); }
    if (element) evidence.push(...element.evidence.map((line) => `selection: ${line}`));
  }
  const elementUsable = element && ['valid', 'relocated', 'unverified'].includes(element.status);

  // 2) the files the reading named
  const named = namedFiles(intent, dependency);
  if (named.files.length) evidence.push(`named by the request: ${named.files.join(', ')}`);

  // 3) where the selection lives
  const selectedFile = elementUsable ? element.file : null;
  const selectedIsShared = Boolean(selectedFile && dependency.isShared(selectedFile));
  const selectedIsFrame = Boolean(selectedFile && dependency.isFrame(selectedFile));
  const selectedIsPage = selectedFile === pageFile;
  const selectedUsedBy = selectedFile ? dependency.pagesUsing(selectedFile).map((item) => item.name) : [];

  // 4) the kind of task. The reading says what the owner means (scope, intent, aspects); the code says where it is.
  const secondary = [];
  const aspects = (intent?.changes || []).map((item) => item.aspect);
  const operations = (intent?.operations || []).map((item) => item.type);
  if (intent && (intent.intent === 'bug_fix' || intent.intent === 'functionality_change' || operations.includes('fix_bug') || operations.includes('change_functionality') || aspects.includes('behavior'))) secondary.push('functional-bug-fix');
  if (intent && (intent.intent === 'responsive_improvement' || operations.includes('make_responsive') || aspects.includes('responsive'))) secondary.push('responsive');

  const scope = intent?.scope || null;
  const navTargets = named.files.filter((path) => isNavigationFile(dependency, path));
  // A building block the page merely uses (Section, Card) is named by the reading when it describes where the text sits; it is the target only
  // when the request reaches several pages or the owner selected something inside it. The menu, header and footer (the frame) always count.
  const reachesBeyond = ['multiple_pages', 'entire_website'].includes(scope);
  const sharedTargets = named.files.filter((path) => dependency.isFrame(path) || (dependency.isShared(path) && (reachesBeyond || path === selectedFile)));
  const ignored = named.files.filter((path) => dependency.isShared(path) && !sharedTargets.includes(path));
  if (ignored.length) evidence.push(`${ignored.join(', ')} is named but only used inside the page: not a target of this request`);
  let level;
  const targetFiles = [];
  const sharedTargeted = [];
  const reasons = [];

  if (scope === 'entire_website' || intent?.intent === 'website_wide_change') {
    level = 'website-wide';
    reasons.push('the request reaches the whole website');
  } else if (navTargets.length || (selectedIsFrame && isNavigationFile(dependency, selectedFile))) {
    level = 'global-navigation';
    const files = unique([...navTargets, selectedIsFrame && isNavigationFile(dependency, selectedFile) ? selectedFile : null]);
    targetFiles.push(...files);
    sharedTargeted.push(...files);
    reasons.push(`the menu/navigation lives in ${files.join(', ')}, which every page shows`);
  } else if (sharedTargets.length || (selectedIsShared && (selectedIsFrame || ['multiple_pages'].includes(scope) || named.files.includes(selectedFile)))) {
    level = 'shared-component';
    const files = unique([...sharedTargets, selectedIsShared && (selectedIsFrame || named.files.includes(selectedFile) || scope === 'multiple_pages') ? selectedFile : null]);
    targetFiles.push(...files);
    sharedTargeted.push(...files);
    reasons.push(`the target ${files.join(', ')} is shared${selectedUsedBy.length ? ` (shown on ${selectedUsedBy.join(', ')})` : ''}`);
  } else if (scope === 'multiple_pages') {
    level = 'page';
    reasons.push('the request reaches several pages');
  } else if (scope === 'entire_page' || (!scope && !elementUsable && !focusSection)) {
    level = 'page';
    reasons.push('the request is about the whole page');
  } else if (scope === 'section' || scope === 'multiple_sections' || ticked) {
    level = 'section';
    reasons.push('the request is about named sections of the page');
  } else if (scope === 'element') {
    // an element of a component file of its own (not the page, not shared) is a component task when the request names the component itself
    const ownComponent = selectedFile && !selectedIsPage && dependency.kindOf(selectedFile) === 'component' && !selectedIsShared;
    if (ownComponent && (named.files.includes(selectedFile) || (intent?.target_ref?.kind === 'named' && intent.target_ref.name && dependency.findComponent(intent.target_ref.name).includes(selectedFile)))) {
      level = 'component';
      targetFiles.push(selectedFile);
      reasons.push(`the request is about the component ${selectedFile}`);
    } else {
      level = 'element';
      reasons.push('the request is about one element');
    }
  } else if (elementUsable) {
    level = selectedIsPage ? 'element' : 'component';
    reasons.push('only the selected element is known');
  } else {
    level = 'section';
    reasons.push('a part of the page');
  }
  // a bug fix or responsive request keeps its own task kind when it is not wider than the code it names
  if (['element', 'component', 'section'].includes(level) && secondary.includes('functional-bug-fix') && !selectedIsPage && elementUsable) targetFiles.push(selectedFile);
  if (elementUsable && !targetFiles.includes(selectedFile) && (selectedIsPage || ['element', 'component', 'section'].includes(level))) targetFiles.push(selectedFile);
  if (['element', 'component', 'section', 'page'].includes(level) && !targetFiles.length) targetFiles.push(pageFile);
  evidence.push(...reasons);

  // 5) the target, with the dependency results for the files it touches
  const targetList = unique(targetFiles);
  const sections = unique([focusSection, ...(intent?.target || [])].filter(Boolean));
  const effect = dependency.impact(targetList.length ? targetList : [pageFile]);
  const expected = expectedOutcome(intent, instruction);
  const levels = unique([level, ...secondary]);

  // 6) ambiguity: candidates with evidence, never a guess between different places
  const ambiguity = { unresolved: false, blocking: false, reason: null, candidates: [] };
  if (element && element.status === 'ambiguous' && element.candidates.length) {
    ambiguity.unresolved = true;
    ambiguity.reason = 'The element you selected could be several different places in the code.';
    ambiguity.candidates = element.candidates.map((item) => ({ kind: 'element', file: item.file, line: item.line, tag: item.tag, text: item.text, evidence: `${item.tag} at ${item.file}:${item.line}${item.component ? ` in ${item.component}` : ''}` }));
    ambiguity.blocking = intent?.target_ref?.kind === 'selected' || !intent;
  } else if (element && element.status === 'stale' && (intent?.target_ref?.kind === 'selected') && !named.files.length && !focusSection) {
    ambiguity.unresolved = true;
    ambiguity.reason = 'The element you selected is no longer where the preview said (the page changed since). Select it again.';
    ambiguity.candidates = [];
  }
  const multi = [...named.byName.entries()].filter(([, list]) => list.length > 1 && !list.every((path) => path === list[0]));
  if (!ambiguity.unresolved && multi.length && !selectedFile && (intent?.confidence ?? 1) < 0.5) {
    ambiguity.unresolved = true;
    ambiguity.reason = `"${multi[0][0]}" could mean more than one component.`;
    ambiguity.candidates = multi[0][1].map((path) => ({ kind: 'component', file: path, evidence: `${path}${dependency.isFrame(path) ? ' (shown on every page)' : ''}${dependency.isShared(path) ? `, used by ${dependency.pagesUsing(path).length} pages` : ''}` }));
    ambiguity.blocking = true;
  }
  if (intent && intent.ambiguity && intent.ambiguity !== 'none' && !ambiguity.unresolved) { ambiguity.unresolved = true; ambiguity.reason = intent.clarification || 'The wording of the request leaves the target open; the most likely reading was chosen.'; }

  const confidence = Math.max(0.05, Math.min(1, (intent?.confidence ?? 0.5) * (element ? (element.confidence || 0.6) * 0.4 + 0.6 : 1) * (ambiguity.blocking ? 0.6 : 1)));

  return {
    version: 1,
    level,
    levels,
    intention: expected.statement,
    intent: intent?.intent || null,
    operations: (intent?.operations || []).map((item) => item.type),
    scope: scope || null,
    source: reading?.source || (intent ? 'reading' : 'none'),
    target: {
      kind: level,
      files: targetList,
      shared: unique(sharedTargeted),
      component: elementUsable ? element.component : (named.byName.size ? [...named.byName.keys()][0] : null),
      elementId: focusSource?.elementId || element?.elementId || null,
      element: element ? { status: element.status, confidence: element.confidence, file: element.file, line: element.line, tag: element.tag || null, text: element.text || null, hierarchy: element.hierarchy, section: element.section || null, handlers: element.handlers || [], repeated: Boolean(element.repeated), dataSource: element.dataSource || null, styles: element.styles || [], usedBy: element.usedBy || [] } : null,
      sections,
      names: unique([...(intent?.target || []), ...(intent?.components || [])])
    },
    outcome: expected,
    textOnly: Boolean(intent?.text_only),
    constraints: unique([...(intent?.constraints?.notes || [])]),
    preserve: preservationOf(intent, { graph: dependency, targetFiles: targetList, element }),
    validation: validationFor(level, secondary, { hasElement: Boolean(elementUsable), repeated: Boolean(element?.repeated), intentTextOnly: Boolean(intent?.text_only) }),
    impact: { files: effect.files.slice(0, 40), pages: effect.pages.map((item) => item.name), routes: effect.routes, everyPage: effect.everyPage },
    ambiguity,
    confidence: Number(confidence.toFixed(2)),
    evidence: unique(evidence).slice(0, 14)
  };
}

/** The question for the owner when the target cannot be identified without guessing. Candidates are listed with their evidence. */
function clarificationQuestion(task) {
  if (!task?.ambiguity?.blocking) return '';
  const list = task.ambiguity.candidates.slice(0, 4).map((item, index) => `${index + 1}) ${item.evidence}`).join('; ');
  return `${task.ambiguity.reason}${list ? ` Which one do you mean? ${list}.` : ''}`;
}

module.exports = { resolveTask, clarificationQuestion, isNavigationFile, LEVELS };
