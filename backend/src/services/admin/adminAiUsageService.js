/**
 * What the AI really used. Every call to OpenRouter is one OpenRouterCall row (the real model, tokens and the cost OpenRouter charged);
 * rows older than that log come from the older AIUsage records. This service adds them up for the platform, per user and per model, next
 * to the credits users were charged, gives the request log, and asks OpenRouter itself for its own figures.
 */
const mongoose = require('mongoose');
const AIUsage = require('../../models/AIUsage');
const OpenRouterCall = require('../../models/OpenRouterCall');
const CreditTransaction = require('../../models/CreditTransaction');
const User = require('../../models/User');
const { ValidationError } = require('../../utils/errors');

const isId = (value) => /^[a-f0-9]{24}$/i.test(String(value || ''));
const oid = (value) => new mongoose.Types.ObjectId(String(value));
const round = (value, digits = 6) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LEGACY_MODEL = 'template-studio';

/** { createdAt } filter for "last N days" (days = 0 or missing: all time), or from/to dates. */
function periodOf(query = {}) {
  const days = Number.parseInt(query.days, 10);
  const from = query.from ? new Date(query.from) : (days > 0 ? new Date(Date.now() - days * 86_400_000) : null);
  const to = query.to ? new Date(`${query.to}T23:59:59.999Z`) : null;
  const range = {};
  if (from && !Number.isNaN(from.getTime())) range.$gte = from;
  if (to && !Number.isNaN(to.getTime())) range.$lte = to;
  return Object.keys(range).length ? range : null;
}

/** The moment the call log began: before it, the older AIUsage records are the only source. */
async function cutoff() {
  const first = await OpenRouterCall.findOne().sort({ createdAt: 1 }).select('createdAt').lean();
  return first?.createdAt || null;
}

/** Match for the two sources over the same period: the call log as it is, the older records only before the log began. */
async function sources(query = {}, extra = {}) {
  const range = periodOf(query);
  const began = await cutoff();
  const calls = { ...extra };
  const legacy = { ...extra };
  // The search: a user's name or email, a model, what they were doing, the provider or an OpenRouter request id.
  const needle = String(query.q || '').trim().slice(0, 80);
  if (needle) {
    const re = new RegExp(escapeRegex(needle), 'i');
    const found = await User.find({ $or: [{ email: re }, { name: re }] }).select('_id').limit(300).lean();
    const ids = found.map((user) => user._id);
    calls.$and = [{ $or: [{ userId: { $in: ids } }, { model: re }, { feature: re }, { generationId: re }, { provider: re }] }];
    legacy.$and = [{ $or: [{ userId: { $in: ids } }, { model: re }] }];
  }
  if (range) calls.createdAt = range;
  const legacyRange = { ...(range || {}) };
  if (began) legacyRange.$lt = legacyRange.$lt && legacyRange.$lt < began ? legacyRange.$lt : began;
  if (Object.keys(legacyRange).length) legacy.createdAt = legacyRange;
  return { calls, legacy };
}

const sumStage = { requests: { $sum: 1 }, inputTokens: { $sum: '$inputTokens' }, outputTokens: { $sum: '$outputTokens' }, totalTokens: { $sum: '$totalTokens' }, cost: { $sum: '$cost' } };
const blank = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 });
const add = (a, b) => ({ requests: a.requests + (b.requests || 0), inputTokens: a.inputTokens + (b.inputTokens || 0), outputTokens: a.outputTokens + (b.outputTokens || 0), totalTokens: a.totalTokens + (b.totalTokens || 0), cost: a.cost + (b.cost || 0) });
const present = (row) => ({ requests: row?.requests || 0, inputTokens: row?.inputTokens || 0, outputTokens: row?.outputTokens || 0, totalTokens: row?.totalTokens || 0, costUsd: round(row?.cost) });

