/**
 * The lasting rules of a project: written from a validated memory plan (see memoryOps.js), listed for every later edit, replaced, ended
 * or lifted for one edit, but never silently lost or overwritten. DECISION_MEMORY=off turns it off.
 */
const ProjectDecision = require('../../models/ProjectDecision');
const rules = require('./decisionRules');
const { NotFoundError, ValidationError, ConflictError } = require('../../utils/errors');

// A resource guard, not a design limit: the 201st rule is refused with a message that says so (and rules can be ended or merged).
const maxActive = () => Math.max(20, Number.parseInt(process.env.MEMORY_MAX_RULES, 10) || 200);
// Two rules this close in meaning (same direction) are the same rule; the owner is told which saved rule it matched.
const nearDuplicate = () => { const value = Number(process.env.MEMORY_DUPLICATE_SIMILARITY); return value > 0 && value <= 1 ? value : 0.95; };
const enabled = () => String(process.env.DECISION_MEMORY || 'on').toLowerCase() !== 'off';
const emptyResult = () => ({ saved: [], replaced: [], ended: [], overridden: [], known: [], conflicts: [], asks: [], full: [], pending: [], fresh: [], onlyRules: false });
const EMPTY = Object.freeze(emptyResult());

const active = (projectId) => ProjectDecision.find({ projectId, status: 'active' }).sort({ createdAt: -1, _id: -1 }).lean();
const list = (projectId) => ProjectDecision.find({ projectId }).sort({ createdAt: -1, _id: -1 }).limit(200).lean();

const close = (id, status, entry, extra = {}) => ProjectDecision.findOneAndUpdate({ _id: id, status: 'active' }, { $set: { status, ...extra }, $inc: { version: 1 }, $push: { history: { at: new Date(), ...entry } } }, { new: true }).lean();

async function create(fields, entry) {
  try {
    return (await ProjectDecision.create({ ...fields, history: [{ action: 'saved', text: fields.text, ...entry }] })).toObject();
  } catch (error) {
    if (error.code === 11000) return null; // the same rule was saved at the same moment
    throw error;
  }
}

/** The fields of a rule that come from one operation. */
function fieldsOf(op) {
  return {
    text: op.original || op.meaning, meaning: op.meaning, key: rules.keyOf(op.meaning), language: op.language, polarity: op.polarity, protective: op.polarity === 'forbids',
    appliesTo: op.appliesTo, confidence: op.confidence, rationale: op.rationale
  };
}

/** An older rule that says the same thing in other words, found by meaning. Needs the embedding model to be ready; never waits for it. */
async function similarRule(op, now, embedder = null) {
  const same = now.filter((rule) => (rule.polarity || (rule.protective ? 'forbids' : 'requires')) === (op.polarity || 'requires') && (rule.meaning || rule.text));
  if (!same.length) return null;
  try {
    const source = embedder || require('../search/embedder');
    if (!source.available() || !source.ready) return null;
    const vectors = await source.embed([op.meaning, ...same.map((rule) => rule.meaning || rule.text)]);
    if (!vectors) return null;
    const cosine = require('../search/embedder').cosine;
    let best = null;
    same.forEach((rule, index) => { const score = cosine(vectors[0], vectors[index + 1]); if (score >= nearDuplicate() && (!best || score > best.score)) best = { rule, score }; });
    return best?.rule || null;
  } catch { return null; }
}

/**
 * Carries out a validated plan. Running the same job again changes nothing more. Nothing is deleted: a rule that is replaced, ended or
 * lifted keeps its history, and a new rule that disagrees with a rule that stays is saved WITH the link between them.
 */
