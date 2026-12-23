/**
 * The memory of a project in one object, for every place that edits it or reads it (project edits, chat, the planner and builder agents,
 * Template Studio, the deterministic engines, theme and picture tools).
 *
 *   open()        reads what the owner's message does to the lasting rules (from the intent step's own answer when it ran, else one small
 *                 model call), checks that answer, writes it, and returns the rules that apply to this edit.
 *   forProject()  the same object for a tool that has no message of its own to read (a theme change, a picture request).
 *
 * Rules apply by this precedence: the owner's current explicit instruction, then the newest rule, then older rules (decisionRules.js).
 * A failure here is logged and the edit goes on without memory; it never changes a rule by guessing.
 */
const decisionMemory = require('./decisionMemory');
const conversationMemory = require('./conversationMemory');
const decisionRules = require('./decisionRules');
const memoryOps = require('./memoryOps');
const memoryReader = require('./memoryReader');
const ruleCompliance = require('./ruleCompliance');
const logger = require('../../utils/logger');

const describe = (element) => (element ? [`the ${element.tagName ? `<${String(element.tagName).toLowerCase()}>` : 'element'}`, element.text || element.textContent ? `"${String(element.text || element.textContent).replace(/\s+/g, ' ').trim().slice(0, 80)}"` : '', element.sourceFile ? `in ${element.sourceFile}` : ''].filter(Boolean).join(' ') : '');

// Without a database connection nothing can be read or saved; a call would wait for the driver's buffer timeout, so memory is simply off.
const connected = () => require('mongoose').connection.readyState === 1;
const idsOf = (items) => (items || []).map((item) => String(item._id));

const none = () => ({
  decisions: [], applicable: [], result: decisionMemory.EMPTY, onlyRules: false, note: '', rules: '', trace: null, pending: [], readerUsage: null,
  async earlier() { return ''; }, check() { return ''; },
  async gate({ after }) { return { files: after, status: 'skipped', blocked: false, violations: [], warnings: [] }; },
  guardRepair(repair) { return repair; }, async advise() { return { notes: [], status: 'skipped' }; }, async persist() { return []; }
});

/** A rule written in a message about a project that does not exist yet: it has everything a saved rule has except an id in the database. */
const pendingRule = (op, index) => ({
  _id: `pending:${index}`, id: `pending:${index}`, pending: true, text: op.original || op.meaning, meaning: op.meaning, key: decisionRules.keyOf(op.meaning), polarity: op.polarity, protective: op.polarity === 'forbids',
  appliesTo: op.appliesTo, language: op.language, confidence: op.confidence, rationale: op.rationale, createdAt: new Date(), version: 1, status: 'active'
});