/** Both sources grouped by `key` ('$model', '$userId', null for one total), merged into a Map. */
async function grouped(key, match, extraStages = []) {
  const stage = { $group: { _id: key, ...sumStage, lastAt: { $max: '$createdAt' } } };
  const [a, b] = await Promise.all([OpenRouterCall.aggregate([{ $match: match.calls }, stage, ...extraStages]), AIUsage.aggregate([{ $match: match.legacy }, stage, ...extraStages])]);
  const merged = new Map();
  for (const row of [...a, ...b]) {
    const id = row._id === null || row._id === undefined ? '' : String(row._id);
    const current = merged.get(id) || { ...blank(), lastAt: null };
    const next = add(current, row);
    next.lastAt = [current.lastAt, row.lastAt].filter(Boolean).sort((x, y) => y - x)[0] || null;
    merged.set(id, next);
  }
  return merged;
}

/** Credits charged for generations (CREDIT_USAGE rows are negative amounts), by user. */
async function creditsUsedBy(range, userIds = null) {
  const match = { type: 'CREDIT_USAGE', projectId: { $exists: false } };
  if (range) match.createdAt = range;
  if (userIds) match.userId = { $in: userIds };
  const rows = await CreditTransaction.aggregate([{ $match: match }, { $group: { _id: '$userId', credits: { $sum: { $multiply: ['$amount', -1] } } } }]);
  return new Map(rows.map((row) => [String(row._id), row.credits]));
}

const modelRows = (map, q) => {
  const needle = String(q || '').trim().toLowerCase();
  return [...map.entries()].filter(([model]) => !needle || (model || 'unknown').toLowerCase().includes(needle))
    .map(([model, row]) => ({ model: model || 'unknown', legacy: model === LEGACY_MODEL, ...present(row), lastAt: row.lastAt })).sort((x, y) => y.costUsd - x.costUsd || y.requests - x.requests);
};

/**
 * One row per kind of work (website generation, photo enhance, voice input...), each with its totals and the models it used, so an admin
 * sees which model spent which tokens on what. Older records have no work label and are grouped as "Older records".
 */
async function workRows(match) {
  const stage = [{ $group: { _id: { f: '$feature', m: '$model' }, ...sumStage, lastAt: { $max: '$createdAt' } } }];
  const [a, b] = await Promise.all([OpenRouterCall.aggregate([{ $match: match.calls }, ...stage]), AIUsage.aggregate([{ $match: match.legacy }, ...stage])]);
  const byFeature = new Map();
  for (const [rows, older] of [[a, false], [b, true]]) {
    for (const row of rows) {
      const feature = row._id?.f || (older ? 'Older records' : 'Not labelled');
      const model = row._id?.m || 'unknown';
      const entry = byFeature.get(feature) || { total: blank(), lastAt: null, models: new Map() };
      entry.total = add(entry.total, row);
      entry.lastAt = [entry.lastAt, row.lastAt].filter(Boolean).sort((x, y) => y - x)[0] || null;
      entry.models.set(model, add(entry.models.get(model) || blank(), row));
      byFeature.set(feature, entry);
    }
  }
  return [...byFeature.entries()]
    .map(([feature, entry]) => ({
      feature, ...present(entry.total), lastAt: entry.lastAt,
      models: [...entry.models.entries()].map(([model, row]) => ({ model, ...present(row) })).sort((x, y) => y.costUsd - x.costUsd || y.requests - x.requests)
    }))
    .sort((x, y) => y.costUsd - x.costUsd || y.requests - x.requests);
}

async function summary(query = {}) {
  const match = await sources(query);
  const [total, models, users, work] = await Promise.all([grouped(null, match), grouped('$model', match), grouped('$userId', { calls: { ...match.calls, userId: { $ne: null } }, legacy: { ...match.legacy, userId: { $ne: null } } }), workRows(match)]);
  // With a search, the credits are those of the users it found.
  const credits = await creditsUsedBy(periodOf(query), String(query.q || '').trim() ? [...users.keys()].filter(isId).map(oid) : null);
  const creditTotal = [...credits.values()].reduce((sum, value) => sum + value, 0);
  return {
    totals: { ...present(total.get('')), creditsUsed: creditTotal, users: users.size },
    models: modelRows(models).slice(0, 50),
    work: work.slice(0, 50),
    openrouter: await accountFromOpenRouter(),
    activity: await activityFromOpenRouter(query.q)
  };
}

