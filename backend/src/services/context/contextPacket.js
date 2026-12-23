/**
 * The context packet: one validated description of what a task is about and what the model is shown for it. Every item says why it is there
 * and where it comes from. Agents get a view of the same packet (`viewFor`), so they agree on the facts without getting the same text.
 */
const VERSION = 1;
const ROLES = ['target', 'dependency', 'related'];
const FORMS = ['full', 'outline'];
const SOURCES = ['user', 'code', 'project', 'web'];

/** Problems that make a packet unusable; an empty list means it is valid. */
function validate(packet) {
  const problems = [];
  const need = (ok, text) => { if (!ok) problems.push(text); };
  if (!packet || typeof packet !== 'object') return ['the packet is empty'];
  need(packet.version === VERSION, 'unknown packet version');
  need(typeof packet.task?.request === 'string' && packet.task.request.trim(), 'the request is missing');
  need(Array.isArray(packet.target?.files) && packet.target.files.length > 0, 'no target file');
  const files = packet.files || [];
  const paths = files.map((file) => file.path);
  need(new Set(paths).size === paths.length, 'a file is listed twice');
  for (const file of files) {
    need(ROLES.includes(file.role) && FORMS.includes(file.form), `${file.path}: unknown role or form`);
    need(Boolean(file.reason), `${file.path}: no reason`);
    need(/^[0-9a-f]{12}$/.test(file.hash || ''), `${file.path}: no content hash`);
  }
  for (const path of packet.target?.files || []) need(files.some((file) => file.path === path && file.role === 'target' && file.form === 'full'), `target ${path} is not in the packet`);
  for (const path of packet.requiredPaths || []) need(paths.includes(path), `required file ${path} was left out`);
  for (const item of packet.constraints || []) need(item.text && SOURCES.includes(item.source), 'a constraint has no text or source');
  for (const item of packet.decisions || []) need(item.id && item.text && item.source === 'user', 'a lasting rule has no text, or is not from the user');
  for (const item of packet.facts || []) need(item.id && /^https?:/.test(item.sourceUrl || ''), 'a fact has no source');
  need(Number.isFinite(packet.budget?.used) && packet.budget.used <= packet.budget.hard, `the context (${packet.budget?.used} tokens) does not fit the model (${packet.budget?.hard})`);
  return problems;
}

/** Research facts as packet entries: each with its source. A fact without a source is not a fact. */
const factsOf = (evidence) => (evidence?.facts || []).filter((fact) => fact.sourceUrl).map((fact) => ({ id: fact.id, title: fact.title, sourceUrl: fact.sourceUrl, sourceType: fact.sourceType, retrievedAt: fact.retrievedAt || '', confidence: fact.confidence || '', contradictions: (fact.conflicts || []).length }));

/** What each agent needs of the packet. A reviewer judges against the request and the constraints; it is not given supporting source. */
function viewFor(packet, role) {
  const base = { task: packet.task, target: packet.target, constraints: packet.constraints, decisions: packet.decisions, revision: packet.revision };
  const files = (roles) => packet.files.filter((file) => roles.includes(file.role));
  switch (role) {
    case 'planner': return { ...base, files: packet.files.map(({ path, role: kind, reason }) => ({ path, role: kind, reason })), dependencies: packet.dependencies, conversation: packet.conversation, omitted: packet.omitted };
    case 'builder': return { ...base, selectedElement: packet.selectedElement, files: packet.files, dependencies: packet.dependencies, conversation: packet.conversation, facts: packet.facts, omitted: packet.omitted };
    case 'validator': return { ...base, files: files(['target']), facts: packet.facts };
    case 'repair': return { ...base, selectedElement: packet.selectedElement, files: files(['target', 'dependency']), dependencies: packet.dependencies };
    default: throw new Error(`Unknown context role: ${role}`);
  }
}

/** The record kept with the job: decisions and numbers, never source text. */
function traceOf(packet) {
  return {
    version: packet.version, task: { intent: packet.task.intent, scope: packet.task.scope, size: packet.budget.size, readBy: packet.task.readBy, confidence: packet.task.confidence },
    target: packet.target, files: packet.files.map(({ path, role, form, required, score, tokens, reason, hash }) => ({ path, role, form, required, score, tokens, reason, hash })),
    omitted: packet.omitted.slice(0, 40), omittedCount: packet.omitted.length, constraints: packet.constraints.length, decisions: packet.decisions.map(({ id, version }) => ({ id, version })), facts: { count: packet.facts.length, withContradictions: packet.facts.filter((fact) => fact.contradictions).length }, revision: packet.revision, budget: packet.budget, metrics: packet.metrics, problems: packet.problems
  };
}

module.exports = { VERSION, validate, factsOf, viewFor, traceOf };
