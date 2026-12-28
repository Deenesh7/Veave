/**
 * Which model answers which kind of AI task, and which models stand in when it fails. Read from the environment, using the settings that
 * already exist (CLONE_OPENROUTER_MODEL, INCREMENTAL_OPENROUTER_MODEL, INCREMENTAL_FALLBACK_MODEL, INTENT_MODEL, INTENT_FALLBACK_MODEL,
 * WEB_RESEARCH_MODEL, OPENROUTER_MODEL) with optional per-task settings in front of them (AI_MODEL_<TASK>, AI_MODEL_<TASK>_FALLBACK,
 * AI_MODEL_FALLBACK). With none of them set every task uses the deployment's default model, AI_MODEL_DEFAULT (config/aiConfig), which
 * must be set: no model name is written into the code.
 *
 * openrouterService.generateCompletion / streamCompletion use `plan()` for every call: the primary model, then at most
 * AI_MODEL_MAX_FALLBACKS (config/aiConfig) fallback models, each tried once and only after a failure that another model can get past
 * (provider down, timeout, rate limit, server error, model unavailable). Every attempt goes through the job's execution budget.
 */
const { AIModelConfigError, OpenRouterRateLimitError, OpenRouterCreditError, OpenRouterTimeoutError, OpenRouterNetworkError, OpenRouterModelError, OpenRouterAPIError } = require('../../utils/errors');

const aiConfig = require('../../config/aiConfig');
const TASKS = ['planning', 'generation', 'edit_small', 'edit_large', 'research', 'repair', 'visual_repair', 'validation', 'intent', 'other'];

// The settings read for a task's primary model, first set one wins. A task that names another task continues with that task's list.
const PRIMARY = {
  generation: ['AI_MODEL_GENERATION', 'CLONE_OPENROUTER_MODEL', 'OPENROUTER_MODEL'],
  planning: ['AI_MODEL_PLANNING', '@generation'],
  edit_small: ['AI_MODEL_EDIT_SMALL', 'INCREMENTAL_OPENROUTER_MODEL', '@generation'],
  edit_large: ['AI_MODEL_EDIT_LARGE', 'INCREMENTAL_OPENROUTER_MODEL', '@generation'],
  research: ['AI_MODEL_RESEARCH', 'WEB_RESEARCH_MODEL', '@generation'],
  repair: ['AI_MODEL_REPAIR', 'INCREMENTAL_OPENROUTER_MODEL', '@generation'],
  visual_repair: ['AI_MODEL_VISUAL_REPAIR', '@repair'],
  validation: ['AI_MODEL_VALIDATION', '@generation'],
  intent: ['INTENT_MODEL', '@edit_small'],
  other: ['@generation']
};
const FALLBACK = {
  edit_small: ['AI_MODEL_EDIT_SMALL_FALLBACK', 'INCREMENTAL_FALLBACK_MODEL'],
  edit_large: ['AI_MODEL_EDIT_LARGE_FALLBACK', 'INCREMENTAL_FALLBACK_MODEL'],
  repair: ['AI_MODEL_REPAIR_FALLBACK', 'INCREMENTAL_FALLBACK_MODEL'],
  visual_repair: ['AI_MODEL_VISUAL_REPAIR_FALLBACK', '@repair'],
  intent: ['INTENT_FALLBACK_MODEL'],
  generation: ['AI_MODEL_GENERATION_FALLBACK'],
  planning: ['AI_MODEL_PLANNING_FALLBACK'],
  research: ['AI_MODEL_RESEARCH_FALLBACK'],
  validation: ['AI_MODEL_VALIDATION_FALLBACK'],
  other: []
};

const { isModelId } = aiConfig;

const normalizeTask = (task) => (TASKS.includes(task) ? task : 'other');

/** Reads one setting: unset → null; set to something that is not a model id → a clear error naming the setting (never a silent default). */
function readSetting(name, env) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return null;
  const values = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  for (const value of values) {
    if (!isModelId(value)) throw new AIModelConfigError(`The model setting ${name} is "${String(raw).slice(0, 80)}", which is not a model id (expected provider/model). Fix the setting; no other model is used in its place.`);
  }
  return values;
}

function walk(table, task, env, seen = new Set()) {
  if (seen.has(task)) return { models: null, setting: null };
  seen.add(task);
  for (const entry of table[task] || []) {
    if (entry.startsWith('@')) {
      const found = walk(table, entry.slice(1), env, seen);
      if (found.models) return found;
      continue;
    }
    const models = readSetting(entry, env);
    if (models) return { models, setting: entry };
  }
  return { models: null, setting: null };
}

