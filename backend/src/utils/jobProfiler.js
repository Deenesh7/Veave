/**
 * The execution profile of one generation job: every stage with its start, end and duration, and, attributed to the innermost stage that
 * was running, every model call (model, input and output tokens, duration, failures) and every research call (web search, page read,
 * research run started, joined or reused). It rides on the job's AI context (utils/aiContext), so no function has to pass it along:
 * a stage started anywhere under the job belongs to the job, and a call made anywhere under a stage belongs to that stage.
 *
 * Nothing here may break a generation: without a profile in the context every function is a no-op that runs the work as it is.
 */
const aiContext = require('./aiContext');

/** The stages of a template page generation, in their order, with the labels the page generator times its steps under. */
const STAGES = [
  ['initial_research', 'Initial research'],
  ['image_research', 'Image research'],
  ['evidence_extraction', 'Evidence extraction'],
  ['evidence_dedup', 'Evidence deduplication'],
  ['content_planning', 'Content planning'],
  ['section_planning', 'Section planning'],
  ['page_generation', 'Page generation'],
  ['image_selection', 'Image selection'],
  ['code_generation', 'Code generation'],
  ['build_preview', 'Build and preview'],
  ['content_validation', 'Content validation'],
  ['repair', 'Automatic repair'],
  ['persistence', 'Final persistence']
];
const STAGE_NAMES = new Map(STAGES);

/** The stage a timed step of the page generator belongs to. */
function stageOfLabel(label) {
  const text = String(label || '').toLowerCase();
  if (/web research/.test(text)) return 'initial_research';
  if (/^repair\b/.test(text)) return 'repair';
  if (/^write page/.test(text)) return 'page_generation';
  if (/^build\b/.test(text)) return 'build_preview';
  if (/investigate code|browser tests|write tests/.test(text)) return 'code_generation';
  if (/review|check|validat/.test(text)) return 'content_validation';
  if (/intent/.test(text)) return 'understanding';
  return text.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'other';
}

function create(jobId) {
  return { jobId, startedAt: Date.now(), endedAt: null, stages: [], calls: [], research: [], seq: 0 };
}

const context = () => aiContext.get();
const current = () => context().profile || null;

/** Runs fn as a stage of the current job (a no-op wrapper when no job is being profiled). meta: { label, records, sections, retries } */
async function stage(name, fn, meta = {}) {
  const profile = current();
  if (!profile) return fn();
  const parent = context().profileStage || null;
  profile.seq += 1;
  const entry = {
    id: profile.seq, stage: name, label: meta.label || STAGE_NAMES.get(name) || name, parent: parent ? parent.id : null, attempt: context().profileAttempt || null,
    start: Date.now(), end: null, ms: null, ok: null, error: null, models: {}, calls: 0, failedCalls: 0, emptyAnswers: 0, inputTokens: 0, outputTokens: 0,
    researchCalls: 0, searches: 0, pagesRead: 0, retries: Number(meta.retries) || 0, records: meta.records ?? null, sections: meta.sections ?? null
  };
  profile.stages.push(entry);
  try {
    const result = await aiContext.run({ profileStage: entry }, fn);
    entry.ok = true;
    return result;
  } catch (error) {
    entry.ok = false;
    entry.error = String(error?.code || error?.message || error).slice(0, 160);
    throw error;
  } finally {
    entry.end = Date.now();
    entry.ms = entry.end - entry.start;
  }
}

/** Runs one try of the job: every stage under it carries the try's number. */
function attempt(n, fn) {
  if (!current()) return fn();
  return aiContext.run({ profileAttempt: n }, () => stage('attempt', fn, { label: `Try ${n}` }));
}

/** Facts about the running stage (records processed, sections generated, retries). */
function note(fields = {}) {
  const entry = context().profileStage;
  if (!entry) return;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'retries') entry.retries += Number(value) || 0;
    else entry[key] = value;
  }
}

