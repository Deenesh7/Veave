/**
 * One AI execution budget per job. Every model call made for the job (planning, the main generation, targeted repairs, visual repairs,
 * reading the request, research decisions, reviews, fallbacks and retries) is checked against it and counted in it, in one place:
 * openrouterService asks `beforeCall` before it sends anything and calls `afterCall` with the answer. The budget travels with the job in
 * the async context (utils/aiContext), so a nested service, a child agent or a retry loop started underneath uses the same budget and
 * cannot start one of its own: `runWithBudget` keeps the budget that is already there.
 *
 * Limits come from config/aiConfig (AI_BUDGET_<PROFILE>_<LIMIT>, with the documented defaults there). Three profiles:
 *  - edit: changing an existing project (incremental edits, the agent chat, /ai/modify): the specification's limits;
 *  - template: a Template Studio page or section change. Its existing pipeline reads the request, investigates the code with a read-only
 *    agent (up to 6 model turns), writes the page, and heals itself (3 tries, each with up to 3 repair rounds and 3 build repairs): the
 *    edit limits would stop ordinary page changes, so its limits bound that existing pipeline instead (and its 30-minute job limit);
 *  - build: making a whole website (new website, clone, a whole Template Studio site), which writes one or more pages per call.
 * Every limit is finite, tokens and credits included (WP3 / F-COST4): no value means "no limit".
 */
const aiContext = require('../../utils/aiContext');
const { AIBudgetExhaustedError } = require('../../utils/errors');

const KINDS = ['planning', 'generation', 'repair', 'visual_repair', 'other'];
const KIND_LIMIT = { planning: 'planningCalls', generation: 'generationCalls', repair: 'repairCalls', visual_repair: 'visualRepairCalls' };

// The limits of each profile, and their AI_BUDGET_<PROFILE>_<LIMIT> settings, are kept with the other AI settings (config/aiConfig).
const aiConfig = require('../../config/aiConfig');
const DEFAULTS = aiConfig.BUDGET_DEFAULTS;

/** The limits of a profile from the configuration (AI_BUDGET_EDIT_TOTAL_CALLS=8 etc.); an invalid value is an error naming it. */
function limitsFor(profile = 'edit', env = process.env, overrides = {}) {
  return { ...aiConfig.budgetLimits(profile, env), ...overrides };
}

/** The kind of call a task is counted as (see modelRouting.TASKS). */
function kindOf(task) {
  if (task === 'planning') return 'planning';
  if (task === 'generation' || task === 'edit_small' || task === 'edit_large') return 'generation';
  if (task === 'repair') return 'repair';
  if (task === 'visual_repair') return 'visual_repair';
  return 'other';
}

const tokensOf = (usage) => {
  const total = Number(usage?.total_tokens ?? usage?.totalTokens);
  if (Number.isFinite(total) && total > 0) return total;
  return (Number(usage?.prompt_tokens ?? usage?.promptTokens) || 0) + (Number(usage?.completion_tokens ?? usage?.completionTokens) || 0);
};

class ExecutionBudget {
  constructor({ profile = 'edit', limits = null, label = '', now = () => Date.now() } = {}) {
    if (!DEFAULTS[profile]) limitsFor(profile); // an unknown profile is a configuration error (it names the profile)
    this.profile = profile;
    this.limits = limits ? { ...limitsFor(this.profile), ...limits } : limitsFor(this.profile);
    this.label = label;
    this.now = now;
    this.startedAt = now();
    this.calls = { total: 0, failed: 0, ...Object.fromEntries(KINDS.map((kind) => [kind, 0])) };
    this.tokens = 0;
    this.repairAttempts = 0;
    this.models = {}; // model -> { calls, failed, tokens }
    this.fallbacks = []; // { task, from, to, reason, outcome }
    this.stopReason = null;
    this.stopKind = null;
    // Browser work (the defect checks and the visual comparison): renders, their time (stabilisation and screenshots included), pixel
    // comparison time, screenshots, crash recoveries, browser launches and time spent waiting for a browser slot.
    this.render = { renders: 0, renderMs: 0, pixelMs: 0, screenshots: 0, crashRecoveries: 0, launches: 0, queueWaitMs: 0, refused: 0, stopped: null };
  }

