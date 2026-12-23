// Which files an edit request opens, before and after the reading of the request is used, on scripts/context/evalDataset.js.
//   node scripts/context-eval.cjs            no model call: the word rules only
//   node scripts/context-eval.cjs --model    asks the configured intent model once per request (costs credits)
// Tokens are estimates (services/context/tokenBudget when present, otherwise characters / 4).
if (process.argv.includes('--model')) require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
process.env.INCREMENTAL_CODE_SEARCH = '1'; process.env.INCREMENTAL_LSP = '1'; process.env.INTENT_ENGINE = 'on';
const fs = require('fs'); const os = require('os'); const path = require('path');
const model = process.argv.includes('--model');
const cached = fs.existsSync(path.join(process.env.CODE_SEARCH_MODEL_CACHE || path.join(os.tmpdir(), 'veave-embedding-models')));
if (!cached) process.env.CODE_SEARCH_EMBEDDINGS = 'off'; // never downloads a model
const editor = require('../src/services/ai/incrementalEditor');
const targetSelection = require('../src/services/context/targetSelection');
const { resolveEditRoute } = require('../src/services/layout/editRoute');
const { CodeSearchManager } = require('../src/services/search/projectIndex');
const embedder = require('../src/services/search/embedder');
const lsp = require('../src/services/lsp/lspManager');
const tasks = require('./context/evalDataset');
const root = path.join(__dirname, '..', 'test', 'fixtures', 'templates');
const read = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => { const full = path.join(dir, e.name); return e.isDirectory() ? read(full, base) : [{ path: path.relative(base, full), content: fs.readFileSync(full, 'utf8') }]; });
const projects = new Map();
const project = (id) => { if (!projects.has(id)) projects.set(id, read(path.join(root, id, '1.0.0', 'files'))); return projects.get(id); };

(async () => {
  if (cached) await embedder.warm();
  const manager = new CodeSearchManager();
  const engine = require('../src/services/ai/intentUnderstandingService');
  const readings = new Map();
  if (model) {
    const names = (files, dir) => files.filter((f) => f.path.startsWith(dir)).map((f) => path.basename(f.path).replace(/\.\w+$/, ''));
    const queue = tasks.map((task, index) => [task, index]);
    let tokens = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (queue.length) {
      const [[id, , , request], index] = queue.shift(); const files = project(id);
      const result = await engine.understand({ instruction: request, context: { page: { name: '/', route: '/' }, components: names(files, 'src/components/'), otherPages: names(files, 'src/pages/') } });
      tokens += Number(result.usage?.total_tokens ?? result.usage?.totalTokens ?? 0) || 0; readings.set(index, result);
    } }));
    console.log(`readings by the model: ${[...readings.values()].filter((r) => r.source === 'model').length}/${tasks.length}, ${tokens} tokens`);
  }
  const score = {};
  for (const mode of ['before', 'after']) {
    process.env.CONTEXT_TARGETING = mode === 'before' ? 'off' : 'on';
    for (const [index, [id, set, kind, request, groups, most]] of tasks.entries()) {
      const files = project(id);
      const route = resolveEditRoute({ prompt: request, viewingRoute: '/', files });
      const started = Date.now();
      const s = await targetSelection.selectTargets({ editor, reading: readings.get(index) || null, useLsp: true, useSearch: true, manager, embedder: cached ? embedder : new embedder.Embedder({ model: 'off' }),
        args: { prompt: request, files, conversation: null, selectedElement: null, projectKey: `eval-${id}`, viewingRoute: route.route } });
      const targets = s.targets.map((f) => f.path);
      const found = groups.filter((group) => group.some((f) => targets.includes(f))).length;
      const ok = found === groups.length; const tight = targets.length <= most;
      const row = (score[`${mode}/${set}`] ||= { requests: 0, 'all files found': 0, 'found and not too wide': 0, editable: 0, ms: 0 });
      row.requests += 1; row['all files found'] += ok; row['found and not too wide'] += ok && tight; row.editable += targets.length; row.ms += Date.now() - started;
      if (!ok || !tight || process.argv.includes('--all')) console.log(`${mode.padEnd(6)} ${ok ? 'WIDE' : 'MISS'} ${set} ${kind.padEnd(13)} ${request} -> [${s.source}] ${targets.length > 7 ? `${targets.length} files` : targets.map((f) => path.basename(f)).join(', ')}${ok ? '' : ` | ${s.reasons.slice(0, 2).join('; ').slice(0, 170)} ${s.fallbackReason || ''}`}`);
    }
  }
  for (const row of Object.values(score)) { row.editable = (row.editable / row.requests).toFixed(1); row.ms = Math.round(row.ms / row.requests); }
  console.table(score);
  await lsp.disposeAll(); process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
