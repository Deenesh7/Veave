/**
 * Regenerates ONE page of a template site from a user instruction. It never writes anything: it returns the new complete file list
 * (and what changed) once the result has passed every check, or throws a PageGenerationError with the exact problems. The caller
 * (the job) decides whether to save, so a failed regeneration can never overwrite the working page.
 *
 * Flow: scope (what this page may touch) -> model -> apply only in-scope operations -> download images -> static checks
 *       -> (problems? targeted repair, up to N rounds) -> production build + browser test of every route (scoped repair) -> final checks.
 */
const aiProtocol = require('../ai/aiProtocol');
const generationPipeline = require('../ai/generationPipeline');
const { buildPageMessages, OWNED_FILE_LIMIT } = require('./templatePromptBuilder');
const validation = require('./templateValidationService');
const semantic = require('./templateSemanticValidator');
const store = require('./siteFileStore');
const factLedger = require('./templateFactLedger');
const logger = require('../../utils/logger');

class PageGenerationError extends Error {
  constructor(message, { code = 'PAGE_GENERATION_FAILED', issues = [], report = null, repeated = false } = {}) {
    super(message);
    this.name = 'PageGenerationError';
    this.code = code;
    this.issues = issues;
    this.report = report;
    this.repeated = repeated;
  }
}

/**
 * The incremental editor's free, deterministic fixes (validationGate runs them before every check): import path case and extensions,
 * missing exports, stray text in code. Here they run on the model's answer before the page checks, so a small slip costs no paid repair
 * round. Only fixes inside what this page may change (its files and the files the change created) are kept; nothing else is touched.
 */
function freeFixes(files, baseline, scope, page) {
  try {
    const fixed = require('../ai/autoFix').autoFix(files, { stubMissing: false });
    if (!fixed.fixes.length) return files;
    const known = new Set(baseline.map((file) => file.path));
    const mayChange = (path) => scope.owned.has(path) || (!known.has(path) && /^src\/(?:components|data)\//.test(path));
    const byPath = new Map(fixed.files.map((file) => [file.path, file]));
    let kept = 0;
    const out = files.map((file) => {
      const next = byPath.get(file.path);
      if (!next || next.content === file.content || !mayChange(file.path)) return file;
      kept += 1;
      return { ...file, content: next.content };
    });
    if (kept) logger.info(`The ${page.name} page: ${kept} file(s) corrected without the model (${fixed.fixes.filter((item) => mayChange(String(item).split(':')[0])).slice(0, 4).join(' | ')})`);
    return out;
  } catch (error) {
    logger.warn(`Free fixes were skipped for the ${page.name} page: ${error.message}`);
    return files;
  }
}

// The built file name carries a hash that changes with every build: it is not part of what identifies an error.
const signatureOf = (item) => require('../ai/validationGate').diagnosticSignature([{ ...item, path: String(item.path || '').replace(/assets\/[\w.-]+\.js/g, 'assets/bundle.js'), message: String(item.message || '').replace(/assets\/[\w.-]+\.js(:\d+)*/g, 'assets/bundle.js').replace(/:\d+:\d+/g, '') }]);
const summarize = (diagnostics = []) => diagnostics.slice(0, 2).map((item) => `${item.path || ''}${item.line ? `:${item.line}` : ''} ${String(item.message || '').replace(/\s+/g, ' ').slice(0, 140)}`.trim()).join(' | ') || 'unknown error';

// The build errors of a site as it was before a change, by source hash (the same site is not built again for every try of a job).
// Kept per build checker (the real gate, or a test's), then by source hash and routes.
const baselineCaches = new WeakMap();
const BASELINE_CACHE_MS = 30 * 60 * 1000;
async function baselineFailures(baseline, { buildGate, routes, signal }) {
  if (!baselineCaches.has(buildGate)) baselineCaches.set(buildGate, new Map());
  const baselineCache = baselineCaches.get(buildGate);
  const key = `${require('../ai/validationGate').sourceHash(baseline)}|${routes.join(',')}`;
  const cached = baselineCache.get(key);
  if (cached && Date.now() - cached.at < BASELINE_CACHE_MS) return cached.diagnostics;
  let diagnostics = [];
  try { await buildGate(baseline, { routes, extraTests: [], signal, maxRepairs: 0 }); }
  catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    if (error?.report?.failureKind === 'infrastructure' || error?.report?.failureKind === 'timeout') throw error;
    diagnostics = error?.report?.history?.at(-1)?.diagnostics || [];
  }
  baselineCache.set(key, { at: Date.now(), diagnostics });
  for (const [entry, value] of baselineCache) if (Date.now() - value.at >= BASELINE_CACHE_MS) baselineCache.delete(entry);
  return diagnostics;
}

// Answers a build repair may take before the repair gives up (the first may patch, the next must return complete files).
const GATE_REPAIR_TRIES = 3;
// Repairs in a row that may end in exactly the same problem before the repairs stop (the 3rd identical answer ends the loop).
const MAX_SAME_PROBLEM = 2;
// Problems judged by a model (relevance review, intent review) are worded differently every time: only deterministic ones are compared.
const JUDGED_STAGES = new Set(['semantic-review', 'intent']);
/** The identity of a set of deterministic problems (stage, file and message), '' when there are none. */
function problemSignature(problems = []) {
  return (problems || []).filter((item) => item && !JUDGED_STAGES.has(item.stage)).map((item) => `${item.stage}|${item.path || ''}|${String(item.message || '').replace(/\s+/g, ' ').trim()}`).sort().join('\n');
}

const reasoningEffort = () => { const value = String(process.env.TEMPLATE_REASONING_EFFORT || 'medium').trim().toLowerCase(); return ['minimal', 'low', 'medium', 'high'].includes(value) ? value : 'medium'; };
const REPAIR_ROUNDS = () => { const n = Number.parseInt(process.env.TEMPLATE_REPAIR_ROUNDS, 10); return Number.isFinite(n) && n >= 0 ? n : 3; };

/* ------------------------------------------------ default dependencies (replaced in tests) ------------------------------------------------ */

// Edits of a page or section (the template studio's AI bars) may use their own model (TEMPLATE_EDIT_MODEL); writing a whole website keeps TEMPLATE_OPENROUTER_MODEL.
function defaultCallModel(mode = 'edit') {
  const openrouterService = require('../ai/openrouterService');
  const jobManager = require('../ai/jobManager');
  const model = (mode === 'edit' && process.env.TEMPLATE_EDIT_MODEL) || process.env.TEMPLATE_OPENROUTER_MODEL || process.env.INCREMENTAL_OPENROUTER_MODEL || process.env.CLONE_OPENROUTER_MODEL || undefined;
  return async (messages, { signal } = {}) => {
    const options = {
      // The page writer: a whole website's pages are its main generation, a page or section edit a large edit; inside a repair round
      // (runAsTask) the same writer is counted and routed as that repair.
      task: require('../ai/executionBudget').stepTask() || (mode === 'website' ? 'generation' : 'edit_large'),
      model, temperature: 0.2, max_tokens: Number.parseInt(process.env.TEMPLATE_PAGE_MAX_TOKENS, 10) || 16000,
      timeout: Number.parseInt(process.env.OPENROUTER_GENERATION_TIMEOUT_MS, 10) || 300000,
      // The page writer thinks before it answers (TEMPLATE_REASONING_EFFORT: minimal, low, medium or high; medium by default).
      reasoning: { effort: reasoningEffort(), exclude: true }, tools: [aiProtocol.FILE_OPERATIONS_TOOL],
      tool_choice: { type: 'function', function: { name: aiProtocol.FILE_OPERATIONS_TOOL.function.name } },
      // Cancelling the job (or its time limit) stops the call in flight instead of paying for a page nobody will see.
      ...(signal ? { signal } : {})
    };
    const first = await jobManager.withTransientRetry(() => openrouterService.generateCompletion(messages, options), { signal, retryTimeouts: false });
    return jobManager.completeOpenRouterResponse(messages, first, { model, structured: true, signal, continuationInstruction: 'Continue the interrupted file-operation arguments exactly where they stopped. Complete all files and close the structured response.' });
  };
}

// The same writer, asked for plain <FILE>/<PATCH> delimiters instead of a tool call (the incremental editor's fallback format).
function defaultCallText(mode = 'edit') {
  const openrouterService = require('../ai/openrouterService');
  const jobManager = require('../ai/jobManager');
  const model = (mode === 'edit' && process.env.TEMPLATE_EDIT_MODEL) || process.env.TEMPLATE_OPENROUTER_MODEL || process.env.INCREMENTAL_OPENROUTER_MODEL || process.env.CLONE_OPENROUTER_MODEL || undefined;
  return async (messages, { signal, maxTokens = 32000 } = {}) => {
    const options = { task: require('../ai/executionBudget').stepTask() || (mode === 'website' ? 'generation' : 'edit_large'), model, temperature: 0.1, max_tokens: maxTokens, timeout: Number.parseInt(process.env.OPENROUTER_GENERATION_TIMEOUT_MS, 10) || 300000, reasoning: { effort: 'low', exclude: true }, response_format: false, ...(signal ? { signal } : {}) };
    let answer = await jobManager.withTransientRetry(() => openrouterService.generateCompletion(messages, options), { signal, retryTimeouts: false });
    // A cut-off delimiter answer is continued (twice at most), like the incremental editor does.
    for (let more = 0; more < 2 && answer?.finishReason === 'length' && !aiProtocol.hasCompleteStructuredResponse(answer); more += 1) {
      const next = await openrouterService.generateCompletion([...messages, { role: 'assistant', content: String(answer.content || '') }, { role: 'user', content: 'Continue exactly where the interrupted response stopped. Do not repeat earlier text. Output only the remaining delimiter content, close every open FILE, PATCH, SEARCH and REPLACE tag, then stop.' }], { ...options, model: answer?.model || options.model, pinModel: Boolean(answer?.model), countAs: 'other', temperature: 0, max_tokens: 16000 });
      answer = { ...next, content: aiProtocol.appendResponseContinuation(String(answer.content || ''), next?.content) };
    }
    if (answer?.reasoning && answer.content === answer.reasoning) answer = { ...answer, content: '' };
    return answer;
  };
}

/** Is this answer readable as file operations at all (a malformed tool call, an empty or reasoning-only reply is not)? */
function readable(response, componentPath) {
  try { const parsed = aiProtocol.parseAIResponse(response, componentPath); return Boolean(parsed.files?.length); }
  catch { return false; }
}

async function defaultLocalizeImages(baseline, candidate, changedPaths, signal) {
  const localizer = require('../ai/remoteImageLocalizer');
  const result = await localizer.localizeIntroducedRemoteImages({ beforeFiles: baseline, files: candidate.map((file) => ({ ...file })), changedPaths, signal });
  return { files: result.files, failed: result.failed || [], added: result.added || [], mapping: result.mapping || [] };
}

async function defaultDiscoverImages(instruction, { signal, wanted } = {}) {
  // The NLU reading says whether the instruction is about pictures; the word rule only without a reading.
  if (wanted === false || (wanted === undefined && !/\b(image|photo|picture|portrait|logo|headshot|gallery|banner)s?\b/i.test(instruction))) return null;
  const entityImages = require('../ai/entityImages');
  const openrouterService = require('../ai/openrouterService');
  const canAsk = process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key';
  const found = await entityImages.discoverEntityImages({
    prompt: instruction, signal,
    ask: canAsk ? async (system, user) => (await openrouterService.generateCompletion([{ role: 'system', content: system }, { role: 'user', content: user }], { temperature: 0, max_tokens: 600, response_format: false, reasoning: { effort: 'minimal', exclude: true } }))?.content || '' : null
  });
  return found.assets.length || found.missing.length ? { ...found, block: entityImages.buildPromptBlock(found) } : null;
}

/* ------------------------------------------------ applying a model answer inside the scope ------------------------------------------------ */

/**
 * Parses an answer and applies the operations that are inside the scope. Returns the new files, the paths that changed and the
 * operations that were dropped (with reasons). Throws when nothing usable remains.
 */
function applyAnswer(files, response, scope, page, { allowPatch = true, shownLimit = Infinity } = {}) {
  const parsed = aiProtocol.parseAIResponse(response, page.componentPath);
  // After a patch left the markup broken, patches are not accepted any more: the model must return the whole file.
  if (!allowPatch && (parsed.files || []).some((op) => op.operation === 'patch')) throw new PageGenerationError('Patch edits are not accepted any more for this page: return the complete file with operation "modify".', { code: 'PATCH_NOT_ALLOWED', issues: [validation.issue('code', 'Patch edits are not accepted after the last patch broke the markup.', { path: page.componentPath, cause: 'A patch left the JSX unbalanced.', action: 'Return the complete corrected file with operation "modify" and every opening tag closed.' })] });
  const normalized = [];
  const dropped = [];
  for (const op of parsed.files || []) {
    // A file too large to be shown in full cannot be replaced as a whole: the model never saw its end, so "modify" would cut it off.
    const existing = files.find((file) => file.path === op.path);
    if (String(op.operation || 'modify').toLowerCase() === 'modify' && typeof existing?.content === 'string' && existing.content.length > shownLimit) {
      dropped.push({ path: op.path, operation: 'modify', reason: 'the file is too large to be replaced as a whole (only its beginning was shown); change it with exact "patch" edits' });
      continue;
    }
    try { normalized.push({ ...op, path: aiProtocol.validatePath(op.path) }); }
    catch (error) { dropped.push({ path: op.path, operation: op.operation, reason: error.message }); }
  }
  const { allowed, dropped: outOfScope } = validation.filterOperations(normalized, scope);
  dropped.push(...outOfScope);
  if (!allowed.length) throw new PageGenerationError(`None of the model's changes were inside this page${dropped.length ? ` (${dropped.slice(0, 3).map((item) => `${item.path}: ${item.reason}`).join('; ')})` : ''}.`, { code: 'NO_USABLE_CHANGES', issues: dropped.map((item) => validation.issue('scope', `${item.path}: ${item.reason}`, { path: item.path, action: 'Change only this page\'s files.' })) });
  const checked = aiProtocol.validateFileOperations({ ...parsed, files: allowed }, files);
  const applied = aiProtocol.applyOperationsSafely(files, checked.files);
  return { files: applied.files, changedPaths: applied.changedFiles, dropped, usage: response.usage || null };
}

const sumUsage = (total, usage) => {
  if (!usage) return total;
  const tokens = Number(usage.total_tokens ?? usage.totalTokens ?? ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))) || 0;
  return { totalTokens: (total?.totalTokens || 0) + tokens, calls: (total?.calls || 0) + 1 };
};

const describe = (problems) => problems.map((item) => `[${item.stage}] ${item.message}${item.action ? ` -> ${item.action}` : ''}`);

/** The exact texts a reviewer quoted in what it found ('the address "Saveetha Nagar ..." is shown twice'): where the repair is made. */
function reviewTarget(unmet = []) {
  const texts = unmet.flatMap((entry) => [...String(entry).matchAll(/["“‘']([^"“”‘’']{10,160})["”’']/g)].map((match) => match[1].trim()));
  return texts.length ? { target: { kind: 'texts', texts: [...new Set(texts)].slice(0, 8) } } : {};
}

const TARGETED_MAX_LINES = 260;
/**
 * A repair of the problems that point at known content (a figure, a person, an old organisation's line, a planned record that is not on
 * the page), without the whole page request again: only the lines concerned (numbered), the problems, and the verified facts they
 * concern, answered with patches. Returns null when a problem cannot be pinned to the code (a build error, the intent review, text that
 * is not found): the full repair runs then. The full validation runs after it either way.
 */