/** One row per user: their requests, tokens, OpenRouter cost, the models they used and the credits they were charged. */
async function byUser(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));
  const base = await sources(query, { userId: { $ne: null } });
  const extra = {};
  const match = { calls: { ...base.calls, ...extra }, legacy: { ...base.legacy, ...extra } };
  const [map, perModel] = await Promise.all([grouped('$userId', match), (async () => {
    const stage = [{ $group: { _id: { u: '$userId', m: '$model' }, cost: { $sum: '$cost' }, requests: { $sum: 1 } } }];
    const [a, b] = await Promise.all([OpenRouterCall.aggregate([{ $match: match.calls }, ...stage]), AIUsage.aggregate([{ $match: match.legacy }, ...stage])]);
    const out = new Map();
    for (const row of [...a, ...b]) { const list = out.get(String(row._id.u)) || new Map(); const current = list.get(row._id.m || 'unknown') || { cost: 0, requests: 0 }; list.set(row._id.m || 'unknown', { cost: current.cost + row.cost, requests: current.requests + row.requests }); out.set(String(row._id.u), list); }
    return out;
  })()]);
  const sorts = { cost: (x, y) => y.cost - x.cost, requests: (x, y) => y.requests - x.requests, tokens: (x, y) => y.totalTokens - x.totalTokens, recent: (x, y) => (y.lastAt || 0) - (x.lastAt || 0) };
  const ordered = [...map.entries()].map(([id, row]) => ({ id, ...row })).sort(sorts[query.sort] || sorts.cost);
  const total = ordered.length;
  const slice = ordered.slice((page - 1) * limit, page * limit);
  const ids = slice.map((row) => oid(row.id));
  const [users, credits] = await Promise.all([User.find({ _id: { $in: ids } }).select('name email plan').lean(), creditsUsedBy(periodOf(query), ids)]);
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    users: slice.map((row) => {
      const user = byId.get(row.id);
      const models = [...(perModel.get(row.id) || new Map()).entries()].filter(([model]) => model !== LEGACY_MODEL).sort((x, y) => y[1].cost - x[1].cost).slice(0, 4).map(([model, value]) => ({ model, costUsd: round(value.cost), requests: value.requests }));
      return { id: row.id, name: user?.name || '(deleted user)', email: user?.email || '', plan: user?.plan || '', ...present(row), creditsUsed: credits.get(row.id) || 0, lastAt: row.lastAt, models };
    }),
    total, page, pages: Math.max(1, Math.ceil(total / limit))
  };
}

/** The same figures for ONE user (shown on their page). */
async function forUser(userId, query = {}) {
  if (!isId(userId)) throw new ValidationError('Choose a user.');
  const base = await sources(query, { userId: oid(userId) });
  const [total, models] = await Promise.all([grouped(null, base), grouped('$model', base)]);
  const credits = (await creditsUsedBy(periodOf(query), [oid(userId)])).get(String(userId)) || 0;
  return { totals: { ...present(total.get('')), creditsUsed: credits }, models: modelRows(models).slice(0, 10) };
}

/** The request log, newest first: each row is one call to OpenRouter. Search: user name or email, model, what they were doing, or an OpenRouter id. */
async function log(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));
  const extra = {};
  if (query.userId) { if (!isId(query.userId)) throw new ValidationError('Choose a user.'); extra.userId = oid(query.userId); }
  const base = await sources(query, extra);
  const { calls, legacy } = base;
  const want = page * limit;
  const [a, b, nA, nB] = await Promise.all([
    OpenRouterCall.find(calls).sort({ createdAt: -1, _id: -1 }).limit(want).lean(), AIUsage.find(legacy).sort({ createdAt: -1, _id: -1 }).limit(want).lean(),
    OpenRouterCall.countDocuments(calls), AIUsage.countDocuments(legacy)
  ]);
  const rows = [...a.map((row) => ({ ...row, from: 'log' })), ...b.map((row) => ({ ...row, from: 'older' }))].sort((x, y) => y.createdAt - x.createdAt).slice((page - 1) * limit, want);
  const users = await User.find({ _id: { $in: rows.map((row) => row.userId).filter(Boolean) } }).select('name email').lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const total = nA + nB;
  return {
    entries: rows.map((row) => ({ id: String(row._id), at: row.createdAt, userId: row.userId ? String(row.userId) : null, userName: byId.get(String(row.userId))?.name || '', userEmail: byId.get(String(row.userId))?.email || '', model: row.model || '', provider: row.provider || '', feature: row.feature || '', generationId: row.generationId || '', kind: row.kind || 'chat', inputTokens: row.inputTokens || 0, outputTokens: row.outputTokens || 0, totalTokens: row.totalTokens || 0, costUsd: round(row.cost), seconds: round((row.durationMs ?? row.requestDuration ?? 0) / 1000, 1), older: row.from === 'older' })),
    total, page, pages: Math.max(1, Math.ceil(total / limit))
  };
}

