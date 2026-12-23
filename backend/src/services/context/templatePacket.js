/**
 * The context packet of a Template Studio page change, made from what the page generator has already decided (its reading, its scope, the
 * files it shows). It selects nothing and changes no prompt: it is the record of what the writer was given and why, in the same form as
 * for a project edit, so both can be compared and checked. CONTEXT_PACKET=off turns it off.
 */
const crypto = require('crypto');
const contextPacket = require('./contextPacket');
const tokenBudget = require('./tokenBudget');
const { mode, importsOf } = require('./contextOrchestrator');

const hashOf = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);

function build({ instruction, intent = null, readBy = 'none', page, scope, scopeName = '', files, owned = [], shared = [], shownLimit = {}, messages = [], model = null, maxOutput = 32000, decisions = [], evidence = null, history = [], selectedElement = null, siteName = '' }) {
  const editor = require('../ai/incrementalEditor');
  const usable = files.filter((file) => typeof file.content === 'string' && file.encoding !== 'base64');
  const byPath = new Map(usable.map((file) => [file.path, file]));
  const paths = new Set(files.map((file) => file.path));
  const cost = (path, text) => tokenBudget.estimate(text, { kind: tokenBudget.kindOf(path), model }) + 12;
  const items = []; const cut = [];
  const put = (file, role, limit, reason) => {
    const whole = !limit || file.content.length <= limit;
    if (!whole) cut.push(file.path);
    items.push({ path: file.path, role, form: whole || role === 'target' ? 'full' : 'outline', required: true, score: role === 'target' ? 100 : 80, tokens: cost(file.path, whole ? file.content : file.content.slice(0, limit)), reason, hash: hashOf(file.content) });
  };
  for (const file of owned) put(file, 'target', shownLimit.owned, file.path === page.componentPath ? 'the page being changed' : 'in the scope of this change');
  const targets = new Set(owned.map((file) => file.path));
  for (const file of shared) if (!targets.has(file.path)) put(file, 'dependency', shownLimit.shared, 'shared part shown read-only');
  const shown = new Set(items.map((item) => item.path));
  const dependencies = owned.flatMap((file) => importsOf(file, editor.resolveImportPath, paths).map((to) => ({ from: file.path, to })));
  const imported = [...new Set(dependencies.map((item) => item.to))].filter((path) => !targets.has(path) && byPath.has(path));
  const omitted = imported.filter((path) => !shown.has(path)).map((path) => ({ path, tokens: cost(path, byPath.get(path).content), score: 80, reason: 'imported by a file being changed, but not shown to the writer' }));
  const used = messages.length ? messages.reduce((sum, message) => sum + tokenBudget.estimate(String(message.content || ''), { model }), 0) : items.reduce((sum, item) => sum + item.tokens, 0);
  const size = tokenBudget.sizeOf({ scope: intent?.scope, pages: 1, targets: owned.length, selectedElement: Boolean(selectedElement) });
  const constraints = (intent?.constraints?.notes || []).map((text) => ({ text, source: 'user' }));
  if (scopeName) constraints.push({ text: `Only ${scopeName.replace(/_/g, ' ')} may change.`, source: 'code' });
  const packet = {
    version: contextPacket.VERSION,
    task: { request: String(instruction || ''), meaning: intent?.normalized_instruction || '', intent: intent?.intent || null, scope: intent?.scope || null, operations: (intent?.operations || []).map((item) => item.type), language: intent?.language || null, readBy, confidence: intent?.confidence ?? null },
    target: { route: page.route, files: [...targets], reasons: [], chosenBy: 'template-scope' },
    selectedElement, files: items, dependencies, requiredPaths: [...targets], constraints,
    projectMemory: { name: siteName, description: '' },
    decisions: decisions.map((item) => ({ id: String(item._id), version: item.version, text: item.meaning || item.text, about: item.about || '', source: 'user', since: item.createdAt })),
    facts: contextPacket.factsOf(evidence),
    conversation: history.slice(0, 6).map((turn) => ({ request: turn.instruction, changed: turn.changedPaths })), omitted,
    revision: { project: page.currentRevision ?? null, files: hashOf(usable.map((file) => `${file.path}:${hashOf(file.content)}`).sort().join('\n')) },
    budget: { ...tokenBudget.budgetFor({ model, size, maxOutput, fixed: 0 }), used, byRole: Object.fromEntries(['target', 'dependency'].map((role) => [role, items.filter((item) => item.role === role).reduce((sum, item) => sum + item.tokens, 0)])) }
  };
  packet.metrics = { dependencyCoverage: imported.length ? imported.filter((path) => shown.has(path)).length / imported.length : 1, dependenciesInFull: imported.length ? imported.filter((path) => shown.has(path) && !cut.includes(path)).length / imported.length : 1, filesShown: items.length, filesInProject: usable.length, shortened: cut };
  packet.problems = contextPacket.validate(packet);
  return packet;
}

/** The record for the job, or null (switched off, or it could not be made: that never stops a page). */
function record(input, log) {
  if (mode() === 'off') return null;
  try { return { ...contextPacket.traceOf(build(input)), mode: 'recorded', used: false }; }
  catch (error) { log?.warn(`The context record of the ${input?.page?.name} page could not be made: ${error.message}`); return null; }
}

module.exports = { build, record };
