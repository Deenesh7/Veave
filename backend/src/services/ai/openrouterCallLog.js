/** Writes one OpenRouterCall row for a finished call. Never throws and never delays the answer: logging must not break a generation. */
const OpenRouterCall = require('../../models/OpenRouterCall');
const aiContext = require('../../utils/aiContext');
const logger = require('../../utils/logger');

const mongoose = require('mongoose');
// A bad id must never make the row fail to save: it is dropped instead.
const idOrNull = (value) => (value && mongoose.isValidObjectId(value) ? value : null);
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

function record({ model, requestedModel = '', provider = '', generationId = '', kind = 'chat', usage = null, durationMs = 0, ok = true, empty = false, userId = undefined, projectId = undefined, feature = undefined }) {
  try {
    const context = aiContext.get();
    const input = num(usage?.prompt_tokens ?? usage?.promptTokens ?? usage?.input_tokens);
    const output = num(usage?.completion_tokens ?? usage?.completionTokens ?? usage?.output_tokens);
    // The running job's execution profile counts the call under the stage that made it.
    require('../../utils/jobProfiler').noteCall({ model, input, output, ms: durationMs, ok, empty });
    // A billed AI request (services/billing/aiRequestBilling) adds up every call made for it, so it is charged for what it really used.
    // Billing meters (billing/billingService): every meter in force counts the call, its cost (when reported) and the model that served it.
    const meters = context.tokenMeters?.length ? context.tokenMeters : (context.tokenMeter ? [context.tokenMeter] : []);
    const cost = usage?.cost;
    for (const meter of meters) {
      meter.tokens += num(usage?.total_tokens ?? usage?.totalTokens) || input + output;
      meter.calls += 1;
      if (cost !== undefined && cost !== null && Number.isFinite(Number(cost))) meter.costUsd = (meter.costUsd || 0) + Number(cost);
      else if ('unknownCostCalls' in meter) meter.unknownCostCalls += 1;
      if (Array.isArray(meter.servedModels) && model && !meter.servedModels.includes(String(model))) meter.servedModels.push(String(model).slice(0, 160));
    }
    OpenRouterCall.create({
      userId: idOrNull(userId ?? context.userId), projectId: idOrNull(projectId ?? context.projectId), feature: String(feature ?? context.feature ?? '').slice(0, 120),
      jobId: String(context.budget?.label || '').slice(0, 80),
      model: String(model || '').slice(0, 160), requestedModel: String(requestedModel || '').slice(0, 160), costReported: usage?.cost !== undefined && usage?.cost !== null, billingRef: String(context.billingRef || '').slice(0, 120), provider: String(provider || '').slice(0, 80), generationId: String(generationId || '').slice(0, 80), kind,
      inputTokens: input, outputTokens: output, totalTokens: num(usage?.total_tokens ?? usage?.totalTokens) || input + output,
      cost: num(usage?.cost), durationMs: Math.max(0, Math.round(num(durationMs))), ok
    }).catch((error) => logger.warn(`OpenRouter call was not logged: ${error.message}`));
  } catch (error) { logger.warn(`OpenRouter call was not logged: ${error.message}`); }
}

/** Notes the model a call asked for (billing meters keep requested and served models apart: a fallback or provider route can differ). */
function noteRequested(model) {
  const context = aiContext.get();
  const meters = context.tokenMeters?.length ? context.tokenMeters : (context.tokenMeter ? [context.tokenMeter] : []);
  for (const meter of meters) if (Array.isArray(meter.requestedModels) && model && !meter.requestedModels.includes(String(model))) meter.requestedModels.push(String(model).slice(0, 160));
}

/** Records a raw OpenRouter answer body (chat, /images or /audio): its model, id, provider and usage, whatever the endpoint. */
function recordResponse(data, { model = '', kind = 'chat', startedAt = 0, ...rest } = {}) {
  record({
    model: data?.model || model, provider: data?.provider || '', generationId: data?.id || '', kind,
    usage: data?.usage || null, durationMs: startedAt ? Date.now() - startedAt : 0, ...rest
  });
}

// What the user was doing, in words an admin understands, from the API route the AI was called for.
const ROUTE_FEATURES = [
  [/^\/ai\/(generate|stream-generate)\b/, 'Website generation'],
  [/^\/ai\/modify\b/, 'Website edit'],
  [/^\/ai\/jobs\b/, 'Website generation'],
  [/^\/ai\/enhance-prompt\b/, 'Prompt enhance'],
  [/^\/ai\/(screenshot|recreate-screenshot)\b/, 'Screenshot to UI'],
  [/^\/ai\/github-import\b/, 'GitHub import'],
  [/^\/ai\/figma-import\b/, 'Figma import'],
  [/^\/ai\/slide-deck\b/, 'Slide deck'],
  [/^\/ai\/(whisper|transcribe)\b/, 'Voice input'],
  [/^\/prompt\b/, 'Prompt engine'],
  [/^\/agent\b/, 'AI agent'],
  [/^\/site-ai\b/, 'Website assistant'],
  [/^\/template-sites\/[^/]+\/images\/[^/]+\/enhance/, 'Photo enhance'],
  [/^\/template-sites\b.*\/transcribe/, 'Voice input'],
  [/^\/template-sites\b/, 'Template Studio'],
  [/^\/template-jobs\b/, 'Template Studio'],
  [/^\/projects\b/, 'Project'],
  [/^\/admin\b/, 'Admin']
];
// The job types of the website generator and of Template Studio.
const JOB_FEATURES = {
  generate: 'Website generation', modify: 'Website edit', clone: 'Website clone', screenshot: 'Screenshot to website',
  'site-customize': 'Template Studio: build site', 'page-regenerate': 'Template Studio: edit page'
};

function featureForRoute(path = '') {
  const clean = String(path || '').split('?')[0].replace(/^\/api/, '');
  const hit = ROUTE_FEATURES.find(([pattern]) => pattern.test(clean));
  if (hit) return hit[1];
  return clean.replace(/[0-9a-f]{24}|[0-9a-f-]{36}|\d+/gi, ':id').slice(0, 80) || 'Other';
}
const featureForJob = (type) => JOB_FEATURES[type] || (type ? `Job: ${type}` : '');

module.exports = { record, recordResponse, featureForRoute, featureForJob, noteRequested };