const headers = (key) => ({ Authorization: `Bearer ${key}` });
async function getJson(url, key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { headers: headers(key), signal: controller.signal });
    if (!response.ok) return { error: `OpenRouter answered ${response.status}.` };
    return { data: (await response.json())?.data };
  } catch { return { error: 'OpenRouter could not be reached.' }; } finally { clearTimeout(timer); }
}

/** What OpenRouter itself says about the API key (its own total spend). Never throws: the page works without it. */
async function accountFromOpenRouter() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key || key === 'your_openrouter_api_key') return { available: false, reason: 'No OpenRouter key is configured.' };
  const { data, error } = await getJson('https://openrouter.ai/api/v1/key', key);
  if (error) return { available: false, reason: error };
  return { available: true, label: data?.label || '', usageUsd: round(data?.usage), dailyUsd: round(data?.usage_daily), weeklyUsd: round(data?.usage_weekly), monthlyUsd: round(data?.usage_monthly), limitUsd: data?.limit ?? null, remainingUsd: data?.limit_remaining ?? null };
}

/** OpenRouter's own per-model figures for the last 30 days (its activity API; it needs a management key: OPENROUTER_MANAGEMENT_KEY). */
async function activityFromOpenRouter(q) {
  const key = process.env.OPENROUTER_MANAGEMENT_KEY;
  if (!key) return { available: false, reason: 'Set OPENROUTER_MANAGEMENT_KEY (a management key from openrouter.ai/settings/management-keys) to see OpenRouter\'s own per-model figures.' };
  const { data, error } = await getJson('https://openrouter.ai/api/v1/activity', key);
  if (error) return { available: false, reason: error };
  const needle = String(q || '').trim().toLowerCase();
  const byModel = new Map();
  for (const row of Array.isArray(data) ? data : []) {
    const name = row.model || row.model_permaslug || 'unknown';
    if (needle && !name.toLowerCase().includes(needle)) continue;
    const current = byModel.get(name) || { requests: 0, promptTokens: 0, completionTokens: 0, usageUsd: 0 };
    byModel.set(name, { requests: current.requests + (row.requests || 0), promptTokens: current.promptTokens + (row.prompt_tokens || 0), completionTokens: current.completionTokens + (row.completion_tokens || 0), usageUsd: current.usageUsd + (row.usage || 0) });
  }
  return { available: true, days: 30, models: [...byModel.entries()].map(([model, row]) => ({ model, ...row, usageUsd: round(row.usageUsd) })).sort((x, y) => y.usageUsd - x.usageUsd) };
}

/* --------------------------------------------- failed jobs (root administrator) --------------------------------------------- */

// Where AI work is recorded: background website jobs (new site, clone, edits), Template Studio jobs, and the paid AI requests that run
// inside an HTTP request (an edit, the agent chat, plan-and-build). Each counts as failed in its own failed state.
const SOURCES = {
  generation: () => require('../../models/GenerationJob'),
  template: () => require('../../models/TemplateGenerationJob'),
  request: () => require('../../models/BilledAIRequest')
};