/** One finished model call (from the OpenRouter call log). */
function noteCall({ model = '', input = 0, output = 0, ms = 0, ok = true, empty = false } = {}) {
  const profile = current();
  if (!profile) return;
  const entry = context().profileStage;
  profile.calls.push({ stage: entry?.id || null, model: String(model).slice(0, 80), input, output, ms, ok, empty });
  if (!entry) return;
  entry.calls += 1;
  if (!ok) entry.failedCalls += 1;
  if (empty) entry.emptyAnswers += 1;
  entry.inputTokens += Number(input) || 0;
  entry.outputTokens += Number(output) || 0;
  if (model) entry.models[model] = (entry.models[model] || 0) + 1;
}

/** One research event: a tool call of the browser agent (search, page read ...) or a research run (started, joined, reused). */
function noteResearch({ kind, tool = '', organisation = '', key = '', ms = 0, detail = '' } = {}) {
  const profile = current();
  if (!profile) return;
  const entry = context().profileStage;
  if (kind === 'tool') {
    if (!entry) return;
    entry.researchCalls += 1;
    if (/search/.test(tool)) entry.searches += 1;
    if (/extract|open|read|visit/.test(tool)) entry.pagesRead += 1;
    return;
  }
  profile.research.push({ kind, organisation, key: String(key).slice(0, 120), stage: entry?.id || null, stageName: entry?.stage || null, at: Date.now(), ms, detail: String(detail).slice(0, 200) });
}

const sum = (list, key) => list.reduce((total, item) => total + (Number(item[key]) || 0), 0);

/** The stage-by-stage report: each stage (with what ran under it rolled up), the totals per kind of stage, and the research runs. */
function report(profile) {
  if (!profile) return null;
  const end = profile.endedAt || Date.now();
  const byId = new Map(profile.stages.map((entry) => [entry.id, entry]));
  const descendants = (entry) => profile.stages.filter((other) => { let cursor = other; while (cursor?.parent) { if (cursor.parent === entry.id) return true; cursor = byId.get(cursor.parent); } return false; });
  const rows = profile.stages.map((entry) => {
    const under = [entry, ...descendants(entry)];
    const models = {};
    for (const item of under) for (const [model, count] of Object.entries(item.models)) models[model] = (models[model] || 0) + count;
    let depth = 0; for (let cursor = entry; cursor.parent; cursor = byId.get(cursor.parent) || {}) depth += 1;
    return {
      id: entry.id, depth, stage: entry.stage, label: entry.label, attempt: entry.attempt, start: new Date(entry.start).toISOString(), end: entry.end ? new Date(entry.end).toISOString() : null,
      ms: entry.ms ?? end - entry.start, ok: entry.ok, error: entry.error, models, modelCalls: sum(under, 'calls'), failedCalls: sum(under, 'failedCalls'), emptyAnswers: sum(under, 'emptyAnswers'),
      inputTokens: sum(under, 'inputTokens'), outputTokens: sum(under, 'outputTokens'), researchCalls: sum(under, 'researchCalls'), searches: sum(under, 'searches'), pagesRead: sum(under, 'pagesRead'),
      retries: entry.retries, records: entry.records, sections: entry.sections
    };
  });
  // Per kind of stage: the time of its outermost occurrences only (a stage nested in one of the same kind is not counted twice).
  const totals = {};
  for (const entry of profile.stages) {
    let nestedInSame = false;
    for (let cursor = byId.get(entry.parent); cursor; cursor = byId.get(cursor.parent)) if (cursor.stage === entry.stage) { nestedInSame = true; break; }
    const total = totals[entry.stage] || (totals[entry.stage] = { stage: entry.stage, label: STAGE_NAMES.get(entry.stage) || entry.stage, ms: 0, count: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, researchCalls: 0 });
    total.count += 1;
    total.modelCalls += entry.calls; total.inputTokens += entry.inputTokens; total.outputTokens += entry.outputTokens; total.researchCalls += entry.researchCalls;
    if (!nestedInSame) total.ms += entry.ms ?? end - entry.start;
  }
  const runs = profile.research.filter((item) => /^(started|joined|reused)$/.test(item.kind));
  return {
    jobId: profile.jobId, startedAt: new Date(profile.startedAt).toISOString(), endedAt: new Date(end).toISOString(), totalMs: end - profile.startedAt,
    modelCalls: profile.calls.length, failedCalls: profile.calls.filter((call) => !call.ok).length, emptyAnswers: profile.calls.filter((call) => call.empty).length,
    inputTokens: sum(profile.calls, 'input'), outputTokens: sum(profile.calls, 'output'),
    researchCalls: sum(profile.stages, 'researchCalls'), searches: sum(profile.stages, 'searches'), pagesRead: sum(profile.stages, 'pagesRead'),
    researchRuns: { started: runs.filter((item) => item.kind === 'started').length, joined: runs.filter((item) => item.kind === 'joined').length, reused: runs.filter((item) => item.kind === 'reused').length, duplicates: duplicatesOf(profile.research), events: profile.research.slice(0, 40) },
    tries: profile.stages.filter((entry) => entry.stage === 'attempt').length,
    totals: [...STAGES.map(([name]) => totals[name]).filter(Boolean), ...Object.values(totals).filter((item) => !STAGE_NAMES.has(item.stage))],
    stages: rows
  };
}

