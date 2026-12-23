// A LIVE check of the research decision in Template Studio: real jobs on a real (in-memory) site, the real model for reading and writing, and the
// real research tools (the research browser) wrapped only with counters. Nothing is stubbed except the build gate (no Vite build) and credits.
// Costs credits and opens a real browser for the requests that are authorised to research.
//   node scripts/research-live-template.cjs [--only=content-only|facts|images]
process.env.VEAVE_TEMPLATES_DIR = require('path').join(__dirname, '..', 'test', 'fixtures', 'templates');
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.development'), quiet: true });
Object.assign(process.env, { DECISION_MEMORY: 'off', INTENT_ENGINE: 'on', BROWSER_RESEARCH: 'true', TEMPLATE_RESEARCH_MAX_PAGES: '8', TEMPLATE_RESEARCH_MAX_SEARCHES: '5', TEMPLATE_RESEARCH_MAX_ITERATIONS: '30', TEMPLATE_RESEARCH_TIMEOUT_MS: '150000', TEMPLATE_RESEARCH_MIN_PAGES: '4', TEMPLATE_RESEARCH_MIN_FACTS: '6', IMAGE_APPROVAL: 'auto' });
require('../src/services/templates/templateService').stubAssetsForTests();
const db = require('../test/helpers/mongo');
const sites = require('../src/services/templateSites/templateSiteService');
const jobs = require('../src/services/templateSites/templateJobManager');
const Job = require('../src/models/TemplateGenerationJob');
const policy = require('../src/services/ai/research/researchPolicy');
const worker = require('../src/services/ai/workers/browserResearchWorker');
const logger = require('../src/utils/logger');

const only = (process.argv.find((item) => item.startsWith('--only=')) || '').split('=')[1] || '';
const lines = [];
// The lines of the execution log that this check is about, copied from what the code really logged.
const originalInfo = logger.info.bind(logger); const originalWarn = logger.warn.bind(logger);
const keep = (message) => { if (/\[RESEARCH_POLICY\]|\[RESEARCH_EXECUTION\]|\[RESEARCH_REUSE\]|\[INTENT\]|Intent:|Web research for|Target organisation|Template job .*: read as/.test(String(message))) lines.push(String(message)); };
logger.info = (message, ...rest) => { keep(message); return originalInfo(message, ...rest); };
logger.warn = (message, ...rest) => { keep(message); return originalWarn(message, ...rest); };

const spy = { browser: [] };
const realRun = worker.runBrowserResearch;
worker.runBrowserResearch = async (input, deps) => { spy.browser.push({ content: policy.permits(input.policy, 'content'), images: policy.permits(input.policy, 'images'), focus: input.focus || '', prompt: String(input.prompt).slice(0, 110) }); return realRun(input, deps); };

const wait = async (jobId, ms) => { for (const end = Date.now() + ms; ;) { const job = await Job.findOne({ jobId }).lean(); if (['completed', 'failed', 'cancelled'].includes(job.status)) return job; if (Date.now() > end) throw new Error(`stuck: ${job.status} ${job.stepName}`); await new Promise((r) => setTimeout(r, 500)); } };

const SCENARIOS = [
  { id: 'content-only', title: 'A content-only edit (improve existing wording)', instruction: 'Improve the wording of the introduction paragraph on this page so it reads warmer and clearer. Keep the same meaning.', route: '/' },
  { id: 'facts', title: 'A factual research request', instruction: 'Research Saveetha Medical College and update this page with accurate information about it: what it is, where it is and the programmes it offers.', route: '/' },
  { id: 'images', title: 'An explicit image request', instruction: 'Find relevant real campus photographs of Saveetha Medical College and add them to the gallery section of this page.', route: '/' }
];

(async () => {
  await db.start();
  const user = await db.createUser();
  jobs.deps = { skipCreditCheck: true, buildGate: null };
  const report = [];
  for (const scenario of SCENARIOS.filter((item) => !only || item.id === only)) {
    lines.length = 0; spy.browser.length = 0; policy.audit.length = 0;
    const { site, pages } = await sites.createSite({ user, templateId: 'portfolio-minimal-001', name: 'Meadowvale Hospital' });
    const page = pages.find((item) => item.route === scenario.route) || pages[0];
    const started = Date.now();
    const { jobId } = await jobs.startRegenerate({ user, siteId: site._id, pageId: page._id, instruction: scenario.instruction });
    let job; let error = '';
    try { job = await wait(jobId, 14 * 60 * 1000); } catch (e) { error = e.message; job = await Job.findOne({ jobId }).lean(); }
    const record = job?.researchPolicy || null;
    report.push({ scenario: scenario.id, title: scenario.title, instruction: scenario.instruction, status: job?.status, error: error || job?.error || '', seconds: Math.round((Date.now() - started) / 1000), policy: record, browserRuns: spy.browser.slice(), toolsStarted: policy.audit.filter((entry) => entry.ran).map((entry) => `${entry.capability}:${entry.tool}`), toolsRefused: policy.audit.filter((entry) => !entry.ran).length, log: lines.slice(0, 40), notices: (job?.timeline || []).filter((item) => item.state === 'notice').map((item) => item.step).slice(0, 5) });
    console.log(`\n=== ${scenario.title} [${job?.status}] in ${report.at(-1).seconds}s`);
    console.log(`policy: content ${record?.content?.authorised ? 'AUTHORISED' : 'not authorised'} (${record?.content?.mode}), images ${record?.images?.authorised ? 'AUTHORISED' : 'not authorised'} (${record?.images?.mode}); decided by ${record?.decidedBy}`);
    console.log(`research browser started: ${spy.browser.length} time(s) ${JSON.stringify(spy.browser.map((run) => ({ content: run.content, images: run.images })))}`);
    console.log(`tools that started: ${JSON.stringify(report.at(-1).toolsStarted)}; refused: ${report.at(-1).toolsRefused}`);
    for (const line of lines.slice(0, 14)) console.log(`  ${line.replace(/^\[[0-9TZ:.-]+\]\s*(\[INFO\]\s*)?/, '').slice(0, 230)}`);
    if (job?.error) console.log(`  job error: ${String(job.error).slice(0, 200)}`);
  }
  require('fs').writeFileSync(process.env.OUT || '/dev/null', JSON.stringify(report, null, 2));
  await db.stop(); process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
