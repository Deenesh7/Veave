#!/usr/bin/env node
/**
 * Measures the NLU layer on the evaluation set (scripts/nlu/evalDataset.js) against the REAL configured model, and compares it with the
 * engine as it was before (loaded from git HEAD) and with the word rules alone.
 *
 *   node scripts/nlu-eval.js                 new engine + old engine + rules
 *   node scripts/nlu-eval.js --engines new   only the new engine
 *   node scripts/nlu-eval.js --calibrate     also fit the confidence calibration (on the even cases, checked on the odd ones) and save it
 *   node scripts/nlu-eval.js --rescore       score the stored answers of the new engine again (labels or calibration changed; no model call)
 *   --limit N  --concurrency N
 *
 * Metrics: intent, scope and target accuracy; constraint preservation; picture-request detection; clarification accuracy (asked when it
 * should, not asked otherwise); structured-output validity. Results: scripts/nlu/results-<engine>.json and scripts/nlu/report.json.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
require('../src/config/loadEnv');
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { cases } = require('./nlu/evalDataset');

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const engines = String(arg('engines', 'new,old,rules')).split(',');
const limit = Number(arg('limit', cases.length));
const concurrency = Number(arg('concurrency', 6));
const calibrateRun = args.includes('--calibrate');
const OUT = path.join(__dirname, 'nlu');

const newEngine = require('../src/services/ai/intentUnderstandingService');

/** The engine as it was before this change, loaded from git, with its requires pointed at the real modules. */
function oldEngine() {
  const source = execSync('git show HEAD:backend/src/services/ai/intentUnderstandingService.js', { cwd: path.join(__dirname, '..', '..') }).toString();
  const dir = path.join(__dirname, '..', 'src', 'services', 'ai');
  const file = path.join(OUT, '.old-engine.js');
  fs.writeFileSync(file, source.replace(/require\('\.\.\/\.\.\/utils\/logger'\)/g, `require(${JSON.stringify(path.join(dir, '..', '..', 'utils', 'logger'))})`).replace(/require\('\.\/openrouterService'\)/g, `require(${JSON.stringify(path.join(dir, 'openrouterService'))})`));
  return require(file);
}

const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const pictureWords = require('../src/services/templateSites/templatePagePictures').wantsPictures;

function score(item, result, question) {
  const read = result.intent || {};
  const expectAsk = Boolean(item.flags.ask);
  const asked = Boolean(question);
  const out = { id: item.id, text: item.text, context: item.contextKey, source: result.source, intent: read.intent, scope: read.scope, target: read.target, targetRef: read.target_ref?.kind, raw: read.raw_confidence ?? read.confidence, confidence: read.confidence, asked, question, normalized: read.normalized_instruction || '' };
  out.valid = result.source === 'model' || result.source === 'cache' || result.source === 'rules';
  out.clarifyOk = asked === expectAsk;
  if (expectAsk) return { ...out, applicable: false, correct: out.clarifyOk };
  out.applicable = true;
  out.intentOk = item.intents.includes(read.intent);
  out.scopeOk = !item.scopes || item.scopes.includes(read.scope);
  const names = [...(read.target || []), read.target_ref?.name, ...((read.changes || []).map((change) => change.target))].map(squash).filter(Boolean);
  if (item.target === 'SEL') {
    const selected = squash(item.context.selectedSections?.[0] || item.context.selectedElement?.section || item.context.selectedElement?.component || '');
    out.targetOk = read.target_ref?.kind === 'selected' || names.some((name) => name.includes(selected) || selected.includes(name)) || ['element', 'section'].includes(read.scope);
  } else if (item.target) {
    const wants = item.target.split('|').map(squash);
    out.targetOk = names.some((name) => wants.some((want) => name.includes(want) || want.includes(name)));
  } else out.targetOk = null;
  const constraints = [];
  if (typeof item.flags.layout === 'boolean') constraints.push((read.constraints?.preserve_layout ?? read.preserve_existing_layout) === item.flags.layout);
  if (typeof item.flags.content === 'boolean') constraints.push((read.constraints?.preserve_content ?? read.preserve_existing_content) === item.flags.content);
  out.constraintOk = constraints.length ? constraints.every(Boolean) : null;
  if (typeof item.flags.pictures === 'boolean') out.picturesOk = (typeof read.wants_pictures === 'boolean' ? read.wants_pictures : pictureWords(item.text)) === item.flags.pictures;
  else out.picturesOk = null;
  out.correct = out.intentOk && out.scopeOk && out.targetOk !== false && out.clarifyOk;
  return out;
}

