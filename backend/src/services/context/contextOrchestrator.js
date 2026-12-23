/**
 * Builds the context packet of one project edit from what the job already has: the reading of the request, the files the selectors chose
 * (targetSelection) and the source ranges code search found. It makes no model call and changes nothing.
 *
 *   required   the target files and everything they import from the project. They are never dropped: a dependency that is large is shown as
 *              its outline, and when even that does not fit the model the packet is invalid and says so.
 *   optional   ranked by score, added until the allowance of this size of task is used. What is left out is listed with the reason.
 *
 * CONTEXT_PACKET = off      nothing is built
 *                  shadow   the packet is built and recorded with the job; the prompt is unchanged (default)
 *                  on       the packet also decides which read-only files the prompt shows
 */
const crypto = require('crypto');
const tokenBudget = require('./tokenBudget');
const contextPacket = require('./contextPacket');

const mode = () => { const value = String(process.env.CONTEXT_PACKET || 'shadow').toLowerCase(); return ['off', 'shadow', 'on'].includes(value) ? value : 'shadow'; };

const SOURCE = /\.(?:jsx?|tsx?|css|scss|json|html)$/i;
const NEVER = /(?:^|\/)package-lock\.json$|(?:^|\/)asset-map\.json$/;
const FULL_DEPENDENCY = 3000; // tokens: a larger dependency of a target is shown as its outline
const MIN_SCORE = 20; // below this a file has no evidence for this task
const IMPORT = /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const hashOf = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
const readable = (file) => file && file.encoding !== 'base64' && typeof file.content === 'string' && SOURCE.test(file.path) && !NEVER.test(file.path);

function importsOf(file, resolve, paths) {
  const found = new Set();
  for (const match of String(file?.content || '').matchAll(IMPORT)) {
    const path = resolve(file.path, match[1] || match[2] || '', paths);
    if (path && path !== file.path) found.add(path);
  }
  return [...found];
}