/** Every failed job in the period (by when it ended), as one shape, newest first. */
async function failedJobRecords(range) {
  const when = range ? { updatedAt: range } : {};
  const [generation, template, requests] = await Promise.all([
    SOURCES.generation().find({ status: 'failed', ...when }).select('jobId userId projectId type payload.prompt errorCode error stepName startedAt createdAt completedAt updatedAt analysis.aiBudget creditChargedAt').lean(),
    SOURCES.template().find({ status: 'failed', ...when }).select('jobId userId siteId type instruction errorCode error stepName startedAt createdAt completedAt updatedAt aiBudget creditChargedAt creditsCharged').lean(),
    SOURCES.request().find({ status: { $in: ['failed', 'abandoned'] }, ...when }).select('userId projectId kind status errorCode error createdAt finishedAt updatedAt aiBudget creditChargedAt creditsCharged').lean()
  ]);
  const shape = (source, row, fields) => ({
    source, userId: row.userId ? String(row.userId) : null, errorCode: row.errorCode || null, error: String(row.error || '').slice(0, 2000),
    startedAt: row.startedAt || row.createdAt || null, charged: Boolean(row.creditChargedAt) || Number(row.creditsCharged) > 0, ...fields
  });
  return [
    ...generation.map((row) => shape('generation', row, { id: row.jobId, type: row.type, projectId: row.projectId ? String(row.projectId) : null, instruction: String(row.payload?.prompt || '').slice(0, 500), step: row.stepName || null, failedAt: row.completedAt || row.updatedAt, budget: row.analysis?.aiBudget || null })),
    ...template.map((row) => shape('template', row, { id: row.jobId, type: row.type, siteId: row.siteId ? String(row.siteId) : null, instruction: String(row.instruction || '').slice(0, 500), step: row.stepName || null, failedAt: row.completedAt || row.updatedAt, budget: row.aiBudget || null })),
    ...requests.map((row) => shape('request', row, { id: String(row._id), type: row.kind, projectId: row.projectId ? String(row.projectId) : null, instruction: '', step: row.status === 'abandoned' ? 'abandoned' : null, failedAt: row.finishedAt || row.updatedAt, budget: row.aiBudget || null }))
  ].sort((x, y) => new Date(y.failedAt) - new Date(x.failedAt));
}

/**
 * What each failed job cost. Calls logged since the call log records the job (OpenRouterCall.jobId) are added up exactly per job, and a
 * job that started after that and has no calls really made none. For older jobs the cost is estimated from the same user's calls between
 * the job's start and its end (shared among that user's failed jobs running at the time). Other AI work the user ran meanwhile is counted
 * in, so it is always marked as an estimate.
 */
async function attachCosts(rows) {
  if (!rows.length) return rows;
  const exact = await OpenRouterCall.aggregate([
    { $match: { jobId: { $in: rows.map((row) => row.id) } } },
    { $group: { _id: '$jobId', calls: { $sum: 1 }, failedCalls: { $sum: { $cond: ['$ok', 0, 1] } }, tokens: { $sum: '$totalTokens' }, cost: { $sum: '$cost' } } }
  ]);
  const byJob = new Map(exact.map((item) => [item._id, item]));
  const linkedSince = (await OpenRouterCall.findOne({ jobId: { $nin: ['', null] } }).sort({ createdAt: 1 }).select('createdAt').lean())?.createdAt || null;
  const older = rows.filter((row) => !byJob.has(row.id) && !(linkedSince && row.startedAt && new Date(row.startedAt) >= linkedSince) && row.userId && row.startedAt && row.failedAt);
  const callsByUser = new Map();
  if (older.length) {
    const from = new Date(Math.min(...older.map((row) => new Date(row.startedAt).getTime())));
    const to = new Date(Math.max(...older.map((row) => new Date(row.failedAt).getTime())));
    const calls = await OpenRouterCall.find({ userId: { $in: [...new Set(older.map((row) => row.userId))].map(oid) }, jobId: { $in: ['', null] }, createdAt: { $gte: from, $lte: to } })
      .select('userId createdAt cost totalTokens ok').lean();
    for (const call of calls) {
      const key = String(call.userId);
      if (!callsByUser.has(key)) callsByUser.set(key, []);
      callsByUser.get(key).push(call);
    }
  }
  // Each older call is shared equally among that user's older jobs that were running when it was made, so overlapping jobs never count
  // the same call twice and the estimates add up to what the calls really cost.
  const shares = new Map(older.map((row) => [row.id, { calls: 0, failedCalls: 0, tokens: 0, cost: 0 }]));
  for (const [userId, calls] of callsByUser) {
    const jobs = older.filter((row) => row.userId === userId).map((row) => ({ id: row.id, start: new Date(row.startedAt).getTime(), end: new Date(row.failedAt).getTime() }));
    for (const call of calls) {
      const at = new Date(call.createdAt).getTime();
      const owners = jobs.filter((job) => at >= job.start && at <= job.end);
      for (const job of owners) {
        const share = shares.get(job.id);
        share.calls += 1 / owners.length;
        if (call.ok === false) share.failedCalls += 1 / owners.length;
        share.tokens += (call.totalTokens || 0) / owners.length;
        share.cost += (call.cost || 0) / owners.length;
      }
    }
  }
  return rows.map((row) => {
    const found = byJob.get(row.id);
    if (found) return { ...row, calls: found.calls, failedCalls: found.failedCalls, tokens: found.tokens, cost: round(found.cost), costSource: 'exact' };
    const share = shares.get(row.id);
    if (!share) return { ...row, calls: 0, failedCalls: 0, tokens: 0, cost: 0, costSource: linkedSince && row.startedAt && new Date(row.startedAt) >= linkedSince ? 'exact' : 'unknown' };
    return {
      ...row, calls: Math.round(share.calls), failedCalls: Math.round(share.failedCalls), tokens: Math.round(share.tokens), cost: round(share.cost),
      costSource: share.calls > 0 ? 'estimated' : 'unknown'
    };
  });
}