async function pool(items, size, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const i = next; next += 1; results[i] = await worker(items[i], i); } }));
  return results;
}

async function runEngine(name, list) {
  const engine = name === 'old' ? oldEngine() : newEngine;
  let tokens = 0;
  const started = Date.now();
  const rows = await pool(list, concurrency, async (item) => {
    let result;
    try {
      if (name === 'rules') result = { intent: newEngine.heuristicIntent(item.text, item.context), source: 'rules' };
      else result = await engine.understand({ instruction: item.text, context: item.context, deps: { noCache: true } });
    } catch (error) { result = { intent: {}, source: 'error', error: error.message }; }
    tokens += Number(result.usage?.total_tokens || 0);
    const selectedSections = item.context.selectedSections?.length || 0;
    const question = name === 'new'
      ? newEngine.clarificationFor(result, { selectedSections, selectedElement: Boolean(item.context.selectedElement) })
      : name === 'old' ? engine.clarificationFor(result, { selectedSections }) : '';
    return { ...score(item, result, question), raw_intent: result.intent };
  });
  return { rows, tokens, seconds: Math.round((Date.now() - started) / 1000) };
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
function metrics(rows) {
  const app = rows.filter((row) => row.applicable);
  const count = (list, key) => ({ ok: list.filter((row) => row[key] === true).length, n: list.filter((row) => row[key] !== null && row[key] !== undefined).length });
  const m = {};
  for (const [label, key, list] of [['intent', 'intentOk', app], ['scope', 'scopeOk', app], ['target', 'targetOk', app], ['constraints', 'constraintOk', app], ['pictures', 'picturesOk', app], ['clarification', 'clarifyOk', rows], ['valid output', 'valid', rows], ['overall', 'correct', rows]]) {
    const c = count(list, key);
    m[label] = { accuracy: pct(c.ok, c.n), ok: c.ok, n: c.n };
  }
  const shouldAsk = rows.filter((row) => !row.applicable);
  m['asked when needed'] = { accuracy: pct(shouldAsk.filter((row) => row.asked).length, shouldAsk.length), n: shouldAsk.length };
  m['asked unnecessarily'] = { rate: pct(app.filter((row) => row.asked).length, app.length), n: app.length };
  return m;
}

/** Accuracy per raw-confidence bin: what the engine's number really means. */
function fitCalibration(rows) {
  const edges = [0, 0.3, 0.5, 0.7, 0.85, 0.95, 1];
  const bins = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    const inBin = rows.filter((row) => row.source === 'model' && row.raw >= edges[i] && (i === edges.length - 2 ? row.raw <= edges[i + 1] : row.raw < edges[i + 1]));
    // Calibrated confidence = how often a reading at this confidence is RIGHT when acted on. Cases whose right answer is a question have no
    // reading to act on: they count as wrong readings here (a low number must stay low, so the engine keeps asking).
    const ok = inBin.filter((row) => row.applicable && row.intentOk && row.scopeOk && row.targetOk !== false);
    // Monotone smoothing with a weak prior towards the bin's midpoint so a small bin cannot swing the decisions.
    const prior = (edges[i] + edges[i + 1]) / 2;
    bins.push({ min: edges[i], max: edges[i + 1], n: inBin.length, accuracy: inBin.length ? (ok.length + 2 * prior) / (inBin.length + 2) : prior });
  }
  for (let i = 1; i < bins.length; i += 1) bins[i].accuracy = Math.max(bins[i].accuracy, bins[i - 1].accuracy);
  return { version: 1, fittedAt: new Date().toISOString(), cases: rows.length, bins: bins.map((bin) => ({ ...bin, accuracy: Number(bin.accuracy.toFixed(3)) })) };
}