/** The configured primary model of a task (and the setting it came from). */
function primaryFor(task, env = process.env) {
  const found = walk(PRIMARY, normalizeTask(task), env);
  return found.models ? { model: found.models[0], setting: found.setting } : { model: aiConfig.defaultModel(env), setting: 'AI_MODEL_DEFAULT' };
}

/** The configured fallback models of a task, primary excluded, at most AI_MODEL_MAX_FALLBACKS (config/aiConfig). */
function fallbacksFor(task, primary, env = process.env) {
  const max = aiConfig.number('AI_MODEL_MAX_FALLBACKS', env);
  if (max === 0) return [];
  const own = walk(FALLBACK, normalizeTask(task), env).models || readSetting('AI_MODEL_FALLBACK', env) || [];
  return [...new Set(own)].filter((model) => model !== primary).slice(0, max);
}

/** Every model id the deployment configured somewhere (only these may be asked for by name; old names saved in the UI are not). */
function configuredModels(env = process.env) {
  const out = new Set();
  for (const [key, raw] of Object.entries(env)) {
    if (!/(^AI_MODEL_|_MODEL$|_MODELS?$)/.test(key) || raw === undefined) continue;
    for (const value of String(raw).split(',').map((item) => item.trim())) if (isModelId(value)) out.add(value);
  }
  return out;
}

/**
 * The models to try for one call, in order: { task, models: [primary, ...fallbacks], pinned }. The task is the call's own, else the
 * task of the surrounding step (aiContext.aiTask), else "other".
 *  - `pinModel` with a configured `model`: the caller chose the model and handles its own fallback (it is used alone);
 *  - otherwise see the order in the code below. The fallbacks are always the task's configured fallbacks.
 * A requested model that is not configured anywhere (an old UI selection) is ignored, as it always was.
 */
function plan({ task = null, model = null, pinModel = false, contextTask = null, scopeModel = null, env = process.env } = {}) {
  const chosenTask = normalizeTask(task || contextTask || 'other');
  const configured = model && isModelId(model) && configuredModels(env).has(model) ? model : null;
  let primary;
  let source;
  if (pinModel && configured) return { task: chosenTask, models: [configured], pinned: true, source: 'caller' };
  // An explicit per-task setting (AI_MODEL_REPAIR, AI_MODEL_PLANNING...) wins; then a Template Studio scope; then the configured model the
  // caller names (the existing per-feature settings: TEMPLATE_TEST_MODEL, the job's INCREMENTAL_OPENROUTER_MODEL...); then the task's chain.
  const explicit = readSetting(`AI_MODEL_${chosenTask.toUpperCase()}`, env);
  if (explicit) { primary = explicit[0]; source = `AI_MODEL_${chosenTask.toUpperCase()}`; }
  else if (scopeModel && isModelId(scopeModel)) { primary = scopeModel; source = 'scope'; }
  else if (configured) { primary = configured; source = 'caller'; }
  else { const found = primaryFor(chosenTask, env); primary = found.model; source = found.setting || 'default'; }
  return { task: chosenTask, models: [primary, ...fallbacksFor(chosenTask, primary, env)], pinned: false, source };
}

/** Whether another model may get past this failure. Invalid requests, auth, permissions, out of credits and oversize prompts: no. */
function canFallBack(error) {
  if (!error || error.noFallback || error.name === 'AbortError' || error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'AI_MODEL_CONFIG_INVALID') return false;
  if (error.contextTooLong || error instanceof OpenRouterCreditError) return false;
  if (error instanceof OpenRouterRateLimitError || error instanceof OpenRouterTimeoutError || error instanceof OpenRouterNetworkError || error instanceof OpenRouterModelError) return true;
  if (error instanceof OpenRouterAPIError) return Number(error.statusCode) >= 500 || Number(error.statusCode) === 408;
  return false;
}

/** A short name for the failure, for the record of fallback attempts. */
function failureKind(error) {
  if (error instanceof OpenRouterCreditError) return 'credits';
  if (error instanceof OpenRouterRateLimitError) return 'rate_limit';
  if (error instanceof OpenRouterTimeoutError) return 'timeout';
  if (error instanceof OpenRouterNetworkError) return 'network';
  if (error instanceof OpenRouterModelError) return 'model_unavailable';
  if (error instanceof OpenRouterAPIError) return `http_${error.statusCode}`;
  return error?.code || error?.name || 'error';
}

module.exports = { plan, primaryFor, fallbacksFor, configuredModels, canFallBack, failureKind, isModelId, TASKS };