/** Research runs started more than once for one organisation in one job: each is a duplicate (the reason for this profile's existence). */
function duplicatesOf(events) {
  const started = events.filter((item) => item.kind === 'started');
  const seen = new Map();
  for (const item of started) seen.set(item.organisation.toLowerCase(), (seen.get(item.organisation.toLowerCase()) || 0) + 1);
  return [...seen.entries()].filter(([, count]) => count > 1).map(([organisation, count]) => ({ organisation, runs: count }));
}

/** The report as a readable table for the log. */
function format(summary) {
  if (!summary) return '';
  const s = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const lines = [`job ${summary.jobId}: ${s(summary.totalMs)} in all, ${summary.tries} try(ies), ${summary.modelCalls} model call(s) (${summary.failedCalls} failed, ${summary.emptyAnswers} empty), ${summary.inputTokens} in / ${summary.outputTokens} out tokens, ${summary.researchCalls} research call(s) (${summary.searches} searches, ${summary.pagesRead} pages), research runs: ${summary.researchRuns.started} started, ${summary.researchRuns.joined} joined, ${summary.researchRuns.reused} reused${summary.researchRuns.duplicates.length ? `, DUPLICATES: ${summary.researchRuns.duplicates.map((item) => `${item.organisation} x${item.runs}`).join(', ')}` : ''}`];
  lines.push('per stage: ' + summary.totals.map((item) => `${item.label} ${s(item.ms)}${item.count > 1 ? ` (${item.count}x)` : ''}${item.modelCalls ? `, ${item.modelCalls} call(s)` : ''}`).join(' | '));
  for (const row of summary.stages) {
    lines.push(`${'  '.repeat(row.depth)}#${row.id} ${row.label}${row.attempt ? ` [try ${row.attempt}]` : ''}: ${s(row.ms)}${row.ok === false ? ` FAILED (${row.error})` : ''}${row.modelCalls ? `; ${row.modelCalls} call(s) ${Object.entries(row.models).map(([model, count]) => `${model}x${count}`).join(',')}; ${row.inputTokens}/${row.outputTokens} tok` : ''}${row.emptyAnswers ? `; ${row.emptyAnswers} empty` : ''}${row.researchCalls ? `; ${row.researchCalls} research call(s)` : ''}${row.records != null ? `; ${row.records} record(s)` : ''}${row.sections != null ? `; ${row.sections} section(s)` : ''}${row.retries ? `; ${row.retries} retr(ies)` : ''}`);
  }
  return lines.join('\n');
}

module.exports = { STAGES, stageOfLabel, create, stage, attempt, note, noteCall, noteResearch, report, format, current };
