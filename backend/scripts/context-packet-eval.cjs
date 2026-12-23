// The prompt of a project edit without and with the context packet, on scripts/context/evalDataset.js and on one large React project.
//   node scripts/context-packet-eval.cjs          offline: tokens (estimated), dependency coverage, duplicates
//   node scripts/context-packet-eval.cjs --edit   also asks the model for the real edit both ways, applies and checks it (costs credits)
//        --only=<pattern> --repeat=<n>            only the requests that match, n times each (one answer of a model proves little)
if (process.argv.includes('--edit')) require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
Object.assign(process.env, { INCREMENTAL_CODE_SEARCH: '1', INCREMENTAL_LSP: '1', CODE_SEARCH_EMBEDDINGS: 'off', CONTEXT_PACKET: 'on' });
require('mongoose').set('bufferTimeoutMS', 50); // no database here: the call log gives up at once
const fs = require('fs'); const path = require('path');
const editor = require('../src/services/ai/incrementalEditor');
const { selectTargets } = require('../src/services/context/targetSelection');
const { prepare } = require('../src/services/context/projectEditContext');
const { importsOf } = require('../src/services/context/contextOrchestrator');
const tokenBudget = require('../src/services/context/tokenBudget');
const { resolveEditRoute } = require('../src/services/layout/editRoute');
const { CodeSearchManager } = require('../src/services/search/projectIndex');
const lsp = require('../src/services/lsp/lspManager');
const tasks = require('./context/evalDataset');
const read = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => { const full = path.join(dir, e.name); return e.isDirectory() ? read(full, base) : [{ path: path.relative(base, full), content: fs.readFileSync(full, 'utf8'), encoding: 'utf8' }]; });
const MODEL = 'openai/gpt-6-luna';
const projects = new Map();
const project = (id) => { if (!projects.has(id)) projects.set(id, read(path.join(__dirname, '..', 'test', 'fixtures', 'templates', id, '1.0.0', 'files'))); return projects.get(id); };
const large = () => read(path.join(__dirname, '..', '..', 'frontend', 'src')).filter((f) => /\.(?:jsx?|css)$/.test(f.path)).map((f) => ({ ...f, path: `src/${f.path}` }));

async function prompts(id, files, request, manager) {
  const route = resolveEditRoute({ prompt: request, viewingRoute: '/', files }).route;
  const selection = await selectTargets({ editor, useLsp: id !== 'large', useSearch: true, manager, args: { prompt: request, files, conversation: null, selectedElement: null, projectKey: `p-${id}`, viewingRoute: route } });
  const stage = prepare({ jobId: 'eval', prompt: request, reading: null, selection, targetFiles: selection.targets, files, route, model: MODEL });
  const common = { prompt: request, targetFiles: selection.targets, projectFiles: files, lspContext: selection.source !== 'heuristic' ? selection : null, viewingRoute: route };
  return { selection, stage, before: editor.buildIncrementalPrompt(common), after: editor.buildIncrementalPrompt({ ...common, packetContext: stage.promptContext }) };
}
const textOf = (built) => built.messages.map((m) => m.content).join('\n');
const measure = (text, targets, files) => {
  const paths = new Set(files.map((f) => f.path)); const wanted = new Set(targets.flatMap((f) => importsOf(f, editor.resolveImportPath, paths)).filter((p) => !targets.some((t) => t.path === p)));
  const shown = (p) => text.includes(`--- FILE: ${p}`) || text.includes(`--- ${p} (imported by`) || text.includes(`--- ${p} lines `); // whole, as an outline, or as a source range
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 40); 
  return { tokens: tokenBudget.estimate(text, { model: MODEL }), covered: wanted.size ? [...wanted].filter(shown).length / wanted.size : 1, duplicate: 1 - new Set(lines).size / Math.max(1, lines.length) };
};