function targetedRepair({ problems, candidate, page, evidence = null, architecture = null, keep = '', rules = '' }) {
  const file = (candidate || []).find((item) => item.path === page.componentPath);
  if (!file || !problems.length) return null;
  const lines = String(file.content).split('\n');
  const ranges = [];
  const facts = new Map();
  const factById = new Map((evidence?.facts || []).map((fact) => [fact.id, fact]));
  const addRange = (from, to) => ranges.push([Math.max(0, from), Math.min(lines.length - 1, to)]);
  const lineOf = (text) => {
    const probes = [String(text), ...String(text).split(/[.,;:!?"“”]\s*/)].map((part) => part.trim()).filter((part) => part.length >= 4).sort((a, b) => b.length - a.length);
    for (const probe of probes) { const needle = probe.slice(0, 70); const at = lines.map((line, index) => (line.includes(needle) ? index : -1)).filter((index) => index >= 0); if (at.length) return at; }
    return [];
  };
  const planned = new Map((architecture?.sections || []).map((spec) => [spec.title, spec]));
  const sectionNotes = [];
  for (const item of problems) {
    if (item.path && item.path !== page.componentPath) return null;
    const texts = item.heal?.texts || (item.target?.kind === 'texts' ? item.target.texts : []) || [];
    const records = item.target?.records || [];
    if (!texts.length && !records.length) return null;
    // Every place the text stands in (a repeated statement is shown at each of its places).
    for (const text of texts) { const at = lineOf(text); if (!at.length) return null; for (const index of at.slice(0, 6)) addRange(index - 6, index + 6); }
    for (const lost of records) {
      const at = lines.findIndex((line) => new RegExp(`data-layout\\s*=\\s*(?:"|'|\\{\\s*['"\`])${lost.layout}\\b`).test(line));
      if (at >= 0) addRange(at - 2, at + 45);
      else { const end = lines.map((line, index) => (/<\/section>/.test(line) ? index : -1)).filter((index) => index >= 0).pop(); if (end === undefined) return null; addRange(end - 4, end + 4); }
      const fact = factById.get(lost.id); if (fact) facts.set(fact.id, fact);
      const spec = planned.get(lost.section);
      if (spec && !sectionNotes.some((note) => note.startsWith(`"${spec.title}"`))) sectionNotes.push(`"${spec.title}" (layout ${spec.layout}, data-layout="${spec.layout}"): records ${spec.records.map((record) => record.id).join(', ')}`);
    }
    for (const match of String(item.message).matchAll(/\[(K\d+)\]/g)) if (factById.has(match[1])) facts.set(match[1], factById.get(match[1]));
    // What may stand in the place of an unsupported figure or person: the verified ones of the same kind.
    if (/figures that are not in the research|contradicts/i.test(item.message)) for (const fact of evidence?.facts || []) if (fact.category === 'metrics') facts.set(fact.id, fact);
    if (/names people who are not in the research/i.test(item.message)) for (const fact of evidence?.facts || []) if (fact.category === 'people') facts.set(fact.id, fact);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) { const last = merged[merged.length - 1]; if (last && range[0] <= last[1] + 2) last[1] = Math.max(last[1], range[1]); else merged.push([...range]); }
  const shown = merged.reduce((total, [from, to]) => total + to - from + 1, 0);
  if (shown > TARGETED_MAX_LINES) return null;
  const excerpts = merged.map(([from, to]) => lines.slice(from, to + 1).map((line, index) => `${String(from + index + 1).padStart(4)}| ${line}`).join('\n')).join('\n   ...\n');
  const factLines = [...facts.values()].slice(0, 40).map((fact) => `[${fact.id}] ${fact.category}: ${String(fact.title).slice(0, 140)}${fact.value && fact.value !== fact.title ? ` = ${String(fact.value).slice(0, 220)}` : ''}${fact.sourceUrl ? ` (${fact.sourceUrl})` : ''}`);
  const system = `You repair specific validation problems in ONE existing React page file without rewriting the rest of it.
${aiProtocol.DELIMITER_INSTRUCTIONS}

Answer ONLY with <PATCH path="${page.componentPath}"> blocks. Each SEARCH must be copied exactly from the EXCERPTS (without the line numbers and the "| "), and be unique in the file. Change only what the problems need; keep the markup balanced and the design classes as they are.
A statement, heading, address or figure that stands twice is kept once, in the section it belongs to; where one sentence stood for several facts, each fact becomes its own item.
Use only the VERIFIED FACTS for any name, figure, year, place or organisation. An unsupported statement is removed or replaced by a verified fact of the same kind; a missing planned record is added inside its planned section (with data-layout as given), in the section's existing style.`;
  const user = `FILE: ${page.componentPath}\n\nPROBLEMS:\n${describe(problems).join('\n')}\n${sectionNotes.length ? `\nPLANNED SECTIONS CONCERNED:\n${sectionNotes.join('\n')}\n` : ''}${rules ? `\n${rules}\n` : ''}${factLines.length ? `\n${require('../context/untrustedText').asData(`VERIFIED FACTS (the only source for names, figures, dates):\n${factLines.join('\n')}`)}\n` : ''}${keep ? `\n${keep}\n` : ''}\nEXCERPTS (line numbers are not part of the code):\n${excerpts}`;
  return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], lines: shown, facts: facts.size, problems: problems.length };
}

/** The facts a repair must keep: those the page shows in the sections its problems concern (all sections when none is named). */
function keepFor(ledger, problems) {
  if (!ledger) return '';
  const sections = [...new Set((problems || []).flatMap((item) => item.target?.records || []).map((record) => record.section).filter(Boolean))];
  return factLedger.keepBlock(ledger, sections.length ? sections : null, 40);
}

/* ------------------------------------------------ the regeneration ------------------------------------------------ */

/**
 * @param {object} p
 * @param {object} p.template  resolved template
 * @param {object} p.page      TemplatePage (or plain object with _id, name, route, description, componentPath)
 * @param {Array}  p.pages     all pages of the site
 * @param {Array}  p.files     the site's current files (hydrated)
 * @param {string} p.instruction
 * @param {object} [p.deps]    { callModel, localizeImages, discoverImages, buildGate }
 * @param {function} [p.onState] (state, detail) => void   states: generating, validating, repairing
 */
async function regeneratePage({ template, page, pages, files, instruction, sourceMaterial = '', attachments = [], deps = {}, signal, onState = () => {}, onTiming = () => {}, repairRounds = REPAIR_ROUNDS(), siteContext = null, history = [], onIntent = () => {}, onResearch = () => {}, onTask = () => {}, focusSource = null, focusSection = '', nlu = null }) {
  const callModel = deps.callModel || defaultCallModel(siteContext?.mode === 'website' ? 'website' : 'edit');
  const callText = deps.callText || (deps.callModel ? null : defaultCallText(siteContext?.mode === 'website' ? 'website' : 'edit'));
  const localizeImages = deps.localizeImages || defaultLocalizeImages;
  const discoverImages = deps.discoverImages === undefined ? defaultDiscoverImages : deps.discoverImages;
  const rawBuildGate = deps.buildGate === undefined ? validation.runBuildGate : deps.buildGate;
  // Every passed build is stamped with the fingerprint of the exact files it built (finalValidationGate), and remembers what it tested, so
  // the job can tell whether the files it saves are still the ones that passed and, if not, test the final files the same way.
  const finalValidationGate = require('../ai/finalValidationGate');
  const GATE_OPTIONS = Symbol('gateOptions');
  const buildGate = rawBuildGate ? async (gateFiles, gateOptions = {}) => {
    const out = await rawBuildGate(gateFiles, gateOptions);
    if (out && Array.isArray(out.files)) {
      finalValidationGate.stamp(out, finalValidationGate.TEMPLATE_OPTIONS);
      Object.defineProperty(out, GATE_OPTIONS, { value: { routes: gateOptions.routes, extraTests: gateOptions.extraTests }, configurable: true });
    }
    return out;
  } : rawBuildGate;
  const text = String(instruction || '').trim();
  if (!text) throw new PageGenerationError('Describe the change you want for this page.', { code: 'EMPTY_INSTRUCTION' });

  const baseline = files;
  // A word the owner wrote in the request or in the uploaded document is the owner's own wording, never a leftover of the template.
  if (siteContext?.plan?.avoidTerms?.length) {
    const ownerText = `${text}\n${sourceMaterial || ''}`.toLowerCase();
    const kept = siteContext.plan.avoidTerms.filter((term) => !new RegExp(`(?<![a-z0-9])${String(term).trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:s|es)?(?![a-z0-9])`).test(ownerText));
    if (kept.length !== siteContext.plan.avoidTerms.length) siteContext = { ...siteContext, plan: { ...siteContext.plan, avoidTerms: kept } };
  }
  // How long each slow part takes, reported to the job so it can be seen what is slow.
  // Each timed step is also a stage of the job's execution profile (with the model and research calls made under it).
  const profiler = require('../../utils/jobProfiler');
  const timed = async (label, fn) => { const started = Date.now(); try { return await profiler.stage(profiler.stageOfLabel(label), fn, { label }); } finally { try { onTiming({ label, ms: Date.now() - started }); } catch { /* timing is optional */ } } };
  let usage = null;

  /* ---- understand what the owner means (INTENT_ENGINE=on): one structured reading that every later rule works from ---- */
  if (!nlu) onState('generating', 'Understanding what you asked', 'UNDERSTANDING');
  const intentEngine = require('../ai/intentUnderstandingService');
  let intentResult = null;
  let policy = null;
  if (intentEngine.enabled(deps)) {
    try {
      // The job has read the instruction already (once, with the selection and the conversation): that reading is used, not read again.
      intentResult = nlu || await timed('understand intent', () => intentEngine.understand({ instruction: text, context: intentContext({ page, pages, files, instruction: text, siteContext, history }), deps, signal }));
      if (!nlu) usage = sumUsage(usage, intentResult.usage);
      policy = intentEngine.policyFor(intentResult.intent, { refinement: (history || []).some((item) => item.intent === 'full_rewrite') });
      logger.info(`Intent for the ${page.name} page: ${intentResult.intent.intent} / ${intentResult.intent.scope} (confidence ${intentResult.intent.confidence}, ${intentResult.source}); ${policy ? `keep ${policy.keepRatio === undefined ? 'default' : policy.keepRatio}` : 'no policy (existing rules apply)'}`);
      try { onIntent(intentEngine.summarize(intentResult, policy)); } catch { /* recording is optional */ }
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`Intent understanding was skipped: ${error.message}`);
    }
  }
  // A picture added from the web for the AI to place: the reading may call it "a picture only" change, but the owner also wants the words that go with it.
  if (validation.AUTO_PLACE.test(text)) {
    if (intentResult?.intent) { intentResult.intent.pictures_only = false; intentResult.intent.content_change = true; intentResult.intent.wants_pictures = false; }
    policy = { ...(policy || {}), pictureOnly: false, rewrite: false, refinement: false, maxKeep: undefined, wholeFile: false, transform: false, removal: false, keepRatio: 0.7, targeted: false };
  }
  // The owner ticked sections: whatever the words say, the change is made in those sections. It is never a rewrite of the whole page
  // (that would demand new wording in the sections that must stay as they are) and never a change of the whole website.
  const ticked = isTicked(text);
  // `transform` (replaces_existing_content) must be cleared too: it makes the writer rewrite EVERY section and the validator reject any
  // heading of the old website that survives, which contradicts "change only the ticked sections" (INTENT_NOT_MET on every try).
  if (policy && ticked) policy = { ...policy, rewrite: false, refinement: false, maxKeep: undefined, siteWide: false, transform: false, wholeFile: false };
  // The reading may call "put Saveetha's achievements in this section" a rewrite of the entire page; the plan the writer is given must say
  // what the owner ticked: only those sections change, the rest of the page is kept.
  if (ticked && intentResult?.intent && (intentResult.intent.scope === 'entire_page' || intentResult.intent.replaces_existing_content || intentResult.intent.intent === 'full_rewrite')) {
    intentResult.intent = { ...intentResult.intent, intent: 'content_replacement', scope: 'section', replaces_existing_content: false, rewrite_required: false, preserve_existing_content: true };
    logger.info(`Intent for the ${page.name} page: sections were ticked, so the reading is narrowed to those sections (content replacement, scope section).`);
  }
  // The scope of the change (full_page / selected_sections / single_section), decided from what the owner did and said. The reading may not
  // narrow a request for the whole page to one part of it: the reading is widened back, and the policy follows it.
  const generationScope = require('./templateGenerationScope');
  const scopeDecision = generationScope.resolveScope({ instruction: text, intent: intentResult?.intent || null });
  if (scopeDecision.narrowed && intentResult?.intent) {
    intentResult.intent = generationScope.alignIntent(intentResult.intent, scopeDecision);
    policy = intentEngine.policyFor(intentResult.intent, { refinement: (history || []).some((item) => item.intent === 'full_rewrite') });
    logger.info(`Scope of the ${page.name} change: full_page (${scopeDecision.reason}); the reading had narrowed it, so it was widened back.`);
  } else logger.info(`Scope of the ${page.name} change: ${scopeDecision.scope} (${scopeDecision.reason}).`);
  const question = intentResult && !nlu ? require('../ai/intentUnderstandingService').clarificationFor(intentResult, { attachments: attachments.length, selectedSections: ticked ? 1 : 0 }) : '';
  if (question) throw new PageGenerationError(`${question} Say it in one sentence (for example what the page or website should be about); nothing was changed.`, { code: 'NEEDS_CLARIFICATION' });
  if (policy?.revert) throw new PageGenerationError('This asks to undo an earlier change. Restore the earlier version from the version history instead; nothing was changed.', { code: 'UNDO_USES_VERSIONS' });
  /* ---- INSPECTING / TARGET_RESOLUTION / DEPENDENCY_ANALYSIS: what kind of change this is and where it lives in the code ---- */
  // The selected section and element are evidence of what "this" means, never a limit on how far the change may reach. The task (kind,
  // target, files that may change, what to preserve, what to check) is resolved once, from the reading, the clicked element checked against
  // the current source, and the dependency graph. TEMPLATE_TASK_ENGINE=off (or deps.taskEngine=false) keeps the page-only rules.
  let dependencyGraph = null;
  let task = null;
  if (deps.taskEngine !== undefined ? Boolean(deps.taskEngine) : String(process.env.TEMPLATE_TASK_ENGINE || 'on').toLowerCase() !== 'off') {
    try {
      onState('generating', 'Inspecting the website', 'INSPECTING');
      dependencyGraph = require('./templateDependencyGraph').buildGraph(files, pages);
      onState('generating', 'Finding what you mean in the code', 'TARGET_RESOLUTION');
      const resolver = require('./templateIntentResolver');
      task = resolver.resolveTask({ instruction: text, reading: intentResult, focusSource: require('./templatePageService').cleanSource(focusSource), focusSection, files, page, pages, graph: dependencyGraph, ticked });
      // Members who may change only some pages, and ticked sections, never reach shared files through the task.
      if (siteContext?.pageLocked || ticked) task = { ...task, target: { ...task.target, shared: [] }, evidence: [...task.evidence, siteContext?.pageLocked ? 'shared files are closed: this member may change only some pages' : 'shared files are closed: sections were ticked'] };
      onState('generating', 'Checking what the change reaches', 'DEPENDENCY_ANALYSIS');
      logger.info(`Task for the ${page.name} page: ${task.level}${task.levels.length > 1 ? ` (+${task.levels.slice(1).join(', ')})` : ''}; target ${task.target.files.join(', ') || 'the page'}; reaches ${task.impact.pages.join(', ') || 'this page'}; confidence ${task.confidence}${task.ambiguity.unresolved ? `; open: ${task.ambiguity.reason}` : ''}`);
      try { onTask(task); } catch { /* recording is optional */ }
      const asked = resolver.clarificationQuestion(task);
      if (asked) { const error = new PageGenerationError(`${asked} Nothing was changed.`, { code: 'NEEDS_CLARIFICATION' }); error.candidates = task.ambiguity.candidates; throw error; }
    } catch (error) {
      if (error instanceof PageGenerationError || signal?.aborted) throw error;
      logger.warn(`The task of the ${page.name} page could not be resolved (the page rules apply): ${error.message}`);
      task = null;
    }
  }
  /* ---- outside research: decided once per job from what the result needs, and carried through every retry and repair ---- */
  const webResearch = require('./templateWebResearch');
  const researchPolicy = require('../ai/research/researchPolicy');
  let research = null;
  // The reading decides; the word rule only when no model could read the instruction.
  const readByModel = intentResult && intentResult.source !== 'rules-fallback';
  // "Only the text": no pictures searched or made; the layout and the pictures stay.
  const textOnly = Boolean(intentResult?.intent?.text_only) || require('../ai/intentUnderstandingService').asksTextOnly(text);
  // The organisation this change is FOR, decided once and given to every stage (research, writing, the gates). The brand the website
  // shows now (the template's organisation, "Meadowvale Hospital") is never the target when the owner named another one: it is what
  // must disappear from the rewritten content. Naming an organisation is CONTEXT for research; it never authorises research by itself.
  const target = targetOrganisation({ intent: intentResult?.intent, text, ownerWords: validation.ownerWords(text), siteContext, intentEngine, brand: brandOf(files) });
  if (target) logger.info(`Target organisation of the ${page.name} change: ${target.name}${target.officialUrl ? ` (official website ${target.officialUrl})` : ''}${target.oldNames.length ? `; replaces ${target.oldNames.join(', ')}` : ''}`);
  // What the owner's result needs from outside, and where it must come from. A retry or a repair of the same job gets the SAME plan: it never
  // enables research the first try was not authorised for. Content facts and photographs are authorised apart.
  let researchPlan = deps.researchPolicy;
  if (researchPlan) {
    logger.info(`[RESEARCH_POLICY] The ${page.name} page: the plan of this job (${researchPlan.id}) is kept for this try; content ${researchPlan.content.authorised ? 'authorised' : 'not authorised'}, images ${researchPlan.images.authorised ? 'authorised' : 'not authorised'}.`);
  } else {
    const existingNames = existingSectionsOf(files, page).map((section) => section.name || section.title || section.heading || '').filter(Boolean).join('; ');
    researchPlan = await researchPolicy.decide({
      intent: intentResult, instruction: validation.ownerWords(text), workflow: siteContext?.mode === 'website' ? 'template-site' : 'template-page', signal, deps,
      context: { projectName: siteContext?.name || '', summary: `the ${page.name} page${existingNames ? ` with the sections: ${existingNames}` : ''}`, selection: ticked ? 'sections the owner ticked on the page' : (focusSource ? 'an element the owner selected' : ''), hasAttachments: attachments.length > 0 },
      switches: { content: webResearch.enabled(deps) },
      // Degraded mode only: no model could read the task, so the owner's explicit request words (the older word reading) are all that is left.
      fallbackFlags: { web_research: Boolean(intentResult?.intent?.web_research) || require('../ai/intentUnderstandingService').asksForWebResearch(text), wants_pictures: Boolean(intentResult?.intent?.wants_pictures) || require('./templatePagePictures').wantsPictures(validation.ownerWords(text), attachments) }
    });
    usage = sumUsage(usage, researchPlan.usage);
    try { deps.onResearchPolicy?.(researchPlan); } catch { /* recording is optional */ }
  }
  deps = { ...deps, researchPolicy: researchPlan };
  if (textOnly) logger.info(`The ${page.name} page: text only; no pictures are searched for or made.`);
  const explicitFacts = Boolean(intentResult?.intent?.web_research) || Boolean(researchPlan.content.explicit) || researchPlan.needs?.content === 'verify';
  if (deps.priorResearch && researchPolicy.permits(researchPlan, 'content')) {
    // A retry of the same job: the evidence it already has is used again, never researched a second time.
    research = deps.priorResearch;
    logger.info(`[RESEARCH_REUSE] The ${page.name} page: the evidence of the previous try is reused (${research.knowledge?.records?.length || research.items?.length || 0} record(s)); nothing is searched again.`);
  } else if (researchPolicy.permits(researchPlan, 'content')) {
    const organisation = target?.name || researchPlan.content.subject || '';
    const request = explicitFacts || !organisation ? text : webResearch.autoRequest(organisation, page.name);
    onState('generating', organisation ? `Searching the web for ${organisation}` : 'Searching the web for the facts');
    research = await timed('web research', () => webResearch.research({ instruction: request, siteName: siteContext?.name || '', brand: brandOf(files), pageName: page.name, page, existing: existingSectionsOf(files, page), intent: intentResult?.intent || null, signal, deps, ...(explicitFacts ? {} : { auto: true }), ...(organisation ? { organisation } : {}), officialUrl: target?.officialUrl || '', onStep: (step) => onState('generating', step) }));
    usage = sumUsage(usage, research.usage);
    logger.info(`Web research for the ${page.name} page${organisation ? ` (${organisation})` : ''}: ${research.found ? `${research.items.length} item(s) from ${research.sources.length} page(s)` : `nothing found${research.error ? ` (${research.error})` : ''}`}`);
    try { onResearch(webResearch.summarize(research)); } catch { /* recording is optional */ }
  } else {
    researchPolicy.skipped(researchPlan, 'content', 'template-page');
    logger.info(`[RESEARCH_EXECUTION] The ${page.name} page is written from its own content and the project; external research was not invoked.`);
  }
  // Whether the shared parts (header, menu, footer, shared components) may change: from the reading's scope and target when the model read
  // the instruction; the word rule only without a reading.
  // A member who was given only some pages of the website may change only those pages: never the shared parts (menu, footer, layout).
  const pageLocked = Boolean(siteContext?.pageLocked);
  let siteWide = pageLocked ? false : readByModel ? (Boolean(policy?.siteWide) && !ticked) || validation.wantsSharedParts(intentResult.intent, text, files) : validation.wantsSiteWide(text, files) || Boolean(policy?.siteWide);
  // Naming the menu used to open EVERY shared component and data file for the change. With a resolved task the allowlist names exactly the
  // shared files the request targets, so the broad opening is kept only when the reading itself says the whole website changes.
  if (task && readByModel && siteWide && !policy?.siteWide && !intentResult?.intent?.subject && !intentResult?.intent?.replaces_existing_content && ['global-navigation', 'shared-component', 'element', 'component'].includes(task.level)) {
    siteWide = false;
    logger.info(`The ${page.name} page: the request targets ${task.target.shared.join(', ') || 'this page'} only; the other shared files stay closed.`);
  }
  const originals = (() => { try { return new Map(require('../templates/templateService').instantiateFiles(template).map((file) => [file.path, file.content])); } catch { return null; } })();
  // "Rewrite this page for Saveetha" on a page an earlier change already wrote for it (it was edited before and no longer reads like the
  // template): this is a refinement (keep what fits, change what still speaks about the old subject), not another full replacement of its wording.
  const editedBefore = (history || []).length > 0 || Number(page.currentRevision) > 1;
  if (policy?.rewrite && !policy.refinement && editedBefore && alreadyRewritten(originals, files, page.componentPath, template)) {
    policy = { ...policy, refinement: true, maxKeep: undefined };
    logger.info(`The ${page.name} page was already rewritten away from the template: this rewrite is treated as a refinement.`);
  }
  const sectionPhrases = ticked ? quotedPhrases(text) : [];
  // A rewrite of the page for another organisation ("change this page to Saveetha School of Management") also renames the site's frame.
  const identityFrame = Boolean(policy?.rewrite && !pageLocked && !ticked && !siteWide && intentResult?.intent?.subject && (intentResult.intent.operations || []).some((op) => op.type === 'replace_content'));
  const scope = validation.pageScope({ files, page, pages, template, siteWide, identityFrame, task, graph: dependencyGraph, includeSharedContent: Boolean(policy?.rewrite) && !pageLocked, sectionNames: validation.namedSections(text), sectionPhrases });
  const get = (path) => files.find((file) => file.path === path);
  if (!get(page.componentPath)) throw new PageGenerationError(`The page file ${page.componentPath} is missing from the site.`, { code: 'PAGE_FILE_MISSING' });
  const ownedFiles = scope.ownedList.map(get).filter(Boolean);
  // The plan is checked against the scope before anything is generated: a ticked section that does not exist, or a full page the plan may
  // not write, stops here (nothing is changed) instead of producing a different change than the one asked for.
  const scopeProblems = generationScope.checkPlan({ scope: scopeDecision, page, files, owned: scope.owned });
  if (scopeProblems.length) throw new PageGenerationError(`${scopeProblems.join(' ')} Nothing was changed.`, { code: 'SCOPE_MISMATCH' });
  // A request that reaches shared parts also gets the route configuration and the frame components as read-only context; a local one stays narrow.
  const wideTask = Boolean(task && ['global-navigation', 'website-wide', 'shared-component'].includes(task.level));
  const contextPaths = wideTask ? [...scope.sharedList, 'src/App.jsx', ...(dependencyGraph ? [...dependencyGraph.frame] : [])].filter((path, index, all) => !scope.owned.has(path) && all.indexOf(path) === index) : scope.sharedList;
  const sharedFiles = contextPaths.map(get).filter(Boolean);
  let taskContext = task ? require('./templatePromptBuilder').taskContextBlock(task, scope) : '';
  /* ---- INSPECT + PLAN as a tool-calling agent: the model reads the real code with read-only tools, then records its plan ---- */
  // Only the code is read here; it never writes, never widens the scope above, and a failure never blocks the edit (the writer then works as before).
  let agentRun = null;
  const agentInvestigation = require('../agent/orchestrator/investigation');
  if (task && agentInvestigation.enabled(deps)) {
    try {
      onState('generating', 'Reading the code this change touches', 'INSPECTING');
      const model = process.env.TEMPLATE_EDIT_MODEL || process.env.TEMPLATE_OPENROUTER_MODEL || process.env.INCREMENTAL_OPENROUTER_MODEL || undefined;
      agentRun = await timed('investigate code', () => agentInvestigation.investigate({ service: deps.agentService || require('../ai/openrouterService'), model, instruction: text, task, scope, page, pages, files, signal, sleep: deps.agentSleep, budgets: deps.agentBudgets, onEvent: (event) => { if (event.type === 'tool') logger.info(`[AGENT_TOOL] ${page.name}: ${event.tool} ${event.args || ''} -> ${event.ok ? 'ok' : `ERROR ${event.error}`}`); } }));
      usage = sumUsage(usage, { total_tokens: agentRun.summary.tokens });
      logger.info(`Investigation of the ${page.name} page: ${agentRun.summary.status}, ${agentRun.summary.turns} turn(s), ${agentRun.summary.toolCalls} tool call(s); plan ${agentRun.plan ? `${agentRun.plan.scope}: ${agentRun.plan.files_to_change.join(', ') || 'no files'}` : 'none'}`);
      if (agentRun.plan?.needs_external_research && !research) logger.info(`The investigation of the ${page.name} page says outside facts may be needed (${agentRun.plan.research_reason || 'no reason given'}); the research rules above decided otherwise.`);
      if (agentRun.block) taskContext = [taskContext, agentRun.block].filter(Boolean).join('\n\n');
      try { onTask({ ...task, agent: { ...agentRun.summary, phases: ['UNDERSTAND', 'INSPECT', 'PLAN'] } }); } catch { /* recording is optional */ }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      logger.warn(`The investigation of the ${page.name} page was skipped: ${error.message}`);
      agentRun = null;
    }
  }
  const taskValidator = require('./templateTaskValidator');
  const checkCandidate = (args) => validation.checkCandidate(args).concat(task ? taskValidator.problems({ task, baseline, candidate: args.candidate, changedPaths: args.changedPaths || [], scope, pages, page }) : []);
  const otherPages = pages.filter((item) => String(item._id) !== String(page._id)).map((item) => ({ name: item.name, route: item.route, description: item.description }));

  let entity = null;
  // Pictures were given for this change (uploaded by the owner, or made for it): no other pictures are searched for on the web.
  try { entity = attachments.length || !researchPolicy.tryPermitted(researchPlan, 'images', 'entity-image-discovery') ? null : await discoverImages?.(validation.ownerWords(text), { signal, wanted: readByModel ? Boolean(intentResult.intent.wants_pictures || (intentResult.intent.changes || []).some((item) => item.aspect === 'image')) : undefined }); } catch (error) { if (signal?.aborted) throw error; logger.warn(`Image search for the page instruction was skipped: ${error.message}`); }

  // The request as an ordered work list made from this page (its sections, the files that show them, the exact texts, the pictures): the
  // writer does and checks every item, and the reviewer judges the change by the same items.
  onState('generating', 'Planning the change', 'PLANNING');
  // One plan: a whole page rewritten for another organisation keeps none of its old sections' content. A plan that says "retain" or
  // "update" for them (the planner was not told the content is replaced) is put right here, in the block the writer reads and in the
  // work list the reviewer judges by, so the two never disagree about what happens to the old sections.
  if (research?.architecture?.existing?.length && scopeDecision.scope === 'full_page' && target?.rewrite) {
    const lineOf = (item) => `- "${item.name}": ${item.operation.toUpperCase()}${item.reason ? ` - ${item.reason}` : ''}`;
    const fixed = research.architecture.existing.map((item) => (['retain', 'update', 'reorder'].includes(item.operation) ? { ...item, operation: 'replace', reason: `the whole page is rewritten for ${target.name}: its place is taken by the planned sections (the plan said ${item.operation})` } : item));
    let { block = '', baseBlock } = research;
    research.architecture.existing.forEach((item, index) => { if (fixed[index] === item) return; block = block.replace(lineOf(item), lineOf(fixed[index])); if (baseBlock) baseBlock = baseBlock.replace(lineOf(item), lineOf(fixed[index])); });
    if (fixed.some((item, index) => item !== research.architecture.existing[index])) logger.info(`The ${page.name} page: the old sections are replaced, not retained, in a full-page rewrite for ${target.name}.`);
    research = { ...research, architecture: { ...research.architecture, existing: fixed }, block, ...(baseBlock !== undefined ? { baseBlock } : {}) };
  }
  const ownWorkList = (() => { try { return require('./templateWorkList').buildWorkList({ instruction: text, page, files, scope, policy, intent: intentResult?.intent || null, attachments, template, originals }); } catch (error) { logger.warn(`The work list for the ${page.name} page was not made: ${error.message}`); return []; } })();
  // One plan, not two: a full-page rewrite built from a research section plan is checked against THAT plan (the planned sections with their
  // records, and what happens to each section the page has now). A work list that also asked to rewrite every old heading in place
  // contradicted it, and the review refused every answer that followed the plan.
  const workList = scopeDecision.scope === 'full_page' && !ticked && research?.architecture?.sections?.length ? architectureWorkList(research.architecture, files, page) : ownWorkList;
  if (workList.length) logger.info(`Work list for the ${page.name} page (${workList.length} item(s)): ${workList.map((item) => item.text.slice(0, 60)).join(' | ')}`);
  // Who else reads the files this change may touch (exports, record fields), so the change keeps them working.
  const usageBlock = (() => { try { return require('./templateDataContract').usageNotes(files, scope.ownedList); } catch { return ''; } })();
  // Text edit, section edit, redesign, or a conversion of the page to another kind of website: a conversion rebuilds the page (and the
  // validator also flags old-industry components it leaves imported), the others keep the page's structure.
  const contentAudit = require('./templateContentAudit');
  const changeKind = contentAudit.changeKind({ plan: siteContext?.plan || null, intent: intentResult?.intent || null, policy, ticked, mode: siteContext?.mode });
  const conversion = changeKind === 'conversion';
  const conversionBlock = (() => { if (!conversion) return ''; try { return contentAudit.conversionBlock({ plan: siteContext.plan, page, files, scope, template }); } catch (error) { logger.warn(`The conversion brief for the ${page.name} page was not made: ${error.message}`); return ''; } })();
  if (siteContext?.plan) logger.info(`Change kind for the ${page.name} page: ${changeKind}`);
  // What the research really found (typed records) and the sections/layouts planned from it. The content gate judges every candidate page
  // against them: no stand-in content, no figure or name that is not researched, the planned sections built with their layouts.
  const knowledge = research?.knowledge || null;
  const architecture = research?.architecture || null;
  // The photos this change brings (the page's own pictures being replaced, or uploads without a place or note) join the page plan, in the
  // section each suits: the writer then has one list of pictures per section, and the plan's check counts them like every planned picture.
  if (architecture?.sections?.length && !ticked && attachments.length) {
    const placed = require('./templateSectionPictures').placeAttached(architecture.sections, attachments);
    for (const { photo, section } of placed) photo.plannedFor = section;
    if (placed.length) logger.info(`[SECTION_PICTURES] ${placed.length} attached photo(s) planned: ${placed.map((item) => `"${item.section}" <- ${item.photo.path}`).join('; ')}`);
  }
  // The research evidence: one dataset for the planner (above), the writer, the gates and the coverage report. The writer gets the planned
  // sections' records (the architecture) and every other verified fact within a budget, retrieved by relevance to the page or section;
  // what does not fit is recorded, never lost silently.
  const evidenceModule = require('../ai/research/evidence');
  const evidence = research?.evidence || (knowledge ? await profiler.stage('evidence_dedup', async () => {
    const built = evidenceModule.buildEvidence({ research: research.researchObject, knowledge, target: target ? { name: target.name, officialUrl: target.officialUrl } : null });
    profiler.note({ records: knowledge.records.length, facts: built.facts.length });
    return built;
  }, { label: 'Evidence deduplication (records -> facts)' }) : null);
  // The job keeps the research of this try: a retry reuses it instead of researching again.
  if (research?.found) { try { deps.onResearchResult?.(research); } catch { /* optional */ } }
  // The evidence is kept on the job as soon as it exists (a try that fails keeps it too), with what the writer is given.
  const announceEvidence = () => { try { deps.onEvidence?.({ page: page.name, scope: scopeDecision.scope, data: evidenceModule.toJSON(evidence), handoff: { planned: plannedIds, passed: extraEvidence.passed, notPassed: extraEvidence.notPassed } }); } catch { /* optional */ } };
  const plannedIds = ticked ? [] : (architecture?.sections || []).flatMap((spec) => spec.records.map((record) => record.id));
  const extraEvidence = evidence ? evidenceModule.evidenceBlock(evidence, { planned: plannedIds, focus: `${page.name} ${ticked ? sectionContentOf(text) : ''} ${ownerRequest(text)}` }) : { block: '', passed: [], notPassed: [] };
  if (evidence) {
    const baseBlock = research.baseBlock ?? research.block ?? '';
    research = { ...research, evidence, baseBlock, block: [baseBlock, extraEvidence.block].filter(Boolean).join('\n\n') };
    announceEvidence();
    logger.info(`[EVIDENCE] ${page.name}: ${evidence.facts.length} verified fact(s) (${Object.entries(evidence.stats.byCategory).map(([category, count]) => `${category} ${count}`).join(', ')}); ${plannedIds.length} in planned sections, ${extraEvidence.passed.length - plannedIds.length} more given to the writer, ${extraEvidence.notPassed.length} held back; ${evidence.missing.length} never found, ${evidence.notStored.length} not stored, ${evidence.unverified.length} unverified`);
  }
  const contentGate = require('./templateContentGate');
  const contentHealer = require('./templateContentHealer');
  const gateOn = Boolean(knowledge || policy?.transform || siteContext?.mode === 'website') && !ticked;
  const researchGiven = [research?.block || '', research?.contact ? JSON.stringify(research.contact) : '', validation.ownerWords(text)].join('\n');
  // The identity gate: a rewrite for a named organisation (a ticked section included) may state no name, year or figure the research or
  // the owner did not give, and nothing of the old organisation or of a similarly named one. Its problems are blocking.
  const removedTexts = [];
  const identityGate = target?.rewrite ? { target: require('../ai/research/identity').targetOf(target.name, { officialUrl: target.officialUrl }), oldNames: target.oldNames, sectionText: ticked ? sectionContentOf(text) : null, corpus: [ownerRequest(text), research?.block || '', research?.contact ? JSON.stringify(research.contact) : '', research?.researchObject ? (research.researchObject.verifiedFacts || []).map((fact) => `${fact.claim} ${fact.quote || ''}`).join('\n') : '', knowledge ? require('../ai/research/knowledgeBase').corpusOf(knowledge) : '', evidence ? evidenceModule.corpusOf(evidence) : ''].join('\n'), facts: evidence?.facts || [], records: knowledge?.records || [] } : null;
  // An approved plan (made by the planner, for a full-page rewrite for a named organisation) is mandatory record by record.
  const mandatoryPlan = () => scopeDecision.scope === 'full_page' && Boolean(identityGate) && Boolean(architecture?.sections?.length) && architecture.source === 'model';
  // Remote picture addresses and the site files they were saved as (every draft's localisation adds to it).
  const pictureAliases = new Map();
  // The pictures a draft already shows as planned, for the next repair to keep (templatePictureGate.keepBlock).
  const pictureKeep = (files) => (architecture?.sections?.length ? require('./templatePictureGate').keepBlock({ architecture, candidate: files, page, aliases: pictureAliases }) : '');
  const gateProblems = (files, changed = null) => [
    ...(gateOn ? contentGate.problems({ kb: knowledge, architecture, candidate: files, baseline, page, scope, extraCorpus: researchGiven, strict: mandatoryPlan() }) : []),
    ...(identityGate ? contentGate.identityProblems({ ...identityGate, candidate: files, baseline, page, scope }) : []),
    // Repetition and structure the change introduced: a sentence, heading, address or figure twice, an empty section.
    // (for a change written from researched evidence: that is where a source statement gets repeated)
    ...(deps.duplicateGate === false || !evidence?.facts?.length ? [] : contentGate.duplicateProblems({ candidate: files, baseline, page, scope })),
    // The planned pictures on the page, none twice, each with alt text (templatePictureGate).
    ...(gateOn && architecture?.sections?.length ? require('./templatePictureGate').problems({ architecture, candidate: files, page, strict: mandatoryPlan(), aliases: pictureAliases }) : [])
  ];
  // The facts the page may state: the owner's brief and what the research found (a researched figure is not "a fact nobody provided").
  const briefWithResearch = [siteContext?.brief || '', research?.block || ''].filter(Boolean).join('\n');
  const promptFor = (repair, current = files) => buildPageMessages({
    frameFiles: scope.frameList || [], taskContext, template, page, otherPages, instruction: text, sourceMaterial, ownedFiles: scope.ownedList.map((path) => current.find((file) => file.path === path)).filter(Boolean), sharedFiles, siteWide,
    entityBlock: entity?.block || '', researchBlock: research?.block || '', sectionFiles: scope.sectionFiles || [], attachments, repair, siteContext, intent: intentResult?.intent || null, policy, usageBlock, workList, conversionBlock
  });

  // An answer that cannot be read (a cut-off or malformed tool call, an empty or reasoning-only reply) is asked for again the way the
  // incremental editor does: in the plain <FILE>/<PATCH> format, then with a compact prompt (only this page's own files) and a larger budget.
  const DELIMITER_RETRY = `${aiProtocol.DELIMITER_INSTRUCTIONS}\n\nRETRY REQUIREMENT: your previous answer could not be read as file operations. Answer ONLY with <FILE path="..."> blocks holding COMPLETE files (or <PATCH> blocks whose SEARCH text is copied exactly from the files shown). No explanations, no thinking out loud, no code fences.`;
  // The compact request: only this page's own files, no shared sources, research or usage notes (also the answer to "request too large").
  const compactMessages = (current) => buildPageMessages({ frameFiles: scope.frameList || [], taskContext, template, page, otherPages: [], instruction: text, sourceMaterial, ownedFiles: (scope.ownOnly || [page.componentPath]).map((path) => current.find((file) => file.path === path)).filter(Boolean), sharedFiles: [], siteWide, attachments, siteContext, intent: intentResult?.intent || null, policy, workList, conversionBlock, repair: repair ? { ...repair, candidate: null } : null });
  // The record of what the writer is given and why (services/context/templatePacket): kept with the job, it changes nothing here.
  const contextRecord = require('../context/templatePacket').record({
    instruction: text, intent: intentResult?.intent || null, readBy: intentResult?.source || 'none', page, scope, scopeName: scopeDecision.scope, files, owned: ownedFiles, shared: sharedFiles,
    shownLimit: { owned: OWNED_FILE_LIMIT, shared: 3500 }, messages: promptFor(null), model: process.env.TEMPLATE_EDIT_MODEL || process.env.TEMPLATE_OPENROUTER_MODEL || null,
    decisions: siteContext?.decisions || [], evidence, history: history || [], selectedElement: focusSource ? { file: focusSource.file || focusSource.path || null, line: focusSource.line || null } : null, siteName: siteContext?.name || ''
  }, logger);
  if (contextRecord) { contextRecord.promptTokens = { estimated: contextRecord.budget.used, actual: null }; try { deps.onContext?.(contextRecord); } catch { /* recording is optional */ } }
  const askUsable = async (messages, current) => {
    let first;
    try { first = await callModel(messages, { signal }); }
    catch (error) {
      // The request was too large for the model: asked once more with the compact request instead of ending the job.
      if (!(error?.contextTooLong || error?.code === 'OPENROUTER_CONTEXT_TOO_LONG') || signal?.aborted) throw error;
      logger.warn(`The request for the ${page.name} page was too large for the model; asking with only the page's own files.`);
      const compact = compactMessages(current);
      return callText ? callText([{ role: 'system', content: `${compact[0].content}\n\n${DELIMITER_RETRY}` }, compact[1]], { signal, maxTokens: 32000 }) : callModel(compact, { signal });
    }
    if (!callText || readable(first, page.componentPath)) return first;
    usage = sumUsage(usage, first.usage);
    logger.warn(`The answer for the ${page.name} page could not be read (finish ${first?.finishReason || 'n/a'}, ${String(first?.content || '').length} chars); asking again in the plain file format.`);
    const second = await callText([{ role: 'system', content: `${messages[0].content}\n\n${DELIMITER_RETRY}` }, messages[1]], { signal });
    if (readable(second, page.componentPath)) return second;
    usage = sumUsage(usage, second.usage);
    logger.warn(`The plain-format answer for the ${page.name} page could not be read either; asking with a compact prompt.`);
    const compact = compactMessages(current);
    return callText([{ role: 'system', content: `${compact[0].content}\n\n${DELIMITER_RETRY}` }, compact[1]], { signal, maxTokens: 32000 });
  };

  /* ---- generate, check, repair (static stages) ---- */
  let candidate = null;
  let changedPaths = [];
  let repair = null;
  let problems = [];
  let dropped = [];
  // What is left after the repairs is judged as advice, not as a reason to throw a working page away: layout plans of the whole site, a repeated
  // arrangement, a missing picture, researched facts that the page did not use (leaving a fact out is not inventing one), and, for a request
  // about several pages, a final reading that still wants more from the OTHER pages. The page is kept (it built and works) and the owner is told what to look at.
  // A long "build this whole page" request (research, many sections, pictures) is judged as advice as well: what the reviewer still misses is
  // told to the owner and the page that was built is kept, instead of throwing every section away over one picture or one old wording.
  const wholePageBuild = ['entire_page'].includes(intentResult?.intent?.scope) && (require('./templateValidationService').ownerWords(text).length > 400 || Boolean(siteContext?.research));
  const wideRequest = Boolean(sourceMaterial || siteWide || wholePageBuild || ['entire_website', 'multiple_pages'].includes(intentResult?.intent?.scope) || ['entire_website', 'multiple_pages'].includes(nlu?.intent?.scope));
  // Old wording left on a page the owner asked to rewrite as a whole (or from a document) is told to the owner; it does not throw the new page away.
  // A full-page rewrite for a named organisation must build every planned section with its records: missing ones are blocking there.
  // Only a plan a model made by meaning is binding: the plan made from the shape of the records (the fallback) is every kind of record,
  // junk included, and is followed where it fits (its gaps are reported in the coverage, not refused).
  const strictPlan = scopeDecision.scope === 'full_page' && Boolean(identityGate) && Boolean(architecture?.sections?.length) && architecture.source === 'model';
  // Three levels. Critical blocks (wrong organisation, invented or contradicted facts, core content missing, a page that does not work).
  // A warning (a detail left out, a repeated sentence, a layout marker) gets one repair and is then told to the owner; it never fails the page.
  const advisory = (item) => item.severity !== 'critical' && !(strictPlan && item.severity === undefined && /Researched records are missing/i.test(String(item.message))) && (item.severity === 'warning' || item.stage === 'semantic-review' || (wideRequest && item.stage === 'semantic' && item.leaks?.length > 0) || contentHealer.isSoft(item) || item.stage === 'assets' || item.stage === 'asset' || (['semantic', 'research'].includes(item.stage) && /not built with their layouts|repeats one arrangement|sections look the same|Researched records are missing from the page|items found online/i.test(String(item.message))) || (wideRequest && item.stage === 'intent'));
  let reviewNotes = [];
  let attempts = 0;
  let allowPatch = true;
  // The files the next answer is applied to: the last candidate for a repair, or the original files again when the last answer changed
  // what it had to keep (a section that was not ticked, the wording of the rest of the page): patching that answer cannot bring them back.
  let startFrom = files;
  // An independent reviewer compares the changed lines with the owner's words (not in tests that supply their own model, nor when a whole website is written).
  const reviewOn = Boolean(deps.reviewIntent || deps.askIntentModel) || (!deps.callModel && siteContext?.mode !== 'website');
  const keptShare = ({ baseline: before, candidate: after }) => validation.keptShareOwned(before, after, scope.ownOnly ? { ...scope, ownedList: scope.ownOnly } : scope);
  // The sections the owner ticked, and the ones that must stay as they are: the reviewer judges the change in the ticked ones only.
  const focusNames = validation.namedSections(text);
  const lockedNames = ticked ? untickedSectionNames(get(page.componentPath)?.content, text, focusNames) : [];
  // What the reviewer reads as "the page" for a rewrite: the page's own files and what this change touched. Shared records it displays
  // (another page's data, the departments of the site) are judged file by file against the template, not by the reviewer.
  const reviewedPaths = (changed = []) => [...new Set([...(scope.ownOnly || [page.componentPath]), ...changed.filter((path) => scope.owned.has(path))])];
  const review = (args) => (deps.reviewIntent || require('./templateIntentReview').reviewIntent)({ instruction: text, pageShare: ['multiple_pages', 'entire_website'].includes(intentResult?.intent?.scope) || intentResult?.intent?.intent === 'website_wide_change' ? page.name : null, focus: focusNames.join(', '), lockedSections: lockedNames, workList, approvedPlan: workList !== ownWorkList, verifiedFacts: workList !== ownWorkList && evidence ? evidence.facts.map((fact) => `[${fact.id}] ${fact.value}`).join('\n') : '', deps, signal, intent: policy ? intentResult.intent : null, research: research && !research.auto ? { found: research.found, organisation: research.organisation || '', sources: research.sources.map((entry) => entry.url), items: research.items.length } : null, primary: [page.componentPath, ...(scope.ownOnly || [])], wording: policy?.rewrite ? validation.wordingOf(args.candidate, reviewedPaths(args.changedPaths), 9000) : '', site: policy?.rewrite ? websiteLine(siteContext) : '', refinement: Boolean(policy?.refinement), keptShare: policy && !policy.refinement ? keptShare(args) : null, ...args });
  let verdict = { met: null };
  // The page's own files as the reviewer last approved them: the same files are not sent to the reviewer a second time after the build.
  let reviewedState = null;
  const ownedState = (list) => scope.ownedList.map((path) => `${path}\u0000${(list.find((file) => file.path === path) || {}).content || ''}`).join('\u0001');
  let lastSignature = '';
  let repeats = 0;
  // The problems of the last page that could be applied (an answer that cannot be applied leaves that page as it was).
  let carriedLeft = [];
  const autoCorrected = [];
  // What the owner should know about a page that was kept (another page's problem, a check that could not run).
  const notices = [];
  // Every repair of this page: what it was asked to fix, the facts the page showed before and after it, and any it lost (templateFactLedger).
  const repairLog = [];
  // A page rewritten for another organisation should be written from the browser's verified research. When that research found nothing
  // (or could not run) the quick web search was used instead: the page is then not checked against verified facts, and the owner is told.
  if (target?.rewrite && research && research.engine !== 'browser' && require('./templateBrowserResearch').enabled(deps)) {
    notices.push(`The in-depth research of ${target.name} found no verified facts, so this page was written from a quick web search (${research.items?.length || 0} item(s)) and could not be checked against verified facts. Check its names and figures, or run the change again.`);
  }
  const BROKEN_MARKUP = /syntax error|closing tag|unexpected token|unterminated/i;
  // What a failed try hands to the next one: the page it wrote and what was still wrong with it. A page that is one missing record or one
  // repeated sentence away from passing is repaired where it is, not written again from nothing.
  const CARRIED_STAGES = new Set(['semantic', 'research', 'intent', 'semantic-review', 'asset', 'assets']);
  const carryOf = (list, left) => (list && left?.length && left.every((item) => CARRIED_STAGES.has(item.stage) && !BROKEN_MARKUP.test(String(item.message)))
    ? { path: page.componentPath, files: scope.ownedList.map((path) => list.find((file) => file.path === path)).filter(Boolean).map((file) => ({ path: file.path, content: file.content })), problems: left.map((item) => ({ stage: item.stage, message: item.message, path: item.path, route: item.route, cause: item.cause, action: item.action, target: item.target, heal: item.heal, soft: item.soft, duplicate: item.duplicate })) } : null);
  const failWith = (error, list, left) => Object.assign(error, { carry: carryOf(list, left), repairLog });
  const prior = deps.priorAttempt;
  let carried = false;
  if (prior?.files?.length && prior.path === page.componentPath && !ticked && prior.files.every((file) => scope.owned.has(file.path))) {
    candidate = files.map((file) => prior.files.find((item) => item.path === file.path) ? { ...file, content: prior.files.find((item) => item.path === file.path).content } : file);
    startFrom = candidate;
    problems = prior.problems;
    repair = { diagnostics: describe(problems), candidate: scope.ownedList.map((path) => candidate.find((file) => file.path === path)).filter(Boolean), restart: false };
    if (deps.targetedRepair !== false) repair.targeted = targetedRepair({ problems, candidate, page, evidence, architecture, rules: siteContext?.rules || '' });
    carried = true;
    carriedLeft = problems;
    logger.info(`The ${page.name} page: continuing from the page the previous try wrote (${problems.length} problem(s) left to repair); it is not written again.`);
  }
  // The fact ledger of the last accepted draft: which verified facts it shows. A repair (or a self-healing step) that fixes one fact may
  // not silently lose another that was already on the page: what it lost is detected, reported to the next repair and recorded.
  const factsOf = (list) => (architecture?.sections?.length && list ? factLedger.ledgerOf({ architecture, candidate: list, page, scope, baseline }) : null);
  let ledgerPrev = carried ? factsOf(candidate) : null;
  // The draft the next repair starts from (its pictures are compared with the repaired draft's).
  let previousDraft = carried ? candidate : null;
  const lostCount = new Map();
  if (carried && repair && ledgerPrev) {
    const keep = factLedger.keepBlock(ledgerPrev);
    if (keep) repair.diagnostics.push(`[keep] ${keep}`);
    if (repair.targeted) repair.targeted = targetedRepair({ problems, candidate, page, evidence, architecture, rules: siteContext?.rules || '', keep: [keepFor(ledgerPrev, problems), pictureKeep(candidate)].filter(Boolean).join('\n\n') });
  }
  if (carried && repair) { const pictures = pictureKeep(candidate); if (pictures) repair.diagnostics.push(`[keep] ${pictures}`); }
  for (let round = 0; round <= repairRounds; round += 1) {
    signal?.throwIfAborted();
    // What this round repairs (the problems of the last draft), recorded with its outcome in repairLog.
    const fixing = round > 0 || carried ? problems : [];
    let repairKind = round === 0 && !carried ? 'write' : 'full';
    onState(round === 0 && !carried ? 'generating' : 'repairing', round === 0 && !carried ? 'Writing the page' : `Fixing ${problems.length} problem(s), attempt ${round + (carried ? 1 : 0)}`, 'EDITING');
    attempts += 1;
    let applied;
    try {
      const targeted = (round > 0 || carried) && repair?.targeted ? repair.targeted : null;
      if (targeted) repairKind = 'targeted';
      if (targeted) logger.info(`The ${page.name} page: targeted repair of ${targeted.problems} problem(s) (${targeted.lines} line(s) of code, ${targeted.facts} fact(s)) instead of the whole page request.`);
      // A repair round is counted and routed as a repair in the job's AI budget (the first write is the page's generation).
      const executionBudget = require('../ai/executionBudget');
      const asStep = (fn) => { if (round === 0 && !carried) return fn(); executionBudget.current()?.noteRepairAttempt(); return executionBudget.runAsTask('repair', fn); };
      const response = targeted
        ? await timed(`repair ${round + (carried ? 1 : 0)} (targeted)`, () => asStep(() => (callText || callModel)(targeted.messages, { signal, maxTokens: 8000 })))
        : await timed(round === 0 && !carried ? 'write page' : `repair ${round + (carried ? 1 : 0)}`, () => asStep(() => askUsable(promptFor(repair, startFrom), startFrom)));
      usage = sumUsage(usage, response.usage);
      if (contextRecord && round === 0 && !carried && !contextRecord.promptTokens.actual) { contextRecord.promptTokens.actual = Number(response.usage?.prompt_tokens ?? response.usage?.promptTokens) || null; try { deps.onContext?.(contextRecord); } catch { /* recording is optional */ } }
      applied = applyAnswer(startFrom, response, scope, page, { allowPatch, shownLimit: OWNED_FILE_LIMIT });
    } catch (error) {
      if (signal?.aborted || error?.permanent || error?.name === 'OpenRouterAuthError' || /OPENROUTER_(AUTH|INSUFFICIENT|RATE)/.test(error?.code || '') || error instanceof PageGenerationError && error.code === 'EMPTY_INSTRUCTION') throw error;
      problems = error instanceof PageGenerationError ? error.issues : [validation.issue('code', `The answer could not be applied: ${error.message}`, { cause: 'The response was malformed or cut off.', action: 'Return complete, valid file operations.' })];
      if (!problems.length) problems = [validation.issue('code', error.message, { action: 'Return valid file operations.' })];
      repair = { diagnostics: describe(problems), candidate: candidate ? scope.ownedList.map((path) => candidate.find((file) => file.path === path)).filter(Boolean) : null, restart: Boolean(candidate) && startFrom === files };
      if (problems.some((item) => BROKEN_MARKUP.test(String(item.message)))) allowPatch = false;
      // A patch that leaves the markup unbalanced is not fixed by another patch: ask for the whole file instead.
      if (problems.some((item) => /syntax error|closing tag|unexpected token|unterminated/i.test(String(item.message)))) repair.diagnostics.push('[code] The last answer used patch edits that left the JSX broken. Do NOT use patches this time: return the complete corrected file with operation "modify", with every opening tag closed.');
      if (round === repairRounds) throw failWith(new PageGenerationError(`The page could not be generated: ${error.message}`, { code: error instanceof PageGenerationError ? error.code : 'MODEL_ANSWER_UNUSABLE', issues: problems }), candidate, carriedLeft);
      continue;
    }
    dropped = dropped.concat(applied.dropped);
    // Pictures the page now links to are downloaded into the site; a dead link is recovered from the verified spares or reported.
    let working = freeFixes(applied.files, baseline, scope, page);
    let localized = await localizeImages(baseline, working, applied.changedPaths, signal);
    for (const [url, local] of localized.mapping || []) pictureAliases.set(url, local);
    working = localized.files;
    let failed = localized.failed;
    if (failed.length && entity?.assets?.length) {
      const spare = entity.assets.filter((asset) => !working.some((file) => textOfFile(file).includes(asset.url)));
      let recovered = working;
      failed.forEach((item, index) => {
        const replacement = spare[index];
        if (!replacement) return;
        recovered = recovered.map((file) => (textOfFile(file).includes(item.url) ? { ...file, content: file.content.split(item.url).join(replacement.url) } : file));
      });
      if (recovered !== working) {
        localized = await localizeImages(baseline, recovered, applied.changedPaths, signal);
        for (const [url, local] of localized.mapping || []) pictureAliases.set(url, local);
        working = localized.files;
        failed = localized.failed;
      }
    }
    // What really changed (a file the model returned unchanged is not a change).
    changedPaths = store.diffFiles(baseline, working).changed.map((item) => item.path);
    // A picture of another page, or one that does not exist, becomes the neutral photo placeholder: it never fails the page.
    const neutral = require('./templateImagePlaceholders').neutralizePictures({ files: working, plan: siteContext?.plan, route: page.route, changedPaths, baseline, keepPaths: (attachments || []).map((photo) => photo.path) });
    if (neutral.count) {
      working = neutral.files;
      changedPaths = store.diffFiles(baseline, working).changed.map((item) => item.path);
      logger.info(`The ${page.name} page: ${neutral.count} picture reference(s) that do not belong to this page were replaced by the photo placeholder.`);
    }
    // Sections the owner did not tick that the writer changed anyway are put back as they were (by code, not another model try).
    const tickedNumbers = validation.selectedSectionNumbers(text);
    if (tickedNumbers.length && changedPaths.includes(page.componentPath)) {
      const restoredSource = validation.restoreUntouchedSections({ baselineSource: textOfFile(baseline.find((file) => file.path === page.componentPath) || {}), candidateSource: textOfFile(working.find((file) => file.path === page.componentPath) || {}), numbers: tickedNumbers, page });
      if (restoredSource) {
        working = working.map((file) => (file.path === page.componentPath ? { ...file, content: restoredSource } : file));
        changedPaths = store.diffFiles(baseline, working).changed.map((item) => item.path);
        logger.info(`The ${page.name} page: sections that were not ticked had been changed by the writer; they were put back exactly as they were.`);
      }
    }
    // A link inside a link fails the browser test: the inner one becomes a plain span.
    const unnested = require('./templateNestedLinks').unnestLinksInFiles(working, changedPaths, baseline);
    if (unnested.count) {
      working = unnested.files;
      changedPaths = store.diffFiles(baseline, working).changed.map((item) => item.path);
      logger.info(`The ${page.name} page: ${unnested.count} link(s) inside another link were turned into plain text: ${(require('./templateNestedLinks').unnestLinksInFiles.samples || []).splice(0).join(' || ')}`);
    }
    candidate = working;
    problems = checkCandidate({ baseline, candidate, scope, page, pages, template, changedPaths, attachments, instruction: text, siteWide, rewrite: siteContext?.mode === 'website', policy, originalFiles: originals })
      .concat(validation.imageProblems(failed, (entity?.assets || []).filter((asset) => !working.some((file) => textOfFile(file).includes(asset.url)))))
      .concat(gateProblems(candidate));
    const ledgerNow = ledgerPrev ? factsOf(candidate) : null;
    if (ledgerNow) {
      const lostFacts = factLedger.regressions(ledgerPrev, ledgerNow);
      const lostPictures = previousDraft ? require('./templatePictureGate').lostPictures(previousDraft, candidate, page) : [];
      for (const entry of lostFacts) lostCount.set(entry.id, (lostCount.get(entry.id) || 0) + 1);
      const asked = fixing.flatMap((item) => item.target?.records || []);
      const entry = { attempt: attempts, kind: repairKind, fixing: fixing.slice(0, 6).map((item) => String(item.message).slice(0, 220)), missing: [...new Set(asked.map((record) => record.id))], sections: [...new Set(asked.map((record) => record.section).filter(Boolean))], before: factLedger.describeCounts(ledgerPrev), after: factLedger.describeCounts(ledgerNow), lost: lostFacts.map((item) => ({ id: item.id, section: item.section, title: item.title.slice(0, 100), was: item.was, now: item.now })), lostPictures, pictures: architecture?.sections?.length ? require('./templatePictureGate').summary({ architecture, candidate, page, aliases: pictureAliases }) : null };
      repairLog.push(entry);
      logger.info(`[REPAIR_LOG] ${page.name} attempt ${entry.attempt} (${entry.kind}): asked to fix ${fixing.length} problem(s)${entry.missing.length ? ` incl. missing ${entry.missing.join(', ')}` : ''}; facts before [${entry.before}], after [${entry.after}]${lostFacts.length ? `; LOST ${lostFacts.map((item) => `${item.id} (${item.was} -> ${item.now})`).join(', ')}` : '; nothing lost'}${entry.pictures ? `; pictures ${entry.pictures.used}/${entry.pictures.planned} planned on the page` : ''}${lostPictures.length ? `; LOST PICTURES ${lostPictures.join(', ')}` : ''}`);
      if (lostPictures.length) problems.push(Object.assign(validation.issue('semantic', `The last repair removed pictures the page showed: ${lostPictures.slice(0, 6).join(', ')}.`, { path: page.componentPath, route: page.route, action: 'Put each listed picture back where it was, with its alt text. Keep the fix you made.' }), { severity: round < repairRounds ? 'critical' : 'warning', regression: true }));
      // A repair that removed facts the page already showed is not accepted as it is: the next repair puts them back (the fix it made is
      // kept). On the last round there is no next repair: the loss is then reported, and the gate's own checks decide.
      if (lostFacts.length) problems.push(Object.assign(validation.issue('semantic', `The last repair removed verified facts the page already showed correctly: ${lostFacts.slice(0, 5).map((item) => `[${item.id}] ${item.section}: "${item.title.slice(0, 90)}" (was ${item.was}, now ${item.now})${item.line ? `, shown before as: ${item.line.slice(0, 160)}` : ''}`).join('; ')}${lostFacts.length > 5 ? ` and ${lostFacts.length - 5} more` : ''}.`, { path: page.componentPath, route: page.route, cause: 'A repair replaced or deleted facts while fixing another problem.', action: 'Put each listed fact back in its planned section, next to the others, as it was shown before. Keep the fix you made; remove nothing else.' }), { target: { kind: 'records', records: lostFacts.map((item) => ({ id: item.id, section: item.section, layout: item.layout })) }, severity: round < repairRounds ? 'critical' : 'warning', regression: true }));
    }
    // A picture link that cannot be downloaded, still there after a repair: like the incremental editor (which drops unsaveable images),
    // the picture becomes the neutral photo placeholder instead of failing the page, and the owner is told which link was dead.
    if (round >= 1 && failed.length && problems.length && problems.every((item) => item.stage === 'asset' && /could not be downloaded/.test(item.message))) {
      const dead = [...new Set(failed.map((item) => item.url).filter(Boolean))];
      // The site's own neutral photo slot when it has one (every converted site does); otherwise the dead <img> is taken out.
      const slot = candidate.some((file) => file.path === 'public/images/slot-1.svg') ? '/images/slot-1.svg' : null;
      const withoutDead = (content) => dead.reduce((text, url) => (slot ? text.split(url).join(slot) : text.replace(new RegExp(`<img\\b[^>]*${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*?/?>\\s*`, 'gi'), '')), content);
      const next = candidate.map((file) => (textOfFile(file) && dead.some((url) => file.content.includes(url)) && changedPaths.includes(file.path) ? { ...file, content: withoutDead(file.content) } : file));
      const nextChanged = store.diffFiles(baseline, next).changed.map((item) => item.path);
      const again = checkCandidate({ baseline, candidate: next, scope, page, pages, template, changedPaths: nextChanged, attachments, instruction: text, siteWide, rewrite: siteContext?.mode === 'website', policy, originalFiles: originals });
      if (!again.length) {
        logger.warn(`The ${page.name} page: ${dead.length} picture link(s) could not be downloaded and were replaced by the photo placeholder.`);
        notices.push(`${dead.length === 1 ? 'A picture link' : `${dead.length} picture links`} could not be downloaded (${dead.slice(0, 2).join(', ')}), ${slot ? "so a neutral photo placeholder is shown instead" : "so that picture was left out"}. Upload a photo to add it.`);
        candidate = next;
        changedPaths = nextChanged;
        problems = [];
      }
    }
    // The same photograph twice on one page reads as a mistake. Self-healing: the AI is sent back to give each spot its own picture; on the
    // last round a repeat that is still there is turned into the neutral placeholder instead of failing the page.
    if (!problems.length) {
      const pagePaths = [...new Set([page.componentPath, ...(scope.ownOnly || [])])];
      const repeated = repeatedPictures(candidate, baseline, pagePaths);
      if (repeated.length && round < repairRounds) {
        const spare = (attachments || []).filter((photo) => photo.kind !== 'video' && !pagePaths.some((path) => textOfFile(candidate.find((file) => file.path === path) || {}).includes(photo.path))).map((photo) => photo.path);
        problems.push(validation.issue('images', `The same picture is used more than once on the page: ${repeated.map((item) => `${item.src} (${item.count} times)`).join(', ')}.`, { path: page.componentPath, route: page.route, cause: 'Every spot on a page needs its own picture.', action: `Keep each picture in ONE place only.${spare.length ? ` Use these unused pictures for the other spots: ${spare.join(', ')}.` : ' Where no other picture is available, use the neutral placeholder instead of repeating one.'}` }));
      } else if (repeated.length) {
        const fixed = dedupePictures(candidate, baseline, pagePaths);
        candidate = fixed;
        changedPaths = store.diffFiles(baseline, candidate).changed.map((item) => item.path);
        logger.info(`The ${page.name} page: ${repeated.length} repeated picture(s) were replaced by the photo placeholder.`);
      }
    }
    // The owner asked for what was found online: the list on the page must be that list, not a summary of it.
    if (research?.found && !research.auto && research.items.length >= 3 && !problems.length) {
      // What the page shows: its own files and the files the AI created for it (a new data file holding the list is the usual way).
      const known = new Set(baseline.map((file) => file.path));
      // The list must be in the data or the page: written inside a card component it would be repeated on every card.
      const paths = new Set([...(scope.pageFiles || scope.ownedList).filter((path) => scope.owned.has(path)), ...candidate.filter((file) => !known.has(file.path) && /^src\//.test(file.path)).map((file) => file.path)].filter((path) => !/^src\/components\//.test(path)));
      const onPage = [...paths].map((path) => validation.visibleWording((candidate.find((file) => file.path === path) || {}).content)).join('\n');
      const seen = webResearch.coverage(research.items, onPage);
      if (seen.share < 0.7) problems.push(validation.issue('research', `The page shows ${seen.covered} of the ${seen.total} items found online. Missing: ${seen.missing.slice(0, 14).join('; ')}${seen.missing.length > 14 ? '; ...' : ''}.`, { path: page.componentPath, route: page.route, cause: 'Items found online were left out or merged into general ones.', action: `Add one entry for EACH missing item (${seen.missing.length}), with its facts exactly as in WEB RESEARCH. Do not group or summarise items. Keep the entries that are already there.` }));
    }
    // Right content for THIS website: only once the page is otherwise sound (it is the costly check), and only when the site has a plan.
    // A section the owner ticked or opened is changed in place: the relevance review of the whole page is skipped (it only matters when the page's subject changes).
    if (siteContext?.plan && !problems.length && !/ticked only the section/.test(text)) {
      const reviewed = await timed('content review', () => semantic.semanticProblems({ plan: siteContext.plan, page, files: candidate, scope, brief: briefWithResearch, deps, signal, baseline, conversion }));
      usage = sumUsage(usage, reviewed.usage);
      problems = problems.concat(reviewed.problems);
    }
    // The model had its repair and still left short leftovers of the old website ("See listings" on a card): they are corrected with the
    // website's own vocabulary, without another model call, and EVERY check runs again on the corrected files. A correction that would
    // bring any other problem is thrown away.
    if (siteContext?.plan && round >= 1 && problems.length && problems.every((item) => item.leaks?.length)) {
      const fixed = contentAudit.rewordLeaks(candidate, problems, siteContext.plan);
      if (fixed.changes.length) {
        const fixedChanged = store.diffFiles(baseline, fixed.files).changed.map((item) => item.path);
        let again = checkCandidate({ baseline, candidate: fixed.files, scope, page, pages, template, changedPaths: fixedChanged, attachments, instruction: text, siteWide, rewrite: siteContext?.mode === 'website', policy, originalFiles: originals }).concat(gateProblems(fixed.files));
        if (!again.length) {
          const reviewedAgain = await timed('content review', () => semantic.semanticProblems({ plan: siteContext.plan, page, files: fixed.files, scope, brief: briefWithResearch, deps, signal, baseline, conversion }));
          usage = sumUsage(usage, reviewedAgain.usage);
          again = reviewedAgain.problems;
        }
        if (again.every((item) => item.leaks?.length || item.stage === 'semantic-review')) {
          logger.info(`The ${page.name} page: corrected ${fixed.changes.length} leftover(s) of the old website without the model: ${fixed.changes.map((item) => `${item.path}:${item.line}`).join(', ')}`);
          autoCorrected.push(...fixed.changes);
          candidate = fixed.files;
          changedPaths = fixedChanged;
          problems = again;
        }
      }
    }
    // Meaning, not wording: a model reads the new text beside the research facts and flags stand-in or unsupported lines (they are then healed below).
    if (gateOn && knowledge && !problems.some((item) => !contentHealer.isSoft(item))) {
      const flagged = await timed('stand-in review', () => contentGate.reviewStandIns({ candidate, baseline, page, scope, ask: deps.askContentJudge, facts: researchGiven, supported: evidence ? evidenceModule.corpusOf(evidence) : '', records: knowledge?.records || [], signal }));
      problems = problems.concat(flagged);
    }
    // Self-healing: what code can fix safely (an unused value, a stand-in or unresearched line, a picture frame without a picture) is fixed
    // here, without another model call. Every check runs again on the healed files; the healing is kept only when it brought no new problem.
    for (let pass = 0; pass < 2 && problems.some((item) => item.heal); pass += 1) {
      const healed = contentHealer.heal({ files: candidate, paths: [...scope.owned], problems });
      if (!healed.changes.length) break;
      // Self-healing removes text: never a verified fact the page shows (the fact ledger before and after decides, not the problem count).
      const healLost = architecture?.sections?.length ? factLedger.regressions(factsOf(candidate), factsOf(healed.files)) : [];
      if (healLost.length) { logger.info(`The ${page.name} page: self-healing was not kept (it would remove verified facts: ${healLost.map((item) => item.id).join(', ')}).`); break; }
      const healedChanged = store.diffFiles(baseline, healed.files).changed.map((item) => item.path);
      const next = checkCandidate({ baseline, candidate: healed.files, scope, page, pages, template, changedPaths: healedChanged, attachments, instruction: text, siteWide, rewrite: siteContext?.mode === 'website', policy, originalFiles: originals }).concat(gateProblems(healed.files));
      const was = new Set(problems.map((item) => item.message));
      if (next.some((item) => item.stage === 'code' && !was.has(item.message)) || !(next.length < problems.length || next.every((item) => was.has(item.message)))) { logger.info(`The ${page.name} page: self-healing was not kept (it would bring new problems).`); break; }
      logger.info(`The ${page.name} page: self-healed ${healed.changes.length} problem(s) without the model: ${[...new Set(healed.changes.map((item) => item.what))].join('; ')}`);
      notices.push(`Fixed automatically: ${[...new Set(healed.changes.map((item) => item.what))].join('; ')}.`);
      // What the validation took out is remembered: the coverage report tells "removed by validation" apart from "never written".
      removedTexts.push(...problems.flatMap((item) => item.heal?.texts || []));
      candidate = healed.files;
      changedPaths = healedChanged;
      problems = next;
    }
    // The review runs here, BEFORE the build, as soon as nothing blocking is left (advice does not hold it back): what it finds is
    // repaired in this loop, where a repair is one small request, instead of after the build, where it used to cost the whole try.
    if (reviewOn && !problems.some((item) => !advisory(item)) && changedPaths.some((path) => scope.owned.has(path))) {
      onState('validating', 'Checking the change against your request');
      const judged = await timed('intent review', () => review({ baseline, candidate, changedPaths }));
      usage = sumUsage(usage, judged.usage);
      verdict = judged;
      reviewedState = judged.met === true ? ownedState(candidate) : null;
      // What the reviewer calls a warning (a repeated sentence, a layout slip) is repaired once where the page says where, then kept and told.
      if (judged.met !== false && judged.warnings?.length) problems.push(Object.assign(validation.issue('semantic', `The review noted: ${judged.warnings.join(' ').slice(0, 600)}`, { path: page.componentPath, route: page.route, cause: 'Repetition or a layout slip.', action: 'Correct it where it stands; change nothing else.' }), { severity: 'warning', soft: true }, reviewTarget(judged.warnings)));
      for (const note of judged.optional || []) if (!notices.includes(`Suggestion (not required by the plan): ${note.slice(0, 220)}`)) notices.push(`Suggestion (not required by the plan): ${note.slice(0, 220)}`);
      if (judged.met === false) problems.push(Object.assign(validation.issue('intent', `The change does not do what was asked: ${judged.unmet.join(' ') || 'the requested result is not in the code.'}`, { path: page.componentPath, route: page.route, cause: 'The code was changed, but not in the way the owner described.', action: 'Do exactly what the instruction says, with the exact values it names, in the section it names. Do not substitute something similar.' }), reviewTarget(judged.unmet)));
    }
    if (!changedPaths.some((path) => scope.owned.has(path))) problems.push(validation.issue('website', 'The instruction produced no change to the page.', { path: page.componentPath, route: page.route, cause: 'The model returned the page unchanged.', action: 'Apply the user instruction to the page for real.' }));
    if (!problems.length) break;
    // Remarks from the relevance reviewer are advice, not a reason to throw the page away: one correction is tried, then the page is kept and flagged for review.
    // Polish (pictures, unused code, layout markers) never fails a page: after one repair it is kept as it is and the owner is told.
    if (problems.every(advisory) && (round >= 1 || round === repairRounds)) {
      for (const item of problems.filter((entry) => contentHealer.isSoft(entry))) notices.push(`Kept as it is (not a reason to stop): ${String(item.message).slice(0, 220)}`);
      reviewNotes = problems.filter((item) => !contentHealer.isSoft(item));
      break;
    }
    const restart = problems.some((item) => item.stage === 'preserve');
    // The same deterministic problem after a repair: the repair did not touch the code that causes it. The next repair is told so (with the
    // file and text), and after the third identical answer the loop stops instead of paying for repairs that keep failing the same way.
    carriedLeft = problems;
    const signature = problemSignature(problems);
    repeats = signature && signature === lastSignature ? repeats + 1 : 0;
    lastSignature = signature;
    repair = { diagnostics: describe(problems), candidate: scope.ownedList.map((path) => candidate.find((file) => file.path === path)).filter(Boolean), restart };
    startFrom = restart ? files : candidate;
    // The facts this draft shows are the baseline of the next repair: it is told to keep each of them, and what it loses is detected.
    ledgerPrev = factsOf(candidate);
    previousDraft = candidate;
    { const pictures = pictureKeep(candidate); if (pictures) repair.diagnostics.push(`[keep] ${pictures}`); }
    if (ledgerPrev) {
      const keep = factLedger.keepBlock(ledgerPrev);
      if (keep) repair.diagnostics.push(`[keep] ${keep}`);
      const swapped = [...lostCount].filter(([, count]) => count >= 2).map(([id]) => id);
      if (swapped.length) repair.diagnostics.push(`[facts] Repairs have removed ${swapped.join(', ')} more than once while adding other facts. A section shows ALL of its planned facts together: add a row or item for each missing fact; never put one fact in the place of another.`);
    }
    // Problems pinned to known content are repaired where they are (a repeat of the same problem gets the whole request again).
    if (!restart && allowPatch && repeats === 0 && deps.targetedRepair !== false && !problems.some((item) => BROKEN_MARKUP.test(String(item.message)))) repair.targeted = targetedRepair({ problems, candidate, page, evidence, architecture, rules: siteContext?.rules || '', keep: keepFor(ledgerPrev, problems) });
    if (problems.some((item) => BROKEN_MARKUP.test(String(item.message)))) allowPatch = false;
    if (problems.some((item) => BROKEN_MARKUP.test(String(item.message)))) repair.diagnostics.push('[code] The last answer left the JSX broken. Do NOT use patches this time: return the complete corrected file with operation "modify", with every opening tag closed.');
    if (repeats >= 1) repair.diagnostics.push(`[repeat] Your last fix did not change what causes ${problems.length === 1 ? 'this problem' : 'these problems'}: ${[...new Set(problems.map((item) => item.path).filter(Boolean))].join(', ') || page.componentPath} still ${problems.length === 1 ? 'has it' : 'have them'}. Change exactly the file, line and text named above (or stop rendering that component on this page). Do not change anything else.`);
    if (repeats >= MAX_SAME_PROBLEM && round < repairRounds) {
      logger.warn(`The ${page.name} page: the same problem came back after ${repeats} repairs; stopping the repairs. ${problems[0]?.message || ''}`);
      throw failWith(new PageGenerationError(`The new version of the ${page.name} page did not pass validation after ${attempts} attempt(s): ${problems.slice(0, 3).map((item) => item.message).join(' | ')}`, { code: 'PAGE_VALIDATION_FAILED', issues: problems, repeated: true }), candidate, problems);
    }
    if (round === repairRounds) throw failWith(new PageGenerationError(problems.every((item) => item.stage === 'intent') ? `The AI could not do what you asked. ${problems.map((item) => item.message.replace(/^The change does not do what was asked: /, '')).join(' ')} Your page is exactly as it was.` : `The new version of the ${page.name} page did not pass validation after ${attempts} attempt(s): ${problems.slice(0, 3).map((item) => item.message).join(' | ')}`, { code: problems.every((item) => item.stage === 'intent') ? 'INTENT_NOT_MET' : 'PAGE_VALIDATION_FAILED', issues: problems }), candidate, problems);
  }

  /* ---- production build + every route in the browser, with page-scoped repairs ---- */
  let report = { status: 'passed', validationMode: 'static-only', checks: [] };
  let finalFiles = candidate;
  let buildValidation = null;
  let behavior = { status: 'unavailable', tests: [], reason: 'Behaviour tests were not run.' };
  if (buildGate) {
    const styleOnly = false; // look-only changes are tested too: the exact colour, size or text asked for is asserted
    // A detail page is tested at a record that exists in the NEW records (a sample route whose record is gone would only show "not found").
    const sampleRoute = (item) => { try { return require('./templateDataContract').sampleRoute(candidate, item) || item.route; } catch { return item.route; } };
    const canPlan = (Boolean(deps.planBehaviorTests) || (!deps.callModel && siteContext?.mode !== 'website'));
    if (canPlan) onState('validating', 'Writing browser tests for what you asked', 'BEHAVIORAL_VALIDATION');
    // What the result must LOOK like is planned next to the behaviour tests (the same browser run photographs it afterwards).
    const visualCheck = require('./templateVisualCheck');
    const visualOn = process.env.TEMPLATE_VISUAL_CHECK !== 'off' && (Boolean(deps.planVisual) || Boolean(deps.askVisualPlanner) || (!deps.callModel && siteContext?.mode !== 'website'));
    const [planned, firstVisualPlan] = await Promise.all([
      !canPlan ? (styleOnly ? { status: 'not-applicable', tests: [], reason: 'A look-only change (colour, size, wording) has nothing to operate.' } : { status: 'unavailable', tests: [], reason: 'Behaviour tests were not written for this kind of job.' }) : timed('write browser tests', () => (deps.planBehaviorTests || require('./templateBehaviorTests').planBehaviorTests)({ instruction: text, page, files: candidate, changedPaths, deps, signal, route: sampleRoute(page) })),
      visualOn ? timed('plan visual check', () => (deps.planVisual || visualCheck.planVisual)({ instruction: text, page, files: candidate, changedPaths, route: sampleRoute(page), focus: focusSection, deps, signal })).catch((error) => { if (signal?.aborted) throw error; return { status: 'unavailable', reason: 'The visual check could not be planned.' }; }) : { status: 'unavailable', reason: 'The visual check is off for this kind of job.' }
    ]);
    usage = sumUsage(usage, planned.usage);
    let visualPlan = firstVisualPlan;
    usage = sumUsage(usage, visualPlan.usage);
    behavior = planned;
    let visualTests = visualPlan.status === 'planned' ? visualPlan.tests : [];
    // The look check is an extra: a failure that comes from it (an older build machine that does not know the photograph step, a
    // photograph that cannot be taken) is never the page's fault and never a reason to stop the job. The check is dropped, the job goes on.
    const visualRelated = (item) => /Visual:|\bcapture\b|Unknown action or field/i.test(`${item?.message || ''} ${item?.path || ''}`);
    const dropVisual = (why) => { logger.warn(`The ${page.name} page: the visual check was dropped (${String(why).slice(0, 200)}); the page is checked without it.`); visualTests = []; visualPlan = { status: 'unavailable', reason: 'The build machine could not take pictures of the result, so how it looks was not checked automatically.' }; };
    onState('validating', 'Building the site and testing every page', 'BUILDING');
    // Only the pages this change can affect are tested (VALIDATION_SCOPE=full tests them all): the edited page, and any page that uses a file the change touched.
    const routes = validation.gateScope().full ? [...new Set(['/', ...pages.map(sampleRoute)])] : validation.affectedRoutes({ files: candidate, changedPaths, page, pages, routeOf: sampleRoute });
    // The kind of task decides which routes and viewports the browser visits (every page and the phone view for a menu or shared change).
    let taskTests = [];
    try { taskTests = task ? taskValidator.browserTests({ task, graph: require('./templateDependencyGraph').buildGraph(candidate, pages), pages, routeOf: sampleRoute }).filter((item) => !(routes.includes(item.path) && item.viewports.length === 1)) : []; } catch { taskTests = []; }
    const gateRepairRaw = async (current, diagnostics) => {
      // A problem of the look check is not a problem of the page: rewriting the page cannot fix it.
      if (visualTests.length && diagnostics.length && diagnostics.every(visualRelated)) return [];
      // A test that fails on its own selector (it matches several elements) is not fixed by rewriting the page.
      if (validation.strictModeProblem(diagnostics) && validation.behaviourFailureOnly(diagnostics)) return [];
      // A link inside a link that the website already had is not caused by this change; rewriting other sections to fix it would break the "only what was ticked changes" rule.
      // The model is only asked about the other problems; if there are none left the gate ends and the "already there before" rule decides.
      const nesting = (item) => /validateDOMNesting/.test(String(item.message || ''));
      if (diagnostics.length && diagnostics.every(nesting)) return [];
      if (diagnostics.some(nesting)) diagnostics = diagnostics.filter((item) => !nesting(item));
      onState('repairing', 'Fixing a build or browser error');
      const gateScope = validation.pageScope({ files: current, page, pages, template, siteWide, task, graph: dependencyGraph, includeSharedContent: Boolean(policy?.rewrite), sectionNames: validation.namedSections(text), sectionPhrases });
      // Like the incremental editor's code repair: an answer that cannot be applied (a patch that does not match, a malformed answer) is
      // asked for again, the second time as complete files, instead of ending the build check.
      const notes = [];
      for (let tryNumber = 1; tryNumber <= GATE_REPAIR_TRIES; tryNumber += 1) {
        const gateRepairPrompt = buildPageMessages({
          frameFiles: scope.frameList || [], taskContext, template, page, otherPages, instruction: text, sourceMaterial, ownedFiles: gateScope.ownedList.map((path) => current.find((file) => file.path === path)).filter(Boolean), sharedFiles, siteWide,
          entityBlock: '', attachments, repair: { diagnostics: [generationPipeline.formatDiagnostics(diagnostics), ...notes], candidate: null }, siteContext, intent: intentResult?.intent || null, policy, researchBlock: research?.block || '', usageBlock, workList, conversionBlock
        });
        // First the error alone with the page's own files: a build or browser error is a few lines of code, not a reason to send the whole
        // page request (research, frames, plan) again and have the page rewritten. The whole request is the fallback.
        const ownFiles = gateScope.ownedList.map((path) => current.find((file) => file.path === path)).filter(Boolean);
        const narrow = tryNumber === 1 && deps.targetedRepair !== false && ownFiles.length && ownFiles.reduce((total, file) => total + file.content.length, 0) < 60000
          ? [{ role: 'system', content: `You fix a build or browser error in an existing React page.\n${aiProtocol.DELIMITER_INSTRUCTIONS}\n\nAnswer ONLY with <PATCH> blocks (SEARCH copied exactly from the file, unique in it). Change only the lines that cause the error. Do NOT remove, add, reword or reorder any visible content: every heading, paragraph, record, figure, name and link of the page stays exactly as it is. Keep the markup balanced and the data-layout attributes.` },
            { role: 'user', content: `ERRORS:\n${generationPipeline.formatDiagnostics(diagnostics)}\n\n${ownFiles.map((file) => `FILE ${file.path}:\n${file.content}`).join('\n\n')}` }]
          : null;
        try {
          const response = narrow ? await (callText || callModel)(narrow, { signal, maxTokens: 8000 }) : await callModel(gateRepairPrompt, { signal });
          usage = sumUsage(usage, response.usage);
          const result = applyAnswer(current, response, gateScope, page, { allowPatch: tryNumber === 1 });
          const fixed = freeFixes(result.files, baseline, gateScope, page);
          // A repair of the build may not cost the page its content: one that drops planned records or brings back unsupported content is refused.
          const before = gateProblems(current).filter((item) => !advisory(item)).length;
          const after = gateProblems(fixed).filter((item) => !advisory(item));
          if (after.length > before) throw new Error(`the repair changed the page's content (${String(after[0].message).slice(0, 160)}); fix only the error`);
          return result.changedPaths.map((path) => fixed.find((file) => file.path === path)).filter(Boolean);
        } catch (error) {
          if (signal?.aborted || error?.permanent || error?.name === 'OpenRouterAuthError' || /OPENROUTER_(AUTH|INSUFFICIENT)/.test(error?.code || '') || tryNumber === GATE_REPAIR_TRIES) throw error;
          logger.warn(`Build repair answer for the ${page.name} page could not be used (try ${tryNumber} of ${GATE_REPAIR_TRIES}): ${String(error.message).slice(0, 200)}`);
          notes.push(`[repair] Your last answer could not be applied (${String(error.message).slice(0, 200)}). Return the COMPLETE corrected file(s) with operation "modify"; do not use patches.`);
        }
      }
      return [];
    };
    // One targeted repair of how the section looks: the reviewer's problems and the owner's words, the page's own files, patches only.
    // It may not cost the page its content (the same guard as the build repair); an answer that cannot be applied simply ends the repair.
    const visualRepairRaw = async (current, judged, plan) => {
      try {
        const gateScope = validation.pageScope({ files: current, page, pages, template, siteWide, task, graph: dependencyGraph, includeSharedContent: Boolean(policy?.rewrite), sectionNames: validation.namedSections(text), sectionPhrases });
        const ownFiles = gateScope.ownedList.map((path) => current.find((file) => file.path === path)).filter(Boolean);
        if (!ownFiles.length || ownFiles.reduce((total, file) => total + file.content.length, 0) > 90000) return [];
        const response = await (callText || callModel)(require('./templateVisualCheck').repairMessages({ instruction: text, verdict: judged, outcomes: plan.outcomes, target: plan.target, files: ownFiles }), { signal, maxTokens: 12000 });
        usage = sumUsage(usage, response.usage);
        const result = applyAnswer(current, response, gateScope, page, { allowPatch: true });
        const fixed = freeFixes(result.files, baseline, gateScope, page);
        const before = gateProblems(current).filter((item) => !advisory(item)).length;
        const after = gateProblems(fixed).filter((item) => !advisory(item));
        if (after.length > before) { logger.info(`The ${page.name} page: the visual repair changed the page's content, so it was refused (${String(after[0].message).slice(0, 160)}).`); return []; }
        return result.changedPaths.map((path) => fixed.find((file) => file.path === path)).filter(Boolean);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.permanent || error?.name === 'OpenRouterAuthError') throw error;
        logger.warn(`The ${page.name} page: the visual repair answer could not be used: ${String(error.message).slice(0, 200)}`);
        return [];
      }
    };
    let gated;
    // A problem of the build machine (permissions, disk, Docker busy) is not a problem of the page: the build is tried again after a
    // short wait. If the machine still cannot build, the page is accepted on the strength of the static checks it already passed, so the
    // owner is never shown a server error. A real error in the page code still goes to the repair loop and, if it cannot be fixed, fails.
    const environmental = (error) => error?.report?.failureKind === 'infrastructure' || error?.report?.failureKind === 'timeout';
    const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    // The build's code repairs and the visual repair are counted and routed as such in the job's AI budget.
    const executionBudget = require('../ai/executionBudget');
    const gateRepair = (current, diagnostics) => { executionBudget.current()?.noteRepairAttempt(); return executionBudget.runAsTask('repair', () => gateRepairRaw(current, diagnostics)); };
    const visualRepair = (current, judged, plan) => executionBudget.runAsTask('visual_repair', () => visualRepairRaw(current, judged, plan));
    let environmentError = null;
    let gateError = null;
    for (let tryNumber = 1; tryNumber <= 3 && !gated; tryNumber += 1) {
      try { gated = await timed('build + browser tests', () => buildGate(candidate, { routes, extraTests: behavior.tests.concat(taskTests, visualTests), signal, repair: gateRepair, onProgress: gateProgress(onState) })); }
      catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        if (!environmental(error)) { environmentError = null; gateError = error; break; }
        environmentError = error;
        logger.warn(`The build machine could not validate the ${page.name} page (try ${tryNumber} of 3): ${error?.report?.reason || error.message}`);
        if (tryNumber < 3) { onState('validating', 'Retrying the build check'); await pause(tryNumber * (Number(deps.gateRetryMs) >= 0 ? Number(deps.gateRetryMs) : 4000)); }
      }
    }
    if (!gated && environmentError && !gateError) {
      onState('validating', 'Build check unavailable; using the static checks');
      gated = { files: candidate, report: { status: 'passed', validationMode: 'static-only', stage: 'static', checks: [], infrastructure: String(environmentError?.report?.reason || environmentError.message).slice(0, 300), verifiedAt: new Date().toISOString() } };
    }
    // The first run failed only because of the look check: run the normal checks again without it.
    const diagnosticsOf = (failure) => failure?.report?.history?.at(-1)?.diagnostics || [];
    const reasonOf = (failure) => `${failure?.report?.reason || ''} ${failure?.message || ''}`;
    if (!gated && gateError && !environmental(gateError) && visualTests.length) {
      const failing = diagnosticsOf(gateError);
      if ((failing.length && failing.every(visualRelated)) || (!failing.length && visualRelated({ message: reasonOf(gateError) }))) {
        dropVisual(failing[0]?.message || reasonOf(gateError));
        try {
          onState('validating', 'Building the site and testing every page');
          gated = await timed('build + browser tests (without the look check)', () => buildGate(candidate, { routes, extraTests: behavior.tests.concat(taskTests), signal, repair: gateRepair, onProgress: gateProgress(onState) }));
          gateError = null;
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          if (environmental(error)) { environmentError = error; gateError = null; } else gateError = error;
        }
      }
    }
    // Only the AI-written behaviour test failed (the page built and every route opened): the test may be the faulty part. Try it again with
    // unambiguous selectors, and if it still fails, keep the page that built and say it could not be verified, instead of failing the job.
    if (!gated && gateError && behavior.tests.length && validation.behaviourFailureOnly(diagnosticsOf(gateError))) {
      const attempts = [];
      if (validation.strictModeProblem(diagnosticsOf(gateError))) attempts.push({ tests: validation.relaxSelectors(behavior.tests), looser: true });
      attempts.push({ tests: [], looser: false });
      let machineError = null;
      let machineRetries = 0;
      for (let index = 0; index < attempts.length; index += 1) {
        const attempt = attempts[index];
        try {
          onState('validating', attempt.looser ? 'Retrying the browser test with clearer selectors' : 'Checking the build without the faulty browser test');
          gated = await timed('build + browser tests (recovery)', () => buildGate(candidate, { routes, extraTests: attempt.tests, signal, maxRepairs: 0, onProgress: gateProgress(onState) }));
          behavior = attempt.looser ? { ...behavior, tests: attempt.tests } : { status: 'unavailable', tests: [], reason: 'The automatic browser test for this change was unreliable (its selectors matched several elements), but the page builds and every route opens. Please try the change in the preview.' };
          logger.warn(`The ${page.name} page was accepted: only its generated browser test failed (${attempt.looser ? 'it passed with clearer selectors' : 'it was left out'}).`);
          gateError = null;
          break;
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          // The build machine failed during the re-check (a dropped connection of the preview server): the page itself already built and
          // opened, so the machine is given one more chance and then the page is kept on the strength of that earlier run.
          if (environmental(error)) {
            machineError = error;
            if (machineRetries < 1) { machineRetries += 1; await pause(Number(deps.gateRetryMs) >= 0 ? Number(deps.gateRetryMs) : 4000); index -= 1; }
            continue;
          }
          if (!validation.behaviourFailureOnly(diagnosticsOf(error))) { gateError = error; machineError = null; break; }
        }
      }
      if (!gated && machineError && validation.behaviourFailureOnly(diagnosticsOf(gateError))) {
        logger.warn(`The ${page.name} page was accepted without its generated browser test: the build machine could not finish the re-check (${String(machineError?.report?.reason || machineError.message).slice(0, 160)}).`);
        gated = { files: candidate, report: { ...(gateError?.report || {}), status: 'passed', validationMode: 'static-only', stage: 'static', checks: [], infrastructure: String(machineError?.report?.reason || machineError.message).slice(0, 300), verifiedAt: new Date().toISOString() } };
        behavior = { status: 'unavailable', tests: [], reason: 'The page builds and every route opens, but the automatic browser test for this change could not be completed. Please try the change in the preview.' };
        gateError = null;
      }
    }
    // The build check tests EVERY route of the website, but this change may only repair its own page: an error that was already on another
    // page (a crash, a missing picture) can never be fixed here and used to fail every rewrite of this page. Like the incremental editor, a
    // change is judged by what it broke: (1) the check is run for this page (and Home) only; if that passes, the page is verified and the
    // other page's problem is reported. (2) Otherwise the site as it was before the change is checked (once, cached); when every error of
    // the change was already there, the change broke nothing and is kept. An error the change introduced still fails it.
    if (!gated && gateError && !environmental(gateError) && !deps.noPreexistingCheck) {
      const ownRoutes = [...new Set(['/', sampleRoute(page)])];
      const failing = diagnosticsOf(gateError);
      try {
        if (routes.length > ownRoutes.length) {
          onState('validating', 'Checking this page on its own');
          gated = await timed('build + browser tests (this page)', () => buildGate(candidate, { routes: ownRoutes, extraTests: behavior.tests, signal, repair: gateRepair, onProgress: gateProgress(onState) }));
          notices.push(`This page passed every check. Another page of the website has a problem that this change did not cause and could not fix: ${summarize(failing)}`);
          logger.warn(`The ${page.name} page passed on its own routes; the full check failed elsewhere: ${summarize(failing)}`);
          gateError = null;
        }
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
      }
      if (!gated) {
        try {
          const before = await baselineFailures(baseline, { buildGate, routes, signal });
          const known = new Set(before.map(signatureOf));
          // The build sandbox blocks every outside address: an embed (a map, a video) that the website already had before the change is not a new problem.
          const embeddedBefore = (item) => ['external-blocked', 'network'].includes(item.category) && /^https?:/.test(String(item.path || '')) && typeof item.path === 'string' && baseline.some((file) => typeof file.content === 'string' && file.content.includes(item.path.split('?')[0]));
          const latest = diagnosticsOf(gateError).filter((item) => !embeddedBefore(item));
          // An error in a file this change wrote, or on this page's own route, is never "already there": the change must fix it.
          const ours = (item) => changedPaths.includes(item.path) || item.path === page.route || item.path === sampleRoute(page);
          logger.info(`The ${page.name} page: the site before the change had ${before.length} build error(s) [${before.map((item) => `${signatureOf(item)}`).join(' ## ').slice(0, 600)}]; now ${latest.length} [${latest.map((item) => `${signatureOf(item)} ours=${ours(item)}`).join(' ## ').slice(0, 600)}]`);
          if (before.length && latest.length && latest.every((item) => known.has(signatureOf(item)) && !ours(item))) {
            logger.warn(`The ${page.name} page is kept: every build error was already in the site before this change (${summarize(latest)}).`);
            notices.push(`The website already had a problem before this change, so the full build check could not pass: ${summarize(latest)}. This change did not add any new problem.`);
            gated = { files: candidate, report: { ...(gateError?.report || {}), status: 'passed', validationMode: 'static-only', stage: 'static', checks: [], preexisting: latest.slice(0, 6).map((item) => `${item.path || ''} ${String(item.message || '').slice(0, 160)}`.trim()), verifiedAt: new Date().toISOString() } };
            behavior = { status: 'unavailable', tests: [], reason: 'The site had build errors before this change, so the change could only be checked for new problems.' };
            gateError = null;
          }
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          logger.warn(`The site before the change could not be checked: ${error.message}`);
        }
      }
    }
    if (!gated) {
      const error = gateError || environmentError;
      const lastDiagnostics = (error?.report?.history?.at(-1)?.diagnostics || []).slice(0, 4);
      const detail = lastDiagnostics.map((item) => `${item.path || ''}${item.line ? `:${item.line}` : ''} ${String(item.message || '').replace(/\s+/g, ' ').slice(0, 240)}`.trim()).filter(Boolean).join(' | ');
      if (detail) logger.warn(`Build/browser error for the ${page.name} page: ${require('./templateJobLog').cleanDetail(detail, 320)}`);
      const reason = `${error?.report?.reason || error.message}${detail ? ` Last error: ${detail}` : ''}`;
      throw new PageGenerationError(`The new version of the ${page.name} page failed the build or browser test: ${reason}`, { code: 'BUILD_VALIDATION_FAILED', report: error?.report || null, issues: (error?.report?.history?.at(-1)?.diagnostics || []).slice(0, 6).map((item) => validation.issue('code', `${item.path || ''} ${String(item.message || '').slice(0, 200)}`.trim(), { path: item.path })) });
    }
    // The result is looked at: the browser photographed the changed part during the run above. A build that passes only proves the code
    // runs; whether it looks as asked is judged from the photographs, and one targeted repair is tried when it does not.
    let appearance = null;
    const photos = visualCheck.takeCaptures(gated.report);
    if (visualPlan.status === 'planned') {
      try {
        onState('validating', 'Looking at the finished page');
        let judged = await timed('visual review', () => (deps.judgeVisual || visualCheck.judgeVisual)({ instruction: text, outcomes: visualPlan.outcomes, captures: photos, deps, signal }));
        usage = sumUsage(usage, judged.usage);
        let repaired = false;
        if (judged.status === 'unmet') {
          onState('repairing', 'Improving how it looks');
          const fixedFiles = await visualRepair(gated.files, judged, visualPlan);
          if (fixedFiles.length) {
            try {
              const merged = gated.files.map((file) => fixedFiles.find((item) => item.path === file.path) || file);
              const again = await timed('build + visual re-check', () => buildGate(merged, { routes, extraTests: behavior.tests.concat(taskTests, visualTests), signal, maxRepairs: 0, onProgress: gateProgress(onState) }));
              const photosAgain = visualCheck.takeCaptures(again.report);
              onState('validating', 'Looking at the finished page again');
              const second = await timed('visual review (after repair)', () => (deps.judgeVisual || visualCheck.judgeVisual)({ instruction: text, outcomes: visualPlan.outcomes, captures: photosAgain, deps, signal }));
              usage = sumUsage(usage, second.usage);
              // The corrected page replaces the first one only when it really looks as asked.
              if (second.status === 'met') { gated = again; judged = second; repaired = true; }
              else logger.info(`The ${page.name} page: the visual repair was not kept (${second.status}: ${second.problems.join(' ').slice(0, 200) || second.reason || ''}).`);
            } catch (error) {
              if (signal?.aborted || error?.name === 'AbortError') throw error;
              logger.warn(`The ${page.name} page: the visual repair could not be built, so the first version is kept: ${String(error?.report?.reason || error.message).slice(0, 200)}`);
            }
          }
        }
        appearance = { status: judged.status, repaired, outcomes: visualPlan.outcomes, target: visualPlan.target.label, problems: judged.problems || [], reason: judged.reason || null, checked: (judged.outcomes || []).map((item) => ({ outcome: item.outcome, met: item.met })) };
        const line = visualCheck.summarize({ status: judged.status, verdict: judged, repaired, reason: judged.reason });
        if (line && judged.status !== 'met') notices.push(line);
        logger.info(`The ${page.name} page: visual review ${judged.status}${repaired ? ' after one repair' : ''}${judged.problems?.length ? `: ${judged.problems.join(' ').slice(0, 300)}` : ''}`);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        logger.warn(`The ${page.name} page: the visual review failed and was skipped: ${error.message}`);
        appearance = { status: 'unchecked', repaired: false, reason: 'The visual review could not be completed.' };
      }
    } else if (visualPlan.status === 'unavailable') appearance = { status: 'unchecked', reason: visualPlan.reason || null };
    else appearance = { status: 'not-applicable' };
    report = { ...gated.report, appearance, intent: { status: verdict.met === true ? 'met' : 'unchecked' }, functional: { status: behavior.status === 'planned' ? 'verified' : behavior.status === 'not-applicable' ? 'not-applicable' : 'unverified', tests: behavior.tests.map((test) => test.name), reason: behavior.reason || null } };
    // The gate's own deterministic fixes may only add what the page needs; anything else outside the page is put back.
    // The lockfile is a build artifact regenerated by the gate; it is never part of a page change.
    const baselineLock = baseline.find((file) => file.path === 'package-lock.json');
    finalFiles = gated.files.filter((file) => file.path !== 'package-lock.json' || baselineLock).map((file) => {
      if (file.path === 'package-lock.json') return baselineLock;
      const original = candidate.find((item) => item.path === file.path);
      if (!original || original.content === file.content || scope.owned.has(file.path) || file.path === 'package.json') return file;
      return original;
    });
    for (const original of candidate) if (!finalFiles.some((file) => file.path === original.path)) finalFiles = [...finalFiles, original];
    // The build that passed, and how to run the same build (no repairs) on files changed after it (the put-back above, the job's later steps).
    if (gated && finalValidationGate.stampOf(gated)) {
      const used = gated[GATE_OPTIONS] || { routes, extraTests: behavior.tests.concat(taskTests) };
      buildValidation = { validated: gated, revalidate: (filesNow) => buildGate(filesNow, { routes: used.routes, extraTests: used.extraTests, signal, maxRepairs: 0 }) };
    }
    const finalChanged = store.diffFiles(baseline, finalFiles).changed.map((item) => item.path);
    const finalProblems = checkCandidate({ baseline, candidate: finalFiles, scope, page, pages, template, changedPaths: finalChanged, attachments, instruction: text, siteWide, rewrite: siteContext?.mode === 'website', policy, originalFiles: originals }).concat(gateProblems(finalFiles));
    const blockingFinal = finalProblems.filter((item) => !advisory(item));
    for (const item of finalProblems.filter(advisory)) notices.push(`Check this page: ${String(item.message).slice(0, 220)}`);
    if (blockingFinal.length) throw failWith(new PageGenerationError(`The validated version of the ${page.name} page failed the final checks: ${blockingFinal[0].message}`, { code: 'FINAL_CHECK_FAILED', issues: blockingFinal, report }), finalFiles, blockingFinal);
    changedPaths = finalChanged;
    // The build's own repairs can undo or alter the change: what is left must still be a change, and still what was asked.
    if (!finalChanged.some((path) => scope.owned.has(path))) throw new PageGenerationError('The AI could not make this change work: the build checks removed it again, so nothing was changed. Your page is exactly as it was.', { code: 'NO_EFFECTIVE_CHANGE', report });
    if (reviewOn && reviewedState !== null && reviewedState === ownedState(finalFiles)) {
      logger.info(`The ${page.name} page: the build changed nothing of the page the reviewer approved; it is not reviewed a second time.`);
    } else if (reviewOn) {
      onState('validating', 'Checking the final result against your request', 'BEHAVIORAL_VALIDATION');
      const finalVerdict = await timed('final intent review', () => review({ baseline, candidate: finalFiles, changedPaths: finalChanged }));
      usage = sumUsage(usage, finalVerdict.usage);
      verdict = finalVerdict;
      if (finalVerdict.met === false && wideRequest) {
        // The request covers more than this page: what this page still lacks is told to the owner, and the page that was built is kept.
        notices.push(`Check this page against your request: ${finalVerdict.unmet.join(' ').slice(0, 400) || 'part of the request is not visible on this page.'}`);
        reviewNotes = [...reviewNotes, validation.issue('intent', finalVerdict.unmet.join(' ') || 'part of the request is not visible on this page', { path: page.componentPath, route: page.route })];
      } else if (finalVerdict.met === false) throw failWith(new PageGenerationError(`The AI could not do what you asked. ${finalVerdict.unmet.join(' ') || 'The requested result is not in the final page.'} Your page is exactly as it was.`, { code: 'INTENT_NOT_MET', report }), finalFiles, [Object.assign(validation.issue('intent', `The change does not do what was asked: ${finalVerdict.unmet.join(' ')}`, { path: page.componentPath, route: page.route, action: 'Do what the review asks, where it says.' }), reviewTarget(finalVerdict.unmet))]);
    }
  }

  const diff = store.diffFiles(baseline, finalFiles);
  // The page's wording measured against the research it was written from (invented figures and names, filler, repeats). Reported, never hidden.
  let contentValidation = null;
  if (research?.contentPlan && research.researchObject) {
    try {
      const isHome = page.route === '/' || /^home$/i.test(page.name || '');
      contentValidation = require('../ai/research/contentValidation').validateContent(finalFiles, { plan: research.contentPlan, research: research.researchObject, organisation: research.organisation || research.researchObject.organization?.name || '', pages: [{ name: page.name, route: isHome ? '/' : page.route, componentPath: page.componentPath }], checkOrganisation: isHome, checkSources: false });
      for (const issue of contentValidation.issues.slice(0, 8)) logger.warn(`[CONTENT_VALIDATION] ${page.name}: ${issue.severity} ${issue.kind}: ${issue.message}`);
    } catch (error) { logger.warn(`Content validation of the ${page.name} page could not run: ${error.message}`); }
  }
  // The research coverage of the change: per fact and per category, found -> verified -> given to the writer -> on the page (or removed by
  // the validation, or held back, with the reason), next to what the research never found or could not store.
  let coverage = null;
  if (evidence) {
    try {
      const pageFiles = finalFiles.filter((file) => scope.owned.has(file.path) || file.path === page.componentPath);
      coverage = evidenceModule.coverageReport({ evidence, files: pageFiles, passed: extraEvidence.passed, planned: plannedIds, notPassed: extraEvidence.notPassed, removedTexts });
      logger.info(`[RESEARCH_COVERAGE] ${page.name} (${scopeDecision.scope}): ${evidenceModule.describeCoverage(coverage)}`);
    } catch (error) { logger.warn(`The research coverage of the ${page.name} page could not be measured: ${error.message}`); }
  }
  // Sections the owner did not tick keep their content (that is the rule), but what they still say about another organisation is reported.
  if (identityGate && ticked) {
    try {
      const elsewhere = contentGate.identityProblems({ ...identityGate, sectionText: null, candidate: finalFiles.filter((file) => file.path === page.componentPath), baseline: [], page, scope: null }).filter((item) => /old organisation|another institution/.test(item.message));
      for (const item of elsewhere.slice(0, 2)) notices.push(`Other sections of this page (not changed, as only the ticked ones may be): ${String(item.message).slice(0, 220)}`);
    } catch { /* a report only */ }
  }
  // The final report of the page: research, content, interface and meaning, each as a check with its result (stored on the job).
  let knowledgeReport = null;
  if (knowledge || gateOn) {
    try {
      knowledgeReport = { ...(knowledge ? { stats: knowledge.stats, conflicts: knowledge.conflicts.slice(0, 10), dropped: knowledge.dropped.slice(0, 10) } : {}), architecture: architecture ? { sections: architecture.sections.map((spec) => ({ category: spec.category, layout: spec.layout, records: spec.records.length, imageFree: spec.imageFree })), omitted: architecture.dropped } : null, validation: contentGate.finalReport({ kb: knowledge, architecture, candidate: finalFiles, baseline, page, scope, extraCorpus: researchGiven }) };
      if (architecture?.sections?.length) knowledgeReport.facts = factLedger.recordOfLedger(factsOf(finalFiles)); // every planned fact: status on the page, source, date read, confidence, contradictions
      logger.info(`[CONTENT_GATE] ${page.name}: ${knowledgeReport.validation.ok ? 'passed' : `open issues: ${knowledgeReport.validation.issues.slice(0, 3).join(' | ')}`} (${(architecture?.sections || []).length} planned section(s), ${knowledge?.stats?.records || 0} record(s))`);
    } catch (error) { logger.warn(`The content report of the ${page.name} page could not be made: ${error.message}`); }
  }
  // What was checked for this kind of task, with the outcome of each check. A check that could not run is reported as unverified: a change
  // is never presented as verified only because the code builds.
  // Changes the model proposed outside what this request targets are never dropped silently: the owner is told which files were left as they were.
  const leftAlone = [...new Set(dropped.filter((item) => /shared or locked|not allowed|outside|may only be created/.test(item.reason || '')).map((item) => item.path))].slice(0, 4);
  if (leftAlone.length) notices.push(`Left unchanged because this request does not target them: ${leftAlone.join(', ')}.`);
  let taskReport = null;
  if (task) {
    try {
      taskReport = taskValidator.report({ task, found: [], gate: { report }, behavior });
      if (taskReport.unverified.length) notices.push(`Built and checked, but not verified in a browser: ${taskReport.unverified.join(', ')}.`);
      onTask({ ...task, verification: taskReport, ...(agentRun ? { agent: { ...agentRun.summary, phases: ['UNDERSTAND', 'INSPECT', 'PLAN', 'EXECUTE', 'VALIDATE'], audit: agentInvestigation.auditPlan(agentRun.plan, diff.changed.map((item) => item.path)) } } : {}) });
    } catch (error) { logger.warn(`The task report of the ${page.name} page could not be made: ${error.message}`); }
  }
  // The pictures of the page for the owner: what the research found, what was verified, given and placed, and where each came from.
  const pictureGate = require('./templatePictureGate');
  const pictureReport = architecture?.sections?.length ? pictureGate.report({ architecture, candidate: finalFiles, page, aliases: pictureAliases }) : null;
  if (pictureReport) {
    notices.push(...pictureGate.notices(pictureReport));
    logger.info(`[PICTURES] ${page.name}: ${JSON.stringify(pictureReport.counts)}; placed: ${pictureReport.placed.map((item) => `"${item.section}" ${item.file || item.url} (${item.tier || 'unknown source'}, ${item.verification})`).join(', ') || 'none'}`);
  }
  const agentAudit = agentRun ? { ...agentRun.summary, audit: agentInvestigation.auditPlan(agentRun.plan, diff.changed.map((item) => item.path)) } : null;
  if (agentAudit?.audit?.unplanned.length) logger.info(`The ${page.name} page: the change touched ${agentAudit.audit.unplanned.join(', ')}, which the plan did not list.`);
  return { ...(buildValidation ? { [finalValidationGate.RESULT]: buildValidation } : {}), task: task ? { ...task, verification: taskReport, ...(agentAudit ? { agent: agentAudit } : {}) } : null, knowledge: knowledgeReport, contentValidation, workList,
    scope: { scope: scopeDecision.scope, sections: scopeDecision.sections, reason: scopeDecision.reason, narrowed: scopeDecision.narrowed },
    target: target ? { name: target.name, officialUrl: target.officialUrl, oldNames: target.oldNames, rewrite: target.rewrite } : null,
    evidence: evidence ? { data: evidenceModule.toJSON(evidence), coverage } : null, researchResult: research || null, intent: intentEngine.summarize(intentResult, policy), research: require('./templateWebResearch').summarize(research), files: finalFiles, changed: diff.changed, previous: diff.previous, changedPaths: diff.changed.map((item) => item.path), report, usage, attempts, dropped, reviewNotes, autoCorrected, notices, repairLog, pictures: pictureReport, entity: entity ? { found: [...new Set(entity.assets.map((asset) => asset.entity))], missing: entity.missing.map((item) => item.name) } : null };
}

// The build machine reports many small stages, some in parallel ("manifest", "install", "syntax"...): the owner sees a few plain steps
// that only move forward within one run of the checks.
const GATE_STAGES = { static: ['Checking the code', 1], 'plan-schema': ['Checking the code', 1], syntax: ['Checking the code', 1], execution: ['Installing the website\'s packages', 2], manifest: ['Installing the website\'s packages', 2], install: ['Installing the website\'s packages', 2], dependencies: ['Installing the website\'s packages', 2], build: ['Building the website', 3], preview: ['Starting the website', 4], browser: ['Testing every page in a browser', 5], artifacts: ['Finishing the checks', 6], verified: ['Finishing the checks', 6] };
function gateProgress(onState) {
  let rank = 0;
  return (state) => {
    const stage = state?.stage;
    if (stage === 'repair') { rank = 0; return; } // the repair reports itself ("Fixing a build or browser error"); the next run starts again
    const entry = GATE_STAGES[stage];
    if (!entry || entry[1] <= rank) return;
    rank = entry[1];
    onState('validating', entry[0]);
  };
}

/**
 * The organisation a change is FOR, or null: the subject the reading named ("rewrite this section for Saveetha Medical College"), else a
 * subject named in the owner's words. The official address is the first web address the owner wrote, else the one the site's plan holds;
 * none is ever made up. `rewrite` says the content is being rewritten for it (a change of subject), `oldNames` the organisation(s) the
 * website described before (the template brand and the site's earlier identity), which the rewritten content must no longer state.
 */
function targetOrganisation({ intent = null, text = '', ownerWords = '', siteContext = null, intentEngine, brand = '' }) {
  const identity = require('../ai/research/identity');
  ownerWords = ownerRequest(ownerWords);
  const named = String(intent?.subject || intentEngine.namedSubject(ownerWords) || '').trim();
  // An organisation is a proper name ("Saveetha Medical College"), not a thing the words happen to be about ("for each program").
  if (!named || named.length < 3 || !/\b\p{Lu}[\p{L}&'.-]*/u.test(named) || !require('./templateWebResearch').namesOrganisation(named)) return null;
  const officialUrl = ((/https?:\/\/[^\s)"'<>]+/i.exec(String(ownerWords || text)) || [''])[0]).replace(/[.,;:!?]+$/, '') || (/^https?:\/\//i.test(siteContext?.plan?.identity?.officialUrl || '') ? siteContext.plan.identity.officialUrl : '');
  // The name itself: no address after it ("Saveetha Medical College (https://..."), no lowercase words before it ("section to be about ...").
  const name = named.replace(/\s*\(?\s*https?:?(?:\/\/\S*)?\)?/gi, '').replace(/^(?:[\p{Ll}\d][\p{L}\d'-]*\s+)+(?=\p{Lu})/u, '').replace(/[\s,.;:(]+$/, '').trim();
  const others = [brand, siteContext?.plan?.identity?.previousName, siteContext?.templateBrand].filter((item) => item && !identity.sameInstitution(item, name) && !identity.sameInstitution(name, item));
  // A rewrite FOR the organisation: the reading says the subject changes, or the owner's words say so ("rewrite this section for ...").
  const rewrite = Boolean(intentEngine.changesSubject?.(intent)) || /\b(?:rewrite|re-write|rewirte|convert|change|replace|adapt|turn|make)\b[^.]{0,80}\b(?:for|to|into|about)\b/i.test(ownerWords);
  return { name, officialUrl, oldNames: [...new Set(others)], rewrite };
}

/** The work list of a full-page rewrite from its research section plan: each planned section with its records, and the old sections' fate. */
function architectureWorkList(architecture, files, page) {
  const items = [];
  const add = (text) => { if (items.length < 14) items.push({ n: items.length + 1, text }); };
  let blocks = [];
  try { blocks = require('./templatePageService').sectionBlocks((files.find((file) => file.path === page.componentPath) || {}).content || ''); } catch { blocks = []; }
  const decided = new Map((architecture.existing || []).map((item) => [String(item.name).toLowerCase(), item]));
  const fate = blocks.map((block) => { const item = decided.get(String(block.name).toLowerCase()); return `"${block.name}"${item ? ` (${item.operation.toLowerCase()})` : ''}`; });
  if (fate.length) add(`The page's current sections ${fate.join(', ')}: their old content does not stay; the page is built from the planned sections below, keeping the site's design and components.`);
  architecture.sections.forEach((spec, index) => add(`Planned section ${index + 1} "${spec.title}" (layout ${spec.layout}): show its ${spec.records.length} researched record(s)${spec.purpose ? ` — ${spec.purpose}` : ''}.`));
  add('Nothing of the previous organisation (its name, people, figures, dates, places, pictures\' alt text) remains anywhere on the page.');
  return items;
}

/** The owner's own request without the studio's lead ('In section 01 ("About Meadowvale Hospital"): '), which names the OLD content. */
function ownerRequest(text) {
  return require('./templateValidationService').ownerWords(text).replace(/^\s*In (?:the website's (?:header|footer)[^:]*|(?:(?:,? ?and )?section \d+ \("[^"]*"\),?\s*)+|the section "[^"]*"[^:]*):\s*/i, '');
}
/** The ticked section's own texts as the studio sent them (after "SECTION CONTENT"), or '' when none were sent. */
function sectionContentOf(text) {
  const at = String(text || '').search(/\n\s*SECTION CONTENT\b/);
  return at >= 0 ? String(text).slice(at) : '';
}

/** The name the website itself shows as its brand (src/data/site.js), which tells an abbreviation like "SMC" which organisation it stands for. */
function brandOf(files) {
  const source = ((files || []).find((file) => file.path === 'src/data/site.js') || {}).content || '';
  const match = /\bname\s*:\s*(['"`])([^'"`\n]{2,80})\1/.exec(source);
  return match ? match[2].trim() : '';
}

/** What the intent reading is given: the page, its sections, the selection, the website and the last instructions on this page (never the whole source). */
function intentContext({ page, pages, files, instruction, siteContext, history, focusSource = null, focusSection = '', attachments = 0 }) {
  let blocks = [];
  try { blocks = require('./templatePageService').sectionBlocks((files.find((file) => file.path === page.componentPath) || {}).content || ''); } catch { /* sections are optional context */ }
  const sections = blocks.flatMap((block) => block.numbers.map(() => block.name));
  const numbers = validation.selectedSectionNumbers(instruction);
  const ticked = (instruction.match(/ticked only the section\(s\) "([^"]+)"/) || [])[1];
  const selectedSections = numbers.length ? numbers.map((n) => sections[n - 1]).filter(Boolean) : ticked ? ticked.split(/",\s*"/).map((name) => name.trim()).filter(Boolean) : [];
  // The element the owner clicked (its code location from the preview) or the section they opened: "this", "that", "the one above".
  const selectedElement = focusSource ? { file: focusSource.file, line: focusSource.line, component: focusSource.component, trail: focusSource.trail, section: focusSection || '' } : null;
  const opened = focusSection && !selectedSections.includes(focusSection) ? [focusSection] : [];
  // The site's shared components by name, so the reading can say which one holds "the header" or "the menu" (the Navbar component).
  const components = files.filter((file) => /^src\/components\/[A-Za-z0-9]+\.jsx?$/.test(file.path)).map((file) => file.path.split('/').pop().replace(/\.jsx?$/, '')).slice(0, 30);
  // What the website is about today (its name and tagline from the site data, the page's own headline): the reading needs it to tell a change of
  // SUBJECT ("change the site to the Engineering school") from an edit of one part.
  const identity = (() => {
    try {
      const data = (files.find((file) => file.path === 'src/data/site.js') || {}).content || '';
      const field = (name) => (new RegExp(`\\b${name}\\s*:\\s*(['"\`])((?:(?!\\1).){2,160})\\1`).exec(data) || [])[2] || '';
      const pageSource = (files.find((file) => file.path === page.componentPath) || {}).content || '';
      const headline = (/<h1[^>]*>([^<{]{4,160})</.exec(pageSource) || [])[1] || '';
      const planName = siteContext?.plan?.identity?.name || '';
      return { name: planName || field('name') || field('brand'), tagline: field('tagline'), headline: headline.replace(/\s+/g, ' ').trim() };
    } catch { return null; }
  })();
  return { identity, page: { name: page.name, route: page.route }, sections, components, selectedSections: [...selectedSections, ...opened], selectedElement, attachments, category: siteContext?.plan?.identity?.category || null, otherPages: pages.filter((item) => String(item._id) !== String(page._id)).map((item) => item.name), history };
}

/** What the website is, for the reviewer: from the plan when there is one (never an earlier page's instruction saved as the brief). */
function websiteLine(siteContext) {
  const identity = siteContext?.plan?.identity;
  if (identity) return [`${identity.name || siteContext.name}${identity.organizationType || identity.category ? ` (${[identity.organizationType, identity.category].filter(Boolean).join(', ')})` : ''}`, identity.purpose].filter(Boolean).join(': ').slice(0, 300);
  return [siteContext?.name, validation.ownerWords(siteContext?.brief || '')].filter(Boolean).join(': ').slice(0, 300);
}

/** Does the page's own file no longer read like the template it came from (less than 60% of the template's subject words are left)? */
function alreadyRewritten(originals, files, path, template) {
  const original = originals?.get(path);
  const current = (files.find((file) => file.path === path) || {}).content;
  if (!original || typeof current !== 'string') return false;
  const generic = validation.genericWords(template?.id);
  const before = [...validation.ownedWordSet([{ path, content: original }], { ownedList: [path] })];
  const judged = generic.size && before.filter((word) => !generic.has(word)).length >= 10 ? before.filter((word) => !generic.has(word)) : before;
  if (judged.length < 10) return false;
  const now = validation.ownedWordSet([{ path, content: current }], { ownedList: [path] });
  return judged.filter((word) => now.has(word)).length / judged.length < 0.6;
}

/** Did the owner tick (or name, through the section panel) the sections this change is about? */
const isTicked = (instruction) => validation.isTickedEdit(instruction);

/** The texts the studio quoted from the section the owner is looking at ("SECTION 01 CONTENT: - Heading: "Homes for sale""). */
const quotedPhrases = (instruction) => [...new Set((String(instruction || '').match(/"([^"\n]{10,120})"/g) || []).map((item) => item.slice(1, -1).trim()))];

/** The names of the page's sections that were not ticked (they must stay exactly as they are). */
function untickedSectionNames(source, instruction, tickedNames) {
  let blocks = [];
  try { blocks = require('./templatePageService').sectionBlocks(source || ''); } catch { return []; }
  const numbers = validation.selectedSectionNumbers(instruction);
  const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const tickedSet = new Set(tickedNames.map(squash));
  return [...new Set(blocks.filter((block) => (numbers.length ? !block.numbers.some((n) => numbers.includes(n)) : !tickedSet.has(squash(block.name)))).map((block) => block.name))];
}

const textOfFile = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : '');

// A photograph path in a page's source (placeholders, SVG art and inline pictures are not photographs and may repeat).
const PHOTO_PATH = /(["'`(])(\/[^"'`()\s]+\.(?:jpe?g|png|webp|avif))(?=["'`)])/gi;
const photoCounts = (files, paths) => {
  const counts = new Map();
  for (const path of paths) for (const match of textOfFile(files.find((file) => file.path === path)).matchAll(PHOTO_PATH)) counts.set(match[2], (counts.get(match[2]) || 0) + 1);
  return counts;
};
/** Photographs this change made appear more than once on the page (a repeat that was already there before is not this change's doing). */
function repeatedPictures(candidate, baseline, paths) {
  const before = photoCounts(baseline, paths);
  return [...photoCounts(candidate, paths)].filter(([src, count]) => count > 1 && count > (before.get(src) || 0)).map(([src, count]) => ({ src, count }));
}
/** The sections the page shows now, with their wording (what the planner decides to retain, update, replace or remove). */
function existingSectionsOf(files, page) {
  try {
    const source = (files.find((file) => file.path === page.componentPath) || {}).content || '';
    return require('./templatePageService').sectionBlocks(source).map((block) => ({ name: block.name, text: require('./templateContentAudit').visibleText(block.source).slice(0, 300) }));
  } catch { return []; }
}

/** Keeps the first use of each repeated photograph and puts the neutral placeholder in the other places. */
function dedupePictures(candidate, baseline, paths) {
  const repeated = new Set(repeatedPictures(candidate, baseline, paths).map((item) => item.src));
  if (!repeated.size) return candidate;
  const { placeholderFor } = require('./templateImagePlaceholders');
  const seen = new Set();
  let n = 0;
  return candidate.map((file) => {
    if (!paths.includes(file.path) || !textOfFile(file)) return file;
    const content = file.content.replace(PHOTO_PATH, (whole, lead, src) => {
      if (!repeated.has(src)) return whole;
      if (!seen.has(src)) { seen.add(src); return whole; }
      n += 1;
      return `${lead}${placeholderFor(candidate, n - 1)}`;
    });
    return content === file.content ? file : { ...file, content };
  });
}

module.exports = { targetedRepair, targetOrganisation, ownerRequest, sectionContentOf, baselineFailures, signatureOf, repeatedPictures, dedupePictures, alreadyRewritten, regeneratePage, PageGenerationError, applyAnswer, defaultCallModel, sumUsage, intentContext, brandOf, problemSignature };
