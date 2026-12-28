/**
 * Spending limits for AI work (WP3 / F-COST4). One place reads them; nothing else parses these variables.
 *
 * Rules:
 *  - No limit is ever "0 = unlimited". Every limit is a positive number.
 *  - Production must set the platform limits explicitly (AI_PLATFORM_DAILY_USD, AI_PLATFORM_MONTHLY_USD); startup refuses without them.
 *    Development and test use the finite defaults below unless overridden.
 *  - Optional caps (per model, per category) are JSON maps; an entry that is not a positive number is an error, not ignored.
 *  - An invalid value is an error that names the variable. Nothing is clamped or replaced silently.
 *
 * Money is in US dollars as OpenRouter reports it (`usage.cost`). Credits are the existing unit (TOKENS_PER_CREDIT tokens = 1 credit).
 */
class BillingConfigError extends Error {
  constructor(message) { super(message); this.name = 'BillingConfigError'; this.code = 'BILLING_CONFIG'; }
}

// Development / test defaults. Production has no default for the two platform limits (it must decide them).
const DEV_DEFAULTS = { AI_PLATFORM_DAILY_USD: 25, AI_PLATFORM_MONTHLY_USD: 300 };

const NUMBERS = {
  // Platform-wide.
  AI_PLATFORM_DAILY_USD: { required: true, about: 'the most the whole platform may spend on AI providers in one UTC day' },
  AI_PLATFORM_MONTHLY_USD: { required: true, about: 'the most the whole platform may spend on AI providers in one UTC month' },
  // Per account.
  AI_USER_DAILY_USD: { default: 10, about: 'the most AI provider spend one account may cause in one UTC day (unlimited plans included)' },
  AI_USER_DAILY_CREDITS: { default: 1000, int: true, about: 'the most credits one account may be charged in one UTC day' },
  AI_MAX_CREDITS_PER_OPERATION: { default: 400, int: true, about: 'the largest reservation one operation may hold' },
  AI_MAX_OUTPUT_TOKENS_PER_CALL: { default: 16000, int: true, about: 'the largest max_tokens any single provider call may ask for' },
  // Per call: what is held against the budgets while a call runs (its real cost replaces it when the answer arrives).
  AI_CALL_RESERVE_USD: { default: 0.5, about: 'the spend held against the budgets while one provider call is in flight' },
  // A call whose cost the provider did not report (error, timeout, missing usage) is counted at this amount, marked as estimated.
  AI_UNKNOWN_CALL_COST_USD: { default: 0.1, about: 'the spend counted for a call whose real cost is unknown (estimated, never charged to a user)' },
  // A reservation not settled for this long is examined by the recovery sweep.
  AI_OPERATION_PER_MINUTE: { default: 20, int: true, about: 'how many paid AI requests of one kind one account may start per minute (shared by all app instances)' },
  BILLING_RESERVATION_TTL_MINUTES: { default: 240, int: true, about: 'how long a credit reservation may stay open before recovery examines it' }
};

const ALERT_DEFAULT = [50, 80, 100];

function positive(name, raw, { int = false } = {}) {
  const value = Number(String(raw).trim());
  if (!Number.isFinite(value) || value <= 0 || (int && !Number.isInteger(value))) {
    throw new BillingConfigError(`${name} is "${String(raw).slice(0, 40)}", which is not a positive ${int ? 'whole number' : 'number'}. A limit cannot be 0 or empty: 0 never means unlimited.`);
  }
  return value;
}

function map(name, raw) {
  if (raw === undefined || String(raw).trim() === '') return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new BillingConfigError(`${name} is not valid JSON (expected {"name": dollars, ...}).`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BillingConfigError(`${name} must be a JSON object of {"name": dollars}.`);
  return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [String(key), positive(`${name}["${key}"]`, value)]));
}

/** The spending limits. Throws BillingConfigError on any missing (production) or invalid value. */
function billingSettings(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const out = {};
  for (const [name, spec] of Object.entries(NUMBERS)) {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') {
      if (spec.required && production) throw new BillingConfigError(`${name} is required in production (${spec.about}). Refusing to start without a platform AI spending limit.`);
      out[name] = spec.required ? DEV_DEFAULTS[name] : spec.default;
      continue;
    }
    out[name] = positive(name, raw, spec);
  }
  if (out.AI_PLATFORM_DAILY_USD > out.AI_PLATFORM_MONTHLY_USD) throw new BillingConfigError('AI_PLATFORM_DAILY_USD is larger than AI_PLATFORM_MONTHLY_USD.');
  const alerts = env.AI_BUDGET_ALERT_PERCENTS === undefined || String(env.AI_BUDGET_ALERT_PERCENTS).trim() === ''
    ? ALERT_DEFAULT
    : String(env.AI_BUDGET_ALERT_PERCENTS).split(',').map((part) => positive('AI_BUDGET_ALERT_PERCENTS', part, { int: true }));
  if (alerts.some((p) => p > 100)) throw new BillingConfigError('AI_BUDGET_ALERT_PERCENTS values must be between 1 and 100.');
  const stop = String(env.AI_EMERGENCY_STOP || '').trim().toLowerCase();
  if (stop && !['true', 'false', '1', '0'].includes(stop)) throw new BillingConfigError('AI_EMERGENCY_STOP must be true or false.');
  return {
    platformDailyUsd: out.AI_PLATFORM_DAILY_USD,
    platformMonthlyUsd: out.AI_PLATFORM_MONTHLY_USD,
    modelDailyUsd: map('AI_MODEL_DAILY_USD', env.AI_MODEL_DAILY_USD),
    categoryDailyUsd: map('AI_CATEGORY_DAILY_USD', env.AI_CATEGORY_DAILY_USD),
    userDailyUsd: out.AI_USER_DAILY_USD,
    userDailyCredits: out.AI_USER_DAILY_CREDITS,
    maxCreditsPerOperation: out.AI_MAX_CREDITS_PER_OPERATION,
    maxOutputTokensPerCall: out.AI_MAX_OUTPUT_TOKENS_PER_CALL,
    callReserveUsd: out.AI_CALL_RESERVE_USD,
    unknownCallCostUsd: out.AI_UNKNOWN_CALL_COST_USD,
    reservationTtlMs: out.BILLING_RESERVATION_TTL_MINUTES * 60 * 1000,
    operationPerMinute: out.AI_OPERATION_PER_MINUTE,
    alertPercents: [...new Set(alerts)].sort((a, b) => a - b),
    emergencyStopEnv: stop === 'true' || stop === '1'
  };
}