/** The decisions again for stored answers with another calibration (no model call). */
function rescore(rows, table) {
  newEngine.setCalibration(table);
  return rows.map((row) => {
    const item = cases.find((entry) => entry.id === row.id);
    if (row.source !== 'model') return row;
    const intent = newEngine.finalize(row.raw_intent);
    const question = newEngine.clarificationFor({ intent, source: 'model' }, { selectedSections: item.context.selectedSections?.length || 0, selectedElement: Boolean(item.context.selectedElement) });
    return { ...score(item, { intent, source: 'model' }, question), raw_intent: row.raw_intent };
  });
}

function print(name, m, extra = '') {
  console.log(`\n== ${name} ${extra}`);
  for (const [label, value] of Object.entries(m)) console.log(`  ${label.padEnd(22)} ${value.accuracy !== undefined ? `${String(value.accuracy).padStart(5)}%` : `${String(value.rate).padStart(5)}%`}${value.ok !== undefined ? `  (${value.ok}/${value.n})` : `  (n=${value.n})`}`);
}

(async () => {
  if (args.includes('--rescore')) {
    const stored = JSON.parse(fs.readFileSync(path.join(OUT, 'results-new.json'), 'utf8'));
    const rows = rescore(stored, (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'ai', 'nlu', 'intentCalibration.json'), 'utf8')); } catch { return null; } })());
    print('new (stored answers, rescored)', metrics(rows));
    for (const name of ['old', 'rules']) {
      try {
        const old = JSON.parse(fs.readFileSync(path.join(OUT, `results-${name}.json`), 'utf8')).map((row) => {
          const item = cases.find((entry) => entry.id === row.id);
          return { ...score(item, { intent: row.raw_intent || {}, source: row.source }, row.question), raw_intent: row.raw_intent };
        });
        print(`${name} (stored answers, rescored)`, metrics(old));
      } catch { /* that engine was not run */ }
    }
    process.exit(0);
  }
  const list = cases.slice(0, limit);
  if (calibrateRun) newEngine.setCalibration(null);
  const report = { at: new Date().toISOString(), cases: list.length, model: process.env.INTENT_MODEL || 'the default text model (openrouterService)', engines: {} };
  for (const name of engines) {
    const run = await runEngine(name, list);
    fs.writeFileSync(path.join(OUT, `results-${name}.json`), JSON.stringify(run.rows, null, 2));
    const m = metrics(run.rows);
    report.engines[name] = { metrics: m, tokens: run.tokens, seconds: run.seconds };
    print(name, m, `(${run.seconds}s, ${run.tokens} tokens)`);
    if (name === 'new' && calibrateRun) {
      const train = run.rows.filter((row) => row.id % 2 === 0);
      const test = run.rows.filter((row) => row.id % 2 === 1);
      const table = fitCalibration(train);
      const before = metrics(rescore(test, null));
      const after = metrics(rescore(test, table));
      print('new, held-out half, uncalibrated', before);
      print('new, held-out half, calibrated', after);
      report.calibration = { table, heldOut: { uncalibrated: before, calibrated: after } };
      // Saved only when it does not make the held-out decisions worse.
      if ((after.overall.accuracy ?? 0) >= (before.overall.accuracy ?? 0)) {
        const full = fitCalibration(run.rows);
        fs.writeFileSync(path.join(__dirname, '..', 'src', 'services', 'ai', 'nlu', 'intentCalibration.json'), `${JSON.stringify(full, null, 2)}\n`);
        console.log('\nCalibration saved (fitted on all cases):', full.bins.map((bin) => `${bin.min}-${bin.max}: ${bin.accuracy} (n=${bin.n})`).join(' | '));
        report.calibration.saved = full;
      } else console.log('\nCalibration NOT saved: it made the held-out decisions worse.');
    }
  }
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  try { fs.unlinkSync(path.join(OUT, '.old-engine.js')); } catch { /* not created */ }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