/** Builds the object the callers use from what is known about this edit's rules. */
async function view({ projectId, jobId, userId, conversation, prompt, route, model, size, stored, plan, result, pending, lifted, reading, query, deps }) {
  const now = projectId ? await decisionMemory.active(projectId) : pending;
  const resolved = decisionRules.resolve({ active: now, lifted });
  const selection = await decisionRules.select({ rules: resolved.applicable, query: `${prompt}\n${query || ''}`, model, size });
  const block = decisionMemory.promptBlock(selection, { overridden: resolved.overridden, conflicts: resolved.conflicts });
  const note = decisionMemory.noteFor(result);
  const notes = [];
  const trace = {
    reader: reading?.source || 'none', active: now.map((item) => ({ id: String(item._id), version: item.version })),
    // Which rule was applied, replaced, ended or lifted for this edit only: the record of what memory did with this message.
    record: { applied: idsOf(selection.included), notShown: idsOf(selection.left), replaced: idsOf(result.replaced), revoked: idsOf(result.ended), lifted: idsOf(resolved.overridden), saved: idsOf(result.saved), conflicts: resolved.conflicts },
    budget: { tokens: selection.tokens, allowed: selection.allowed, protectiveOverBudget: selection.protectiveOverBudget },
    asks: result.asks.length, pending: pending.map((item) => ({ text: item.text, meaning: item.meaning, polarity: item.polarity })), compliance: null, possiblyBroken: []
  };
  if (now.length || note) logger.info(`Job ${jobId} memory (${trace.reader}): ${now.length} lasting rule(s), ${selection.included.length} shown${resolved.overridden.length ? `, ${resolved.overridden.length} lifted for this edit` : ''}${note ? `, ${result.saved.length} saved, ${result.replaced.length} replaced, ${result.ended.length} ended, ${result.asks.length} question(s)` : ''}.`);

  const onlyRules = plan ? plan.actNow === false : false;
  const rulesText = block;
  const vetOptions = (extra) => ({ rules: resolved.applicable, request: prompt, deps, ...extra });

  const self = {
    decisions: now, applicable: resolved.applicable, result, onlyRules, note, trace, rules: rulesText, pending, readerUsage: reading?.usage || null,
    async earlier(targetPaths) {
      try {
        const history = require('../ai/incrementalEditor').conversationHistory(conversation, 60);
        // A message that only set or ended a rule is not an edit; the rules in force are listed on their own.
        const rulesOnly = new Set((conversation?.messages || []).filter((message) => message.meta?.rulesOnly).map((message) => String(message.content).slice(0, 400)));
        return conversationMemory.earlierBlock({ history: history.map((turn) => ({ ...turn, rulesOnly: rulesOnly.has(turn.instruction) })), targetPaths, failed: await conversationMemory.failedSince(projectId, jobId), model, size });
      } catch (error) { logger.warn(`Job ${jobId}: earlier edits could not be read: ${error.message}`); return ''; }
    },
    /** What the compliance check found, as lines for the owner. Empty when nothing needs saying. */
    check() { return notes.join(' '); },
    /**
     * The proposed change is judged against the rules that apply, corrected when it breaks one, and refused when it still does.
     * `correct` is the caller's own way of correcting; without one the patch correction of the visual repair is used.
     */
    async gate({ before, after, request = prompt, correct = null, signal, onUsage = null, attempts = 2 }) {
      if (!resolved.applicable.length) return { files: after, status: 'skipped', blocked: false, violations: [], warnings: [] };
      try {
        const fix = correct || ruleCompliance.patchCorrection({ before, request, rulesText, model, signal, onUsage });
        const outcome = await ruleCompliance.enforce({ rules: resolved.applicable, before, after, request, correct: fix, attempts, deps, signal });
        trace.compliance = { status: outcome.status, attempts: outcome.attempts, violations: outcome.violations.map((item) => ({ rule: item.ruleId, file: item.file, confidence: item.confidence })), warnings: outcome.warnings.length };
        if (outcome.status === 'unchecked') notes.push('Your lasting rules could not be checked against this change (the checking model was not available).');
        for (const warning of outcome.warnings) notes.push(`Please check: this change may touch your rule "${warning.rule}"${warning.explanation ? ` (${warning.explanation.replace(/[.\s]+$/, '')})` : ''}.`);
        if (outcome.attempts > 0 && !outcome.blocked) notes.push('The change was first corrected so that it keeps your lasting rules.');
        return { ...outcome, message: outcome.blocked ? ruleCompliance.sayBlocked(outcome.violations) : '' };
      } catch (error) {
        if (signal?.aborted) throw error;
        logger.warn(`Job ${jobId}: the lasting rules could not be checked: ${error.message}`);
        return { files: after, status: 'unchecked', blocked: false, violations: [], warnings: [] };
      }
    },
    /** A correction step (visual repair) that must not undo the rules either: its result is judged like any other change. */
    guardRepair(repair, before) {
      if (!repair || !resolved.applicable.length) return repair;
      return async (args) => {
        const repaired = await repair(args);
        const verdict = await ruleCompliance.vet(vetOptions({ before, after: repaired }));
        const blocking = verdict.violations.filter((item) => item.blocking);
        if (blocking.length) throw new Error(`the correction would break your lasting rule "${blocking[0].rule}"`);
        return repaired;
      };
    },
    /** For tools that carry out the owner's own explicit action (a theme, a picture): the owner decides, but is told when a rule is touched. */
    async advise({ before, after, action = 'this change', signal }) {
      if (!resolved.applicable.length) return { notes: [], status: 'skipped' };
      const verdict = await ruleCompliance.vet(vetOptions({ before, after, request: action, signal }));
      const lines = verdict.violations.map((item) => `${action[0].toUpperCase()}${action.slice(1)} may touch your lasting rule "${item.rule}"${item.explanation ? ` (${item.explanation.replace(/[.\s]+$/, '')})` : ''}. It was applied because you asked for it.`);
      return { notes: lines, status: verdict.status, violations: verdict.violations };
    },
    /** Rules said while the project did not exist yet are saved once it does. Running it again saves nothing twice. */
    async persist(newProjectId, { revision = null } = {}) {
      if (!pending.length || !newProjectId) return [];
      try {
        const saved = await decisionMemory.apply({ projectId: newProjectId, userId, jobId, conversationId: conversation?.conversationId || null, revision, route, plan: { creates: plan.creates, supersedes: [], revokes: [], overrides: [], asks: [] } });
        if (saved.fresh.length) logger.info(`Job ${jobId}: ${saved.fresh.length} lasting rule(s) from the first message were saved with the new project.`);
        return saved.fresh;
      } catch (error) {
        logger.error(`Job ${jobId}: the rules from the first message could not be saved (${error.message}); they are kept in the job record (analysis.memory.pending).`);
        return [];
      }
    }
  };
  return self;
}

