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

module.exports = { summary, byUser, forUser, log };
