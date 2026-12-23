/**
 * How many tokens a prompt takes and how many a task may use. There is no tokenizer for the models used here, so tokens are estimated per
 * kind of text and corrected with the prompt tokens the provider reports for real calls (`learn`).
 *
 * Two limits, never mixed up:
 *   allowance  what this kind of task should need. Optional context stops here.
 *   hard       what the model accepts, less the answer and a safety margin. Required context may pass the allowance, never this.
 */
// Set from 40 real edit prompts on openai/gpt-6-luna (scripts/context-packet-eval.cjs --edit): 4 characters per token, within 5%.
const CHARS_PER_TOKEN = { code: 4.0, style: 3.8, data: 3.5, prose: 4.6 };
const ALLOWANCE = { element: 16000, section: 24000, page: 40000, pages: 70000, site: 140000 };
const DEFAULT_LIMIT = 128000; // for a model nothing is known about: deliberately small
// Context windows as published by OpenRouter (/api/v1/models, read 2026-12-23). CONTEXT_MODEL_LIMITS='{"model":tokens}' adds or overrides.
const KNOWN_LIMITS = { 'openai/gpt-6-luna': 1050000, 'openai/gpt-6-luna-pro': 1050000, 'anthropic/claude-haiku-5.5': 1000000 };
const SAFETY = 0.1;

const corrections = new Map(); // model -> { factor, samples }

function kindOf(path = '') {
  if (/\.(?:css|scss|sass|less)$/i.test(path)) return 'style';
  if (/\.(?:json|svg|html)$/i.test(path)) return 'data';
  if (/\.(?:md|txt)$/i.test(path)) return 'prose';
  return 'code';
}

/** Estimated tokens. Text outside the Latin range (Tamil ...) takes about one token per character, not one per four. */
function estimate(text, { kind = 'code', model = null } = {}) {
  const value = String(text || '');
  if (!value) return 0;
  const wide = (value.match(/[^\u0000-\u024f\u2000-\u206f]/g) || []).length;
  const raw = (value.length - wide) / (CHARS_PER_TOKEN[kind] || CHARS_PER_TOKEN.code) + wide;
  return Math.ceil(raw * (corrections.get(model)?.factor || 1));
}

/** One real measurement: what was estimated for a prompt and what the provider counted. Bounded, so one odd call cannot spoil it. */
function learn(model, estimated, actual) {
  if (!model || !(estimated > 200) || !(actual > 200)) return null;
  const known = corrections.get(model) || { factor: 1, samples: 0 };
  const target = Math.min(2, Math.max(0.5, known.factor * (actual / estimated)));
  const weight = known.samples < 5 ? 0.5 : 0.2;
  const next = { factor: Number((known.factor + (target - known.factor) * weight).toFixed(4)), samples: known.samples + 1 };
  corrections.set(model, next);
  return next;
}

function limitOf(model) {
  let own = {};
  try { own = JSON.parse(process.env.CONTEXT_MODEL_LIMITS || '{}'); } catch { /* a malformed setting is ignored */ }
  const configured = Number(own[model]);
  if (configured > 0) return { tokens: configured, source: 'configured' };
  if (KNOWN_LIMITS[model]) return { tokens: KNOWN_LIMITS[model], source: 'published' };
  return { tokens: DEFAULT_LIMIT, source: 'default' };
}

/** The size of the task, from what is already known about it. */
function sizeOf({ scope = null, broad = false, pages = 1, targets = 1, selectedElement = false } = {}) {
  if (broad || scope === 'entire_website') return 'site';
  if (scope === 'multiple_pages' || pages > 1) return 'pages';
  if (scope === 'entire_page' || targets > 3) return 'page';
  if (scope === 'element' || selectedElement) return 'element';
  return 'section';
}

function budgetFor({ model = null, size = 'section', maxOutput = 12000, fixed = 0 }) {
  const limit = limitOf(model);
  const hard = Math.max(0, Math.floor(limit.tokens * (1 - SAFETY)) - maxOutput - fixed);
  return { model, limit: limit.tokens, limitSource: limit.source, outputReserve: maxOutput, fixed, size, hard, allowance: Math.min(hard, ALLOWANCE[size] || ALLOWANCE.section) };
}

module.exports = { estimate, learn, limitOf, budgetFor, sizeOf, kindOf, corrections, ALLOWANCE };