/**
 * The failed jobs of a period with what each one cost and why it failed, and the totals: how many failed, what they cost (exact and
 * estimated kept apart), and the same per failure reason. Filters: days / from / to (when the job ended), reason (an error code, or
 * "none" for jobs without one), source (generation, template, request). The root administrator's view.
 */
async function failedJobs(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));
  if (query.source && !SOURCES[query.source]) throw new ValidationError('Choose a kind of job.');
  const all = await attachCosts(await failedJobRecords(periodOf(query)));
  const reasonOf = (row) => row.errorCode || 'none';
  const byReason = new Map();
  for (const row of all) {
    const key = reasonOf(row);
    const entry = byReason.get(key) || { reason: key, jobs: 0, cost: 0, estimatedCost: 0, tokens: 0, example: row.error };
    entry.jobs += 1;
    entry.tokens += row.tokens;
    if (row.costSource === 'estimated') entry.estimatedCost += row.cost; else entry.cost += row.cost;
    byReason.set(key, entry);
  }
  const rows = all.filter((row) => (!query.reason || reasonOf(row) === query.reason) && (!query.source || row.source === query.source));
  const sum = (list, pick) => list.reduce((total, row) => total + pick(row), 0);
  const pageRows = rows.slice((page - 1) * limit, page * limit);
  const users = await User.find({ _id: { $in: [...new Set(pageRows.map((row) => row.userId).filter(isId))].map(oid) } }).select('name email').lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    totals: {
      jobs: rows.length,
      cost: round(sum(rows.filter((row) => row.costSource !== 'estimated'), (row) => row.cost)),
      estimatedCost: round(sum(rows.filter((row) => row.costSource === 'estimated'), (row) => row.cost)),
      unknownCost: rows.filter((row) => row.costSource === 'unknown').length,
      tokens: sum(rows, (row) => row.tokens),
      calls: sum(rows, (row) => row.calls),
      charged: rows.filter((row) => row.charged).length
    },
    reasons: [...byReason.values()].map((entry) => ({ ...entry, cost: round(entry.cost), estimatedCost: round(entry.estimatedCost), example: String(entry.example || '').slice(0, 300) }))
      .sort((a, b) => b.jobs - a.jobs || (b.cost + b.estimatedCost) - (a.cost + a.estimatedCost)),
    jobs: pageRows.map(({ budget, ...row }) => ({
      ...row, userName: byId.get(row.userId)?.name || '', userEmail: byId.get(row.userId)?.email || '',
      durationMs: row.startedAt && row.failedAt ? Math.max(0, new Date(row.failedAt) - new Date(row.startedAt)) : null,
      budgetStop: budget?.stopped?.reason ? { reason: budget.stopped.reason, kind: budget.stopped.kind || null } : null,
      models: budget?.models ? Object.keys(budget.models) : []
    })),
    total: rows.length, page, pages: Math.max(1, Math.ceil(rows.length / limit))
  };
}

module.exports = { summary, byUser, forUser, log, failedJobs };