// Paid operations: the billing category, the execution budget profile they run under, and the token estimate their credit hold is made
// from (the hold, with ESTIMATE_BUFFER_PERCENT on top, is the most the operation can cost). AI_ESTIMATE_TOKENS_<NAME> overrides an
// estimate (NAME = the key in upper case with - as _; `generate` keeps its existing CREATION_ESTIMATED_TOKENS). The operations that make a whole website use the build profile, since their
// validation repairs are bounded by it; the rest run under the small edit profile.
const OPERATIONS = {
  'enhance-prompt': { tokens: 20000, budget: 'edit', about: 'rewriting a prompt' },
  'generate': { tokens: 100000, budget: 'build', about: 'creating a website (synchronous)', variable: 'CREATION_ESTIMATED_TOKENS' }, // the existing estimate
  'stream-generate': { tokens: 120000, budget: 'build', about: 'validation repairs of a streamed website' },
  'screenshot': { tokens: 160000, budget: 'build', about: 'recreating a screenshot' },
  'github-import': { tokens: 120000, budget: 'build', about: 'validation repairs of a GitHub import' },
  'figma-import': { tokens: 120000, budget: 'build', about: 'validation repairs of a Figma import' },
  'prompt-engine': { tokens: 30000, budget: 'edit', about: 'the prompt engine (requirements extraction)' },
  'assistant-preview': { tokens: 10000, budget: 'edit', about: 'the website assistant in the editor' },
  'document-processing': { tokens: 240000, budget: 'build', about: 'reading and planning an uploaded document' },
  'template-upload-ai': { tokens: 30000, budget: 'edit', about: 'describing an uploaded file or document' },
  'transcribe': { tokens: 10000, budget: 'edit', about: 'voice transcription' }
};

/** { tokens, budget } of a paid operation (tokens from AI_ESTIMATE_TOKENS_<NAME> when set). Unknown operations are an error. */
function operationSettings(name, env = process.env) {
  const spec = OPERATIONS[name];
  if (!spec) throw new BillingConfigError(`"${name}" is not a billed AI operation.`);
  const variable = spec.variable || `AI_ESTIMATE_TOKENS_${name.toUpperCase().replace(/-/g, '_')}`;
  const raw = env[variable];
  let tokens = spec.tokens;
  if (raw !== undefined && String(raw).trim() !== '') tokens = positive(variable, raw, { int: true });
  return { name, tokens, budget: spec.budget, about: spec.about };
}

/**
 * The tokens a background generation job is expected to use (the least its credit hold may be): the same estimates the start-up check
 * always used (CREATION_ESTIMATED_TOKENS, MODIFY_ESTIMATED_TOKENS, CLONE_ESTIMATED_TOKENS_PER_STEP, DEEP_ESTIMATE_MULTIPLIER for deep
 * generation), now in one place.
 */
function jobEstimatedTokens(type, payload = {}, env = process.env) {
  const int = (name, fallback) => { const v = Number.parseInt(env[name], 10); return Number.isFinite(v) && v > 0 ? v : fallback; };
  const base = { generate: int('CREATION_ESTIMATED_TOKENS', 100000), modify: require('./aiConfig').number('MODIFY_ESTIMATED_TOKENS'), clone: int('CLONE_ESTIMATED_TOKENS_PER_STEP', 12000) }[type] || 40000;
  const deep = type === 'generate' && payload.deepGeneration !== false && payload.deepGeneration !== 'false' && String(env.DEEP_GENERATION || 'true').toLowerCase() !== 'false';
  const factor = deep ? (Number.parseFloat(env.DEEP_ESTIMATE_MULTIPLIER) || 2.5) : 1;
  return Math.round(base * factor);
}

module.exports = { billingSettings, operationSettings, jobEstimatedTokens, OPERATIONS, BillingConfigError };
