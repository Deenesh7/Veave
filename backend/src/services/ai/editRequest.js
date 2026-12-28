/**
 * The structured edit request: what the owner selected and asked, as data the editor can check, instead of plain text.
 *
 *   { projectId, page: { id, path }, sectionId, element: { id, type, path, text, className, attributes, component, source },
 *     currentSource: { file, line, column, excerpt }, request, revision: { expected, current, changed }, scope, target }
 *
 * The preview's identity of the clicked element (codeTransformer: pageId, sectionId, elementId, the exact JSX file/line/column, the
 * component path) is only a claim. It is cleaned with the same function as Template Studio's (templateTargetResolver.cleanIdentity) and
 * checked against the CURRENT files with the JSX syntax tree, and the target settles in one of four states:
 *
 *   resolved    exactly one place in the source (by the identity, or found again after the file changed: `resolvedBy`);
 *   ambiguous   the selection matches several places and nothing tells them apart: refused, with the candidates;
 *   stale       the identity no longer matches the project (file gone, another element there, nothing matching it any more): refused;
 *   unresolved  the element's source cannot be found without guessing (its words come from code, or the file does not parse): the
 *               editor goes on without a pinned element, as it did before, and the element-level scope check does not apply.
 *
 * An id that the preview did not send is never made up, and a selection is never quietly moved to another element.
 */
const astEdit = require('./astEdit');
const { cleanIdentity } = require('../templateSites/templateTargetResolver');
const { jsxName, walk } = require('../templateSites/templateDependencyGraph');

const SCOPES = ['element', 'section', 'page', 'project'];
// The edit plan's scopes (incrementalEditor.classifyEditRequest / planFromIntent) as the four scopes of an edit request.
const PLAN_SCOPE = { element: 'element', section: 'section', component: 'section', page: 'page', project: 'project', site: 'project' };
const SOURCE = /\.(?:jsx?|tsx?)$/i;

const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const cleanPath = (value) => (typeof value === 'string' ? value.replace(/^\/+/, '') : value);

/** The words a JSX element shows as written in the source (its text and string children, its descendants' too). '' when code works them out. */
function writtenText(node) {
  const parts = [];
  walk(node, (child) => {
    if (child.type === 'JSXText') parts.push(child.value);
    else if (child.type === 'JSXExpressionContainer' && astEdit.literalValue(child.expression) !== null) parts.push(astEdit.literalValue(child.expression));
    else if (child.type === 'JSXAttribute') return false; // attribute values are not shown as text
    return undefined;
  });
  return squash(parts.join(' '));
}

const classOf = (node) => {
  const attr = node.openingElement.attributes.find((item) => item.type === 'JSXAttribute' && (item.name?.name === 'className' || item.name?.name === 'class'));
  if (!attr) return '';
  return squash(attr.value?.type === 'StringLiteral' ? attr.value.value : astEdit.literalValue(attr.value?.expression) ?? '');
};
const sameClasses = (a, b) => {
  const left = squash(a).split(' ').filter((token) => token && !/^veave-/.test(token)).sort().join(' ');
  const right = squash(b).split(' ').filter((token) => token && !/^veave-/.test(token)).sort().join(' ');
  return left === right;
};

/** The well-formed identity of a project-editor selection, in Template Studio's identity shape (nothing in it is trusted yet). */
function identityOf(element = {}) {
  if (!element || typeof element !== 'object') return null;
  return cleanIdentity({
    pageId: element.pageId, sourceFile: cleanPath(element.sourceFile), sourceLine: element.sourceLine, sourceColumn: element.sourceColumn,
    componentPath: Array.isArray(element.componentPath) ? element.componentPath.map((part) => ({ id: part?.id, name: part?.name, file: cleanPath(part?.filePath || part?.file) })) : [],
    elementId: element.elementId, elementPath: Array.isArray(element.elementPath) ? element.elementPath.join(' > ') : element.elementPath,
    elementType: element.elementType || element.tagName, sectionId: element.sectionId
  });
}

const parsed = new WeakMap();
function astOf(file) {
  if (parsed.has(file)) return parsed.get(file);
  let ast = null;
  try { ast = astEdit.parseCode(file.path, file.content); } catch { ast = null; }
  parsed.set(file, ast);
  return ast;
}

const excerptAt = (content, line, before = 6, after = 10) => {
  const lines = String(content).split('\n');
  const from = Math.max(1, line - before);
  const to = Math.min(lines.length, line + after);
  return lines.slice(from - 1, to).map((text, i) => `${from + i}| ${text}`).join('\n');
};

/** The files a page renders: its route's component and everything it imports (pageDistinctness's route and import readers). */
function pageFiles(files, route) {
  if (!route) return null;
  const distinct = require('./pageDistinctness');
  // extractRoutes: `target` is the page component's file, `file` the router file that declares the route.
  const match = distinct.extractRoutes(files).find((item) => item.path === route && item.target);
  if (!match) return null;
  const byPath = new Map(files.map((file) => [file.path, file]));
  return new Set(distinct.reachableFiles(match.target, byPath, files.length));
}

