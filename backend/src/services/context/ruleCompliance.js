/**
 * Does a proposed change break a lasting rule of the project? The change is shown to the model as a real diff next to the rules that
 * apply to this edit, and the model judges what the change DOES to the website (a rule about the logo is not broken by editing a
 * footer link, even if both are in one file). No word of any rule is searched for in the changed lines.
 *
 * When the model cannot be asked, the answer is "unchecked" and the owner is told so; the check never invents a verdict and never
 * blocks on its own failure.
 */
const crypto = require('crypto');
const decisionRules = require('./decisionRules');
const logger = require('../../utils/logger');

const blockAt = () => { const value = Number(process.env.MEMORY_BLOCK_CONFIDENCE); return value > 0 && value <= 1 ? value : 0.7; };
const enabled = () => String(process.env.MEMORY_COMPLIANCE || 'on').toLowerCase() !== 'off';
const MAX_DIFF = 16000;
const MAX_FILE_DIFF = 5000;
const CONTEXT = 2;

const cache = new Map();
const remember = (key, value) => { if (cache.size >= 100) cache.delete(cache.keys().next().value); cache.set(key, value); return value; };

const textOf = (file) => (file && file.encoding !== 'base64' && typeof file.content === 'string' ? file.content : null);

/** Changed lines of one file as hunks with a little context. Common head and tail are skipped; the middle is compared line by line. */
function hunksOf(oldText, newText) {
  const a = oldText.split('\n'); const b = newText.split('\n');
  let head = 0; while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0; while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const x = a.slice(head, a.length - tail); const y = b.slice(head, b.length - tail);
  const ops = [];
  if (x.length * y.length <= 2_000_000) {
    const table = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i -= 1) for (let j = y.length - 1; j >= 0; j -= 1) table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0; let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { ops.push([' ', x[i]]); i += 1; j += 1; } else if (table[i + 1][j] >= table[i][j + 1]) { ops.push(['-', x[i]]); i += 1; } else { ops.push(['+', y[j]]); j += 1; }
    }
    while (i < x.length) { ops.push(['-', x[i]]); i += 1; }
    while (j < y.length) { ops.push(['+', y[j]]); j += 1; }
  } else { x.forEach((line) => ops.push(['-', line])); y.forEach((line) => ops.push(['+', line])); }
  const before = a.slice(Math.max(0, head - CONTEXT), head).map((line) => [' ', line]);
  const after = a.slice(a.length - tail, a.length - tail + CONTEXT).map((line) => [' ', line]);
  return [...before, ...ops, ...after].map(([mark, line]) => `${mark}${line}`).join('\n');
}

/** The change between two versions of a project, as text for the model. Files it cannot read (pictures) are listed by name. */
function diffOf(before = [], after = [], { maxChars = MAX_DIFF } = {}) {
  const old = new Map((before || []).map((file) => [file.path, file]));
  const now = new Map((after || []).map((file) => [file.path, file]));
  const parts = []; const paths = [];
  for (const [path, file] of now) {
    const was = old.get(path);
    const text = textOf(file);
    if (text === null) { if (!was || was.content !== file.content) { parts.push(`--- ${path}: binary file ${was ? 'changed' : 'added'}`); paths.push(path); } continue; }
    const wasText = was ? textOf(was) : '';
    if (wasText === null) continue;
    if (was && wasText === text) continue;
    paths.push(path);
    parts.push(`--- ${path}${was ? '' : ' (new file)'}\n${hunksOf(wasText, text).slice(0, MAX_FILE_DIFF)}`);
  }
  for (const path of old.keys()) if (!now.has(path)) { parts.push(`--- ${path}: file deleted`); paths.push(path); }
  const text = parts.join('\n\n');
  return { text: text.length > maxChars ? `${text.slice(0, maxChars)}\n... (the change is longer than this; the rest is not shown)` : text, paths, truncated: text.length > maxChars };
}

const SYSTEM = `You check a proposed change to a website against the lasting rules its owner set. You are given the RULES (R1, R2, ...), the owner's CURRENT REQUEST and the CHANGE (a diff of the project files).
Judge what the change DOES to the website, not whether words of a rule appear in the changed lines. A rule about one thing is not broken by a change to another thing, even in the same file. A change breaks a "must not happen" rule only if it makes that thing happen; it breaks a "must hold" rule only if it stops that from being true.
If the owner's current request explicitly asks for exactly what a rule forbids or changes, the request wins: do not report that rule.
Answer with ONE JSON object: {"violations": [{"rule": "R1", "confidence": 0..1, "file": "path of the file that does it", "explanation": "one sentence: what the change does and which rule it breaks"}]}. Report only real breaches; an empty list means the change keeps every rule. Confidence is how sure you are that the rule is broken.`;

