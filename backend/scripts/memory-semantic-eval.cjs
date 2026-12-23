// Does the REAL model understand lasting rules from their meaning? Runs every labelled message of test/fixtures/memory/dataset.js through
// the same instructions, validation and planning the edit jobs use, and reports precision and recall per operation, by language and by kind
// of message. Costs credits (one small call per message); writes only the report file named by --out.
//   node scripts/memory-semantic-eval.cjs [--mode=reader|intent] [--split=dev|holdout|all] [--repeat=1] [--limit=N] [--out=report.json]
//   --mode=reader  the small memory call used when the intent step does not run (new sites, clones, engine off)
//   --mode=intent  the intent step itself, with the memory fields in its answer (project edits with the intent engine on)
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
const fs = require('fs');
const kit = require('../test/helpers/memoryEval');
const reader = require('../src/services/context/memoryReader');
const memoryOps = require('../src/services/context/memoryOps');
const intent = require('../src/services/ai/intentUnderstandingService');

const arg = (name, fallback) => { const hit = process.argv.find((item) => item.startsWith(`--${name}=`)); return hit ? hit.split('=').slice(1).join('=') : fallback; };
const mode = arg('mode', 'reader'); const split = arg('split', 'dev'); const repeat = Number(arg('repeat', 1)); const limit = Number(arg('limit', 0)); const out = arg('out', ''); const group = arg('group', '');

async function answerOf(testCase, active) {
  if (mode === 'intent') {
    const result = await intent.understand({ instruction: testCase.message, context: { page: { name: 'Home', route: '/' }, rules: active }, deps: { noCache: true } });
    const memory = reader.fromIntent(result);
    return memory ? { ops: memory.ops, actNow: memory.actNow, source: 'intent' } : { ops: [], actNow: true, source: result.source };
  }
  const read = await reader.read({ message: testCase.message, rules: active });
  return { ops: read.ops, actNow: read.actNow, source: read.source };
}

(async () => {
  let cases = split === 'holdout' ? kit.HOLDOUT : split === 'all' ? kit.ALL : kit.CASES; if (group) cases = cases.filter((item) => group.split(',').includes(item.group)); if (limit) cases = cases.slice(0, limit);
  const jobs = cases.flatMap((testCase) => Array.from({ length: repeat }, () => testCase));
  const results = []; const detail = []; let failures = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (jobs.length) {
      const testCase = jobs.shift(); const active = kit.activeOf(testCase);
      try {
        const got = await answerOf(testCase, active);
        if (got.source === 'unavailable' || got.source === 'rules-fallback') { failures += 1; continue; }
        const plan = memoryOps.plan(got.ops, active, { message: testCase.message, actNow: got.actNow });
        const verdict = kit.judge(testCase, plan); results.push(verdict);
        if (!verdict.correct || !verdict.targetsRight || !verdict.actNowRight) detail.push({ id: testCase.id, lang: testCase.lang, message: testCase.message, expected: verdict.expected, got: verdict.got, actNow: plan.actNow, wantActNow: testCase.expect.actNow !== false, targets: kit.targetsOf(plan), asks: plan.asks.map((ask) => `${ask.reason}${ask.question ? `: ${ask.question}` : ''}`), ops: got.ops.map((op) => ({ op: op.op, meaning: op.meaning, confidence: op.confidence, durability: op.durability, related: op.related })) });
      } catch (error) { failures += 1; console.error(`${testCase.id}: ${error.message}`); }
    }
  }));
  const scored = kit.score(results);
  const pct = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
  console.log(`mode=${mode} split=${split}  answered ${results.length}/${cases.length * repeat}  (no answer: ${failures})`);
  console.log(`accuracy ${pct(scored.accuracy)}   act-now ${pct(scored.actNowAccuracy)}   target ${pct(scored.targetAccuracy)}   asked when unclear ${pct(scored.askedWhenUnclear)}`);
  console.log(`lasting rules (create+supersede)  precision ${pct(scored.lastingPrecisionRecall.precision)}  recall ${pct(scored.lastingPrecisionRecall.recall)}`);
  for (const [kind, row] of Object.entries(scored.perOperation)) console.log(`  ${kind.padEnd(14)} precision ${pct(row.precision).padStart(6)}  recall ${pct(row.recall).padStart(6)}   (tp ${row.tp}, fp ${row.fp}, fn ${row.fn})`);
  console.log(`ordinary requests that changed memory: ${scored.ordinaryChangedMemory} of ${scored.ordinaryTotal}`);
  console.log('by language:', Object.entries(scored.byLanguage).map(([k, v]) => `${k} ${pct(v.accuracy)} (n=${v.n})`).join(', '));
  console.log('by group:   ', Object.entries(scored.byGroup).map(([k, v]) => `${k} ${pct(v.accuracy)}`).join(', '));
  if (detail.length) { console.log(`\n${detail.length} answer(s) that differ from the label:`); for (const row of detail) console.log(`- [${row.id} ${row.lang}] "${row.message}" expected ${row.expected.join('|')} got ${row.got}${row.actNow === row.wantActNow ? '' : ` (act-now ${row.actNow}, wanted ${row.wantActNow})`}${row.targets.length ? ` targets ${row.targets}` : ''}${row.asks.length ? ` asks ${row.asks.join(' / ')}` : ''}`); }
  if (out) fs.writeFileSync(out, JSON.stringify({ mode, at: new Date().toISOString(), scored, detail }, null, 2));
  process.exit(0);
})();