  /** Why another render (taking `screenshots` pictures) may not start now, or null. Never throws: the caller reports INCOMPLETE. */
  renderRefusal({ screenshots = 0 } = {}) {
    const l = this.limits; const r = this.render;
    if (r.renders >= l.renders) return { reason: 'renders', message: `the limit of ${l.renders} page renders was reached` };
    if (r.renderMs + r.pixelMs >= l.renderSeconds * 1000) return { reason: 'render_time', message: `the limit of ${l.renderSeconds} seconds of rendering was reached` };
    if (screenshots && r.screenshots + screenshots > l.screenshots) return { reason: 'screenshots', message: `the limit of ${l.screenshots} screenshots was reached` };
    if (r.crashRecoveries > l.crashRecoveries) return { reason: 'crash_recoveries', message: `the browser crashed more than ${l.crashRecoveries} time(s)` };
    return null;
  }

  /** Called before a render that may be refused (the visual comparison). Returns the refusal, or null when the render may start. */
  beforeRender() {
    const refused = this.renderRefusal();
    if (refused) { this.render.refused += 1; if (!this.render.stopped) this.render.stopped = refused.reason; this.changed(); }
    return refused;
  }

  /** Whether one more screenshot fits the budget (counted when it is taken, through afterRender). */
  allowScreenshot(pending = 0) { return this.render.screenshots + pending + 1 <= this.limits.screenshots; }

  /** Called after every render, refused or not counted beforehand: its time, screenshots, crash recoveries, launches and queue wait. */
  afterRender({ ms = 0, screenshots = 0, crashRecoveries = 0, launches = 0, queueWaitMs = 0 } = {}) {
    const r = this.render;
    r.renders += 1; r.renderMs += Math.max(0, ms); r.screenshots += screenshots; r.crashRecoveries += crashRecoveries;
    r.launches += launches; r.queueWaitMs += Math.max(0, queueWaitMs);
    this.changed();
  }

  /** Pixel comparison time (it counts towards the render time limit). */
  notePixelWork(ms = 0) { this.render.pixelMs += Math.max(0, ms); this.changed(); }

  elapsedMs() { return this.now() - this.startedAt; }

  credits() {
    if (!this.tokens) return 0;
    return require('../billing/plans').creditsForTokens(this.tokens);
  }

  /** Why a call of this kind may not start now, or null. */
  refusal(kind) {
    const l = this.limits;
    if (this.elapsedMs() >= l.maxSeconds * 1000) return { reason: 'time', message: `the time limit of ${l.maxSeconds} seconds was reached` };
    if (this.calls.total >= l.totalCalls) return { reason: 'total_calls', message: `the limit of ${l.totalCalls} AI calls was reached` };
    const limitKey = KIND_LIMIT[kind];
    if (limitKey && this.calls[kind] >= l[limitKey]) return { reason: `${kind}_calls`, message: `the limit of ${l[limitKey]} ${kind.replace('_', ' ')} call(s) was reached` };
    if (this.tokens >= l.maxTokens) return { reason: 'tokens', message: `the limit of ${l.maxTokens} tokens was reached` };
    if (this.credits() >= l.maxCredits) return { reason: 'credits', message: `the limit of ${l.maxCredits} credits was reached` };
    return null;
  }

  /** Called before every model call (fallback attempts and retries included). Throws AIBudgetExhaustedError instead of starting it. */
  beforeCall({ task = 'other', model = null } = {}) {
    const kind = kindOf(task);
    const refused = this.refusal(kind);
    if (refused) {
      if (!this.stopReason) { this.stopReason = refused.reason; this.stopKind = kind; }
      throw new AIBudgetExhaustedError(`The AI stopped because ${refused.message} for this ${this.profile === 'build' ? 'website' : 'edit'}. The last saved version of the project is unchanged.`, { reason: refused.reason, usage: this.summary() });
    }
    this.calls.total += 1;
    this.calls[kind] += 1;
    if (model) this.models[model] = this.models[model] || { calls: 0, failed: 0, tokens: 0 };
    if (model) this.models[model].calls += 1;
    return kind;
  }