(async () => {
  const manager = new CodeSearchManager(); const rows = []; const built = [];
  for (const [id, , kind, request, groups] of tasks) { const files = project(id); const p = await prompts(id, files, request, manager); built.push({ id, kind, request, groups, files, ...p });
    if (!p.stage.promptContext) console.log('NO PACKET', request, p.stage.packet?.problems);
    rows.push({ b: measure(textOf(p.before), p.selection.targets, files), a: measure(textOf(p.after), p.selection.targets, files) }); }
  const avg = (side, key) => rows.reduce((sum, row) => sum + row[side][key], 0) / rows.length;
  const line = (side) => ({ 'prompt tokens (est.)': Math.round(avg(side, 'tokens')), 'imports of targets shown': `${(avg(side, 'covered') * 100).toFixed(0)}%`, 'repeated lines': `${(avg(side, 'duplicate') * 100).toFixed(1)}%` });
  console.log(`${rows.length} requests on small sites`); console.table({ 'without packet': line('b'), 'with packet': line('a') });
  const big = large(); const table = {};
  for (const request of ['make it look better', 'make the whole website more modern', 'make the AgentPanel background darker']) {
    const p = await prompts('large', big, request, manager); const b = measure(textOf(p.before), p.selection.targets, big); const a = measure(textOf(p.after), p.selection.targets, big);
    table[request] = { targets: p.selection.targets.length, 'tokens before': b.tokens, 'tokens with': a.tokens, 'imports before': `${(b.covered * 100).toFixed(0)}%`, 'imports with': `${(a.covered * 100).toFixed(0)}%`, valid: Boolean(p.stage.promptContext) };
  }
  console.log(`large project: ${big.length} files`); console.table(table);

  if (process.argv.includes('--edit')) {
    const protocol = require('../src/services/ai/aiProtocol'); const openrouter = require('../src/services/ai/openrouterService'); const { parse } = require('@babel/parser');
    const option = (name) => (process.argv.find((arg) => arg.startsWith(`--${name}=`)) || '').split('=')[1];
    const sample = option('only') ? built.filter((item) => new RegExp(option('only'), 'i').test(item.request)) : built.filter((_, index) => index % 2 === 0); // half of the requests
    const jobs = Array.from({ length: Number(option('repeat')) || 1 }, () => sample).flat().flatMap((item) => [['without packet', item], ['with packet', item]]); const score = {}; const pairs = [];
    await Promise.all(Array.from({ length: 12 }, async () => { while (jobs.length) {
      const [name, item] = jobs.shift(); const row = (score[name] ||= { edits: 0, applied: 0, 'a labelled file changed': 0, 'no file outside scope': 0, parses: 0, errors: 0, 'prompt tokens': 0 }); row.edits += 1;
      const prompt = name === 'with packet' ? item.after : item.before;
      try {
        const answer = await openrouter.generateCompletion(prompt.messages, { model: MODEL, temperature: 0.2, max_tokens: 12000, reasoning: { effort: 'low', exclude: true }, tools: [protocol.FILE_OPERATIONS_TOOL], tool_choice: { type: 'function', function: { name: protocol.FILE_OPERATIONS_TOOL.function.name } } });
        const real = answer.usage?.prompt_tokens ?? answer.usage?.promptTokens ?? 0; row['prompt tokens'] += real; pairs.push([tokenBudget.estimate(textOf(prompt)), real]);
        const parsed = protocol.parseAIResponse(answer, null); const validated = protocol.validateFileOperations(parsed, item.files);
        const result = protocol.applyOperationsSafely(item.files, validated.files);
        const changed = result.changedFiles; if (!changed.length) throw new Error('nothing changed'); row.applied += 1;
        const scope = editor.enforceEditScope(item.files.map(editor.normalizeFile), result.files, item.selection.targets, item.request, { trusted: item.selection.source !== 'heuristic', supporting: item.selection.intentTargets?.supporting || [], strict: item.selection.strictScope });
        row['no file outside scope'] += scope.reverted.length === 0;
        row['a labelled file changed'] += item.groups.some((group) => group.some((f) => changed.includes(f)));
        row.parses += result.files.filter((f) => changed.includes(f.path) && /\.jsx?$/.test(f.path)).every((f) => { try { parse(f.content, { sourceType: 'module', plugins: ['jsx'] }); return true; } catch { return false; } });
      } catch (error) { row.errors += 1; console.log(`${name}: "${item.request}" ${String(error.message).slice(0, 160)}`); }
    } }));
    for (const row of Object.values(score)) row['prompt tokens'] = Math.round(row['prompt tokens'] / row.edits);
    console.table(score); const ratio = pairs.filter((p) => p[1]).map(([e, r]) => r / e);
    console.log(`real / estimated tokens: average ${(ratio.reduce((x, y) => x + y, 0) / ratio.length).toFixed(3)}, from ${Math.min(...ratio).toFixed(2)} to ${Math.max(...ratio).toFixed(2)} (${ratio.length} calls)`);
  }
  await lsp.disposeAll(); process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