/**
 * Settles the selected element against the current files. Returns
 *   { status, resolvedBy?, file?, line?, column?, tag?, kind: 'jsx' | 'data', node?, reason?, candidates? }
 */
function resolveSelection(element, files = [], { revisionChanged = false } = {}) {
  if (!element || typeof element !== 'object') return { status: 'none' };
  const sources = (files || []).filter((file) => file && SOURCE.test(file.path || '') && typeof file.content === 'string');
  const identity = identityOf(element) || {};
  const tag = String(element.tagName || identity.elementType || '').toLowerCase();
  const text = squash(element.text || element.textContent);
  const exact = Boolean(element.sourceExact && identity.sourceFile && identity.sourceLine);
  const fits = (node) => {
    const written = writtenText(node);
    // The words are only evidence when both sides have them: words worked out by code are not written in the source.
    return !(text && written && written !== text && !written.includes(text) && !text.includes(written));
  };

  // 1. The exact position the preview reported.
  if (exact) {
    const file = sources.find((candidate) => candidate.path === identity.sourceFile);
    if (!file) return { status: 'stale', reason: `The file ${identity.sourceFile} of the selected element is no longer part of the project.` };
    const ast = astOf(file);
    if (!ast) return { status: 'unresolved', reason: `${file.path} does not parse, so the selected element cannot be found in it exactly.` };
    let node = null;
    try { node = astEdit.findElement(file.path, ast, { line: identity.sourceLine, column: identity.sourceColumn, tag: /^[a-z]/.test(tag) ? tag : null }); } catch { node = null; }
    if (node && fits(node)) {
      const start = node.openingElement.loc.start;
      return { status: 'resolved', resolvedBy: revisionChanged ? 'identity-rechecked' : 'identity', kind: 'jsx', file: file.path, line: start.line, column: start.column, tag: jsxName(node.openingElement.name), node };
    }
  }

  // 2. Found again by what it is (tag, written words, classes): in the reported file first, then on the page being viewed, then anywhere.
  const scopes = [];
  if (identity.sourceFile) scopes.push(new Set([identity.sourceFile]));
  const onPage = pageFiles(sources, element.route);
  if (onPage) scopes.push(onPage);
  scopes.push(null);
  const textual = text && tag;
  for (const scope of scopes) {
    if (!textual) break;
    const inScope = sources.filter((file) => !scope || scope.has(file.path));
    let jsx = [];
    for (const file of inScope) {
      const ast = astOf(file);
      if (!ast) continue;
      for (const node of astEdit.jsxElements(ast)) {
        if (jsxName(node.openingElement.name).toLowerCase() !== tag) continue;
        if (writtenText(node) === text) jsx.push({ file, node });
      }
    }
    if (jsx.length > 1 && element.className) {
      const byClass = jsx.filter((item) => sameClasses(classOf(item.node), element.className));
      if (byClass.length) jsx = byClass;
    }
    // Words that a list draws from data: the one string in the code that holds them.
    let data = [];
    if (!jsx.length) {
      for (const file of inScope) {
        const ast = astOf(file);
        if (!ast) continue;
        for (const node of astEdit.stringLiterals(ast)) if (squash(astEdit.literalValue(node)) === text) data.push({ file, node });
      }
    }
    const found = jsx.length ? jsx : data;
    if (found.length === 1) {
      const { file, node } = found[0];
      const start = (node.openingElement || node).loc.start;
      return {
        status: 'resolved', resolvedBy: exact ? 'relocated' : (jsx.length ? 'text' : 'data'), kind: jsx.length ? 'jsx' : 'data',
        file: file.path, line: start.line, column: start.column, tag: node.openingElement ? jsxName(node.openingElement.name) : null, node
      };
    }
    if (found.length > 1) {
      return {
        status: 'ambiguous',
        reason: `The selected ${tag ? `<${tag}> ` : ''}element "${text.slice(0, 60)}" matches ${found.length} places${scope ? '' : ' in the project'} and nothing tells them apart.`,
        candidates: found.slice(0, 5).map(({ file, node }) => ({ file: file.path, line: (node.openingElement || node).loc.start.line }))
      };
    }
  }
  if (exact) return { status: 'stale', reason: `The selected <${tag || 'element'}> is no longer at ${identity.sourceFile}:${identity.sourceLine}, and it could not be found again.` };
  return { status: 'unresolved', reason: 'The source of the selected element could not be found without guessing.' };
}

// Operations that add or remove content next to the selected element: they belong to its section, not to the element alone.
const BESIDE_OPERATIONS = new Set(['add_content', 'add_section', 'remove_section']);

/** The scope of the edit and where it came from: the owner's explicit choice, else the edit plan's, else the default for a selection. */
function scopeOf(explicit, plan, element) {
  if (SCOPES.includes(explicit)) return { scope: explicit, scopeSource: 'explicit' };
  if (plan?.scope && PLAN_SCOPE[plan.scope]) {
    let scope = PLAN_SCOPE[plan.scope];
    if (scope === 'element' && (plan.nlu?.operations || []).some((op) => BESIDE_OPERATIONS.has(op))) scope = 'section';
    return { scope, scopeSource: plan.source === 'nlu' ? 'reading' : 'words' };
  }
  return { scope: element ? 'element' : 'page', scopeSource: 'default' };
}

