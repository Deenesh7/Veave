// Does the REAL model decide what outside research a request needs, from what the result needs and not from its wording? Runs every labelled
// request of test/fixtures/research/dataset.js through the decision the jobs use, and reports precision and recall of content research and of
// image research separately, how often one was switched on only because of the other, and accuracy by language and kind of request.
// Costs credits (one small call per request); writes only the report named by --out.
//   node scripts/research-policy-eval.cjs [--mode=needs|intent] [--split=dev|holdout|all] [--repeat=1] [--group=a,b] [--out=report.json]
//   --mode=needs   the small call used where no intent reading exists (new sites, chat, the agents, intent engine off)
//   --mode=intent  the intent step itself, with information_needs in its answer (page edits and project edits with the engine on)
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
const fs = require('fs');
const data = require('../test/fixtures/research/dataset');
const policy = require('../src/services/ai/research/researchPolicy');
const engine = require('../src/services/ai/intentUnderstandingService');

const arg = (name, fallback) => { const hit = process.argv.find((item) => item.startsWith(`--${name}=`)); return hit ? hit.split('=').slice(1).join('=') : fallback; };
const mode = arg('mode', 'needs'); const split = arg('split', 'all'); const repeat = Number(arg('repeat', 1)); const group = arg('group', ''); const out = arg('out', '');

async function decide(testCase) {
  const context = { projectName: testCase.workflow === 'site-create' ? '' : 'Meadowvale Hospital', summary: testCase.context.summary, hasAttachments: Boolean(testCase.context.attachments), workflowNote: testCase.workflow === 'site-create' ? 'This is a request for a NEW website. Decide whether its content must come from outside facts about a real organisation, or from what the owner wrote, and whether real photographs must be found.' : '' };
  if (mode === 'intent') {
    const reading = await engine.understand({ instruction: testCase.message, deps: { noCache: true }, context: { identity: testCase.workflow === 'site-create' ? undefined : { name: 'Meadowvale Hospital' }, page: { name: 'About', route: '/about' }, attachments: testCase.context.attachments ? 1 : 0, ...(testCase.workflow === 'site-create' ? {} : { sections: ['Hero', 'Introduction', 'Programmes', 'Faculty', 'Admissions steps', 'Contact'] }) } });
    return policy.decide({ intent: reading, instruction: testCase.message, workflow: testCase.workflow, context, deps: { noCache: true } });
  }
  return policy.decide({ instruction: testCase.message, workflow: testCase.workflow, context, deps: { noCache: true } });
}

(async () => {
  let cases = split === 'dev' ? data.DEV : split === 'holdout' ? data.HOLDOUT : data.ALL;
  if (group) cases = cases.filter((item) => group.split(',').includes(item.group));
  const jobs = cases.flatMap((testCase) => Array.from({ length: repeat }, () => testCase));
  const rows = []; const misses = []; let failed = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (jobs.length) {
      const testCase = jobs.shift();
      try {
        const plan = await decide(testCase);
        if (plan.decidedBy === 'none' || plan.decidedBy === 'fallback-explicit') { failed += 1; continue; }
        const row = { id: testCase.id, group: testCase.group, lang: testCase.lang, split: testCase.split, expect: testCase.expect, got: { content: plan.content.authorised, images: plan.images.authorised }, by: plan.decidedBy };
        rows.push(row);
        const bad = (key) => testCase.expect[key] !== 'any' && testCase.expect[key] !== row.got[key];
        if (bad('content') || bad('images')) misses.push({ ...row, message: testCase.message, reason: plan.content.reason });
      } catch (error) { failed += 1; console.error(`${testCase.id}: ${error.message}`); }
    }
  }));
  const scored = (key) => { const rel = rows.filter((row) => row.expect[key] !== 'any'); const tp = rel.filter((r) => r.got[key] && r.expect[key]).length; const fp = rel.filter((r) => r.got[key] && !r.expect[key]).length; const fn = rel.filter((r) => !r.got[key] && r.expect[key]).length; return { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null, accuracy: rel.length ? rel.filter((r) => r.got[key] === r.expect[key]).length / rel.length : null }; };
  // Coupling: exactly one of the two was needed, and the other one was switched on anyway.
  const single = rows.filter((row) => row.expect.content !== 'any' && row.expect.images !== 'any' && Boolean(row.expect.content) !== Boolean(row.expect.images));
  const coupled = single.filter((row) => row.got.content && row.got.images).length;
  // "Local" requests (nothing is needed from outside) that triggered anything.
  const local = rows.filter((row) => row.expect.content === false && row.expect.images === false);
  const triggered = local.filter((row) => row.got.content || row.got.images).length;
  const by = (field) => Object.fromEntries([...new Set(rows.map((r) => r[field]))].map((key) => { const group = rows.filter((r) => r[field] === key); const ok = group.filter((r) => (r.expect.content === 'any' || r.expect.content === r.got.content) && (r.expect.images === 'any' || r.expect.images === r.got.images)).length; return [key, { n: group.length, accuracy: ok / group.length }]; }));
  const pct = (v) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const content = scored('content'); const images = scored('images');
  console.log(`mode=${mode} split=${split}  answered ${rows.length}/${cases.length * repeat}  (no model answer: ${failed})`);
  console.log(`content research  precision ${pct(content.precision)}  recall ${pct(content.recall)}  accuracy ${pct(content.accuracy)}   (tp ${content.tp}, fp ${content.fp}, fn ${content.fn})`);
  console.log(`image research    precision ${pct(images.precision)}  recall ${pct(images.recall)}  accuracy ${pct(images.accuracy)}   (tp ${images.tp}, fp ${images.fp}, fn ${images.fn})`);
  console.log(`local requests that triggered any research: ${triggered} of ${local.length}`);
  console.log(`one-kind requests where the other kind was switched on as well: ${coupled} of ${single.length}`);
  console.log('by language:', Object.entries(by('lang')).map(([k, v]) => `${k} ${pct(v.accuracy)} (n=${v.n})`).join(', '));
  console.log('by kind:    ', Object.entries(by('group')).map(([k, v]) => `${k} ${pct(v.accuracy)}`).join(', '));
  if (misses.length) { console.log(`\n${misses.length} answer(s) that differ from the label:`); for (const m of misses) console.log(`- [${m.id} ${m.lang}] "${m.message}" wanted content=${m.expect.content} images=${m.expect.images}, got content=${m.got.content} images=${m.got.images} (${m.reason})`); }
  if (out) fs.writeFileSync(out, JSON.stringify({ mode, split, at: new Date().toISOString(), content, images, triggered, coupled, misses }, null, 2));
  process.exit(0);
})();