/** What a file offers without its body: imports, exports, component signatures; for CSS the selectors. */
function outlineOf(file) {
  const lines = String(file.content).split('\n');
  const keep = /\.(?:css|scss)$/i.test(file.path)
    ? lines.filter((line) => /[{]\s*$/.test(line) || /^\s*--[\w-]+\s*:/.test(line))
    : lines.filter((line) => /^\s*(?:import|export)\b/.test(line) || /^(?:async\s+)?(?:function|const|class)\s+[A-Za-z]/.test(line));
  return keep.map((line) => line.slice(0, 200)).slice(0, 120).join('\n');
}

/** Restrictions the user or the code puts on this edit, each with where it comes from. */
function constraintsOf(intent, selection) {
  const list = (intent?.constraints?.notes || []).map((text) => ({ text, source: 'user' }));
  if (intent?.constraints?.preserve_layout === true) list.push({ text: 'The layout stays as it is.', source: 'user' });
  if (intent?.constraints?.preserve_content === true) list.push({ text: 'The wording stays as it is.', source: 'user' });
  for (const text of selection.constraints || []) list.push({ text, source: 'code' });
  return list;
}

/**
 * @param {object} p
 * @param {string} p.prompt
 * @param {object|null} p.reading      result of intentUnderstandingService.understand
 * @param {object} p.selection         result of targetSelection.selectTargets
 * @param {Array}  p.targetFiles       the editable files, in the order the job uses them
 * @param {Array}  p.files             all files of the project (pictures compacted)
 * @param {Function} p.resolveImport   incrementalEditor.resolveImportPath
 * @param {number} p.fixedTokens       tokens of the prompt that are not project source (rules, attachments, research)
 */
function build({ prompt, reading = null, selection = {}, targetFiles = [], files = [], resolveImport, selectedElement = null, conversation = null, route = null, model = null, maxOutput = 12000, fixedTokens = 0, revision = null, decisions = [], project = null, evidence = null }) {
  const intent = reading?.intent || null;
  const usable = files.filter(readable);
  const byPath = new Map(usable.map((file) => [file.path, file]));
  const paths = new Set(files.map((file) => file.path));
  const targets = [...new Set(targetFiles.map((file) => file.path))].filter((path) => byPath.has(path));
  const targetSet = new Set(targets);
  const broad = /project-wide, global or page-creation/.test(selection.fallbackReason || '');
  const pageCount = targets.filter((path) => /(?:^|\/)(?:pages?|views?|screens?)\//i.test(path)).length;
  const size = tokenBudget.sizeOf({ scope: intent?.scope, broad, pages: pageCount, targets: targets.length, selectedElement: Boolean(selectedElement) });
  const budget = tokenBudget.budgetFor({ model, size, maxOutput, fixed: fixedTokens });
  const cost = (path, text) => tokenBudget.estimate(text, { kind: tokenBudget.kindOf(path), model }) + 12;

  const items = [];
  const omitted = [];
  const dependencies = [];
  let used = 0;
  const put = (path, role, form, required, score, reason, text) => {
    const tokens = cost(path, text);
    used += tokens;
    items.push({ path, role, form, required, score, tokens, reason, hash: hashOf(byPath.get(path).content), ...(form === 'outline' ? { text } : {}) });
  };

  for (const path of targets) put(path, 'target', 'full', true, 100, (selection.reasons || []).find((reason) => reason.includes(path)) || (path === selectedElement?.sourceFile ? 'holds the selected element' : 'chosen for this request'), byPath.get(path).content);

  // Everything a target imports is required: without it the model guesses at props, exports and class names.
  const needed = new Map();
  for (const path of targets) for (const dep of importsOf(byPath.get(path), resolveImport, paths)) {
    dependencies.push({ from: path, to: dep });
    if (!targetSet.has(dep) && byPath.has(dep)) needed.set(dep, [...(needed.get(dep) || []), path]);
  }
  // Small ones first, so that when room is short the large ones become outlines, not the small ones.
  const sized = [...needed].map(([path, users]) => ({ path, users, tokens: cost(path, byPath.get(path).content) })).sort((a, b) => a.tokens - b.tokens);
  for (const { path, users, tokens } of sized) {
    const whole = tokens <= FULL_DEPENDENCY && used + tokens <= budget.allowance;
    put(path, 'dependency', whole ? 'full' : 'outline', true, 80, `imported by ${users.slice(0, 3).join(', ')}`, whole ? byPath.get(path).content : outlineOf(byPath.get(path)));
  }
  const requiredPaths = [...targets, ...needed.keys()];

  // Optional context: evidence only, best first.
  const scores = new Map();
  const suggest = (path, score, reason) => { if (byPath.has(path) && !targetSet.has(path) && !needed.has(path) && score > (scores.get(path)?.score || 0)) scores.set(path, { score, reason }); };
  for (const path of selection.readOnly || []) suggest(path, 60, 'found with the target by the selectors');
  for (const block of selection.blocks || []) suggest(block.path, 50, block.why || 'found by code search');
  // The files that USE a target matter when the change reaches several of them; for one part of a page they only cost tokens.
  if (size === 'site' || size === 'pages') for (const file of usable) for (const dep of importsOf(file, resolveImport, paths)) if (targetSet.has(dep)) suggest(file.path, /(?:^|\/)App\.[jt]sx?$/.test(file.path) ? 45 : 40, `uses ${dep}`);
  if (/colou?r|background|theme|font|style|design|look|redesign/i.test(`${prompt} ${intent?.normalized_instruction || ''}`)) { suggest('tailwind.config.js', 30, 'design tokens'); suggest('src/index.css', 30, 'global styles and design tokens'); }
  if (broad || size === 'site' || size === 'pages') for (const path of [...needed.keys()]) for (const dep of importsOf(byPath.get(path), resolveImport, paths)) suggest(dep, 35, `needed by ${path}`);
  if (broad) for (const file of usable) if (/^src\//.test(file.path)) suggest(file.path, 25, 'the request is about the whole project');
  const ranked = [...scores].map(([path, item]) => ({ path, ...item })).filter((item) => item.score >= MIN_SCORE).sort((a, b) => b.score - a.score || byPath.get(a.path).content.length - byPath.get(b.path).content.length || a.path.localeCompare(b.path));
  for (const { path, score, reason } of ranked) {
    const tokens = cost(path, byPath.get(path).content);
    if (used + tokens > budget.allowance) { omitted.push({ path, tokens, score, reason: `over the allowance; ${reason}` }); continue; }
    put(path, 'related', 'full', false, score, reason, byPath.get(path).content);
  }

  const history = require('../ai/incrementalEditor').conversationHistory(conversation, 6);
  const packet = {
    version: contextPacket.VERSION,
    task: { request: String(prompt || ''), meaning: intent?.normalized_instruction || '', intent: intent?.intent || null, scope: intent?.scope || null, operations: (intent?.operations || []).map((item) => item.type), language: intent?.language || null, readBy: reading?.source || 'none', confidence: intent?.confidence ?? null },
    target: { route, files: targets, reasons: selection.reasons || [], chosenBy: selection.source || 'heuristic' },
    selectedElement: selectedElement ? { file: selectedElement.sourceFile || null, line: selectedElement.sourceLine || null, tag: selectedElement.tagName || null, text: String(selectedElement.text || '').slice(0, 200) } : null,
    files: items, dependencies, requiredPaths,
    constraints: constraintsOf(intent, selection),
    projectMemory: project ? { name: project.name || '', description: String(project.description || '').slice(0, 300) } : null,
    decisions: decisions.map((item) => ({ id: String(item._id), version: item.version, text: item.meaning || item.text, about: item.about || '', source: 'user', since: item.createdAt })),
    facts: contextPacket.factsOf(evidence),
    conversation: history.map((turn) => ({ request: turn.instruction, changed: turn.changedPaths })),
    omitted, revision: { project: revision, files: hashOf(usable.map((file) => `${file.path}:${hashOf(file.content)}`).sort().join('\n')) },
    budget: { ...budget, used, byRole: Object.fromEntries(['target', 'dependency', 'related'].map((role) => [role, items.filter((item) => item.role === role).reduce((sum, item) => sum + item.tokens, 0)])) }
  };
  packet.metrics = {
    dependencyCoverage: needed.size ? items.filter((item) => item.role === 'dependency').length / needed.size : 1,
    dependenciesInFull: needed.size ? items.filter((item) => item.role === 'dependency' && item.form === 'full').length / needed.size : 1,
    filesShown: items.length, filesInProject: usable.length
  };
  packet.problems = contextPacket.validate(packet);
  return packet;
}

/** How the packet decides the prompt (mode "on"): the read-only files in full, the outlines of large ones, and what was left out. */
function promptContext(packet) {
  const extra = packet.files.filter((file) => file.role !== 'target');
  return {
    readOnlyPaths: extra.filter((file) => file.form === 'full').map((file) => file.path),
    outlines: extra.filter((file) => file.form === 'outline').map(({ path, text, reason }) => ({ path, text, reason })),
    notShown: packet.omitted.map((item) => item.path),
    maxContextChars: packet.budget.hard * 3 // the packet has checked the size in tokens; the builder's own character limit must not cut again
  };
}

/** Files whose content is no longer what the packet was built from. */
const staleFiles = (packet, files) => { const now = new Map(files.filter(readable).map((file) => [file.path, hashOf(file.content)])); return packet.files.filter((file) => now.get(file.path) !== file.hash).map((file) => file.path); };

module.exports = { mode, build, promptContext, staleFiles, importsOf };
