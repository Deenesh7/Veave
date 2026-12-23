/**
 * Which rules apply to an edit, in what order, and how many fit in the prompt. There is no knowledge of any language, word or kind of
 * rule here: what a rule says was understood by the model when it was saved (see memoryOps.js), and this file only orders and fits it.
 *
 * Precedence (the same everywhere, written down once):
 *   1. the owner's current explicit instruction (it decides, also against a rule; a rule lifted "for this edit" is not applied at all);
 *   2. the newest applicable lasting rule;
 *   3. older applicable lasting rules.
 */
const tokenBudget = require('./tokenBudget');

const keyOf = (text) => String(text || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{M}\p{N}#]+/gu, ' ').trim();
const meaningOf = (rule) => rule.meaning || rule.text || '';
const isProtective = (rule) => rule.polarity === 'forbids' || (!rule.polarity && Boolean(rule.protective));
const idOf = (rule) => String(rule._id ?? rule.id ?? '');
const time = (rule) => new Date(rule.createdAt || 0).getTime();

/** Newest first: this order is the precedence between rules, and the order the model is shown. */
function order(rules) {
  return [...(rules || [])].sort((a, b) => (time(b) - time(a)) || (idOf(b) < idOf(a) ? -1 : idOf(b) > idOf(a) ? 1 : 0));
}

/**
 * The rules that apply to this job, and the record of what happened to every rule in it.
 * `lifted` = ids the owner lifted for this edit only; they stay in force for later edits.
 */
function resolve({ active, lifted = [] }) {
  const ordered = order(active);
  const off = new Set(lifted.map(String));
  const applicable = ordered.filter((rule) => !off.has(idOf(rule)));
  return {
    applicable,
    overridden: ordered.filter((rule) => off.has(idOf(rule))),
    // Rules that say they disagree stay both in force; the newer one wins where they differ (it comes first).
    conflicts: applicable.filter((rule) => (rule.conflictsWith || []).some((other) => applicable.some((rival) => idOf(rival) === String(other)))).map((rule) => ({ rule: idOf(rule), over: (rule.conflictsWith || []).map(String).filter((other) => applicable.some((rival) => idOf(rival) === other)) }))
  };
}

const tokens = (text) => keyOf(text).split(' ').filter(Boolean);

/**
 * How relevant each rule is to a request, from 0 to 1. Meaning-level similarity from the local embedding model when it is ready
 * (rules are stored with an English meaning, so one embedding space serves every message language once the model has normalised it);
 * otherwise the overlap of rare words. Never blocks: an unavailable embedder only means the lexical score is used.
 */
async function relevance(rules, query, { embedder = null } = {}) {
  const scores = new Map(rules.map((rule) => [idOf(rule), 0]));
  const wanted = new Set(tokens(query));
  if (wanted.size) {
    const frequency = new Map();
    for (const rule of rules) for (const token of new Set(tokens(`${meaningOf(rule)} ${rule.appliesTo || ''}`))) frequency.set(token, (frequency.get(token) || 0) + 1);
    for (const rule of rules) {
      const own = new Set(tokens(`${meaningOf(rule)} ${rule.appliesTo || ''}`));
      let hit = 0; let total = 0;
      for (const token of own) { const weight = 1 / (frequency.get(token) || 1); total += weight; if (wanted.has(token)) hit += weight; }
      scores.set(idOf(rule), total ? hit / total : 0);
    }
  }
  try {
    const source = embedder || require('../search/embedder');
    if (source?.available?.() && source.ready && rules.length) {
      const vectors = await source.embed([String(query || '').slice(0, 800), ...rules.map((rule) => meaningOf(rule).slice(0, 400))]);
      if (vectors) { const cosine = require('../search/embedder').cosine; rules.forEach((rule, index) => scores.set(idOf(rule), Math.max(scores.get(idOf(rule)) || 0, cosine(vectors[0], vectors[index + 1])))); }
    }
  } catch { /* the lexical score stands */ }
  return scores;
}

const line = (rule) => `- ${meaningOf(rule)}${rule.text && rule.text !== meaningOf(rule) ? ` (owner's words: "${String(rule.text).slice(0, 200)}")` : ''}${rule.about ? ` [${rule.about}]` : ''}`;

/**
 * Which rules go into the prompt. Rules that forbid something are ALWAYS included: what a protective rule says is what an unrelated edit
 * breaks by accident, so it is never ranked away. The others are added by relevance until the share of the task's token allowance that
 * memory may use is spent; what does not fit is counted, so the model and the owner know there is more.
 */
async function select({ rules, query = '', model = null, size = 'section', share, embedder = null }) {
  const applicable = rules || [];
  const budget = tokenBudget.budgetFor({ model, size });
  const fraction = share ?? (Number(process.env.MEMORY_SHARE) > 0 ? Number(process.env.MEMORY_SHARE) : 0.06);
  const allowed = Math.floor(budget.allowance * fraction);
  const cost = (rule) => tokenBudget.estimate(line(rule), { kind: 'prose', model });
  const must = applicable.filter(isProtective);
  const rest = applicable.filter((rule) => !isProtective(rule));
  let used = must.reduce((sum, rule) => sum + cost(rule), 0);
  const fitsAll = used + rest.reduce((sum, rule) => sum + cost(rule), 0) <= allowed;
  let kept = rest;
  if (!fitsAll) {
    const scores = await relevance(rest, query, { embedder });
    kept = [];
    for (const rule of [...rest].sort((a, b) => (scores.get(idOf(b)) - scores.get(idOf(a))) || (time(b) - time(a)))) {
      const next = cost(rule);
      if (used + next > allowed) continue;
      used += next; kept.push(rule);
    }
  }
  const chosen = new Set([...must, ...kept].map(idOf));
  const included = applicable.filter((rule) => chosen.has(idOf(rule)));            // precedence order (newest first)
  return { included, left: applicable.filter((rule) => !chosen.has(idOf(rule))), tokens: used, allowed, protectiveOverBudget: must.length > 0 && used > allowed };
}

module.exports = { keyOf, meaningOf, isProtective, idOf, order, resolve, relevance, select, line };