async function apply({ projectId, userId = null, jobId = null, conversationId = null, revision = null, route = null, plan, embedder = null }) {
  const result = emptyResult();
  result.asks = plan.asks || [];
  const entry = { userId, jobId };

  for (const { op, rules: targets } of plan.revokes) {
    for (const rule of targets) {
      const before = jobId ? await ProjectDecision.findOne({ _id: rule._id, status: 'revoked', history: { $elemMatch: { action: 'revoked', jobId } } }).lean() : null;
      if (before) { result.ended.push(before); continue; }
      const closed = await close(rule._id, 'revoked', { action: 'revoked', text: rule.text, words: op.original, rationale: op.rationale, ...entry });
      if (closed) result.ended.push(closed);
    }
  }

  for (const { op, rules: targets } of plan.overrides) {
    for (const rule of targets) {
      // The rule stays active. The exception is only a line in its history, tied to this job.
      const noted = await ProjectDecision.findOneAndUpdate({ _id: rule._id, status: 'active', history: { $not: { $elemMatch: { action: 'overridden', jobId } } } }, { $push: { history: { at: new Date(), action: 'overridden', text: rule.text, words: op.original, rationale: op.rationale, ...entry } } }, { new: true }).lean();
      result.overridden.push(noted || rule);
    }
  }

  const writes = [...plan.supersedes.map((item) => ({ op: item.op, replace: item.rules, related: [] })), ...plan.creates.map((item) => ({ op: item.op, replace: [], related: item.related || [] }))];
  for (const { op, replace, related } of writes) {
    const fields = fieldsOf(op);
    if (jobId) { const earlier = await ProjectDecision.findOne({ projectId, key: fields.key, 'source.jobId': jobId }).lean(); if (earlier) { (earlier.status === 'active' ? result.saved : result.known).push(earlier); continue; } }
    const now = await active(projectId);
    const twin = now.find((item) => item.key === fields.key && !replace.some((old) => String(old._id) === String(item._id)));
    if (twin) { result.known.push(twin); continue; }
    if (!replace.length) { const near = await similarRule(op, now, embedder); if (near) { result.known.push(near); continue; } }
    const gone = replace.filter((old) => now.some((item) => String(item._id) === String(old._id)));
    if (now.length - gone.length >= maxActive()) { result.full.push(op); continue; }
    const rivals = op.conflict ? related.filter((rule) => now.some((item) => String(item._id) === String(rule._id))) : [];
    const saved = await create({
      projectId, userId, ...fields, source: { jobId, conversationId, projectRevision: revision, route },
      replaces: gone.map((item) => item._id), relatedTo: related.map((item) => item._id), conflictsWith: rivals.map((item) => item._id)
    }, { ...entry, rationale: op.rationale });
    if (!saved) continue;
    result.saved.push(saved);
    result.fresh.push(saved); // really written now (a job run again finds its rule already there)
    // The new rule is stored first: a failure in between leaves both, and the newer one wins in the prompt.
    for (const old of gone) { const closed = await close(old._id, 'replaced', { action: 'replaced', text: old.text, words: op.original, rationale: op.rationale, ...entry }, { replacedBy: saved._id }); if (closed) result.replaced.push(closed); }
    if (rivals.length) result.conflicts.push({ rule: saved, over: rivals });
  }
  return result;
}

const quote = (item) => `"${item.meaning || item.text}"`;

/**
 * What the model is told. `selection` is the result of decisionRules.select: protective rules are always in it, the others by relevance
 * within the token allowance, and what was left out is counted instead of hidden.
 */
function promptBlock(selection, { overridden = [], conflicts = [] } = {}) {
  const included = selection?.included || [];
  if (!included.length && !overridden.length) return '';
  const parts = [];
  if (included.length) {
    parts.push(`LASTING RULES FROM THE OWNER (said in earlier messages, still in force, newest first; where two disagree the newer one wins):\n${included.map(rules.line).join('\n')}`);
    if (selection.left?.length) parts.push(`(${selection.left.length} more lasting rule(s) of this project are saved but are not about this edit and are not listed. Do not assume nothing else is protected.)`);
    if (conflicts.length) parts.push(`These rules disagree with each other and all stay in force; the newer one wins where they differ: ${conflicts.map((item) => `${quote(included.find((rule) => rules.idOf(rule) === item.rule) || { text: item.rule })}`).join('; ')}.`);
    parts.push('Keep to them in this edit as well. The owner\'s current request goes before a rule only where it explicitly asks for what that rule forbids or changes.');
  }
  if (overridden.length) parts.push(`LIFTED FOR THIS EDIT ONLY (the owner allowed this once; the rules apply again afterwards): ${overridden.map(quote).join('; ')}.`);
  return parts.join('\n');
}