/**
 * @param understand  optional async ({ rules }) => intent result: the caller's own intent step, run once with the rules in its context.
 *                    Its answer is used when it contains the memory part; otherwise the message is read by memoryReader.
 */
async function open({ jobId, project = null, projectId = null, userId = null, conversation = null, prompt = '', selectedElement = null, route = null, model = null, size = 'section', query = '', understand = null, deps = {}, signal } = {}) {
  if (!decisionMemory.enabled() || !connected()) return none();
  const id = project?._id || projectId || null;
  try {
    const stored = id ? decisionRules.order(await decisionMemory.active(id)) : [];
    let reading = null;
    if (typeof understand === 'function') {
      try { reading = memoryReader.fromIntent(await understand({ rules: stored })); }
      catch (error) { if (signal?.aborted) throw error; logger.warn(`Job ${jobId}: the intent step failed; the message is read for rules on its own: ${error.message}`); }
    }
    if (!reading) reading = await memoryReader.read({ message: prompt, rules: stored, selected: describe(selectedElement), deps, signal });
    const plan = memoryOps.plan(reading.ops, stored, { message: prompt, actNow: reading.actNow });
    const lifted = plan.overrides.flatMap((item) => idsOf(item.rules));
    let result; let pending = [];
    if (id) {
      result = await decisionMemory.apply({ projectId: id, userId, jobId, conversationId: conversation?.conversationId || null, revision: project?.revision ?? null, route, plan });
    } else {
      // The project does not exist yet: the validated rules wait here (and in the job's record) and are saved when it is created.
      result = decisionMemory.emptyResult();
      result.asks = plan.asks;
      pending = [...plan.creates, ...plan.supersedes].map((item, index) => pendingRule(item.op, index));
      result.pending = pending;
    }
    return await view({ projectId: id, jobId, userId, conversation, prompt, route, model, size, stored, plan, result, pending, lifted, reading, query, deps });
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`Job ${jobId}: project memory is not available (${error.message}); the edit goes on without it.`);
    return none();
  }
}

/** The memory of a project for a tool that acts without a message to read. */
async function forProject({ projectId, jobId = null, userId = null, prompt = '', query = '', model = null, size = 'section', deps = {} } = {}) {
  if (!decisionMemory.enabled() || !projectId || !connected()) return none();
  try {
    const result = decisionMemory.emptyResult();
    return await view({ projectId, jobId, userId, conversation: null, prompt, route: null, model, size, stored: [], plan: null, result, pending: [], lifted: [], reading: null, query, deps });
  } catch (error) {
    logger.warn(`Project memory is not available (${error.message}).`);
    return none();
  }
}

/** Tells the owner when a tool they used themselves (a theme, a picture) touched a lasting rule. The owner's own action is never refused. */
async function advise({ projectId, before, after, action = 'this change', deps = {} } = {}) {
  try { return (await (await forProject({ projectId, deps, prompt: action })).advise({ before, after, action })).notes; }
  catch (error) { logger.warn(`Lasting rules could not be checked for ${action}: ${error.message}`); return []; }
}

module.exports = { open, forProject, advise, none, describe };
