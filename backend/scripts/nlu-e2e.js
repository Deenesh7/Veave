#!/usr/bin/env node
/**
 * End-to-end check of the NLU layer through the REAL template-studio pipeline of a running backend: each instruction is sent to
 * POST /api/template-sites/:siteId/pages/:pageId/regenerate exactly like the studio sends it, the job is followed to its end, and the
 * site's files before and after are compared:
 *   - did the job do what was meant (completed, or asked when it should)?
 *   - unintended modification: files changed outside the expected ones, and sections of the page changed other than the target.
 *
 *   node scripts/nlu-e2e.js <state.json>     state: { tok, port, siteId, pages: [{ _id, name, route, componentPath }] }
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
require('../src/config/loadEnv');
const fs = require('node:fs');
const mongoose = require('mongoose');

const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const pageOf = (route) => state.pages.find((page) => page.route === route);

const STEPS = [
  { name: 'vague, nothing selected', route: '/', instruction: 'remove that thng', expect: 'ask' },
  { name: 'misspelt, with a restriction', route: '/', instruction: 'chnage the heder bg to blak dont chnge any othr thng', allowed: [/^src\/components\/(?:Header|Navbar|Nav|SiteHeader|Layout)\.jsx$/i, /^src\/index\.css$/], sections: [] },
  { name: 'follow-up (the header from the turn before)', route: '/', instruction: 'make the text white', allowed: [/^src\/components\/(?:Header|Navbar|Nav|SiteHeader|Layout)\.jsx$/i, /^src\/index\.css$/], sections: [] },
  { name: 'misspelt content addition, other page', route: '/about', instruction: 'add more entris in the timline', allowed: [/^src\/pages\/About\.jsx$/, /^src\/data\/[\w-]+\.js$/], sections: ['timeline'] },
  { name: 'Tamil-English, one section opened', route: '/', section: 'Have a project in mind?', instruction: 'intha section ah konjam premium ah maathu', allowed: [/^src\/pages\/Home\.jsx$/, /^src\/components\/[\w-]+\.jsx$/, /^src\/data\/[\w-]+\.js$/], sections: ['have a project in mind'] }
];

async function files(site) {
  const { files: list } = await require('../src/services/templateSites/siteFileStore').readSite(site);
  return new Map(list.filter((file) => typeof file.content === 'string' && file.encoding !== 'base64').map((file) => [file.path, file.content]));
}

const api = (method, url, body) => fetch(`http://localhost:${state.port}${url}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${state.tok}` }, ...(body ? { body: JSON.stringify(body) } : {}) }).then((res) => res.json());

(async () => {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/veave');
  const TemplateSite = require('../src/models/TemplateSite');
  const pageService = require('../src/services/templateSites/templatePageService');
  const rows = [];
  for (const step of STEPS) {
    const page = pageOf(step.route);
    const site = await TemplateSite.findById(state.siteId).lean();
    const before = await files(site);
    const instruction = step.section ? `In the section "${step.section}": ${step.instruction}` : step.instruction;
    const started = Date.now();
    const start = await api('POST', `/api/template-sites/${state.siteId}/pages/${page._id}/regenerate`, { instruction, attachments: [], ...(step.section ? { focusSection: step.section } : {}), idempotencyKey: `e2e-${Date.now()}` });
    const id = start.job?.id;
    let job = start.job;
    while (job && !['completed', 'failed', 'cancelled'].includes(job.status)) { await new Promise((resolve) => setTimeout(resolve, 4000)); job = (await api('GET', `/api/template-jobs/${id}`)).job; }
    const record = await mongoose.connection.db.collection('templategenerationjobs').findOne({ jobId: id });
    const after = await files(await TemplateSite.findById(state.siteId).lean());
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
    const outside = step.allowed ? changed.filter((path) => !step.allowed.some((pattern) => pattern.test(path))) : changed;
    // Sections of the page whose code changed, other than the target section(s).
    const blocks = (map) => { try { return pageService.sectionBlocks(map.get(page.componentPath) || ''); } catch { return []; } };
    const beforeBlocks = blocks(before);
    const afterBlocks = blocks(after);
    const otherSections = step.sections ? beforeBlocks.filter((block) => !step.sections.some((name) => block.name.toLowerCase().includes(name))).filter((block) => { const now = afterBlocks.find((item) => item.name === block.name); return now && now.source !== block.source; }).map((block) => block.name) : [];
    const ok = step.expect === 'ask' ? job?.status === 'failed' && job?.errorCode === 'NEEDS_CLARIFICATION' && changed.length === 0 : job?.status === 'completed' && changed.length > 0 && outside.length === 0 && otherSections.length === 0;
    const row = { step: step.name, instruction: step.instruction, status: job?.status, errorCode: job?.errorCode || null, question: job?.errorCode === 'NEEDS_CLARIFICATION' ? job.error : null, seconds: Math.round((Date.now() - started) / 1000), read: record?.intent ? { intent: record.intent.intent, scope: record.intent.scope, target: record.intent.target, normalized: record.intent.normalized, source: record.intent.source } : null, changed, outsideExpected: outside, otherSectionsChanged: otherSections, ok, tokens: (record?.usage?.totalTokens || 0) + (record?.extraTokens || 0), error: job?.status === 'failed' && job?.errorCode !== 'NEEDS_CLARIFICATION' ? String(job.error).slice(0, 300) : null };
    rows.push(row);
    console.log(JSON.stringify(row, null, 1));
  }
  const done = rows.filter((row) => row.ok).length;
  const edits = rows.filter((row) => row.status === 'completed');
  const unintended = edits.filter((row) => row.outsideExpected.length || row.otherSectionsChanged.length).length;
  console.log(`\nE2E: ${done}/${rows.length} steps did what was meant; unintended modification in ${unintended}/${edits.length} completed edits.`);
  fs.writeFileSync(require('node:path').join(__dirname, 'nlu', 'e2e-report.json'), JSON.stringify({ at: new Date().toISOString(), rows, done, total: rows.length, unintended, edits: edits.length }, null, 2));
  await mongoose.disconnect();
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