/**
 * The structured edit request of one edit.
 *   { projectId, prompt, selectedElement, viewingRoute, revision (the preview's), currentRevision (the project's), files, plan, scope }
 */
function buildEditRequest({ projectId = null, prompt = '', selectedElement = null, viewingRoute = null, revision, currentRevision, files = [], plan = null, scope } = {}) {
  const element = selectedElement && typeof selectedElement === 'object' ? selectedElement : null;
  const identity = identityOf(element) || {};
  const expected = Number.isInteger(Number(revision ?? element?.revision)) && (revision ?? element?.revision) !== null && (revision ?? element?.revision) !== undefined ? Number(revision ?? element?.revision) : null;
  const current = Number.isInteger(Number(currentRevision)) && currentRevision !== null && currentRevision !== undefined ? Number(currentRevision) : null;
  const changed = expected !== null && current !== null && expected !== current;
  const target = element ? resolveSelection(element, files, { revisionChanged: changed }) : { status: 'none' };
  const file = target.file ? files.find((item) => item.path === target.file) : null;
  const route = element?.route || viewingRoute || null;
  const { node, ...publicTarget } = target;
  return {
    projectId: projectId ? String(projectId) : null,
    page: { id: identity.pageId || null, path: route },
    sectionId: identity.sectionId || null,
    element: element ? {
      id: identity.elementId || null, type: identity.elementType || null, path: identity.elementPath || null,
      text: squash(element.text || element.textContent).slice(0, 500) || null, className: squash(element.className) || null,
      attributes: element.attributes && typeof element.attributes === 'object' ? element.attributes : null,
      component: { id: element.componentId || null, name: element.componentName || null, file: cleanPath(element.componentFile) || null, path: identity.componentPath || [] },
      source: { file: identity.sourceFile || null, line: identity.sourceLine ?? null, column: identity.sourceColumn ?? null, exact: Boolean(element.sourceExact) }
    } : null,
    currentSource: file ? { file: file.path, line: target.line, column: target.column, excerpt: excerptAt(file.content, target.line) } : null,
    request: String(prompt || ''),
    revision: { expected, current, changed },
    ...scopeOf(scope ?? element?.editScope, plan, element),
    target: publicTarget,
    _node: node || null
  };
}

/** The refusal for a selection that cannot be settled (nothing is changed and nothing is charged). */
function assertTargetUsable(request) {
  const status = request?.target?.status;
  if (status !== 'ambiguous' && status !== 'stale') return;
  const { AIResponseValidationError } = require('../../utils/errors');
  const where = (request.target.candidates || []).map((item) => `${item.file}:${item.line}`).join(', ');
  const advice = status === 'stale'
    ? 'The project changed since the preview was loaded. Reload the preview and select the element again.'
    : `Select the element again in the preview, or say which one you mean${where ? ` (found at ${where})` : ''}.`;
  throw new AIResponseValidationError(`Clarification needed: ${request.target.reason} ${advice} No changes were made.`);
}

/**
 * The model's patches of the selected element's file, written as one AST edit when together they change only that element's own words
 * or one plain attribute value (astEdit.astOperationFor): the edit then goes through the syntax tree, which keeps the element's
 * formatting, attributes and handlers and verifies the file's imports, exports and elements afterwards. Any other change, a patch that
 * does not apply, or a target that is not one resolved JSX element leaves the operations as they were.
 * @returns {{ operations: object[], lowered: object[] }}
 */
function lowerToAst(operations, files, request) {
  const unchanged = { operations, lowered: [] };
  const target = request?.target;
  if (!Array.isArray(operations) || target?.status !== 'resolved' || target.kind !== 'jsx' || !target.file) return unchanged;
  const own = operations.filter((operation) => operation?.path === target.file);
  if (!own.length || own.some((operation) => operation.operation !== 'patch')) return unchanged;
  const file = (files || []).find((candidate) => candidate?.path === target.file);
  if (!file || typeof file.content !== 'string') return unchanged;
  const before = file.content.replace(/\r\n/g, '\n');
  let after;
  try {
    after = require('./aiProtocol').applyOperationsSafely([{ path: file.path, content: before, language: file.language }], own).files.find((candidate) => candidate.path === file.path)?.content;
  } catch { return unchanged; } // the normal apply step reports why the patch does not apply
  const found = astEdit.astOperationFor(file.path, before, after, { line: target.line, column: target.column, tag: target.tag });
  if (!found) return unchanged;
  const op = { path: file.path, operation: 'ast', ...found.op, from: 'patch' };
  const first = operations.indexOf(own[0]);
  return { operations: operations.flatMap((operation, index) => (index === first ? [op] : own.includes(operation) ? [] : [operation])), lowered: [op] };
}

module.exports = { buildEditRequest, resolveSelection, assertTargetUsable, identityOf, writtenText, pageFiles, lowerToAst, SCOPES, PLAN_SCOPE };
