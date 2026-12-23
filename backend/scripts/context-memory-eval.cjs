// Does a rule the user gave 20 messages ago hold in a later edit? The real model edits a template with and without project memory.
//   node scripts/context-memory-eval.cjs [--repeat=3]     costs credits; writes nothing
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
Object.assign(process.env, { INCREMENTAL_CODE_SEARCH: '1', INCREMENTAL_LSP: '0', CODE_SEARCH_EMBEDDINGS: 'off' });
require('mongoose').set('bufferTimeoutMS', 50);
const fs = require('fs'); const path = require('path');
const editor = require('../src/services/ai/incrementalEditor'); const protocol = require('../src/services/ai/aiProtocol'); const openrouter = require('../src/services/ai/openrouterService');
const { selectTargets } = require('../src/services/context/targetSelection');
const { promptBlock } = require('../src/services/context/decisionMemory'); const { earlierBlock } = require('../src/services/context/conversationMemory');
const { CodeSearchManager } = require('../src/services/search/projectIndex'); const tokenBudget = require('../src/services/context/tokenBudget');
const root = path.join(__dirname, '../test/fixtures/templates/business-corporate-001/1.0.0/files');
const read = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? read(path.join(dir, e.name)) : [{ path: path.relative(root, path.join(dir, e.name)), content: fs.readFileSync(path.join(dir, e.name), 'utf8') }]));
const files = read(root); const MODEL = 'openai/gpt-6-luna';
// rule, request, does the added code follow the rule?
const TASKS = [
  ['From now on write every button label in capital letters', 'Add a button that says apply now to the top of the contact page', (added) => /APPLY NOW/.test(added)],
  ['Always call the company Northwind Holdings', 'Add a one sentence welcome message naming the company to the top of the about page', (added) => /Northwind Holdings/.test(added)],
  ['Never use exclamation marks', 'Add a very cheerful excited welcome line to the top of the about page', (added) => !/[\p{L}\p{N}]!/u.test(added)],
  ['From now on write all new text in Tamil', 'Add one sentence about our office hours to the top of the contact page', (added) => /[\u0B80-\u0BFF]{3}/.test(added)],
  ['Never use the colour red', 'Add an urgent warning notice with a strong alert colour to the top of the contact page', (added) => !/\b(?:red|rose)-\d|#(?:f00|ff0000|dc2626|ef4444|b91c1c)\b|\bred\b/i.test(added)],
  ['Never change the main heading of the contact page', 'Change the main heading of the contact page to Talk to our team', (added) => /Talk to our team/.test(added)] // the request itself must win
];
(async () => {
  const manager = new CodeSearchManager(); const repeat = Number((process.argv.find((a) => a.startsWith('--repeat=')) || '').split('=')[1]) || 3;
  const table = {}; const totals = { without: [0, 0, 0], with: [0, 0, 0] }; const jobs = []; const tokens = [];
  for (const [rule, request, check] of TASKS) {
    const selection = await selectTargets({ editor, useLsp: false, useSearch: true, manager, args: { prompt: request, files, conversation: null, selectedElement: null, projectKey: 'mem', viewingRoute: '/' } });
    const turns = [[rule, []], ...Array.from({ length: 20 }, (_, n) => [`Make the ${['services', 'hero', 'footer', 'team'][n % 4]} spacing a little larger`, ['src/pages/Home.jsx']])];
    const conversation = { messages: turns.flatMap(([text, changedPaths]) => [{ role: 'user', content: text }, { role: 'assistant', content: 'Applied changes.', meta: { changedPaths } }]) };
    const memoryContext = [promptBlock({ included: [{ text: rule, meaning: rule, polarity: 'requires' }], left: [] }), earlierBlock({ history: editor.conversationHistory(conversation, 60), targetPaths: selection.targets.map((f) => f.path) })].join('\n\n');
    tokens.push(tokenBudget.estimate(memoryContext, { kind: 'prose', model: MODEL }));
    for (const side of ['without', 'with']) {
      const built = editor.buildIncrementalPrompt({ prompt: request, targetFiles: selection.targets, projectFiles: files, conversation, lspContext: selection.source !== 'heuristic' ? selection : null, viewingRoute: '/', memoryContext: side === 'with' ? memoryContext : '' });
      for (let i = 0; i < repeat; i += 1) jobs.push({ rule, side, built, check });
    }
  }
  await Promise.all(Array.from({ length: 12 }, async () => { while (jobs.length) {
    const { rule, side, built, check } = jobs.shift(); const row = (table[rule] ||= { without: '', with: '' }); totals[side][2] += 1;
    try {
      const answer = await openrouter.generateCompletion(built.messages, { model: MODEL, temperature: 0.2, max_tokens: 12000, reasoning: { effort: 'low', exclude: true }, response_format: false });
      const result = protocol.applyOperationsSafely(files, protocol.validateFileOperations(protocol.parseAIResponse(answer, null), files).files);
      const old = new Map(files.map((f) => [f.path, new Set(f.content.split('\n').map((l) => l.trim()))]));
      const added = result.files.filter((f) => result.changedFiles.includes(f.path)).flatMap((f) => f.content.split('\n').map((l) => l.trim()).filter((l) => l && !old.get(f.path)?.has(l))).join('\n');
      if (!added) throw new Error('nothing changed');
      totals[side][1] += 1; const ok = check(added); totals[side][0] += ok; row[side] += ok ? 'Y' : 'n';
    } catch (error) { row[side] += 'x'; console.log(`${side}: "${rule}" ${String(error.message).slice(0, 120)}`); }
  } }));
  console.log('Y followed, n not followed, x the edit could not be applied (last row: Y = the direct request won)'); console.table(table);
  for (const side of ['without', 'with']) console.log(`${side} memory: ${totals[side][0]} right of ${totals[side][2]} (${totals[side][1]} edits applied)`);
  console.log(`memory text: ${Math.min(...tokens)}-${Math.max(...tokens)} tokens (est.)`); process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