const listOf = (items) => items.map(quote).join('; ');
const generic = {
  not_quoted: (ask) => `I could not tell whether you want ${ask.meaning ? `"${ask.meaning}"` : 'that'} to be a lasting rule, so nothing was saved. Tell me if it should hold for the whole project.`,
  unsure: (ask) => `I was not sure what you meant by ${ask.original ? `"${ask.original}"` : 'that'}, so no saved rule was changed.`,
  which_rule: () => 'I was not sure which saved rule you mean, so no saved rule was changed.',
  several_rules: () => 'That could end or replace several saved rules at once, so none was changed.'
};

/** What was done to the rules, said to the owner: nothing is changed without it being mentioned. */
function noteFor(result) {
  const lines = [];
  if (result.saved?.length) lines.push(`Saved for all later edits: ${listOf(result.saved)}.`);
  if (result.pending?.length) lines.push(`Will be saved with your new project: ${listOf(result.pending)}.`);
  if (result.known?.length) lines.push(`Already saved: ${listOf(result.known)}.`);
  if (result.replaced?.length) lines.push(`This replaces your earlier rule: ${listOf(result.replaced)}.`);
  if (result.ended?.length) lines.push(`No longer in force: ${listOf(result.ended)}.`);
  if (result.overridden?.length) lines.push(`For this edit only I will not apply: ${listOf(result.overridden)}. ${result.overridden.length > 1 ? 'They stay' : 'It stays'} in force for later edits.`);
  for (const item of result.conflicts || []) lines.push(`This disagrees with ${listOf(item.over)}, which is still in force. The newer rule wins where they differ; say if the older one should end.`);
  for (const ask of result.asks || []) lines.push(`${ask.question || (generic[ask.reason] || generic.unsure)(ask)}${ask.candidates?.length ? ` Saved rules that could match: ${listOf(ask.candidates)}.` : ''}`);
  if (result.full?.length) lines.push(`Not saved, because this project already has ${maxActive()} rules: ${result.full.map(quote).join('; ')}. End or merge some first.`);
  return lines.join(' ');
}

// Changes made through the API.
async function find(projectId, id) {
  const item = /^[0-9a-f]{24}$/i.test(String(id)) ? await ProjectDecision.findOne({ _id: id, projectId }).lean() : null;
  if (!item) throw new NotFoundError('Rule');
  return item;
}
async function revoke({ projectId, id, userId }) {
  const item = await find(projectId, id);
  return (await close(item._id, 'revoked', { action: 'revoked', text: item.text, userId })) || find(projectId, id);
}
async function edit({ projectId, id, userId, text, polarity = null }) {
  const item = await find(projectId, id);
  const value = String(text || '').trim();
  if (!value || value.length > 600) throw new ValidationError('A rule needs between 1 and 600 characters.');
  if (item.status !== 'active') throw new ConflictError('Only a rule that is in force can be changed.', 'RULE_NOT_ACTIVE');
  const direction = ['requires', 'forbids'].includes(polarity) ? polarity : item.polarity;
  try {
    return await ProjectDecision.findOneAndUpdate({ _id: item._id, version: item.version, status: 'active' }, { $set: { text: value, meaning: value, key: rules.keyOf(value), polarity: direction, protective: direction === 'forbids' || (!direction && item.protective) }, $inc: { version: 1 }, $push: { history: { at: new Date(), action: 'edited', text: value, userId } } }, { new: true }).lean()
      || (() => { throw new ConflictError('The rule was changed at the same time. Load it again.', 'RULE_CHANGED'); })();
  } catch (error) {
    if (error.code === 11000) throw new ConflictError('The same rule is already saved.', 'RULE_EXISTS');
    throw error;
  }
}

module.exports = { enabled, apply, active, list, revoke, edit, promptBlock, noteFor, emptyResult, EMPTY, maxActive };