let override = null;
/** Tests replace the model with a function (messages) => text. */
function setAsk(fn) { override = fn; }
function askFn(deps = {}) {
  if (deps.askMemory) return deps.askMemory;
  if (override) return async (messages) => ({ content: await override(messages), usage: null });
  if (!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key')) return null;
  return require('../ai/intentUnderstandingService').askModel();
}

/**
 * @param rules  the rules that apply to this edit (the order is the precedence; the ids R1.. follow it)
 * @returns {{ status: 'ok'|'violations'|'unchecked'|'skipped', violations: Array<{ rule, ruleId, file, explanation, confidence, blocking }>, usage? }}
 */
async function vet({ rules = [], before = [], after = [], request = '', deps = {}, signal } = {}) {
  if (!enabled() || !rules.length) return { status: 'skipped', violations: [] };
  const change = diffOf(before, after);
  if (!change.text) return { status: 'skipped', violations: [] };
  const listed = rules.slice(0, 80);
  const key = crypto.createHash('sha1').update(JSON.stringify([listed.map((rule) => [decisionRules.idOf(rule), decisionRules.meaningOf(rule)]), String(request).slice(0, 600), change.text])).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const ask = askFn(deps);
  if (!ask) return { status: 'unchecked', violations: [], reason: 'No model is configured.' };
  const list = listed.map((rule, index) => `R${index + 1}: ${decisionRules.meaningOf(rule)} [${decisionRules.isProtective(rule) ? 'must not happen' : 'must hold'}]`).join('\n');
  try {
    const answer = await ask([{ role: 'system', content: SYSTEM }, { role: 'user', content: `RULES:\n${list}\n\nCURRENT REQUEST:\n${String(request).slice(0, 1200)}\n\nCHANGE:\n${change.text}` }], { signal });
    const parsed = require('../ai/intentUnderstandingService').parseJson(answer.content);
    if (!parsed || !Array.isArray(parsed.violations)) return { status: 'unchecked', violations: [], reason: 'The check gave no usable answer.', usage: answer.usage || null };
    const violations = parsed.violations.map((item) => {
      const rule = listed[Number(String(item?.rule || '').replace(/\D/g, '')) - 1];
      if (!rule) return null;
      const confidence = Math.min(1, Math.max(0, Number(item.confidence) || 0));
      return { rule: decisionRules.meaningOf(rule), ruleId: decisionRules.idOf(rule), file: String(item.file || '').slice(0, 200), explanation: String(item.explanation || '').slice(0, 300), confidence, blocking: confidence >= blockAt() };
    }).filter(Boolean);
    return remember(key, { status: violations.length ? 'violations' : 'ok', violations, usage: answer.usage || null });
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`Rule compliance check unavailable: ${error.message}`);
    return { status: 'unchecked', violations: [], reason: error.message };
  }
}

/**
 * Vets a change and, when it breaks a rule, has the change corrected (`correct` is given the files and the breaches and returns new
 * files) until it keeps the rules or the attempts are used. A change that still breaks a rule is reported as blocked: nothing is accepted.
 * @returns {{ files, status, blocked: boolean, violations, warnings, attempts: number }}
 */
async function enforce({ rules, before, after, request, correct = null, attempts = 2, deps = {}, signal } = {}) {
  let files = after; const trail = [];
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    const verdict = await vet({ rules, before, after: files, request, deps, signal });
    if (verdict.status === 'unchecked' || verdict.status === 'skipped') return { files, status: verdict.status, blocked: false, violations: [], warnings: [], attempts: attempt, reason: verdict.reason };
    const blocking = verdict.violations.filter((item) => item.blocking);
    const warnings = verdict.violations.filter((item) => !item.blocking);
    if (!blocking.length) return { files, status: verdict.violations.length ? 'warnings' : 'ok', blocked: false, violations: [], warnings, attempts: attempt };
    trail.push(blocking);
    if (attempt === attempts || !correct) return { files, status: 'violations', blocked: true, violations: blocking, warnings, attempts: attempt };
    try { files = await correct({ files, violations: blocking, attempt: attempt + 1 }); }
    catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`Rule correction ${attempt + 1} failed: ${error.message}`);
      return { files, status: 'violations', blocked: true, violations: blocking, warnings, attempts: attempt + 1 };
    }
  }
  return { files, status: 'violations', blocked: true, violations: trail[trail.length - 1] || [], warnings: [], attempts };
}

/**
 * The default correction: the visual-repair prompt (same patch format and scope guard) with the breached rules as the issues.
 * `model` is the job's model; `rulesText` is the rules block, so the correcting model sees every rule.
 */
function patchCorrection({ before, request, rulesText = '', model = null, signal = null, onUsage = null }) {
  return async ({ files, violations, attempt }) => {
    const aiProtocol = require('../ai/aiProtocol');
    const repairPrompt = require('../ai/repairPrompt');
    const openrouter = require('../ai/openrouterService');
    const changedPaths = diffOf(before, files).paths;
    const issues = violations.map((item) => ({ kind: 'rule-violation', rule: item.rule, file: item.file, problem: item.explanation, requiredAction: 'Undo only the part of the change that breaks this rule. Keep everything else the request needs.' }));
    const built = repairPrompt.buildRepairMessages({ rules: rulesText, prompt: request, attempt, issues, files, changedPaths, delimiterInstructions: aiProtocol.DELIMITER_INSTRUCTIONS });
    const completion = await openrouter.generateCompletion(built.messages, { task: 'validation', model, temperature: 0, max_tokens: 16000, reasoning: { effort: 'minimal', exclude: true }, response_format: false, signal });
    if (onUsage) onUsage(completion, built.messages);
    const parsed = aiProtocol.parseAIResponse(completion, null);
    const outside = parsed.files.filter((operation) => !built.editablePaths.has(operation.path));
    if (outside.length) throw new Error(`the correction tried to change files outside this edit (${outside.map((operation) => operation.path).join(', ')})`);
    const checked = aiProtocol.validateFileOperations(parsed, files);
    return aiProtocol.applyOperationsSafely(files, checked.files).files;
  };
}

const sayBlocked = (violations) => `The change would break your lasting rule${violations.length > 1 ? 's' : ''}: ${violations.map((item) => `"${item.rule}"${item.explanation ? ` (${item.explanation.replace(/[.\s]+$/, '')})` : ''}`).join('; ')}. The project was not changed. If you want this once, say so and the rule will be lifted for that edit.`;

module.exports = { vet, enforce, diffOf, patchCorrection, sayBlocked, setAsk, enabled, blockAt };