  /** Called after every model call that was started, with its usage (tokens) or its failure. */
  afterCall({ model = null, usage = null, ok = true } = {}) {
    const tokens = tokensOf(usage);
    this.tokens += tokens;
    if (!ok) this.calls.failed += 1;
    if (model && this.models[model]) {
      this.models[model].tokens += tokens;
      if (!ok) this.models[model].failed += 1;
    }
    this.changed();
  }

  noteFallback(entry) { this.fallbacks.push({ ...entry, at: this.elapsedMs() }); this.changed(); }

  /** Lets the owner persist the record after each call (a job resumed after a restart continues from it: see restore). */
  changed() { if (typeof this.onChange === 'function') { try { this.onChange(this); } catch { /* recording only */ } } }

  /**
   * Continues from a stored record (summary()) of the same job: a job resumed after a restart, or retried, does not get a fresh budget.
   * Its time keeps counting from where it stopped.
   */
  restore(record) {
    if (!record || typeof record !== 'object' || !record.calls) return this;
    for (const key of Object.keys(this.calls)) this.calls[key] = Math.max(this.calls[key], Number(record.calls[key]) || 0);
    this.tokens = Math.max(this.tokens, Number(record.tokens) || 0);
    this.repairAttempts = Math.max(this.repairAttempts, Number(record.repairAttempts) || 0);
    if (record.models && typeof record.models === 'object') this.models = { ...record.models, ...this.models };
    if (Array.isArray(record.fallbacks)) this.fallbacks = [...record.fallbacks, ...this.fallbacks].slice(-20);
    if (record.render && typeof record.render === 'object') {
      for (const key of ['renders', 'renderMs', 'pixelMs', 'screenshots', 'crashRecoveries', 'launches', 'queueWaitMs', 'refused']) this.render[key] = Math.max(this.render[key], Number(record.render[key]) || 0);
    }
    const elapsed = Number(record.elapsedMs) || 0;
    if (elapsed > 0) this.startedAt = Math.min(this.startedAt, this.now() - elapsed);
    return this;
  }

  /** A repair round started (whatever calls it makes are counted by kind; this counts the rounds). */
  noteRepairAttempt() { this.repairAttempts += 1; }

  exhausted() { return Boolean(this.stopReason); }

  summary() {
    return {
      profile: this.profile,
      limits: { ...this.limits },
      calls: { ...this.calls },
      tokens: this.tokens,
      credits: this.credits(),
      elapsedMs: this.elapsedMs(),
      repairAttempts: this.repairAttempts,
      models: JSON.parse(JSON.stringify(this.models)),
      fallbacks: this.fallbacks.slice(0, 20),
      render: { ...this.render },
      stopped: this.stopReason ? { reason: this.stopReason, kind: this.stopKind } : null
    };
  }
}

/** The budget of the job this code runs for (or null outside a job). */
const current = () => aiContext.get().budget || null;

/**
 * Runs `fn` with a job budget. When a budget is already in force (a nested service, a child agent, a retry of the same job) that one is
 * kept: nothing underneath a job can start a fresh budget.
 */
function runWithBudget(options, fn) {
  const existing = current();
  if (existing) return fn(existing);
  const budget = options instanceof ExecutionBudget ? options : new ExecutionBudget(options);
  return aiContext.run({ budget }, () => fn(budget));
}

/** Runs `fn` with model calls counted as `task` unless a call names its own task (a repair loop, a visual repair). */
const runAsTask = (task, fn) => aiContext.run({ aiTask: task }, fn);

/** The task of calls in a job that say nothing about what they are (a step task set by runAsTask, or the call's own, comes first). */
const runWithDefaultTask = (task, fn) => aiContext.run({ aiDefaultTask: task }, fn);

/** The task set by the surrounding step (runAsTask), if any. */
const stepTask = () => aiContext.get().aiTask || null;

module.exports = { ExecutionBudget, runWithBudget, runAsTask, runWithDefaultTask, stepTask, current, limitsFor, kindOf, DEFAULTS, KINDS };
