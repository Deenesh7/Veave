/**
 * Background jobs of the template workspace: regenerate one page, or customise a whole new site.
 *
 * States:  queued -> processing -> validating <-> repairing -> committing -> completed   (any running state -> failed | cancelled)
 * Every transition is one atomic update that names the states it may come from, so an invalid transition (and a job that was
 * cancelled meanwhile) can never be overwritten. A running job holds a lease that it renews; a job whose lease expired belongs to
 * nobody and is recovered. Saving is idempotent: the revision is unique per job, credits are claimed once per job, and a save that
 * was interrupted is finished from the stored change instead of generating again.
 */
const os = require('node:os');
const crypto = require('node:crypto');
const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
const TemplatePage = require('../../models/TemplatePage');
const TemplateSite = require('../../models/TemplateSite');
const TemplateRevision = require('../../models/TemplateRevision');
const templateService = require('../templates/templateService');
const siteService = require('./templateSiteService');
const store = require('./siteFileStore');
const revisions = require('./templateRevisionService');
const generator = require('./templatePageGenerator');
const { bumpSite, extractHeadings } = require('./templatePageService');
const templateValidation = require('./templateValidationService');
const planner = require('./templateSitePlanner');
const { routePhotos } = require('./templatePhotoRouting');
const identity = require('./templateSiteIdentity');
const intent = require('./templateIntent');
const siteImages = require('./templateSiteImages');
const versions = require('./templateVersionService');
const versionRestore = require('./templateVersionRestore');
const semantic = require('./templateSemanticValidator');
const { NotFoundError, ValidationError, ConflictError, FinalValidationError } = require('../../utils/errors');
const { mergeText } = require('../ai/threeWayMerge');
const TemplateAsset = require('../../models/TemplateAsset');
const { dehydrateFiles } = require('../storage/s3BlobStorage');
const logger = require('../../utils/logger');

const INSTANCE_ID = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const LEASE_MS = Number.parseInt(process.env.TEMPLATE_JOB_LEASE_MS, 10) || 45000;
const HEARTBEAT_MS = Math.max(1000, Math.floor(LEASE_MS / 3));
const JOB_MAX_MS = Number.parseInt(process.env.TEMPLATE_JOB_MAX_MS, 10) || 30 * 60 * 1000;
const SITE_JOB_MAX_MS = Number.parseInt(process.env.TEMPLATE_SITE_JOB_MAX_MS, 10) || 3 * 60 * 60 * 1000; // a whole website takes a page-by-page run
const MAX_RECOVERIES = 2;

const ACTIVE = TemplateGenerationJob.ACTIVE_STATUSES;
// Where each state may be entered from.
const FROM = {
  processing: ['queued', 'processing', 'validating', 'repairing'],
  validating: ['processing', 'validating', 'repairing'],
  repairing: ['processing', 'validating', 'repairing'],
  committing: ['processing', 'validating', 'repairing', 'committing'],
  completed: ['committing'],
  failed: ACTIVE,
  cancelled: ['queued', 'processing', 'validating', 'repairing']
};
const PROGRESS = { queued: 5, processing: 15, validating: 60, repairing: 70, committing: 90, completed: 100 };
// The bar for a page job, by step: writing, checking against the request, the browser tests, the build stages, saving.
const STEP_PROGRESS = [
  [/^Understanding/, 8], [/^Searching the web/, 12], [/^Creating the pictures|^Creating pictures/, 14], [/^Writing the page/, 18], [/^Fixing \d+ problem/, 30],
  [/^Checking the change against/, 40], [/^Writing browser tests/, 50], [/^Building the site and testing/, 56], [/^Checking the code/, 60],
  [/^Installing/, 64], [/^Building the website/, 70], [/^Starting the website/, 74], [/^Testing every page/, 78], [/^Fixing a build/, 80],
  [/^Retrying the build|^Checking the build without|^Retrying the browser test/, 82], [/^Finishing the checks/, 86], [/^Checking the final result/, 88], [/^Checks passed/, 89]
];

/** New pictures of a change are stored in object storage first, so the saved change refers to them by reference (not by megabytes in the job). */
async function collectAssets(files, changedPaths) {
  const binary = files.filter((file) => file.encoding === 'base64' && changedPaths.includes(file.path));
  if (!binary.length) return [];
  const stored = await dehydrateFiles(binary);
  return stored.map((file) => ({ path: file.path, blob: file.blob, encoding: 'base64', language: file.language || 'binary', sha256: file.blob?.sha256 || null, size: file.blob?.size || 0, mime: file.blob?.contentType || '' }));
}

/** Records where a page is in website generation (and keeps the older `status` field in step with it). */
function setGeneration(pageId, state, error = null) {
  const legacy = state === 'generating' ? 'generating' : state === 'failed' ? 'failed' : 'ready';
  return TemplatePage.updateOne({ _id: pageId }, { $set: { status: legacy, 'generation.state': state, 'generation.error': error ? String(error).slice(0, 500) : null, 'generation.updatedAt': new Date(), ...(state === 'failed' ? { lastError: String(error || '').slice(0, 500) } : { lastError: null }) } });
}

/** Pages that were waiting or running when a website job stopped go back to what they were (derived from their revisions). */
function clearPending(plan = []) {
  const ids = plan.filter((entry) => ['queued', 'generating'].includes(entry.state)).map((entry) => entry.pageId);
  if (!ids.length) return Promise.resolve();
  return TemplatePage.updateMany({ _id: { $in: ids } }, { $set: { status: 'ready' }, $unset: { generation: '' } });
}

/** Website-level context given to every page generation: the website's name and brief, and every page with its purpose. */
/**
 * The website brief as the AI may read it. A brief saved from a page instruction (older sites: "rewrite the page for X and remove the rent
 * content" followed by the studio's PAGE CONTEXT of the Listings page) is cut to the owner's own words, so no later job of another page is
 * judged against that page's request.
 */
const cleanBrief = (brief) => require('./templateValidationService').ownerWords(String(brief || '')).trim();

/** A website description for the brief, written from the plan (what the website is and is for), never from an instruction. */
function briefFromPlan(plan, subject = '') {
  const identity = plan?.identity || {};
  const who = subject || identity.name || '';
  const kind = [identity.organizationType, identity.category].filter(Boolean).join(', ');
  return [`A website for ${who || 'the organisation'}${kind ? ` (${kind})` : ''}.`, identity.purpose || '', identity.audience?.length ? `Audience: ${identity.audience.join(', ')}.` : ''].filter(Boolean).join(' ').slice(0, 4000);
}

// A brief that carries the studio's page context was saved from one page's instruction, not written as a description of the website.
// "<verb> this page for X" / "<verb> this into X": the whole page is turned to a new subject (typos in the verb are fine).
const PAGE_FOR = /^\s*([a-z]+)\s+(?:this|the|my|our)(?:\s+(?:page|site|website|web site|content))?\s+(?:for|into|as|about)\s+/i;
const NOT_A_REWRITE = /^(?:translate|fix|check|test|optimi[sz]e|debug|review|explain|show|preview|publish|save|share)$/i;
/** What a page is being rewritten for ("rewirte this page for saveetha medical college" -> "saveetha medical college"), or null. */
function rewriteSubject(owner) {
  const engine = require('../ai/intentUnderstandingService');
  const text = String(owner || '').trim();
  const read = engine.heuristicIntent(text);
  if (engine.changesSubject(read)) return read.subject;
  const subject = engine.namedSubject(text);
  if (!subject) return null;
  if (intent.mayChangeCategory(text)) return subject;
  const lead = PAGE_FOR.exec(text);
  return lead && !NOT_A_REWRITE.test(lead[1]) && text.split(/\s+/).length <= 14 ? subject : null;
}

/**
 * The pictures and videos a page shows, in order, with the section each is in: [{ kind, src, alt, section, record?, recordsPath? }].
 * Pictures of cards drawn from a data file the page imports ("{ title: 'Harbor Coffee', image: '/images/card-1.svg' }") are listed too,
 * as kind "card" with their record, because "generate images for this page" means those as well.
 */
function pageMedia(source, files = []) {
  const text = String(source || '');
  let ranges = [];
  try { ranges = require('./templatePageService').extractSections(text, { withRanges: true }); } catch { ranges = []; }
  const sectionAt = (offset) => ranges.filter((item) => item.index <= offset && (item.end ?? Infinity) >= offset).sort((a, b) => b.index - a.index)[0]?.name || '';
  const out = [];
  for (const match of text.matchAll(/<(img|video)\b[^>]*?\bsrc=\{?\s*["'`]([^"'`]+)["'`][^>]*>/g)) {
    const alt = (/\balt=\{?\s*["'`]([^"'`]*)["'`]/.exec(match[0]) || [])[1] || '';
    out.push({ kind: match[1] === 'video' ? 'video' : 'image', src: match[2], alt: alt.slice(0, 120), section: sectionAt(match.index) });
  }
  for (const imported of text.matchAll(/from\s+["'](\.{1,2}\/data\/[\w-]+)(?:\.jsx?)?["']/g)) {
    const path = `src/data/${imported[1].split('/').pop()}.js`;
    const data = String((files.find((file) => file.path === path) || files.find((file) => file.path === `${path}x`) || {}).content || '');
    for (const record of data.matchAll(/\{[^{}]*\}/g)) {
      const name = (/\b(?:title|name|label)\s*:\s*["'`]([^"'`]+)["'`]/.exec(record[0]) || [])[1];
      const src = (/\b(?:image|img|photo|picture|cover|thumbnail)\s*:\s*["'`]([^"'`]+)["'`]/.exec(record[0]) || [])[1];
      if (name && src && !out.some((item) => item.record === name && item.recordsPath === path)) out.push({ kind: 'card', src, alt: name.slice(0, 120), section: '', record: name, recordsPath: path });
    }
  }
  // Pictures the page COMPUTES: '/images/item-' + (index + 1) + '.svg' or `/images/item-${index + 1}.svg` (one per card). Each picture the
  // site really has for that pattern is listed, with the expression, so it can be replaced by code (templateRecordPictures).
  for (const set of computedPictureSets(text, files)) for (const picture of set.pictures) out.push(picture);
  return out.slice(0, 16);
}

/**
 * The titles of the records a computed picture belongs to, in order: the list the code maps over just before the expression
 * (`collection.items.map((item, index) => ...)`), read from the data file the page imports it from. [] when it cannot be found.
 */
function listTitles(text, at, files) {
  const before = text.slice(Math.max(0, at - 400), at);
  const list = [...before.matchAll(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\.map\(/g)].pop()?.[1];
  if (!list) return [];
  const [root, ...keys] = list.split('.');
  const from = new RegExp(`import\\s*\\{[^}]*\\b${root}\\b[^}]*\\}\\s*from\\s*["'](\\.{1,2}\\/data\\/[\\w-]+)`).exec(text)?.[1];
  const data = from && String(files.find((file) => file.path === `src/data/${from.split('/').pop()}.js`)?.content || '');
  if (!data) return [];
  // The object exported as `root`, then each key down to the array.
  let at2 = data.search(new RegExp(`export\\s+const\\s+${root}\\s*=`));
  if (at2 < 0) return [];
  // Keys may be written plain (items:) or quoted like JSON ("items":).
  for (const key of keys) { const next = data.slice(at2).search(new RegExp(`(?:\\b${key}|["']${key}["'])\\s*:`)); if (next < 0) return []; at2 += next; }
  const open = data.indexOf('[', at2);
  if (open < 0) return [];
  let depth = 0; let end = open;
  for (; end < data.length; end += 1) { if (data[end] === '[') depth += 1; else if (data[end] === ']') { depth -= 1; if (!depth) break; } }
  return [...data.slice(open, end).matchAll(/\{[^{}]*?["']?\b(?:title|name|label|heading)["']?\s*:\s*["'`]([^"'`]+)["'`]/g)].map((hit) => hit[1]).slice(0, 24);
}

/** The picture paths built in code in a page file, with the site's files they resolve to: [{ expression, pictures: [{ kind, src, n, ... }] }]. */
function computedPictureSets(text, files = []) {
  const sets = [];
  const patterns = [
    // '/images/item-' + (index + 1) + '.svg'   or   '/images/item-' + index + '.jpg'
    /(["'])(\/(?:images|assets)\/[\w/.-]*?)\1\s*\+\s*\(?\s*([A-Za-z_$][\w$]*)\s*(?:\+\s*(\d+))?\s*\)?\s*\+\s*(["'])(\.[a-z0-9]+)\5/gi,
    // `/images/item-${index + 1}.svg`
    /`(\/(?:images|assets)\/[\w/.-]*?)\$\{\s*([A-Za-z_$][\w$]*)\s*(?:\+\s*(\d+))?\s*\}(\.[a-z0-9]+)`/gi
  ];
  for (const [i, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const [expression, prefix, indexVar, offset, suffix] = i === 0 ? [match[0], match[2], match[3], match[4], match[6]] : [match[0], match[1], match[2], match[3], match[4]];
      const start = Number(offset || 0);
      const found = files.map((file) => new RegExp(`^public${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)${suffix.replace('.', '\\.')}$`).exec(file.path)).filter(Boolean).map((hit) => Number(hit[1])).sort((a, b) => a - b);
      if (!found.length || sets.some((set) => set.expression === expression)) continue;
      const titles = listTitles(text, match.index, files);
      sets.push({ expression, pictures: found.slice(0, 12).map((n) => ({ kind: 'computed', src: `${prefix}${n}${suffix}`, alt: titles[n - start] ? `the card "${titles[n - start]}"` : `card picture ${n}`, section: '', expression, indexVar, offset: start, n })) });
    }
  }
  return sets;
}

const briefIsInstruction = (brief) => /\n\n(?:PAGE CONTEXT|PAGE CONTENT|SECTION(?: \d+)? CONTENT|\(The owner)/.test(String(brief || ''));
const usableBrief = (site, plan) => (plan?.identity && briefIsInstruction(site.brief) ? briefFromPlan(plan) : cleanBrief(site.brief));

function siteContextFor(site, pages, written = [], { plan = site.plan || null, mode = 'edit' } = {}) {
  return { name: plan?.identity?.name || site.name, brief: usableBrief(site, plan), theme: site.theme || null, pages: pages.map((item) => ({ name: item.name, route: item.route, description: item.description })), written, plan, mode };
}

/** What each page of a whole-website run is asked to do: the brief is website-level context, this line is the page-level task. */
function pagePrompt(site, page) {
  return `Write the "${page.name}" page (route ${page.route}) of this website.${page.description ? ` Purpose of the page: ${page.description}` : ''}\nMake it complete and specific to the website brief, with real, relevant copy and sections that suit this page, in the same voice and visual language as the rest of the website. Replace placeholder text from the template.`;
}

/**
 * A whole-website run that saved NO page leaves the site half-changed (pages renamed, identity rewritten). Put it back to the version
 * saved before the run, as a new version, so a failed generation never replaces a working website.
 */
async function rollbackIfUseless(job, user) {
  try {
    const fresh = await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('plan snapshotVersionId siteId userId').lean();
    if (!fresh?.snapshotVersionId) return;
    if ((fresh.plan || []).some((entry) => entry.state === 'completed' || entry.state === 'needs-review')) return;

    const site = await TemplateSite.findOne({ _id: fresh.siteId, status: 'active' });
    if (!site) return;
    const snapshot = await require('../../models/TemplateVersion').findById(fresh.snapshotVersionId).lean();
    const state = await versions.currentState(site);
    if (!snapshot || (snapshot.treeHash === state.treeHash && snapshot.pagesHash === state.pagesHash)) return;
    await versionRestore.restoreVersion({ user: fresh.userId, siteId: site._id, versionId: fresh.snapshotVersionId, kind: 'rollback', auto: true, exceptJobId: job.jobId });
    logger.info(`Website job ${job.jobId} failed without saving a page: the site was put back to version ${snapshot.number}.`);
  } catch (error) { logger.error(`Website job ${job.jobId}: automatic rollback failed: ${error.message}`); }
}

// Errors that stop a whole-website run (every later page would fail the same way): the AI provider refused, or the account is out of credits.
const FATAL_PROVIDER = ['OPENROUTER_INSUFFICIENT_CREDITS', 'OPENROUTER_AUTH_ERROR', 'PLAN_LIMIT_REACHED'];
// Tries per page of a whole-website run (the first, and one more told what went wrong).
const WEBSITE_PAGE_TRIES = Number(process.env.TEMPLATE_WEBSITE_PAGE_TRIES) > 0 ? Number(process.env.TEMPLATE_WEBSITE_PAGE_TRIES) : 2;

class JobCancelled extends Error { constructor() { super('Cancelled'); this.name = 'JobCancelled'; } }

const lease = () => ({ leaseOwner: INSTANCE_ID, leaseExpiresAt: new Date(Date.now() + LEASE_MS) });
const leaseFilter = () => ({ $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lt: new Date() } }, { leaseOwner: INSTANCE_ID }] });

const HEAL_TRIES = Number(process.env.TEMPLATE_HEAL_TRIES) > 0 ? Number(process.env.TEMPLATE_HEAL_TRIES) : 3;
// Failures a new try can fix. Never retried: cancelling, a missing key or credits, an empty instruction, a missing page, or a site that someone else changed.
const NOT_HEALABLE = /^(AI_BUDGET_EXHAUSTED|AI_MODEL_CONFIG_INVALID|FINAL_VALIDATION_FAILED|STALE_VALIDATION|EMPTY_INSTRUCTION|NEEDS_CLARIFICATION|PAGE_FILE_MISSING|SITE_CHANGED|UNDO_USES_VERSIONS|OPENROUTER_AUTH_ERROR|OPENROUTER_INSUFFICIENT_CREDITS|OPENROUTER_CONTEXT_TOO_LONG|PLAN_LIMIT.*)$/;
function isHealable(error) {
  if (!error || error instanceof JobCancelled || error?.name === 'AbortError' || error?.name === 'OpenRouterAuthError' || error?.name === 'PlanLimitError') return false;
  return !NOT_HEALABLE.test(String(error.code || ''));
}
// What the owner reads when every try failed: plain words, never a build log. The technical text stays in the server log.
const FRIENDLY_CODES = new Set(['PAGE_VALIDATION_FAILED', 'BUILD_VALIDATION_FAILED', 'FINAL_CHECK_FAILED', 'MODEL_ANSWER_UNUSABLE', 'NO_USABLE_CHANGES']);
/** What the owner is shown: the reason in plain words, never a stack trace, a file of the build machine or a message of our own tooling. */
const INTERNAL_TEXT = /\bat\s+[\w$.<>]+\s+\(|\/runner\/|\/opt\/veave|node_modules|veave\.validation|validatePlan|browserValidation|script\/eval|plan-schema|Playwright|\bTypeError\b|\bReferenceError\b|\bSyntaxError\b/i;
function plainReason(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const cut = flat.split(/\s+at\s+[\w$.<>]+\s+\(/)[0].replace(/^(?:[A-Z]\w*)?Error:\s*/, '').trim();
  return INTERNAL_TEXT.test(cut) ? '' : cut.slice(0, 260);
}
const FRIENDLY_MESSAGE = 'The AI tried several times but could not apply this change safely, so your page is exactly as it was. Please try again, describe the change in smaller steps, or tick the section you mean.';

/** What a finished job tells the owner besides "done": a part that was skipped and why (a picture that could not be made, the menu kept). */
const noticesOf = (job) => [...new Set((job?.timeline || []).filter((entry) => entry?.state === 'notice').map((entry) => entry.step))];
const addNotice = (job, message) => TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $push: { timeline: { $each: [{ state: 'notice', step: String(message).slice(0, 400), at: new Date() }], $slice: -60 } } }).catch(() => {});

/**
 * What a failed try is "about", to tell whether the next try failed the same way. A validation failure is compared by its problems; a build
 * or browser failure by its errors with the test server's port and the bundle's file name left out (they differ on every build). A dropped
 * connection or a timeout is the build machine's, not the page's: it is never "the same problem", so it is simply tried again.
 */
function repeatSignature(error, generator) {
  if (error?.code === 'PAGE_VALIDATION_FAILED') return generator.problemSignature(error.issues);
  if (error?.code !== 'BUILD_VALIDATION_FAILED') return '';
  const issues = Array.isArray(error.issues) ? error.issues : [];
  if (!issues.length || issues.some((item) => /ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|timed? ?out|Timeout/i.test(String(item?.message || '')))) return '';
  return `build|${require('../ai/validationGate').diagnosticSignature(issues)}`;
}

function failureCode(error, { timedOut = false } = {}) {
  if (timedOut) return 'JOB_TIMEOUT';
  if (['AI_BUDGET_EXHAUSTED', 'AI_MODEL_CONFIG_INVALID', 'FINAL_VALIDATION_FAILED', 'STALE_VALIDATION'].includes(error?.code)) return error.code;
  if (error?.budgetStopped) return 'AI_BUDGET_EXHAUSTED';
  if (error?.code && /^[A-Z_]+$/.test(error.code) && ['PAGE_VALIDATION_FAILED', 'BUILD_VALIDATION_FAILED', 'FINAL_CHECK_FAILED', 'MODEL_ANSWER_UNUSABLE', 'NO_USABLE_CHANGES', 'INTENT_NOT_MET', 'NO_EFFECTIVE_CHANGE', 'EMPTY_INSTRUCTION', 'PAGE_FILE_MISSING', 'SITE_CHANGED', 'UNDO_USES_VERSIONS', 'NEEDS_CLARIFICATION', 'PLAN_FAILED', 'PLAN_UNUSABLE', 'IDENTITY_FAILED', 'PLAN_LIMIT_REACHED'].includes(error.code)) return error.code;
  if (error?.code === 'OPENROUTER_INSUFFICIENT_CREDITS') return 'PROVIDER_CREDITS';
  if (error?.code === 'OPENROUTER_AUTH_ERROR') return 'PROVIDER_AUTH';
  if (error?.code === 'OPENROUTER_RATE_LIMIT') return 'PROVIDER_RATE_LIMIT';
  if (error?.code === 'OPENROUTER_MODEL_UNAVAILABLE') return 'PROVIDER_MODEL';
  if (error?.code === 'OPENROUTER_TIMEOUT') return 'PROVIDER_TIMEOUT';
  if (error?.code === 'OPENROUTER_CONTEXT_TOO_LONG') return 'PROVIDER_CONTEXT_TOO_LONG';
  // The rest is classified the way the incremental editor classifies it (malformed answers, repairs used up, validation kinds).
  return require('../ai/jobSupport/failureCode').failureCode(error, { timedOut });
}

class TemplateJobManager {
  constructor() {
    this.active = new Map();   // jobId -> AbortController (jobs running in THIS process)
    this.profiles = new Map(); // jobId -> the execution profile of a job running in THIS process (stored with its terminal state)
    this.deps = {};            // test seam: { callModel, localizeImages, discoverImages, buildGate }
    this.sweeper = null;
  }

  /* ------------------------------------------------ starting ------------------------------------------------ */

  async startRegenerate({ user, siteId, pageId, instruction, attachments = [], focusSection = '', focusSource = null, idempotencyKey = null, rewrite = false, sourceDocument = null, fanOutOf = null }) {
    const text = String(instruction ?? '').trim();
    if (!text) throw new ValidationError('Describe the change you want for this page.');
    if (text.length > 4000) throw new ValidationError('The instruction must be 4000 characters or fewer.');
    const { site, page } = await siteService.getPage(user, siteId, pageId);
    await siteService.assertAiAllowed(user, site);
    const userId = siteService.idOf(user);
    const key = idempotencyKey ? String(idempotencyKey).slice(0, 120) : null;
    if (key) {
      const existing = await TemplateGenerationJob.findOne({ userId, idempotencyKey: key });
      if (existing) return existing;
    }
    const photos = await require('./templateUploadService').resolveAttachments(site, attachments);
    await this.assertCanUseAI(userId, site.projectId, { pages: 1 });
    if (!fanOutOf) await this.assertCanRunAlongside(userId);
    // A page and a whole-website run must never write at the same time.
    if (await TemplateGenerationJob.exists({ siteId: site._id, type: 'site-customize', status: { $in: ACTIVE } })) throw new ConflictError('The whole website is being generated. Wait for it to finish or cancel it first.');
    // The state the job starts from is saved first (nothing new is made when it already is a saved version).
    const base = (await versions.snapshotBefore(site, user, `Before regenerating the ${page.name} page`, { operation: 'regenerate-page' })).version;
    let job;
    try {
      job = await TemplateGenerationJob.create({
        jobId: `tjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, siteId: site._id, pageId: page._id, userId,
        type: 'page-regenerate', operation: 'regenerate-page', baseVersionId: base._id, snapshotVersionId: base._id, rewrite: Boolean(rewrite), instruction: text, focusSection: String(focusSection || '').replace(/\s+/g, ' ').trim().slice(0, 120), focusSource: require('./templatePageService').cleanSource(focusSource), attachments: photos.map((photo) => photo.path), attachmentPlacements: photos.map(({ path, placement, note }) => ({ path, placement, note })), ...(sourceDocument ? { sourceDocument } : {}), ...(fanOutOf ? { fanOutOf } : {}), status: 'queued', progress: PROGRESS.queued, stepName: 'Queued', idempotencyKey: key, activeKey: `page:${page._id}`
      });
    } catch (error) {
      if (error?.code === 11000) {
        const winner = key ? await TemplateGenerationJob.findOne({ userId, idempotencyKey: key }) : null;
        if (winner) return winner;
        throw new ConflictError('This page is already being regenerated. Wait for it to finish or cancel it first.');
      }
      throw error;
    }
    // The check above and the creation are two steps: a website run started in between would write at the same time. Checked again now
    // that this job exists; the later one gives way.
    if (await this.lostRace(job, { type: 'site-customize' })) throw new ConflictError('The whole website is being generated. Wait for it to finish or cancel it first.');
    await setGeneration(page._id, 'generating');
    // The pictures chosen for this change are now tied to this page in the library.
    if (photos.length) await require('../../models/TemplateAsset').updateMany({ siteId: site._id, projectPath: { $in: photos.map((photo) => `public${photo.path}`) } }, { $addToSet: { pageIds: page._id } }).catch(() => {});
    this.schedule(job.jobId);
    return job;
  }

  /**
   * Starts writing EVERY page of the site, one after another, from one website description. The description is stored with the site
   * (so it is entered once and every later page generation gets it too); `brief` may be left out to reuse the stored one.
   */
  async startCustomize({ user, siteId, brief, photos = [], idempotencyKey = null }) {
    const site = await siteService.getSite(user, siteId);
    await siteService.assertAiAllowed(user, site);
    const text = String(brief ?? site.brief ?? '').trim();
    if (!text) throw new ValidationError('Describe the website you want.');
    if (text.length > 4000) throw new ValidationError('The description must be 4000 characters or fewer.');
    const userId = siteService.idOf(user);
    const key = idempotencyKey ? String(idempotencyKey).slice(0, 120) : null;
    if (key) {
      const existing = await TemplateGenerationJob.findOne({ userId, idempotencyKey: key });
      if (existing) return existing;
    }
    if (await TemplateGenerationJob.exists({ siteId: site._id, status: { $in: ACTIVE } })) throw new ConflictError('A generation is already running for this site.');
    const pages = await TemplatePage.find({ siteId: site._id }).sort({ order: 1 });
    if (!pages.length) throw new ValidationError('This website has no pages to generate.');
    await this.assertCanUseAI(userId, site.projectId, { pages: pages.length });
    await this.assertCanRunAlongside(userId);
    // Photos added while creating the site must really belong to it (the same check the page instructions use).
    const sitePhotos = (await require('./templateUploadService').resolveAttachments(site, photos)).map((photo) => ({ path: photo.path, placement: photo.placement, note: photo.note }));
    if (text !== site.brief) await TemplateSite.updateOne({ _id: site._id }, { $set: { brief: text } });
    const plan = pages.map((page) => ({ pageId: String(page._id), name: page.name, route: page.route, state: 'queued', error: null, revision: null, attempts: 0 }));
    // The whole website is about to be rewritten: the way back is saved first.
    const base = (await versions.snapshotBefore(site, user, 'Before generating the website', { operation: 'generate-site' })).version;
    let job;
    try {
      job = await TemplateGenerationJob.create({
        jobId: `tjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, siteId: site._id, pageId: null, userId, type: 'site-customize', operation: 'generate-site', baseVersionId: base._id, snapshotVersionId: base._id,
        instruction: text, plan, sitePhotos, status: 'queued', progress: PROGRESS.queued, stepName: 'Queued', idempotencyKey: key, activeKey: `site:${site._id}`
      });
    } catch (error) {
      if (error?.code === 11000) throw new ConflictError('A generation is already running for this site.');
      throw error;
    }
    if (await this.lostRace(job, {})) throw new ConflictError('A generation is already running for this site.');
    await TemplatePage.updateMany({ _id: { $in: pages.map((page) => page._id) } }, { $set: { status: 'ready', 'generation.state': 'queued', 'generation.error': null, 'generation.updatedAt': new Date(), lastError: null } });
    this.schedule(job.jobId);
    return job;
  }

  /**
   * Another active job of the site that `job` must not run beside (matching `filter`) and that was created first: then `job` is withdrawn
   * (cancelled, its active key freed) and true is returned.
   */
  async lostRace(job, filter) {
    const other = await TemplateGenerationJob.findOne({ siteId: job.siteId, jobId: { $ne: job.jobId }, status: { $in: ACTIVE }, ...filter }).sort({ createdAt: 1, _id: 1 }).select('jobId createdAt _id').lean();
    if (!other || String(other._id) > String(job._id)) return false;
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { status: 'cancelled', stepName: 'Cancelled', activeKey: null, completedAt: new Date(), error: 'Another generation was already running for this site.' } });
    return true;
  }

  /** Writes ONE page again from the stored website brief and the page's own purpose (no instruction to type). Same job as Regenerate Page. */
  async startRetryPage({ user, siteId, pageId, idempotencyKey = null }) {
    const { site, page } = await siteService.getPage(user, siteId, pageId);
    const instruction = pagePrompt(site, page);
    return this.startRegenerate({ user, siteId, pageId, instruction, attachments: await this.pageAttachmentInputs(site, page), idempotencyKey, rewrite: true });
  }

  /** The template workspace is its own pipeline: free accounts run one job at a time, paid accounts never run it beside a template started from the picker. */
  async assertCanRunAlongside(userId) {
    if (this.deps.skipCreditCheck) return;
    const jobConcurrency = require('../billing/jobConcurrency');
    await jobConcurrency.assertCanStart(userId, jobConcurrency.LANES.TEMPLATE, { workspace: true });
  }

  async assertCanUseAI(userId, projectId = null, { pages = 0 } = {}) {
    if (this.deps.skipCreditCheck) return;
    const usage = require('../billing/usageService');
    await usage.assertCanUseAI(userId, { projectId });
    // Tell the user BEFORE the prompt runs when its estimated cost is more than the credits they have.
    // TEMPLATE_PREFLIGHT_ESTIMATE=off turns the up-front estimate off (the run then simply stops when the credits run out).
    if (pages > 0 && String(process.env.TEMPLATE_PREFLIGHT_ESTIMATE || '').toLowerCase() !== 'off') {
      const perPage = require('../billing/plans').creditsForTokens(Number.parseInt(process.env.TEMPLATE_ESTIMATED_TOKENS_PER_PAGE, 10) || 20000);
      await usage.assertCanSpendCredits(userId, pages * perPage, { projectId, estimate: true });
    }
  }

  schedule(jobId) {
    logger.info(`Template job ${jobId} queued.`);
    setImmediate(() => this.execute(jobId).catch((error) => logger.error(`Template job ${jobId} crashed: ${error.message}`)));
  }

  /* ------------------------------------------------ reading and cancelling ------------------------------------------------ */

  async getJob(user, jobId) {
    const job = await TemplateGenerationJob.findOne({ jobId: String(jobId), userId: siteService.idOf(user) });
    if (!job) throw new NotFoundError('Job');
    return job;
  }

  async cancelJob(user, jobId) {
    const job = await this.getJob(user, jobId);
    if (job.status === 'committing') throw new ConflictError('The result is being saved and can no longer be cancelled.');
    if (!ACTIVE.includes(job.status)) return job;
    const cancelled = await this.move(job.jobId, 'cancelled', { stepName: 'Cancelled', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null });
    this.active.get(job.jobId)?.abort();
    if (job.pageId) await TemplatePage.updateOne({ _id: job.pageId }, { $set: { status: 'ready' }, $unset: { generation: '' } });
    if (job.type === 'site-customize') await clearPending(job.plan);
    return cancelled || await TemplateGenerationJob.findOne({ jobId: job.jobId });
  }

  /* ------------------------------------------------ state machine ------------------------------------------------ */

  /** One atomic transition. Returns the updated job, or null when the job is not in a state that may move there. */
  move(jobId, to, extra = {}) {
    // Progress only goes forward: a retry ("Improving the result, try 2 of 3") or a repair moves the state back, never the bar.
    const { progress, ...rest } = extra;
    const value = progress ?? PROGRESS[to];
    // A job that ends (completed, failed, cancelled) is stored with its execution profile in the SAME write: whoever sees the final state
    // also sees the profile (it used to be stored only afterwards, so a reader right after the end could find none).
    const live = ['completed', 'failed', 'cancelled'].includes(to) ? this.profiles.get(jobId) : null;
    const profiled = live && (live.stages.length || live.calls.length) ? { profile: require('../../utils/jobProfiler').report({ ...live, endedAt: Date.now() }) } : {};
    return TemplateGenerationJob.findOneAndUpdate(
      { jobId, status: { $in: FROM[to] } },
      { $set: { status: to, ...profiled, ...(['completed', 'failed', 'cancelled'].includes(to) ? { activeKey: null } : {}), ...(to === 'completed' ? { phase: 'COMPLETED' } : to === 'failed' ? { phase: 'FAILED' } : {}), ...rest }, ...(Number.isFinite(value) ? { $max: { progress: value } } : {}) },
      { new: true }
    );
  }

  /** The research evidence of a page and what the writer was given, kept on the job as soon as it exists (a failing try keeps it too). */
  async recordEvidence(job, page, entry) {
    const key = String(page._id || page.id || page.name).replace(/[.$]/g, '_');
    await TemplateGenerationJob.updateOne({ jobId: job.jobId, evidence: null }, { $set: { evidence: {} } }).catch(() => {});
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { [`evidence.${key}.page`]: entry.page, [`evidence.${key}.scope`]: entry.scope, [`evidence.${key}.data`]: entry.data, [`evidence.${key}.handoff`]: entry.handoff } });
  }

  /** The content check of a written page against its research: kept on the job (per page) with a stage line, and each blocking problem as a notice. */
  /** The context record of a page (what the writer was given and why), kept on the job per page. */
  contextWriter(job, page) {
    const key = String(page._id || page.name).replace(/[.$]/g, '_');
    // One after another: the later record (with the real token count) must be the one that stays.
    return (record) => { job.contextWrites = Promise.resolve(job.contextWrites).then(() => TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { [`context.${key}`]: record } })).catch(() => {}); };
  }

  async recordContentValidation(job, page, result) {
    await job.contextWrites;
    const key = String(page._id || page.id || page.name).replace(/[.$]/g, '_');
    if (result?.knowledge) {
      // Findings are stored once per job (a field that is still null is made an object first: Mongo cannot set a path inside null).
      await TemplateGenerationJob.updateOne({ jobId: job.jobId, knowledge: null }, { $set: { knowledge: {} } }).catch(() => {});
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { [`knowledge.${key}`]: { page: page.name, ...result.knowledge } } }).catch(() => {});
      for (const item of (result.knowledge.validation?.issues || []).slice(0, 3)) await addNotice(job, `${page.name}: ${item}`);
    }
    // The research evidence (every verified fact with its source and status) and its coverage on this page, kept on the job per page.
    if (result?.evidence) {
      await TemplateGenerationJob.updateOne({ jobId: job.jobId, evidence: null }, { $set: { evidence: {} } }).catch(() => {});
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { [`evidence.${key}.page`]: page.name, [`evidence.${key}.scope`]: result.scope || null, [`evidence.${key}.data`]: result.evidence.data, [`evidence.${key}.coverage`]: result.evidence.coverage } }).catch(() => {});
      const coverage = result.evidence.coverage;
      if (coverage?.plannedMissing?.length) await addNotice(job, `${page.name}: ${coverage.plannedMissing.length} planned research fact(s) are not on the page.`);
    }
    const report = result?.contentValidation;
    if (!report) return;
    await TemplateGenerationJob.updateOne({ jobId: job.jobId, contentValidation: null }, { $set: { contentValidation: {} } }).catch(() => {});
    const blocking = report.issues.filter((issue) => issue.severity === 'blocking');
    const detail = report.ok ? `${page.name}: ${report.stats.words} words checked against the research${report.stats.advisory ? `; ${report.stats.advisory} advisory note(s)` : ''}` : blocking.map((issue) => issue.message).join(' ').slice(0, 280);
    await TemplateGenerationJob.updateOne({ jobId: job.jobId, stages: null }, { $set: { stages: {} } }).catch(() => {});
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { [`contentValidation.${String(page._id || page.id || page.name).replace(/[.$]/g, '_')}`]: { page: page.name, ok: report.ok, issues: report.issues.slice(0, 20), stats: report.stats }, [`stages.content_validation_completed`]: { ok: report.ok, detail, at: new Date() } } }).catch(() => {});
    for (const issue of blocking.slice(0, 3)) await addNotice(job, `${page.name}: ${issue.message}`);
  }

  /**
   * The test seam's deps plus what a picture search needs to put the researched pictures to the owner (Image Research Preview): a website
   * job waits for the owner's approval (IMAGE_APPROVAL=manual|auto|off, default manual); a single page job approves the validated ones itself.
   */
  researchWriter(job) {
    this.researchSeen = this.researchSeen || new Set();
    // A finished research that is reused by another page of the same job replays its stages: that must not undo what the job has since recorded (the picture review).
    return (researchQueue, meta = {}) => {
      if (meta.replay && this.researchSeen.has(job.jobId)) return null;
      this.researchSeen.add(job.jobId);
      return TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { researchQueue } }).catch(() => {});
    };
  }

  /** The Google Drive media source of this job (one per job, so a file is never used twice); null without a user. */
  driveFor(job) {
    this.driveProviders = this.driveProviders || new Map();
    if (!this.driveProviders.has(job.jobId)) {
      if (this.driveProviders.size > 50) this.driveProviders.delete(this.driveProviders.keys().next().value);
      this.driveProviders.set(job.jobId, require('../drive/driveMediaProvider').forUser({ userId: job.userId, siteId: job.siteId, links: require('../drive/driveLinks').extractDriveLinks(require('./templateValidationService').ownerWords(job.instruction)), onState: (text) => this.progress(job.jobId, 'processing', text).catch(() => {}) }));
    }
    return this.driveProviders.get(job.jobId);
  }

  reviewDeps(job) {
    const setting = String(process.env.IMAGE_APPROVAL || 'manual').toLowerCase();
    const setStage = (id, status, detail) => TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { 'researchQueue.stages.$[s].status': status, 'researchQueue.stages.$[s].detail': String(detail || '').slice(0, 160) } }, { arrayFilters: [{ 's.id': id }] }).catch(() => {});
    return {
      ...this.deps,
      driveMedia: this.deps.driveMedia !== undefined ? this.deps.driveMedia : this.driveFor(job),
      onResearchProgress: this.researchWriter(job),
      researchPolicy: job.researchPlan || undefined,
      ...(setting === 'off' || this.deps.imageReview === null ? {} : { imageReview: { jobId: job.jobId, mode: job.type === 'site-customize' && setting !== 'auto' ? 'manual' : 'auto', onState: (text) => this.progress(job.jobId, 'processing', text).catch(() => {}), onStage: setStage } })
    };
  }

  async progress(jobId, to, stepName, extra = {}) {
    const moved = await this.move(jobId, to, { stepName, ...lease(), ...extra });
    if (moved) logger.info(`Template job ${jobId}: ${String(stepName).slice(0, 120)}`);
    if (moved) TemplateGenerationJob.updateOne({ jobId }, { $push: { timeline: { $each: [{ state: to, step: String(stepName).slice(0, 120), ...(extra.phase ? { phase: extra.phase } : {}), at: new Date() }], $slice: -80 } } }).catch(() => {});
    if (!moved) {
      const current = await TemplateGenerationJob.findOne({ jobId }).select('status').lean();
      if (current?.status === 'cancelled') throw new JobCancelled();
      throw new ConflictError(`Job ${jobId} cannot move to ${to} from ${current?.status || 'unknown'}.`);
    }
    return moved;
  }

  /* ------------------------------------------------ running ------------------------------------------------ */

  async execute(jobId) {
    if (this.active.has(jobId)) return;
    const claimed = await TemplateGenerationJob.findOneAndUpdate(
      { jobId, status: { $in: ['queued', 'processing', 'validating', 'repairing'] }, ...leaseFilter() },
      { $set: { status: 'processing', stepName: 'Starting', progress: PROGRESS.processing, ...lease() }, $min: { startedAt: new Date() }, $inc: { attempts: 1 } },
      { new: true }
    );
    if (!claimed) return;
    logger.info(`Template job ${jobId} started (${claimed.type}${claimed.focusSection ? `, section "${String(claimed.focusSection).slice(0, 60)}"` : ''}).`);
    const controller = new AbortController();
    this.active.set(jobId, controller);
    let leaseLost = null;
    let timedOut = false;
    const heartbeat = setInterval(async () => {
      try {
        const renewed = await TemplateGenerationJob.updateOne({ jobId, leaseOwner: INSTANCE_ID, status: { $in: ACTIVE } }, { $set: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) } });
        if (!renewed.matchedCount) {
          const current = await TemplateGenerationJob.findOne({ jobId }).select('status leaseOwner').lean();
          if (current && ACTIVE.includes(current.status) && current.leaseOwner && current.leaseOwner !== INSTANCE_ID) { leaseLost = 'another process took over this job'; controller.abort(); }
          else if (current?.status === 'cancelled') controller.abort();
        }
      } catch (error) { logger.warn(`Template job ${jobId} lease renewal failed: ${error.message}`); }
    }, HEARTBEAT_MS);
    const limit = claimed.type === 'site-customize' ? SITE_JOB_MAX_MS : JOB_MAX_MS;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limit);
    heartbeat.unref?.();
    timer.unref?.();
    // The job's execution profile (every stage, model call and research call, attributed to the stage that made it) and its shared
    // research context (what the picture stage and the page writer research together).
    const profiler = require('../../utils/jobProfiler');
    const profile = profiler.create(jobId);
    this.profiles.set(jobId, profile);
    try {
      // Every OpenRouter call made while this job runs is recorded against the job's user.
      // One AI execution budget for the whole job (services/ai/executionBudget): every model call underneath, retries, repairs and the
      // self-healing tries included, is checked against it. A page or section change uses the template limits, a whole website the build
      // limits; each with this job's own time limit unless one is configured. A job resumed after a restart continues from the stored record.
      const executionBudget = require('../ai/executionBudget');
      const wholeSite = claimed.type === 'site-customize';
      const budgetProfile = wholeSite ? 'build' : 'template';
      const timeSet = Boolean(process.env[`AI_BUDGET_${budgetProfile.toUpperCase()}_MAX_SECONDS`]);
      const budget = new executionBudget.ExecutionBudget({ profile: budgetProfile, label: jobId, limits: timeSet ? null : { maxSeconds: Math.round(limit / 1000) } }).restore(claimed.aiBudget);
      let writing = null;
      const persistBudget = () => TemplateGenerationJob.updateOne({ jobId }, { $set: { aiBudget: budget.summary() } }).catch(() => {});
      budget.onChange = () => { if (!writing) writing = persistBudget().finally(() => { writing = null; }); };
      try {
        await require('../../utils/aiContext').run({ userId: claimed.userId, projectId: claimed.projectId || null, feature: require('../ai/openrouterCallLog').featureForJob(claimed.type), jobId, profile, jobResearch: {} }, () => executionBudget.runWithBudget(budget, async () => {
          if (claimed.pendingCommit) await this.finishCommit(claimed);
          else if (claimed.type === 'site-customize') await this.runCustomize(claimed, controller.signal);
          else await require('../../utils/modelScope').run(process.env.TEMPLATE_EDIT_MODEL, () => this.runRegenerate(claimed, controller.signal)); // the page and section editors use their own model
        }));
      } catch (error) {
        // A failure underneath that hid the budget's own error (wrapped in another message) is still reported as the budget stop.
        if (budget.exhausted() && !['AI_BUDGET_EXHAUSTED', 'JOB_CANCELLED'].includes(error?.code) && error?.name !== 'AbortError') error.budgetStopped = true;
        throw error;
      } finally {
        await writing;
        await persistBudget();
      }
    } catch (error) {
      await this.fail(claimed, error, { timedOut, leaseLost });
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timer);
      this.active.delete(jobId);
      this.profiles.delete(jobId);
      // The complete profile (anything recorded after the final state was stored included) replaces the one stored with that state.
      if (profile.stages.length || profile.calls.length) {
        profile.endedAt = Date.now();
        const summary = profiler.report(profile);
        logger.info(`[JOB_PROFILE] ${profiler.format(summary)}`);
        await TemplateGenerationJob.updateOne({ jobId }, { $set: { profile: summary } }).catch((error) => logger.warn(`The profile of job ${jobId} was not stored: ${error.message}`));
      }
    }
  }

  async fail(job, error, { timedOut = false, leaseLost = null } = {}) {
    if (error instanceof JobCancelled || (error?.name === 'AbortError' && !timedOut && !leaseLost)) {
      if (job.pageId) await TemplatePage.updateOne({ _id: job.pageId }, { $set: { status: 'ready' }, $unset: { generation: '' } });
      if (job.type === 'site-customize') { await clearPending((await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('plan').lean())?.plan); await rollbackIfUseless(job); }
      return;
    }
    const limit = job.type === 'site-customize' ? SITE_JOB_MAX_MS : JOB_MAX_MS;
    const message = timedOut ? `The generation took longer than ${limit >= 60000 ? `${Math.round(limit / 60000)} minutes` : `${Math.round(limit / 1000)} seconds`} and was stopped. The page is unchanged.`
      : leaseLost ? `The generation was interrupted (${leaseLost}). The page is unchanged.`
      : error?.code === 'OPENROUTER_CONTEXT_TOO_LONG' ? 'This page is too large for the AI to change in one go, so nothing was changed. Tick only the section you want to change, or ask for a smaller change.'
      : (plainReason(error?.message || error) || 'Something went wrong while checking the result, so nothing was changed.').slice(0, 1500);
    const code = leaseLost && !timedOut ? 'JOB_LEASE_LOST' : failureCode(error, { timedOut });
    // The owner is told the real reason in plain words (the checks' own sentences are written to be read), not only "could not apply safely".
    const reason = plainReason(error?.issues?.[0]?.message);
    const shown = !timedOut && !leaseLost && FRIENDLY_CODES.has(code) ? `${FRIENDLY_MESSAGE}${reason ? ` What stopped it: ${reason}` : ''}` : message;
    try {
      const fresh = await TemplateGenerationJob.findOne({ jobId: job.jobId }).lean();
      const page = job.pageId ? await TemplatePage.findById(job.pageId).select('name route').lean() : null;
      const pages = await TemplatePage.find({ siteId: job.siteId }).select('name route').lean();
      const first = (fresh?.timeline || [])[0]?.at || fresh?.createdAt || job.createdAt;
      logger.warn(require('./templateJobLog').failureReport({ job: { ...(fresh || job), stepName: (fresh || job).stepName }, code, error, pageName: page?.name || '', pageRoute: page?.route || '', pages, elapsedMs: Date.now() - new Date(first).getTime(), timedOut: Boolean(timedOut) }));
    } catch (reportError) {
      logger.warn(`Template job ${job.jobId} failed (${code}): ${message.slice(0, 400)}`);
    }
    // A website run that saved nothing puts the site back BEFORE it is reported as failed, so what the owner sees afterwards is the working website.
    if (job.type === 'site-customize') await rollbackIfUseless(job);
    // The same structured account a finished job gives: which stage, why, how often it was tried, whether trying again can help, what to do.
    let outcome = null;
    try {
      const known = await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('requirements attempts').lean();
      const asksUser = code === 'NEEDS_CLARIFICATION';
      outcome = {
        state: asksUser ? 'NEEDS_USER_INPUT' : 'FAILED',
        requirements: (known?.requirements || []).map((item) => ({ ...item, status: 'not-done' })),
        failures: [{ stage: 'job', status: 'failed', expected: null, actual: null, reason: shown, attempts: known?.attempts || job.attempts || 0, recoveryAvailable: isHealable(error) && !timedOut && !leaseLost, suggestedAction: require('./templateJobLog').WHY?.[code]?.[1] || (asksUser ? 'Answer the question and send the request again.' : 'Try again, or describe the change in smaller steps.'), needsUser: asksUser, items: [] }],
        stages: [], summary: shown
      };
    } catch { outcome = null; }
    const updated = await this.move(job.jobId, 'failed', { ...(outcome ? { outcome } : {}), error: shown, errorCode: code, stepName: 'Failed', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, result: { detail: message.slice(0, 600), ...(error?.issues?.length ? { issues: error.issues.slice(0, 8).map((item) => ({ stage: item.stage, path: item.path, message: String(item.message || '').slice(0, 300) })) } : {}) } });
    // A failed change to ONE section of a page that already exists saved nothing: the page is still the working page it was, so it is not
    // labelled Failed (the job itself, and the message shown for it, still say what went wrong).
    if (updated && job.pageId) await setGeneration(job.pageId, job.type === 'page-regenerate' && job.focusSection ? 'completed' : 'failed', job.type === 'page-regenerate' && job.focusSection ? null : shown);
    if (updated && job.type === 'site-customize') await clearPending((await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('plan').lean())?.plan);
  }

  async context(job) {
    const site = await TemplateSite.findOne({ _id: job.siteId, status: 'active' });
    if (!site) throw new NotFoundError('Site');
    const pages = await TemplatePage.find({ siteId: site._id }).sort({ order: 1 });
    const { files, projectRevision } = await store.readSite(site);
    const template = templateService.resolveTemplate(site.templateId, { version: site.templateVersion });
    return { site, pages, files, projectRevision, template };
  }

  onState(job) {
    return (state, detail, phase) => {
      const to = state === 'generating' ? 'processing' : state;
      // Where the step is in the whole run (the bar only ever moves forward, see move()).
      const step = STEP_PROGRESS.find(([pattern]) => pattern.test(String(detail || '')));
      this.progress(job.jobId, to, detail || state, { ...(step ? { progress: step[1] } : {}), ...(phase ? { phase } : {}) }).catch(() => {});
    };
  }

  /**
   * "Make this page for a college website": an instruction that changes WHAT the website is, not how one thing looks. The planner (the
   * same call that plans a whole website) decides the kind of website; when it differs from the site's current one, the plan is cut down
   * to the existing pages (nothing is added, deleted or moved), pictures for this page and the sample cards are made, and the shared
   * identity (brand, menu, footer, sample records, title) is rewritten, so the page and the shared parts agree. The page is then written
   * in website mode (replace the old subject, semantic checks on). Returns true when it did so.
   */
  async adaptToCategory({ job, site, pages, files, template, page, signal, nlu = null }) {
    if (job.rewrite || !planner.isEnabled(this.deps)) return false;
    // The owner ticked one section (or wrote "In section 04 ..."): that is a change to that section. It never turns the whole website into another
    // kind of website (a new plan, new pictures, a rewritten brand and menu), whatever the words say.
    if (job.focusSection || require('./templateValidationService').namedSections(job.instruction).length) return false;
    const owner = require('./templateValidationService').ownerWords(job.instruction);
    // With the NLU reading, only its meaning decides (a new subject for the whole website); the word rule is the fallback without a model.
    const newSite = nlu && nlu.source !== 'rules-fallback' ? await this.namesNewSubject({ job, page, pages, files, site, signal, nlu }) : (intent.mayChangeCategory(owner) || await this.namesNewSubject({ job, page, pages, files, site, signal, nlu }));
    if (!newSite) return false;
    await this.progress(job.jobId, 'processing', 'Understanding the website you want', { progress: 5 });
    // The planner reads what the owner typed, not the section list the studio appends (it names the OLD website's sections).
    const typed = require('./templateValidationService').ownerWords(job.instruction).trim() || job.instruction;
    const earlier = cleanBrief(site.brief);
    const brief = earlier && earlier !== typed ? `${typed}\n\n(An earlier description of this website, which the instruction above overrides where they differ: ${earlier})` : typed;
    const created = await planner.createPlan({ template, pages, files, brief, ownerName: planner.ownerNameFor(site.name, template), deps: this.deps, signal });
    let spent = Number(created.usage?.totalTokens ?? created.usage?.total_tokens ?? 0) || 0;
    const current = site.plan?.identity?.category;
    const same = current ? intent.sameCategory(current, created.plan.identity.category) : created.plan.matchesTemplate;
    if (same) { await this.noteExtraTokens(job, spent); return false; } // the instruction was about the page, not about what the website is
    signal.throwIfAborted();
    const restricted = planner.restrictToExisting(created.plan, pages, page);
    let sitePlan = { ...restricted, jobId: job.jobId, sitemapApplied: true, identityApplied: false, imagesApplied: false };
    // The brief describes the WEBSITE (from the plan), never this page's instruction: it is read by every later job of every page.
    await TemplateSite.updateOne({ _id: site._id }, { $set: { plan: sitePlan, ...(site.brief ? {} : { brief: briefFromPlan(sitePlan, (() => { try { return require('../ai/intentUnderstandingService').namedSubject(owner) || ''; } catch { return ''; } })()) }) } });
    // The existing pages take the planner's names (routes never change), so the menu and the page list say the same thing.
    for (const entry of restricted.pages) {
      const existing = pages.find((item) => item.route === entry.route);
      if (existing && entry.name && (entry.name !== existing.name || (entry.purpose && entry.purpose !== existing.description))) {
        await require('./templatePageService').renamePage({ user: job.userId, siteId: site._id, pageId: existing._id, name: entry.name, description: entry.purpose || existing.description, exceptJobId: job.jobId });
      }
    }
    // "Only the text": no picture is made and none is searched for (the photo search is what launches the browser).
    const textOnly = Boolean(nlu?.intent?.text_only) || require('../ai/intentUnderstandingService').asksTextOnly(job.instruction) || String(process.env.TEMPLATE_SUBJECT_CHANGE_PICTURES || 'on').toLowerCase() === 'off';
    if (textOnly && sitePlan.images?.length) {
      sitePlan = { ...sitePlan, images: [], imagesApplied: true };
      await addNotice(job, 'Text only: no pictures were made or searched for, and the layout is unchanged.');
    }
    if (sitePlan.images?.length) {
      await this.progress(job.jobId, 'processing', 'Creating pictures for the website', { progress: 8 });
      const outcome = await siteImages.generateSiteImages({ userId: job.userId, projectId: site.projectId, plan: sitePlan, siteFiles: files, deps: this.reviewDeps(job), signal, persist: ({ file }) => this.persistPicture(job, file) });
      sitePlan.images = outcome.images;
      sitePlan.imagesApplied = true;
      await TemplateSite.updateOne({ _id: site._id }, { $set: { plan: sitePlan } });
      // A picture that could not be made leaves a neutral photo slot; the owner is told which and why.
      for (const failed of outcome.images.filter((item) => item.status === 'failed')) await addNotice(job, `The picture "${failed.alt || failed.key}" could not be made, so a neutral photo placeholder is shown instead (${String(failed.error || 'unknown reason').slice(0, 200)}).`);
    }
    signal.throwIfAborted();
    await this.progress(job.jobId, 'processing', 'Writing the website identity', { progress: 12 });
    const ctx = await this.context(job);
    let rewritten;
    try {
      rewritten = await identity.transformIdentity({ template: ctx.template, plan: sitePlan, files: ctx.files, deps: this.deps, signal, onState: () => {} });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code !== 'IDENTITY_FAILED') throw error;
      // Self-healing: the shared brand, menu and sample records could not be made to match the plan. That is no reason to give up the page
      // the owner asked for: the page is still written for the new website (website mode, the same checks), the shared parts stay as they
      // were, and the owner is told what was kept and why. A later job retries the identity (identityApplied stays false).
      logger.warn(`Template job ${job.jobId}: the website identity was kept as it was; the page is written anyway. ${error.message}`);
      await addNotice(job, `The menu, footer and sample records were kept as they were: ${String(error.message).replace(/^The website identity (did not match the plan|could not be written):\s*/, '').slice(0, 240)}`);
      await TemplateSite.updateOne({ _id: site._id }, { $set: { plan: sitePlan } });
      await this.noteExtraTokens(job, spent);
      return true;
    }
    spent += Number(rewritten.usage?.totalTokens ?? rewritten.usage?.total_tokens ?? 0) || 0;
    if (ctx.site.theme) rewritten.files = require('./templateTheme').applyTheme(rewritten.files, ctx.site.theme, ctx.template);
    const diff = store.diffFiles(ctx.files, rewritten.files);
    if (diff.changed.length) {
      await this.applyChange({ job, site: ctx.site, page: null, pending: { changed: diff.changed, previous: diff.previous, assets: await collectAssets(rewritten.files, diff.changed.map((file) => file.path)), validation: { mode: 'identity' } }, revisionJobId: `${job.jobId}:identity`, instruction: 'Website identity' });
    }
    sitePlan.identityApplied = true;
    await TemplateSite.updateOne({ _id: site._id }, { $set: { plan: sitePlan } });
    await this.noteExtraTokens(job, spent);
    return true;
  }

  /**
   * With the intent engine on, "rewirte this page for Saveetha Medical College" is read for what it means: it names a NEW SUBJECT, so the
   * website is adapted to it (plan, terms to avoid, shared records and identity) and the page is written against that plan. The words
   * alone ("rewirte" is not in any verb list) cannot decide this.
   */
  async namesNewSubject({ job, page, pages, files, site, signal, nlu = null }) {
    const engine = require('../ai/intentUnderstandingService');
    if (!engine.enabled(this.deps)) return false;
    try {
      const result = nlu || await this.readInstruction({ job, site, pages, files, page, signal, ask: false });
      if (!result) return false;
      if (!engine.changesSubject(result.intent)) return false;
      // "Rewrite THIS PAGE for Saveetha" changes this page only: the rest of the website is adapted only when the owner asked for the website.
      if (result.intent.scope !== 'entire_website' && !['website_wide_change', 'new_website'].includes(result.intent.intent)) {
        logger.info(`Template job ${job.jobId}: the request is about this page (scope ${result.intent.scope}); the rest of the website is not adapted.`);
        return false;
      }
      // A subject that is the website's own (the college the site is already about, even misspelt: "Savitam" for "Saveetha") is not a new one.
      const known = [site.name, generator.brandOf(files), site.plan?.identity?.name, site.plan?.identity?.category].filter(Boolean).join(' ');
      if (require('./templateWebResearch').samesOrganisation(result.intent.subject, known)) {
        logger.info(`Template job ${job.jobId}: "${result.intent.subject}" is what the website is already about; the website is not adapted.`);
        return false;
      }
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`Template job ${job.jobId}: the subject check was skipped: ${error.message}`);
      return false;
    }
  }

  /**
   * Reads the instruction once (NLU): with the page's sections, the section or element the owner selected (its code location), the photos
   * given and the earlier turns on this page. Stores the reading on the job. Throws NEEDS_CLARIFICATION when it must be asked about.
   * Returns the understand() result, or null when the engine is off.
   */
  /**
   * Only what the owner typed is read for rules: instructions the studio writes itself, and copies of a request for other pages, are not.
   * A page instruction is read by the intent step once, with the rules in its context (that same reading then drives the edit); the brief
   * a site is created from is read by one small call. Both carry the project's rules into every page job.
   */
  async openMemory({ job, site, page = null, pages = null, files = null, signal }) {
    const validation = require('./templateValidationService');
    const regenerate = job.type === 'page-regenerate' && !job.rewrite && !job.fanOutOf && !job.sourceDocument;
    const customize = job.type === 'site-customize';
    const words = regenerate ? validation.ownerWords(job.instruction).trim() : customize ? cleanBrief(site.brief) : '';
    const ticked = words.match(/^In ((?:(?:, | and |, and )?section \d+ \("[^"]*"\))+):\s*/i); // what the panel puts in front when sections are ticked
    const memory = await require('../context/projectMemoryStage').open({
      jobId: job.jobId, projectId: site.projectId || null, project: page ? { _id: site.projectId, revision: page?.currentRevision ?? null } : null, userId: job.userId, conversation: null, route: page?.route || null, signal,
      prompt: ticked ? words.slice(ticked[0].length) : words, deps: this.deps,
      understand: regenerate && page && pages && files ? ({ rules }) => this.readInstruction({ job, site, pages, files, page, signal, ask: false, rules }) : null,
      selectedElement: ticked ? { text: `${ticked[1]} of the ${page.name} page` } : job.focusSource ? { text: job.focusSource.text || '', sourceFile: job.focusSource.file || job.focusSource.path || '' } : null
    });
    job.memory = memory;
    if (memory.note) await addNotice(job, memory.note);
    if (memory.readerUsage) await this.noteExtraTokens(job, Number(memory.readerUsage.total_tokens ?? memory.readerUsage.totalTokens ?? 0) || 0);
    return memory;
  }

  async finishRulesOnly({ job, page, memory }) {
    await setGeneration(page._id, page.generation?.state === 'needs-review' ? 'needs-review' : 'completed');
    await this.progress(job.jobId, 'committing', 'Saving your rule');
    const notices = [memory.note, 'The page was not changed.'];
    const done = await this.move(job.jobId, 'completed', { stepName: 'Rule saved. The page was not changed.', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, result: { changedPaths: [], revision: page.currentRevision ?? null, pageId: String(page._id), flaggedPages: [], notices, rulesOnly: true } });
    if (!done) throw new ConflictError('The job was no longer committing when it finished.');
  }

  /** The question the intent step wants answered before anything is changed, as an error that ends the job without changing the page. */
  askedQuestion(job, result) {
    const engine = require('../ai/intentUnderstandingService');
    const question = engine.clarificationFor(result, { attachments: (job.attachments || []).length, selectedSections: job.focusSection || require('./templateValidationService').isTickedEdit(job.instruction) ? 1 : 0, selectedElement: Boolean(job.focusSource) });
    if (question) throw new generator.PageGenerationError(`${question} Nothing was changed.`, { code: 'NEEDS_CLARIFICATION' });
  }

  async readInstruction({ job, site, pages, files, page, signal, ask = true, rules = null }) {
    const engine = require('../ai/intentUnderstandingService');
    if (!engine.enabled(this.deps)) return null;
    // Read once: the memory step may have read it first (without asking); the question is then asked on the first call that wants it.
    if (job.nlu) { if (ask && job.nluUnasked) { job.nluUnasked = false; this.askedQuestion(job, job.nlu); } return job.nlu; }
    const history = await this.pageHistory(job, page);
    const context = generator.intentContext({ page, pages, files, instruction: job.instruction, siteContext: siteContextFor(site, pages), history, focusSource: job.focusSource || null, focusSection: job.focusSection || '', attachments: (job.attachments || []).length });
    if (rules) context.rules = rules;
    let result;
    try { result = await engine.understand({ instruction: job.instruction, context, deps: this.deps, signal }); }
    catch (error) { if (signal?.aborted) throw error; logger.warn(`Template job ${job.jobId}: the instruction could not be read: ${error.message}`); return null; }
    if (result.usage) await this.noteExtraTokens(job, Number(result.usage.total_tokens ?? result.usage.totalTokens ?? 0) || 0);
    await this.resolveSubject({ job, result, signal });
    job.nlu = result;
    const policy = engine.policyFor(result.intent);
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { intent: engine.summarize(result, policy) } }).catch(() => {});
    logger.info(`Template job ${job.jobId}: read as ${result.intent.intent}/${result.intent.scope}${result.intent.target?.length ? ` [${result.intent.target.join(', ')}]` : ''} (${result.source}, confidence ${result.intent.confidence})${result.intent.normalized_instruction ? `: "${result.intent.normalized_instruction.slice(0, 160)}"` : ''}`);
    // The engine decided what an open instruction means (which picture, which part): the owner is told how it was understood.
    if (result.source === 'model' && result.intent.normalized_instruction && (result.intent.ambiguity !== 'none' || ['selected', 'relative'].includes(result.intent.target_ref?.kind) && !job.focusSource && !job.focusSection)) {
      await addNotice(job, `Understood as: ${result.intent.normalized_instruction.slice(0, 300)}`);
    }
    if (ask) this.askedQuestion(job, result); else job.nluUnasked = true;
    return result;
  }

  /**
   * "fill all the pages ... based on various saveetha websites": the owner names the subject in passing, not as "for X". When the reading
   * is about the whole website (or several pages) and changes its content but found no subject, the research planner's own reading of the
   * request (a model call that names the organisation or topic to research, whatever it is) supplies it. Without a subject the website is never
   * adapted (name, menu, footer, sample records), and only a page's body changes next to a site that still speaks about the old subject.
   */
  async resolveSubject({ job, result, signal }) {
    const intent = result?.intent;
    if (!intent || intent.subject) return;
    const wide = ['entire_website', 'multiple_pages'].includes(intent.scope) || ['website_wide_change', 'full_rewrite', 'new_website', 'content_replacement'].includes(intent.intent);
    if (!wide || !(intent.content_change || intent.web_research || intent.replaces_existing_content)) return;
    const ask = this.deps.askSubject || (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key' ? require('../ai/workers/modelClients').makeAsk({ maxTokens: 500, signal }) : null);
    if (!ask) return;
    try {
      const worker = require('../ai/workers/browserResearchWorker');
      const analysis = await worker.understandRequest({ prompt: require('./templateValidationService').ownerWords(job.instruction).slice(0, 2000), ask, mode: 'create' });
      if (!analysis.organization || !require('./templateWebResearch').namesOrganisation(analysis.organization)) return;
      const engine = require('../ai/intentUnderstandingService');
      const replaceScope = ['entire_website', 'multiple_pages'].includes(intent.scope) || intent.intent === 'website_wide_change' ? 'website' : 'page';
      const merged = engine.validateIntent({ ...intent, subject: analysis.organization, replaces_existing_content: true, replace_scope: replaceScope, web_research: true, content_change: true, information_needs: { ...(intent.information_needs || {}), content: 'external', subject: analysis.organization, depth: 'comprehensive', reason: 'the request replaces the content for a named organisation, whose facts are not in the project' } });
      if (!merged) return;
      result.intent = { ...intent, ...merged, subject: analysis.organization };
      logger.info(`Template job ${job.jobId}: the reading named no subject; the request was read again for what it is about: "${analysis.organization}"${analysis.type ? ` (${analysis.type})` : ''}.`);
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`Template job ${job.jobId}: the subject of the request could not be resolved: ${error.message}`);
    }
  }

  /** The last instructions on this page: "do the same again" and "make it like before" are read against them. */
  async pageHistory(job, page) {
    // The last turns in full and older ones for a one-line summary (the NLU step keeps the prompt short); failed tries are not context.
    const rows = await TemplateGenerationJob.find({ pageId: page._id, status: 'completed', jobId: { $ne: job.jobId } }).sort({ createdAt: -1 }).limit(12).select('instruction result.changedPaths intent.intent intent.target focusSection').lean().catch(() => []);
    return rows.map((item) => ({ instruction: require('./templateValidationService').ownerWords(item.instruction), changedPaths: item.result?.changedPaths || [], intent: item.intent?.intent || null, target: item.intent?.target?.length ? item.intent.target : (item.focusSection ? [item.focusSection] : []) }));
  }

  /** Tokens spent before the page itself is written (planning, rewriting the shared parts) are charged with the page's own. */
  async noteExtraTokens(job, tokens) {
    if (!tokens) return;
    job.extraTokens = (job.extraTokens || 0) + tokens;
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $inc: { extraTokens: tokens } });
  }

  async runRegenerate(job, signal) {
    let { site, pages, files, template } = await this.context(job);
    // A brief saved from an earlier page instruction is replaced, once, by a description of the website from its plan.
    if (site.plan?.identity && briefIsInstruction(site.brief)) {
      const fixed = briefFromPlan(site.plan);
      await TemplateSite.updateOne({ _id: site._id, brief: site.brief }, { $set: { brief: fixed } });
      logger.info(`Site ${site._id}: its brief was a page instruction; it now describes the website.`);
      site.brief = fixed;
    }
    // A detail page whose sample record is gone opens on "not found": it is moved to a record that exists before it is written.
    if ((await require('./templatePageService').healSampleRoutes(site, { pages, files }).catch(() => [])).length) ({ site, pages, files, template } = await this.context(job));
    let page = pages.find((item) => String(item._id) === String(job.pageId));
    if (!page) throw new NotFoundError('Page');
    this.placeNamedSection(job, files, page);
    // Lasting rules of the project ("never change the logo"), shared with the project editor. A message that only sets or ends a rule is done here.
    const memory = await this.openMemory({ job, site, page, pages, files, signal });
    if (memory.onlyRules && !(job.attachments || []).length) { await this.finishRulesOnly({ job, page, memory }); return; }
    // What the instruction MEANS, read once for the whole job (with the page, the selection and the earlier turns); every later step works
    // from it. A request that cannot be acted on safely is asked about here, before any picture is made or any token is spent on the page.
    const nlu = await this.readInstruction({ job, site, pages, files, page, signal });
    await this.decideResearch({ job, site, page, files, nlu, signal });
    this.shareResearch({ job, site, files, nlu });
    // What the request requires is written down now, before anything runs: the end of the job is judged against it, not against "the AI answered".
    const requirements = require('./templateRequirements').extractRequirements({ instruction: job.instruction, intent: nlu?.intent || null });
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { requirements: requirements.requirements } }).catch(() => {});
    await this.progress(job.jobId, 'processing', `Requirements identified: ${requirements.requirements.map((item) => item.description).join('; ').slice(0, 220)}`).catch(() => {});
    let adapted = false;
    try {
      adapted = await this.adaptToCategory({ job, site, pages, files, template, page, signal, nlu });
    } catch (error) {
      // Nothing is left half-changed: the site goes back to the version saved before this job.
      await rollbackIfUseless(job).catch(() => {});
      if (signal?.aborted || error instanceof JobCancelled || error?.name === 'AbortError' || !isHealable(error)) throw error;
      // Self-healing: adapting the whole website (plan, pictures, menu) is a help for the page, not the page itself. When it fails the page
      // is still written, as an edit of this page, and the owner is told the website itself was not adapted and why.
      logger.warn(`Template job ${job.jobId}: adapting the website failed (${error?.code || 'error'}); the page is written as an edit of this page. ${error.message}`);
      await addNotice(job, `The website as a whole (menu, footer, sample records) was not adapted to the new subject this time: ${String(error.message).slice(0, 240)}. Only this page was changed.`);
      ({ site, pages, files, template } = await this.context(job));
      page = pages.find((item) => String(item._id) === String(job.pageId)) || page;
      adapted = false;
    }
    if (adapted) ({ site, pages, files, template } = await this.context(job));
    try { await this.writePage({ job, signal, site, pages, files, template, page, adapted, nlu, requirements }); }
    catch (error) { if (adapted) await rollbackIfUseless(job).catch(() => {}); throw error; }
    // The website was adapted to a new subject (its name, menu, footer, records): every other page still holds the old subject's content and is rewritten too.
    // "fill all the pages ...": the page that was asked is written; the same request then goes, one page at a time, to the other pages it names.
    if (!adapted && !job.rewrite && !job.fanOutOf) await this.queueSiblingPages({ job, site, page, nlu }).catch((error) => logger.warn(`Template job ${job.jobId}: the other pages were not queued: ${error.message}`));
    if (adapted && !job.rewrite && nlu?.intent?.replace_scope !== 'page') await this.queueOtherPages({ job, site, page, nlu }).catch((error) => logger.warn(`Template job ${job.jobId}: the other pages were not queued: ${error.message}`));
  }

  /**
   * "Replace the existing website content with X and add ... to About": the page the owner named is written, and every OTHER page that still
   * holds the previous subject's content is rewritten for the new subject too, one job per page (the same job as Regenerate Page, in website
   * mode, so each page is researched, written, checked against the template's own wording and saved as its own revision).
   */
  async queueOtherPages({ job, site, page, nlu }) {
    const subject = nlu.intent.subject || site.plan?.identity?.name || site.name;
    const owner = require('./templateValidationService').ownerWords(job.instruction).slice(0, 400);
    const pages = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).sort({ order: 1 });
    const queued = [];
    for (const other of pages) {
      const textOnlyNote = (nlu?.intent?.text_only || require('../ai/intentUnderstandingService').asksTextOnly(job.instruction)) ? ' Change the text only: do not search the web and do not make, add or change any pictures.' : '';
      const instruction = `Rewrite this page for ${subject}. Replace every piece of content that belongs to the previous website (names, biography, skills, timelines, sample records, headings, paragraphs, buttons, labels, alt texts) with real information about ${subject}. Update, replace or remove sections that do not fit and keep the existing design, layout and components. Do not repeat what the other pages already say.${textOnlyNote}${other.description ? ` Purpose of the page: ${other.description}` : ''}\n\n(The owner's request for the website: "${owner}")`;
      try {
        await this.startRegenerate({ user: job.userId, siteId: site._id, pageId: other._id, instruction, attachments: await this.pageAttachmentInputs(site, other), idempotencyKey: `${job.jobId}:${other._id}`, rewrite: true });
        queued.push(other.name);
      } catch (error) {
        logger.warn(`Template job ${job.jobId}: the ${other.name} page could not be queued: ${error.message}`);
        await addNotice(job, `The ${other.name} page still has the old content: it could not be started (${String(error.message).slice(0, 160)}). Use Regenerate on that page.`);
      }
    }
    if (queued.length) await addNotice(job, `The rest of the website is being converted to ${subject}, one page at a time: ${queued.join(', ')}.`);
  }

  /**
   * A request about several pages or the whole website ("fill all the pages with images and explanations") that is not a change of subject:
   * every other page it names gets the same request as a job of its own, limited to that page (so each page is judged on its own and a page
   * that fails does not undo the others).
   */
  async queueSiblingPages({ job, site, page, nlu }) {
    const intent = nlu?.intent;
    if (!intent || !['entire_website', 'multiple_pages'].includes(intent.scope) || intent.content_change === false) return;
    const owner = require('./templateValidationService').ownerWords(job.instruction).slice(0, 2500);
    const all = await TemplatePage.find({ siteId: site._id, _id: { $ne: page._id } }).sort({ order: 1 });
    const named = (intent.target || []).map((name) => String(name).toLowerCase().trim()).filter(Boolean);
    const chosen = (intent.scope === 'multiple_pages' && named.length ? all.filter((other) => named.some((name) => name === String(other.name).toLowerCase() || name === String(other.route).toLowerCase())) : all).slice(0, 8);
    const queued = [];
    for (const other of chosen) {
      const instruction = `${owner}\n\n(This is one step of a request about several pages. Apply it to the "${other.name}" page only (route ${other.route}); use that page's own content and sections, and leave the other pages and the shared parts of the website as they are.)`.slice(0, 4000);
      try {
        await this.startRegenerate({ user: job.userId, siteId: site._id, pageId: other._id, instruction, attachments: [], idempotencyKey: `${job.jobId}:${other._id}:fill`, fanOutOf: job.jobId });
        queued.push(other.name);
      } catch (error) {
        logger.warn(`Template job ${job.jobId}: the ${other.name} page could not be queued: ${error.message}`);
        await addNotice(job, `The ${other.name} page was not started (${String(error.message).slice(0, 140)}). Use Regenerate on that page with the same request.`);
      }
    }
    if (queued.length) await addNotice(job, `Your request names several pages. This page is done; the same request is now applied, one page at a time, to: ${queued.join(', ')}.`);
  }

  async writePage({ job, signal, site, pages, files, template, page, adapted, nlu = null, requirements = null }) {
    // "Rewrite the page from the PDF" with no document attached: the AI would invent the content (or search the web for it). Stop and ask instead.
    if (!job.sourceDocument && require('./templateValidationService').wantsMissingDocument(job.instruction)) {
      throw new generator.PageGenerationError('Your request refers to a PDF or document, but no document reached this job, so there is nothing to take the content from. Nothing was changed. Upload the file in the Documents panel, choose the content you want and use it on this page from there.', { code: 'NEEDS_CLARIFICATION' });
    }
    // Retrying a page of a planned website also makes the pictures planned for it that are still missing.
    const missing = (job.rewrite && !adapted) && site.plan?.images ? site.plan.images.filter((item) => item.page === page.route && item.status !== 'ready') : [];
    if (missing.length) {
      await this.progress(job.jobId, 'processing', 'Creating the pictures for this page');
      const plan = site.plan;
      const outcome = await siteImages.generateSiteImages({ userId: job.userId, projectId: site.projectId, plan: { ...plan, images: plan.images.filter((item) => item.page === page.route) }, siteFiles: files, deps: this.reviewDeps(job), signal, persist: ({ file }) => this.persistPicture(job, file) });
      plan.images = plan.images.map((item) => outcome.images.find((made) => made.key === item.key) || item);
      await TemplateSite.updateOne({ _id: site._id }, { $set: { plan } });
      ({ site, pages, files, template } = await this.context(job));
    }
    await this.progress(job.jobId, 'processing', 'Writing the page');
    let photos = await require('./templateUploadService').resolveAttachments(site, job.attachmentPlacements?.length ? job.attachmentPlacements : job.attachments);
    // The owner asks for pictures that do not exist yet ("add a photo of the campus"): the image model makes them, and they are placed like
    // uploaded photos (in the section named, every one checked to be on the page). A website adaptation made its own pictures already.
    let cardPictures = [];
    // Content from a document brings its own pictures: none are searched for or made on top of them.
    if (!adapted && !job.rewrite && !job.sourceDocument) {
      let made = await require('../../utils/jobProfiler').stage('image_selection', () => this.makePagePictures({ job, site, files, page, photos, signal, nlu }));
      await this.noteDriveLinks(job).catch((error) => logger.warn(`Website job ${job.jobId}: Drive link summary failed: ${error.message}`));
      if (made.length) ({ site, pages, files, template } = await this.context(job));
      // Card pictures (one per record of a data file) are set by code, exactly: the model never has to edit (or copy) the data file.
      let placement = null;
      if (made.some((photo) => photo.record && photo.recordsPath)) {
        placement = require('./templateRecordPictures').placeRecordPictures(files, page, made);
        if (placement.placed.length) {
          cardPictures = made.filter((photo) => placement.placed.includes(photo.path));
          made = made.filter((photo) => !placement.placed.includes(photo.path));
        } else placement = null;
      }
      // Only pictures were asked for and every one is placed: that is the whole change. It is built and saved without a page rewrite.
      const owner = require('./templateValidationService').ownerWords(job.instruction);
      const onlyPictures = nlu && nlu.source !== 'rules-fallback' ? Boolean(nlu.intent.pictures_only || (nlu.intent.intent === 'image_replacement' && !nlu.intent.content_change)) : require('./templateRecordPictures').picturesOnly(owner);
      // "Change this image": a picture made to replace one the page shows is swapped in by code, so the change cannot fail on anything
      // else the page has (an old problem of the page, a writer that rewrites more than it should).
      if (onlyPictures && made.some((photo) => photo.replaces && photo.replacesKind !== 'video')) {
        const swap = require('./templateRecordPictures').placeReplacedPictures(placement ? placement.files : files, page, made);
        if (swap.placed.length) {
          placement = { files: swap.files, placed: [...(placement?.placed || []), ...swap.placed] };
          made = made.filter((photo) => !swap.placed.includes(photo.path));
        }
      }
      if (placement && !made.length && onlyPictures) {
        if (await this.commitPictures({ job, site, page, files, next: placement.files, signal })) return;
      }
      if (placement) {
        // The rest of the change is written by the model; the card pictures are put in its result the same way below.
        job.instruction = `${job.instruction}\n\n(${placement.placed.length} card picture(s) are already set in the data the page shows; leave every card picture as it is.)`.slice(0, 12000);
      }
      if (made.length) {
        photos = [...photos, ...made];
        // The writer and the reviewer judge the change by the instruction: they are told which pictures exist for it, so placing them is
        // the picture request done (a placeholder for a picture the image model could not make included), never a reason to try again.
        const holders = made.filter((photo) => /\/placeholder-/.test(photo.path)).length;
        job.instruction = `${job.instruction}\n\n(The owner's pictures for this change: ${made.length - holders} picture(s) were made${holders ? ` and ${holders} could not be made, so neutral placeholders stand in for them` : ''}; every one is listed under USER PHOTOS with where it goes. Putting each listed picture in its place IS the picture request: when they are all on the page, that part of the instruction is done. Use only those pictures for it; add no other picture or placeholder.)`.slice(0, 12000);
      }
    }
    // Self-healing: a failed try (the AI's answer was unusable, a check or the build failed) is tried again, with what went wrong told to the AI
    // so it takes another way. The owner only sees a failure when every try has failed, and then in plain words.
    // Every name is quoted on its own: the names come from the instruction's "In section 01 ("A"), section 02 ("B"):" lead when it has one
    // (a name may contain a comma), otherwise from what the panel sent.
    const tickedNames = (() => { const named = require('./templateValidationService').namedSections(job.instruction); return named.length ? named : [String(job.focusSection || '').trim()].filter(Boolean); })();
    const sourceText = job.sourceDocument ? await require('./documents/sourceBlock').build(job.sourceDocument).catch(() => '') : '';
    const baseInstruction = job.focusSection ? `${job.instruction}\n\n(The owner ticked only the section(s) ${tickedNames.map((name) => `"${name.replace(/"/g, "'")}"`).join(', ')} of this page. Change ONLY those sections. Every other section must stay exactly as it is, character for character; do not touch, restyle, reword, reorder or remove them. Use small exact "patch" edits for wording, attributes and classes. When the change wraps or restructures markup (a background picture, a new layout, moving blocks), return the complete file with "modify" so every opening tag keeps its closing tag.)` : job.instruction;
    let lastProblem = '';
    let result;
    // The last instructions on this page: "do the same again" and "make it like before" are read against them.
    const history = await this.pageHistory(job, page);
    const onResearch = (research) => { TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { research } }).catch(() => {}); };
    const onResearchProgress = this.researchWriter(job);
    const onIntent = (intent) => { TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { intent } }).catch(() => {}); };
    const onTask = (task) => { TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { task } }).catch(() => {}); };
    let lastSignature = '';
    // The research of a try is kept for the next one: a retry never searches the web again for evidence the job already has.
    let priorResearch = null;
    // The page a failed try wrote and what was still wrong with it: the next try repairs that page instead of writing it again.
    let priorAttempt = null;
    for (let attemptNo = 1; attemptNo <= HEAL_TRIES; attemptNo += 1) {
      const attemptInstruction = (text) => (lastProblem ? `${text}\n\n(A previous try at this same instruction failed: ${lastProblem}. Take a different, simpler and safer way to make the same change: keep every import and component name valid, make sure every opening tag has its closing tag and the code builds. If the failure was a syntax or build error, return the complete file with "modify" instead of patches. If it was content of the old website, change exactly the file and text it names, or stop rendering that component on this page.)` : text);
      try {
        result = await require('../../utils/jobProfiler').attempt(attemptNo, async () => generator.regeneratePage({ template, page, pages, files, instruction: attemptInstruction(baseInstruction), sourceMaterial: sourceText, attachments: photos, deps: { ...this.deps, onResearchProgress, ...(job.researchPlan ? { researchPolicy: job.researchPlan } : {}), onResearchPolicy: (plan) => { if (!job.researchPlan) { job.researchPlan = plan; TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { researchPolicy: require('../ai/research/researchPolicy').summarize(plan) } }).catch(() => {}); } }, ...(priorResearch ? { priorResearch } : {}), ...(priorAttempt ? { priorAttempt } : {}), onResearchResult: (found) => { priorResearch = found; }, onEvidence: (entry) => { this.recordEvidence(job, page, entry).catch(() => {}); }, onContext: this.contextWriter(job, page) }, signal, onState: this.onState(job), onTiming: (entry) => { TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $push: { callTimings: { $each: [entry], $slice: -40 } } }).catch(() => {}); }, siteContext: { ...siteContextFor(site, pages, [], { mode: (job.rewrite || adapted) ? 'website' : 'edit' }), rules: job.memory?.rules || '', decisions: job.memory?.decisions || [], pageLocked: Boolean(await siteService.allowedPageIds({ _id: job.userId }, site)) }, history, onIntent, onResearch, onTask, focusSource: job.focusSource || null, focusSection: job.focusSection || '', nlu: adapted ? null : nlu }));
        break;
      } catch (error) {
        if (signal?.aborted || !isHealable(error) || attemptNo === HEAL_TRIES) throw error;
        // A whole new try only helps when the last one failed differently: the same deterministic problem twice means the page cannot get
        // past it this way, and a third try would only repeat it (and its cost).
        const signature = repeatSignature(error, generator);
        if (signature && signature === lastSignature) {
          logger.warn(`Template job ${job.jobId}: try ${attemptNo} failed with the same problem as the try before; not trying again.`);
          throw error;
        }
        lastSignature = signature;
        priorAttempt = error?.carry || null;
        lastProblem = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 400);
        logger.warn(require('./templateJobLog').retryLine({ jobId: job.jobId, attemptNo, tries: HEAL_TRIES, code: error?.code, error }));
        await this.progress(job.jobId, 'processing', `Improving the result (try ${attemptNo + 1} of ${HEAL_TRIES})`);
        if (/RATE_LIMIT|TIMEOUT/.test(error?.code || '')) await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    signal.throwIfAborted();
    if (cardPictures.length) {
      const again = require('./templateRecordPictures').placeRecordPictures(result.files, page, cardPictures);
      if (again.placed.length) {
        const diff = store.diffFiles(files, again.files);
        result = { ...result, files: again.files, changed: diff.changed, previous: diff.previous, changedPaths: diff.changed.map((file) => file.path) };
      }
      if (again.missing.length) await addNotice(job, `${again.missing.length} card picture(s) could not be set because the page no longer shows those cards.`);
    }
    for (const note of result.notices || []) await addNotice(job, note);
    // The change is judged against the project's lasting rules before anything is saved: corrected when it breaks one, refused when it still does.
    if (job.memory?.applicable?.length) {
      const gate = await job.memory.gate({ before: files, after: result.files, request: require('./templateValidationService').ownerWords(job.instruction), signal });
      if (gate.blocked) throw new generator.PageGenerationError(gate.message, { code: 'RULE_VIOLATION' });
      if (gate.files !== result.files) {
        const diff = store.diffFiles(files, gate.files);
        result = { ...result, files: gate.files, changed: diff.changed, previous: diff.previous, changedPaths: diff.changed.map((file) => file.path) };
      }
    }
    const maybeBroken = job.memory?.check?.();
    if (maybeBroken) await addNotice(job, maybeBroken);
    // The page is judged against what was asked, stage by stage; a failed required stage is repaired on its own (never by rewriting the page).
    let outcome = null;
    if (requirements) {
      const checked = await this.verifyRequirements({ job, site, page, files, result, requirements, signal });
      result = checked.result;
      outcome = checked.outcome;
    }
    await this.recordContentValidation(job, page, result);
    // "Checks passed" only when the whole-page content check found nothing blocking. (The change's own gates refused, before this point,
    // unsupported names, years, figures and another organisation's content in what it wrote; a page with those is never saved.)
    const leftBlocking = (result?.contentValidation?.issues || []).filter((issue) => issue.severity === 'blocking').length;
    await this.progress(job.jobId, 'validating', leftBlocking ? `Checks finished: ${leftBlocking} content problem(s) noted for your review` : 'Checks passed');
    // The website's shared identity (its name, tagline and contact details, the document title and description) follows the change.
    await this.syncSharedIdentity({ job, page, files, result });
    // FINAL VALIDATION GATE: the files about to be saved (after card pictures, the rules correction, requirement repairs and the shared
    // identity sync, all of which run after the build) must be the files that passed the build, or pass the same build again now.
    const validatedFingerprint = await this.finalBuildCheck({ job, page, files, result, signal });
    if (validatedFingerprint.result) result = validatedFingerprint.result;
    // From here the result is stored on the job before anything else is written: whatever happens next, saving can be finished.
    const assets = await collectAssets(result.files, result.changedPaths);
    const pendingCommit = { validatedFingerprint: validatedFingerprint.fingerprint, pageId: String(page._id), changed: result.changed, previous: result.previous, assets, pictures: (result.pictures?.placed || []).slice(0, 40), validation: { mode: result.report?.validationMode || null, status: result.report?.status || null, attempts: result.attempts, functional: result.report?.functional || null }, usage: result.usage, entity: result.entity, intent: result.intent || null, research: result.research || null , outcome };
    await require('../../utils/jobProfiler').stage('persistence', async () => {
      await this.progress(job.jobId, 'committing', 'Saving the new version');
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { pendingCommit, usage: result.usage } });
      await this.finishCommit(await TemplateGenerationJob.findOne({ jobId: job.jobId }));
    });
  }

  /**
   * The final validation of a page change (finalValidationGate): the files to save are compared with the files the generator's build
   * passed. Unchanged → that build covers them. Changed → the same build (same routes and browser tests, no repairs) runs on the exact final
   * files; a failure saves nothing. Returns { fingerprint, result }: the fingerprint saving checks again (other jobs may write meanwhile),
   * and the result when the final build's own deterministic fixes changed files. With the build check switched off (no build gate), there is
   * no build to compare with: fingerprint null.
   */
  async finalBuildCheck({ job, files, result, signal }) {
    const gate = require('../ai/finalValidationGate');
    const built = result?.[gate.RESULT];
    if (!built) { logger.info(`Template job ${job.jobId}: no build validation ran for this change (the build check is off); the final build check is skipped.`); return { fingerprint: null, result: null }; }
    signal?.throwIfAborted();
    const final = await gate.ensureFinal({
      files: result.files, validated: built.validated, revalidate: built.revalidate, label: `Template job ${job.jobId}`,
      onRevalidate: async (changed) => { await this.progress(job.jobId, 'validating', 'Checking the final version before saving'); await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { finalValidation: { revalidated: true, changedPaths: changed.slice(0, 50) } } }).catch(() => {}); }
    });
    if (!final.revalidated) return { fingerprint: final.fingerprint, result: null };
    // The final build passed. What it built is what is saved (the lockfile stays the site's own: it is never part of a page change).
    const lock = result.files.find((file) => file.path === 'package-lock.json');
    const built2 = final.files.filter((file) => file.path !== 'package-lock.json').concat(lock ? [lock] : []);
    if (gate.fingerprint(built2, gate.TEMPLATE_OPTIONS) === gate.fingerprint(result.files, gate.TEMPLATE_OPTIONS)) return { fingerprint: final.fingerprint, result: null };
    const diff = store.diffFiles(files, built2);
    return { fingerprint: final.fingerprint, result: { ...result, files: built2, changed: diff.changed, previous: diff.previous, changedPaths: diff.changed.map((file) => file.path) } };
  }

  /** The shared identity after the page change (templateSharedIdentity): its files join this change's version; what it cannot fix is told. */
  async syncSharedIdentity({ job, page, files, result }) {
    try {
      const evidenceModule = require('../ai/research/evidence');
      const data = result.evidence?.data || null;
      const corpus = data ? evidenceModule.corpusOf(evidenceModule.fromJSON(data)) : '';
      const synced = require('./templateSharedIdentity').syncSharedIdentity({ files: result.files || files, target: result.target || null, evidence: data, corpus, fullPage: result.scope?.scope === 'full_page', pagePath: page.componentPath });
      if (synced.changed.length) {
        const paths = new Set(synced.changed.map((file) => file.path));
        const language = (path) => (/\.html$/.test(path) ? 'html' : 'javascript');
        const before = new Set((result.previous || []).map((file) => file.path));
        result.changed = [...(result.changed || []).filter((file) => !paths.has(file.path)), ...synced.changed.map((file) => ({ ...file, language: language(file.path), deleted: false }))];
        result.previous = [...(result.previous || []), ...synced.previous.filter((file) => !before.has(file.path)).map((file) => ({ ...file, language: language(file.path), deleted: false }))];
        result.changedPaths = result.changed.map((file) => file.path);
        result.files = (result.files || files).map((file) => synced.changed.find((item) => item.path === file.path) ? { ...file, content: synced.changed.find((item) => item.path === file.path).content } : file);
        logger.info(`Template job ${job.jobId}: shared identity updated (${synced.changes.length} change(s)): ${synced.changes.join(' | ')}`);
        await addNotice(job, `The website's shared details were updated with the change: ${synced.changes.slice(0, 6).join('; ')}.`);
      }
      for (const note of synced.notices) await addNotice(job, note);
    } catch (error) { logger.warn(`Template job ${job.jobId}: the shared identity was not checked: ${error.message}`); }
  }

  /**
   * What outside research this job may use (facts about an organisation, photographs), decided ONCE from what the owner's result needs and
   * kept on the job: every page, retry, repair and picture step of the job gets this same plan, so none of them can switch research on.
   */
  async decideResearch({ job, site, page = null, files = [], nlu = null, signal }) {
    if (job.researchPlan) return job.researchPlan;
    const researchPolicy = require('../ai/research/researchPolicy');
    const validation = require('./templateValidationService');
    const webResearch = require('./templateWebResearch');
    const wide = job.type === 'site-customize';
    const names = (() => { try { return page ? require('./templatePageService').sectionBlocks((files.find((file) => file.path === page.componentPath) || {}).content || '').map((block) => block.name).filter(Boolean).join('; ') : ''; } catch { return ''; } })();
    const words = wide ? cleanBrief(site.brief) : validation.ownerWords(job.instruction);
    const plan = await researchPolicy.decide({
      intent: nlu, instruction: words, workflow: wide ? 'template-site' : 'template-page', signal, deps: this.deps,
      context: { projectName: site.name || '', summary: page ? `the ${page.name} page${names ? ` with the sections: ${names}` : ''}` : 'a new website made from the owner\'s description', selection: job.focusSection ? 'a section the owner ticked' : (job.focusSource ? 'an element the owner selected' : ''), hasAttachments: (job.attachments || []).length > 0, workflowNote: wide ? 'This is the brief for a NEW website. Decide whether its content must come from outside facts about a real organisation, or from what the owner wrote.' : '' },
      switches: { content: webResearch.enabled(this.deps) }
    });
    if (plan.usage) await this.noteExtraTokens(job, Number(plan.usage.total_tokens ?? plan.usage.totalTokens ?? 0) || 0);
    job.researchPlan = plan;
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { researchPolicy: researchPolicy.summarize(plan) } }).catch(() => {});
    return plan;
  }

  /**
   * One research per organisation in a job: when this change will research its organisation in depth (a rewrite for a named organisation),
   * the picture stage starts that same research (facts and photographs together) and the page writer joins it, instead of a separate
   * photo research followed by a second, deeper one of the same organisation.
   */
  shareResearch({ job, site, files, nlu }) {
    try {
      const shared = require('../../utils/aiContext').get().jobResearch;
      if (!shared) return;
      const generator = require('./templatePageGenerator');
      const validation = require('./templateValidationService');
      const webResearch = require('./templateWebResearch');
      const target = generator.targetOrganisation({ intent: nlu?.intent || null, text: job.instruction, ownerWords: validation.ownerWords(job.instruction), siteContext: { plan: site.plan, name: site.name }, intentEngine: require('../ai/intentUnderstandingService'), brand: '' });
      // One shared research exists only when this job's plan authorises BOTH kinds (facts and photographs of the same organisation).
      const researchPolicy = require('../ai/research/researchPolicy');
      if (!target || !researchPolicy.permits(job.researchPlan, 'content') || !researchPolicy.permits(job.researchPlan, 'images')) return;
      Object.assign(shared, { organisation: target.name, officialUrl: target.officialUrl || '', depth: job.researchPlan.content.depth, request: webResearch.ownerPart(job.instruction) });
      logger.info(`Template job ${job.jobId}: one shared research of ${target.name} for the pictures and the page.`);
    } catch (error) { logger.warn(`Template job ${job.jobId}: the shared research context was not set (${error.message}).`); }
  }

  /**
   * Builds the page and opens it in the browser with `next` (the files as they would be saved). { ok, report, reason?, notice? }.
   * An error the site ALREADY had, or the build machine's own failure (dropped connection, timeout), is not this change's: it passes.
   * A NEW error does not.
   */
  async gateCheck({ job, files, next, page, signal }) {
    const gate = this.deps.buildGate === undefined ? require('./templateValidationService').runBuildGate : this.deps.buildGate;
    let report = { status: 'passed', validationMode: gate ? 'build' : 'static-only' };
    if (!gate) return { ok: true, report };
    try {
      const gated = await gate(next, { routes: [page.route], extraTests: [], signal, maxRepairs: 0, onProgress: () => {} });
      return { ok: true, report: gated?.report || report };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      const environmental = ['infrastructure', 'timeout'].includes(error?.report?.failureKind);
      if (environmental) return { ok: true, report: { status: 'passed', validationMode: 'static-only', infrastructure: String(error?.report?.reason || error.message).slice(0, 300) } };
      // Self-healing: an error the site ALREADY had (a warning on this page, a crash elsewhere) is not this change's: swapping picture
      // paths cannot cause or fix it. The site as it was is checked (once, cached); when every error was already there the change passes.
      const latest = error?.report?.history?.at(-1)?.diagnostics || [];
      let before = [];
      try { before = await generator.baselineFailures(files, { buildGate: gate, routes: [page.route], signal }); } catch (failure) { if (signal?.aborted) throw failure; }
      const known = new Set(before.map(generator.signatureOf));
      if (!(before.length && latest.length && latest.every((item) => known.has(generator.signatureOf(item))))) return { ok: false, reason: String(error.message || error).slice(0, 300), report: error?.report || null };
      return {
        ok: true,
        notice: `The page already had a problem before this change, which this change did not cause: ${String(latest[0]?.message || error.message).replace(/\s+/g, ' ').slice(0, 160)}. The new pictures were saved.`,
        report: { status: 'passed', validationMode: 'static-only', preexisting: latest.slice(0, 4).map((item) => String(item.message || '').slice(0, 160)) }
      };
    }
  }

  /** What the owner reads while a stage of the final verification runs (the job's step line; polled by the studio). */
  verificationStep(stage, status, detail = {}) {
    const n = (value) => (Number.isFinite(value) ? value : '?');
    if (stage === 'recovery') return status === 'started' ? `Recovering what is missing: ${(detail.people || []).length} portrait(s)` : `Recovery finished: ${n(detail.stored)} portrait(s) found, ${(detail.remaining || []).length} still missing`;
    if (stage === 'portrait_candidates' && status === 'started') return `Reading the source page for portraits (try ${detail.attempt})`;
    if (stage === 'portrait_association' && status === 'info') return `Portraits matched to people on ${String(detail.page || '').replace(/^https?:\/\//, '').slice(0, 60)}: ${detail.assigned} of ${detail.people}`;
    if (stage === 'portrait_selected') return `Checking the portraits on the page: ${n(detail.actual)} of ${n(detail.expected)} are right`;
    if (stage === 'portrait_insert') return status === 'passed' ? `Portraits inserted: ${n(detail.actual)}` : `Portraits inserted: ${n(detail.actual)} (some were not placed)`;
    if (stage === 'preview_render') return status === 'failed' ? 'The page did not render with the new portraits: they were taken back' : 'Preview checked with the new portraits';
    if (stage === 'final') return `Final verification: ${n(detail.actual)} of ${n(detail.expected)} portraits in place`;
    return '';
  }

  /**
   * Judges the written page against the requirements and repairs only what failed. Returns { result, outcome }.
   * Nothing here can fail the job: when the verification itself cannot run, the outcome says the page could not be checked.
   */
  async verifyRequirements({ job, site, page, files, result, requirements, signal }) {
    const verification = require('./templateTaskVerification');
    // Steps are written one after another and awaited before the job moves on, so the owner's line never lags behind or lands after "Saved".
    let steps = Promise.resolve();
    const onEvent = (stage, status, detail) => { const text = this.verificationStep(stage, status, detail); if (text) steps = steps.then(() => this.progress(job.jobId, 'validating', text)).catch(() => {}); };
    try {
      const { fetchPage, fetchPicture } = require('./templateImageImportService');
      const uploads = require('./templateUploadService');
      const fresh = await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('research').lean();
      const records = fresh?.research?.knowledge?.records || [];
      const addressOf = (source) => (typeof source === 'string' ? source : source?.url || '');
      const unique = (list) => [...new Set(list.filter((address) => /^https?:\/\//i.test(address)))];
      const researchSources = unique(records.flatMap((record) => (record.sources || []).map(addressOf)));
      const personSources = unique(records.filter((record) => record.type === 'person').flatMap((record) => (record.sources || []).map(addressOf))).slice(0, 4);
      const deps = {
        fetchPage: this.deps.fetchPage || fetchPage,
        fetchPicture: this.deps.fetchPicture || fetchPicture,
        upload: this.deps.uploadPicture || (async ({ buffer, name }) => {
          const { photo } = await uploads.addUpload({ user: job.userId, siteId: String(site._id), buffer, originalName: name, pageId: String(page._id) });
          return { path: String(photo.path || '').replace(/^public/, '').replace(/^([^/])/, '/$1') };
        }),
        researchSources: fresh?.research ? researchSources : undefined,
        renderCheck: async (next) => { const gate = await this.gateCheck({ job, files: result.files, next, page, signal }); return { ok: gate.ok, reason: gate.reason }; }
      };
      const checked = await verification.verifyAndRecover({ requirements: requirements.requirements, files: result.files, page, sources: personSources, deps, onEvent });
      await steps;
      signal?.throwIfAborted();
      let next = result;
      if (checked.files !== result.files) {
        const diff = store.diffFiles(files, checked.files);
        next = { ...result, files: checked.files, changed: diff.changed, previous: diff.previous, changedPaths: diff.changed.map((file) => file.path) };
      }
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { outcome: checked.outcome } }).catch(() => {});
      if (checked.outcome.state !== verification.STATES.COMPLETED) await addNotice(job, checked.outcome.summary);
      return { result: next, outcome: checked.outcome };
    } catch (error) {
      if (signal?.aborted || error instanceof JobCancelled || error?.name === 'AbortError') throw error;
      logger.warn(`Template job ${job.jobId}: the final verification could not run: ${error.message}`);
      const outcome = { state: 'PARTIALLY_COMPLETED', requirements: requirements.requirements.map((item) => ({ ...item, status: 'unverified' })), failures: [verification.failure('final', { reason: `The final check could not run (${String(error.message).slice(0, 160)}), so the result was not verified against the request.`, recoveryAvailable: true, suggestedAction: 'Open the page and check it, or try the request again.' })], stages: [], summary: 'The page was saved, but it could not be checked against your request. Please look at it before relying on it.' };
      await addNotice(job, outcome.summary);
      return { result, outcome };
    }
  }

  /**
   * A change that is only the pictures the owner asked for, already set by code (no page rewrite, so no model tokens): it is built and
   * opened in the browser like any change, then saved. Returns false when the check fails, so the caller writes the page the usual way.
   */
  async commitPictures({ job, site, page, files, next, signal }) {
    const diff = store.diffFiles(files, next);
    if (!diff.changed.length) return false;
    await this.progress(job.jobId, 'validating', 'Checking the page with its new pictures');
    const checked = await this.gateCheck({ job, files, next, page, signal });
    if (!checked.ok) { logger.warn(`Template job ${job.jobId}: the page with its new pictures did not pass the build check; writing it the usual way. ${checked.reason}`); return false; }
    if (checked.notice) await addNotice(job, checked.notice);
    const report = checked.report;
    const changedPaths = diff.changed.map((file) => file.path);
    const assets = await collectAssets(next, changedPaths);
    const pendingCommit = { pageId: String(page._id), changed: diff.changed, previous: diff.previous, assets, validation: { mode: report.validationMode || null, status: report.status || null, attempts: 1, functional: null }, usage: null, entity: null, intent: null, research: null };
    await this.progress(job.jobId, 'validating', 'Checks passed');
    await this.progress(job.jobId, 'committing', 'Saving the new version');
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { pendingCommit } });
    await this.finishCommit(await TemplateGenerationJob.findOne({ jobId: job.jobId }));
    logger.info(`Template job ${job.jobId}: the pictures were placed on the ${page.name} page without rewriting it (${changedPaths.join(', ')}).`);
    return true;
  }

  /**
   * Writes a validated change to the site: files, pictures, and the page's revision. Repeating it is safe (a file already saved is skipped,
   * the revision is unique per `revisionJobId`). Used for a single-page job and, page by page, for a whole-website job.
   */
  async applyChange(args) {
    // Another job (another page, a picture) saved the site between reading and writing: the site is read again and the change saved on
    // top of it, like the incremental editor does, instead of failing a page that passed every check.
    for (let tryNumber = 1; ; tryNumber += 1) {
      try { return await this.applyChangeOnce(args); }
      catch (error) {
        if (!(error instanceof ConflictError) || error.code === 'SITE_CHANGED' || tryNumber >= 3) throw error;
        logger.warn(`Template job ${args.job.jobId}: the site changed while saving (try ${tryNumber} of 3); saving again on top of it.`);
        await new Promise((resolve) => setTimeout(resolve, 150 * tryNumber));
      }
    }
  }

  async applyChangeOnce({ job, site, page, pending, revisionJobId, instruction }) {
    const { files: current, projectRevision } = await store.readSite(site);
    const byPath = new Map(current.map((file) => [file.path, file]));
    const textOf = (file) => (file ? file.content : undefined);
    const previousByPath = new Map(pending.previous.map((file) => [file.path, file]));
    const toWrite = [];
    const assetPaths = new Set((pending.assets || []).map((asset) => asset.path));
    for (const change of pending.changed) {
      const now = byPath.get(change.path);
      if (assetPaths.has(change.path)) continue; // pictures are added below from their stored copy
      if (change.deleted) { if (now) toWrite.push(change); continue; }
      if (textOf(now) === change.content) continue; // already saved by an earlier, interrupted attempt
      const expected = previousByPath.get(change.path);
      // Rebase: the page may be saved even if other pages changed meanwhile, but never over someone else's edit of the same file. Edits of
      // different parts of the same file are merged (the incremental editor's three-way merge); only overlapping edits are refused.
      if ((expected && now && now.content !== expected.content) || (!expected && now)) {
        // The page's own component edited elsewhere at the same time is never merged into (someone is working on this page).
        const mergeable = expected && change.path !== page?.componentPath && typeof now.content === 'string' && typeof expected.content === 'string';
        const merged = mergeable ? mergeText(expected.content, now.content, change.content) : null;
        if (merged === null) throw Object.assign(new ConflictError(`${change.path} was changed while the new version was being prepared. Nothing was saved; regenerate the page again.`), { code: 'SITE_CHANGED' });
        logger.info(`Template job ${job.jobId}: ${change.path} was changed by another job meanwhile; both changes were merged.`);
        toWrite.push({ ...change, content: merged });
        continue;
      }
      toWrite.push(change);
    }
    const newAssets = (pending.assets || []).filter((asset) => !byPath.has(asset.path));
    let writtenRevision = null;
    if (toWrite.length || newAssets.length) {
      let next = current;
      for (const change of toWrite) {
        if (change.deleted) next = next.filter((file) => file.path !== change.path);
        else if (byPath.has(change.path)) next = next.map((file) => (file.path === change.path ? { ...file, content: change.content } : file));
        else next = [...next, { path: change.path, content: change.content, language: change.language, encoding: 'utf8' }];
      }
      for (const asset of newAssets) next = [...next, { path: asset.path, content: '', blob: asset.blob, encoding: 'base64', language: asset.language }];
      store.assertNoNewProblems(current, next);
      // FINAL VALIDATION GATE at the write: the exact site about to be written must be the one the page change's build validated. When
      // another job saved meanwhile (a merged file, another page changed), the site written is not that one: it is built and tested again
      // (no repairs) and written only if it passes and the build changed nothing.
      await this.finalSiteCheck({ job, page, pending, next });
      writtenRevision = await store.writeSite(site, next, projectRevision, { kind: 'template_edit', jobId: job.jobId, userId: job.userId, label: String(instruction ?? job.instruction ?? (page ? `Updated ${page.name}` : 'Updated the website')).slice(0, 200), meta: { pageId: page?._id ? String(page._id) : null, type: job.type } });
    }
    for (const asset of pending.assets || []) {
      // The site's own record of the picture: the same bytes are stored once per site.
      await TemplateAsset.updateOne({ siteId: site._id, sha256: asset.sha256 }, { $setOnInsert: { userId: job.userId, pageId: page?._id || null, projectPath: asset.path, sha256: asset.sha256, mime: asset.mime, size: asset.size, jobId: job.jobId } }, { upsert: true }).catch((error) => { if (error?.code !== 11000) throw error; });
      // A researched picture keeps where it came from: its original address, the page it was found on, and its source and licence evidence.
      const origin = (pending.pictures || []).find((item) => item.file && `public${item.file}` === asset.path);
      if (origin) await TemplateAsset.updateOne({ siteId: site._id, sha256: asset.sha256 }, { $set: { sourceUrl: origin.url, sourcePage: origin.sourcePage || null, attribution: [origin.sourceHost, origin.tier && `${origin.tier} source`, origin.license?.detail || (origin.license?.status ? `licence: ${origin.license.status}` : 'licence not stated'), `verified: ${origin.verification}`, origin.retrievedAt && `retrieved ${String(origin.retrievedAt).slice(0, 10)}`].filter(Boolean).join('; ').slice(0, 500), entity: origin.section || '' } }).catch(() => {});
    }
    try {
      if (page) {
        const written = new Map(toWrite.map((change) => [change.path, change]));
        await revisions.recordPageRevision({ site, page, userId: job.userId, kind: 'regenerate', instruction: instruction ?? job.instruction, changed: pending.changed.map((change) => written.get(change.path) || change), previous: pending.previous, jobId: revisionJobId, validation: pending.validation });
      } else {
        await bumpSite(site._id);
      }
    } catch (error) {
      if (writtenRevision != null) await store.rollbackSite(site, current, writtenRevision).catch(() => {});
      throw error;
    }
  }

  async finalSiteCheck({ job, page, pending, next }) {
    if (!pending.validatedFingerprint) return; // no build ran for this change (the build check is off, or a change saved before the gate)
    const gate = require('../ai/finalValidationGate');
    if (gate.fingerprint(next, gate.TEMPLATE_OPTIONS) === pending.validatedFingerprint) return;
    const runGate = this.deps.buildGate === undefined ? require('./templateValidationService').runBuildGate : this.deps.buildGate;
    if (!runGate) return;
    logger.info(`Template job ${job.jobId}: the site changed while this change was saved; building and testing the merged site before writing it.`);
    let built;
    try {
      built = await runGate(next, { routes: [page?.route || '/'], extraTests: [], maxRepairs: 0 });
    } catch (error) {
      throw new FinalValidationError(`The page change merged with another change made at the same time did not pass the build, so nothing was saved. ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 400)}`, { report: error?.report || null });
    }
    if (!built || !Array.isArray(built.files) || gate.fingerprint(built.files, gate.TEMPLATE_OPTIONS) !== gate.fingerprint(next, gate.TEMPLATE_OPTIONS)) {
      throw new FinalValidationError('The page change merged with another change made at the same time needed further fixes to pass the build, so nothing was saved. Run the change again.', { code: 'FINAL_VALIDATION_FAILED' });
    }
  }

  /**
   * Saves a validated change: files, revision, page state, credits, completion. Every step is safe to repeat, so a save that was
   * interrupted is simply run again.
   */
  async finishCommit(job) {
    if (job.status !== 'committing') await this.progress(job.jobId, 'committing', 'Saving the new version');
    const pending = job.pendingCommit;
    const site = await TemplateSite.findOne({ _id: job.siteId });
    if (!site) throw new NotFoundError('Site');
    const targets = pending.pageId ? [await TemplatePage.findOne({ _id: pending.pageId, siteId: site._id })] : [];
    const page = targets[0] || null;
    if (pending.pageId && !page) throw new NotFoundError('Page');

    await this.applyChange({ job, site, page, pending, revisionJobId: job.jobId });
    // The change may have rewritten the records a detail page shows (its sample /listings/k-1001 is gone): that page is moved to one that exists.
    await require('./templatePageService').healSampleRoutes(site).catch((error) => logger.warn(`Template job ${job.jobId}: sample routes were not checked: ${error.message}`));
    // A page that was saved but does not satisfy what was asked is not labelled Completed: it is marked for review with the reason.
    if (page) await (pending.outcome && pending.outcome.state !== 'COMPLETED' ? setGeneration(page._id, 'needs-review', pending.outcome.summary) : setGeneration(page._id, 'completed'));
    const flaggedPages = await this.flagOtherPages(job, site, page, pending);
    for (const entry of pending.pageRevisions || []) {
      const target = await TemplatePage.findOne({ _id: entry.pageId, siteId: site._id });
      if (!target) continue;
      await revisions.recordPageRevision({ site, page: target, userId: job.userId, kind: 'regenerate', instruction: job.instruction, changed: pending.changed.filter((file) => file.path === entry.path), previous: pending.previous.filter((file) => file.path === entry.path), jobId: `${job.jobId}:${entry.pageId}`, validation: pending.validation });
    }
    // The finished AI change is recorded as its own entry of the website's history right away (edits made before it were recorded when it started).
    await require('./templateChangeRecorder').flush(site, { force: true, ignoreRunning: true, user: job.userId, origin: 'ai', jobId: job.jobId }).catch((error) => logger.warn(`Template job ${job.jobId}: the change was not recorded in the version history: ${error.message}`));
    await this.chargeOnce(job);
    const fresh = page ? await TemplatePage.findById(page._id) : null;
    const done = await this.move(job.jobId, 'completed', {
      stepName: 'Completed', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, pendingCommit: null,
      result: { changedPaths: pending.changed.map((file) => file.path), revision: fresh?.currentRevision ?? null, pageId: pending.pageId || null, flaggedPages, validation: pending.validation, entity: pending.entity || null, intent: pending.intent || null, research: pending.research || null, notices: noticesOf(job), outcome: pending.outcome || null },
      ...(pending.outcome ? { outcome: pending.outcome } : {})
    });
    if (!done) throw new ConflictError('The job was no longer committing when it finished.');
    logger.info(`Template job ${job.jobId} completed in ${Math.round((Date.now() - new Date(job.startedAt || job.createdAt).getTime()) / 1000)}s.`);
    await this.continueDocumentQueue(job).catch((error) => logger.warn(`Template job ${job.jobId}: the next part of the queue was not started: ${error.message}`));
  }

  /**
   * Content added from a document is written in parts, one after another (each part onto the page the earlier parts already changed).
   * When a part is saved, the next one starts; when a part fails the queue stops there and says which part it was.
   */
  async continueDocumentQueue(job) {
    const fresh = await TemplateGenerationJob.findOne({ jobId: job.jobId }).lean();
    const queue = fresh?.sourceDocument?.queue;
    if (!queue || queue.index + 1 >= queue.total) return;
    // A card section: the first card was designed by the AI; the cards after it are added to the same array by code, in order.
    if (queue.kind === 'cards' && queue.index === 0 && queue.cards?.length) {
      try {
        const out = await require('./templateCardAppender').appendCards({ user: fresh.userId, siteId: fresh.siteId, pageId: fresh.pageId, anchor: queue.anchor, cards: queue.cards });
        await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { 'sourceDocument.queue.index': queue.total - 1, 'sourceDocument.queue.added': out.added } });
        await addNotice(fresh, `${out.added} more card${out.added === 1 ? '' : 's'} (one picture with its text each) ${out.added === 1 ? 'was' : 'were'} added to the section, in the order of the document.`);
        return;
      } catch (error) {
        logger.warn(`Template job ${job.jobId}: the cards could not be added by code (${error.message}); the AI adds them one at a time.`);
      }
    }
    const next = queue.steps[queue.index + 1];
    try {
      const started = await this.startRegenerate({
        user: fresh.userId, siteId: fresh.siteId, pageId: fresh.pageId, instruction: next.instruction, attachments: next.attachments || [], focusSection: queue.focusSection || '',
        idempotencyKey: `${queue.id}:${queue.index + 1}`,
        sourceDocument: { ...fresh.sourceDocument, itemIds: next.itemIds, queue: { ...queue, index: queue.index + 1 } }
      });
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { 'sourceDocument.queue.nextJobId': started.jobId } });
    } catch (error) {
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { 'sourceDocument.queue.error': `Part ${queue.index + 2} of ${queue.total} ("${next.label}") could not be started: ${String(error.message).slice(0, 200)}` } });
      throw error;
    }
  }


  /**
   * Charges the job's AI use against the account's credits (the same credits, usage log and monthly allowance as every other AI task:
   * 1 credit per 20,000 tokens). `totalTokens` is the job's running total; only the part not yet charged is taken, so calling this after
   * every page and again at the end charges each token exactly once, and a recovered job never charges twice.
   */
  async chargeUsage(job, totalTokens) {
    if (this.deps.skipCreditCheck || !totalTokens) return;
    const billing = require('../billing/usageService');
    const expected = require('../billing/plans').creditsForTokens(totalTokens);
    const fresh = await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('creditsCharged tokensRecorded siteId').lean();
    const already = fresh?.creditsCharged || 0;
    const recorded = fresh?.tokensRecorded || 0;
    if (expected <= already && totalTokens <= recorded) return;
    // Claim the difference first (compare-and-set), so two writers cannot both charge it.
    const claimed = await TemplateGenerationJob.findOneAndUpdate(
      { jobId: job.jobId, creditsCharged: already === 0 ? { $in: [0, null] } : already, tokensRecorded: recorded === 0 ? { $in: [0, null] } : recorded },
      { $set: { creditsCharged: Math.max(already, expected), tokensRecorded: Math.max(recorded, totalTokens), creditChargedAt: new Date() } }
    );
    if (!claimed) return;
    try {
      const delta = Math.max(0, expected - already);
      const tokens = Math.max(0, totalTokens - recorded);
      if (tokens) {
        const site = await TemplateSite.findById(fresh.siteId).select('projectId').lean();
        await require('../../models/AIUsage').create({ userId: job.userId, projectId: site?.projectId, model: 'template-studio', provider: 'openrouter', inputTokens: 0, outputTokens: tokens, totalTokens: tokens, usageSource: 'reported' });
      }
      if (delta) await billing.chargeFixedCredits(job.userId, delta, { projectId: (await TemplateSite.findById(fresh.siteId).select('projectId').lean())?.projectId });
      if (delta) await TemplateGenerationJob.updateOne({ jobId: job.jobId, billingPending: true }, { $set: { billingPending: false } }).catch(() => {});
    } catch (error) {
      // WP3 / F-AI2: a failed charge is never just logged and forgotten. The claim is put back and the job is marked billingPending, so
      // billing recovery charges the same difference again (and the administrators are told).
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { creditsCharged: already, tokensRecorded: recorded, billingPending: true } }).catch(() => {});
      logger.error(`Template job ${job.jobId}: credit charge failed: ${error.message}; billing recovery will retry it.`);
      await require('../admin/notificationService').create({ type: 'BILLING', severity: 'warning', title: 'A template job could not be charged yet', message: `${job.jobId}: ${String(error.message).slice(0, 300)}. Billing recovery retries it.`, data: { jobId: job.jobId }, dedupeKey: `template-charge:${job.jobId}` }).catch(() => {});
    }
  }

  /** The final charge of a page job: what the page cost plus what was spent before it (planning, rewriting the shared parts). */
  async chargeOnce(job) {
    if (this.deps.skipCreditCheck) return;
    await this.chargeUsage(job, (job.pendingCommit?.usage?.totalTokens || job.usage?.totalTokens || 0) + (job.extraTokens || 0));
  }

  /** Before paid work continues: the account must still have credits (and monthly allowance). Throws the billing error otherwise. */
  async assertCredits(job) {
    if (this.deps.skipCreditCheck) return;
    const owner = await TemplateSite.findById(job.siteId).select('projectId').lean();
    await require('../billing/usageService').assertCanUseAI(job.userId, { projectId: owner?.projectId });
  }

  /**
   * After a page change was saved: does any OTHER page now have a broken link or a missing picture because of it? The change is never
   * undone for that (it passed its own checks). Each page that got worse is marked "Needs review" with the reason, so the owner edits
   * that page later; a page that was marked this way earlier and is fine again is cleared. Returns [{ pageId, name, messages }].
   */
  async flagOtherPages(job, site, editedPage, pending) {
    try {
      const { files: after } = await store.readSite(site);
      const previous = new Map((pending.previous || []).map((file) => [file.path, file]));
      const added = new Set((pending.changed || []).filter((file) => !file.deleted && !previous.has(file.path)).map((file) => file.path));
      const removed = (pending.changed || []).filter((file) => file.deleted && previous.has(file.path)).map((file) => previous.get(file.path));
      const before = [...after.filter((file) => !added.has(file.path)).map((file) => (previous.has(file.path) && file.encoding !== 'base64' ? { ...file, content: previous.get(file.path).content } : file)), ...removed.map((file) => ({ ...file, encoding: file.encoding || 'utf8' }))];
      const pages = await TemplatePage.find({ siteId: site._id });
      const checks = require('./templateValidationService').finalSiteChecks;
      const nowProblems = checks(after, pages);
      const wasKeys = new Set(checks(before, pages).map((item) => `${item.pageId}|${item.message}`));
      const editedId = editedPage ? String(editedPage._id) : null;
      const byPage = new Map();
      for (const item of nowProblems) {
        if (item.pageId === editedId || wasKeys.has(`${item.pageId}|${item.message}`)) continue;
        byPage.set(item.pageId, [...(byPage.get(item.pageId) || []), item.message]);
      }
      const lead = editedPage ? `After a change to the ${editedPage.name} page: ` : 'After a change to the website: ';
      const flagged = [];
      for (const [pageId, messages] of byPage) {
        const target = pages.find((item) => String(item._id) === pageId);
        const state = target?.generation?.state;
        if (!target || state === 'generating' || state === 'queued') continue;
        await setGeneration(pageId, 'needs-review', `${lead}${[...new Set(messages)].slice(0, 3).join(' ')} Edit this page to fix it.`);
        flagged.push({ pageId, name: target.name, messages: [...new Set(messages)].slice(0, 3) });
      }
      // A page marked this way before that has no problem any more (a later change fixed it) is cleared.
      const stillBroken = new Set(nowProblems.map((item) => item.pageId));
      for (const target of pages) {
        if (target.generation?.state === 'needs-review' && /^After a change to the /.test(target.generation?.error || '') && !stillBroken.has(String(target._id)) && !byPage.has(String(target._id))) await setGeneration(target._id, 'completed');
      }
      if (flagged.length) await addNotice(job, `This change affected ${flagged.length} other page${flagged.length === 1 ? '' : 's'} (${flagged.map((item) => item.name).join(', ')}). ${flagged.length === 1 ? 'It is' : 'They are'} marked "Needs review" in the page list so you can edit ${flagged.length === 1 ? 'it' : 'them'} later.`);
      return flagged;
    } catch (error) {
      logger.warn(`Template job ${job.jobId}: the other pages were not checked after the change: ${error.message}`);
      return [];
    }
  }

  /** Saves one finished picture into the site (right away, so an interrupted run keeps what it already paid for). */
  /** Google Drive links written in the instruction: what was really read and used (real counts), and what could not be opened and why. */
  async noteDriveLinks(job) {
    const drive = this.deps.driveMedia !== undefined ? this.deps.driveMedia : this.driveFor(job);
    const sum = drive && typeof drive.summary === 'function' ? drive.summary() : null;
    if (!sum) return;
    if (sum.failure) { await addNotice(job, `Your Google Drive link could not be read, so no pictures were taken from it (nothing from the web replaced them): ${String(sum.failure).slice(0, 300)}`); return; }
    if (!sum.images && sum.documents) { await addNotice(job, `Your Google Drive link holds ${sum.documents} document${sum.documents === 1 ? '' : 's'} (PDF or similar) and no pictures, so no pictures were taken from it. The documents can be added to the AI as reading material from the Google Drive window.`); return; }
    const files = sum.images + sum.videos;
    await addNotice(job, `Google Drive link${sum.links === 1 ? '' : 's'}: ${files} media file${files === 1 ? '' : 's'} found${sum.folders ? ` in ${sum.folders} folder${sum.folders === 1 ? '' : 's'}` : ''}${sum.duplicates ? `, ${sum.duplicates} duplicate${sum.duplicates === 1 ? '' : 's'} skipped` : ''}${sum.other ? `, ${sum.other} other file${sum.other === 1 ? '' : 's'} ignored` : ''}; ${sum.used} used on the website and saved to its own library (the site no longer depends on your Drive).${sum.truncated ? ' The folder is very large, so only the first files were read.' : ''}`);
    for (const problem of sum.problems.slice(0, 5)) await addNotice(job, `A Google Drive link could not be read: ${String(problem.message).slice(0, 240)}`);
  }
  /** Pictures the Drive had no suitable file for: the owner is told which, and what they can do (nothing was taken from the web). */
  async noteDriveMisses(job, images) {
    const missed = (images || []).filter((entry) => entry.driveMiss);
    if (!missed.length) return;
    for (const entry of missed.slice(0, 12)) await addNotice(job, `No suitable picture for "${String(entry.alt || entry.subject || entry.key).slice(0, 80)}" was found in your Google Drive (${String(entry.error || '').slice(0, 160)}). Nothing was put in its place.`);
    await addNotice(job, `${missed.length} picture${missed.length === 1 ? '' : 's'} could not be taken from your Google Drive. You can continue without ${missed.length === 1 ? 'it' : 'them'}, add matching files to your Drive and generate again, or switch off "Use Google Drive Media" to use the usual picture sources.`);
  }

  async persistPicture(job, file) {
    const fresh = await this.context(job);
    const next = [...fresh.files.filter((item) => item.path !== file.path), file];
    const diff = store.diffFiles(fresh.files, next);
    await this.applyChange({ job, site: fresh.site, page: null, pending: { changed: diff.changed, previous: diff.previous, assets: await collectAssets(next, [file.path]), validation: { mode: 'picture' } }, revisionJobId: `${job.jobId}:img:${file.path}`, instruction: 'Website picture' });
  }

  /**
   * 'In the section "Anatomy and Physiology": ...' from the section pop-up names the block by its first heading, which on a grid of cards is
   * the first CARD. The name is placed on the page's real section ('In section 02 ("Neighbourhood Tile"): ...', so the section is known,
   * numbered and every other section locked), with a note of the card the owner opened. Changes the job in memory only.
   */
  placeNamedSection(job, files, page) {
    const instruction = String(job.instruction || '');
    // With the clicked section's place in the code, a numbered lead from the panel is checked too ("In section 03 ("X"): ..."), and
    // corrected when the code says it is another section.
    const named = /^In the section "([^"]+)":\s*/.exec(instruction);
    const numbered = job.focusSource ? /^In section (\d{1,3}) \("([^"]*)"\):\s*/.exec(instruction) : null;
    const lead = named || numbered;
    if (!lead) return;
    const name = named ? named[1] : numbered[2];
    let found = null;
    try { found = require('./templatePageService').resolveSection(files, page, name, job.focusSource || null); } catch { found = null; }
    if (!found) return;
    if (numbered && Number(numbered[1]) === found.number) return;
    const note = found.record ? `\n\n(The owner opened this section on the card "${found.record}", one of the ${found.records.length || 'several'} records of ${found.dataPath} that it shows${found.records.length ? `: ${found.records.map((item) => `"${item}"`).join(', ')}` : ''}. "All", "every" or "each" means all of those records.)` : '';
    job.instruction = `In section ${String(found.number).padStart(2, '0')} ("${found.name}"): ${job.instruction.slice(lead[0].length)}${note}`.slice(0, 6000);
    job.focusSection = found.name;
    logger.info(`Template job ${job.jobId}: the section "${name}" is section ${found.number} "${found.name}" of the ${page.name} page${found.record ? ` (a card of ${found.dataPath})` : ''}${job.focusSource ? ` (placed by its code location ${job.focusSource.file}:${job.focusSource.line})` : ''}.`);
  }

  /** The pictures a page shows (rendered, then traced to their code; computed per-card pictures; the code reading as the fallback). */
  async pagePictures({ files, page, pageSource, signal }) {
    const scrape = require('./templatePageScrape');
    const computed = computedPictureSets(pageSource, files).flatMap((set) => set.pictures);
    const rendered = await scrape.renderedPictures({ files, page, signal, deps: this.deps });
    if (!rendered.length) return pageMedia(pageSource, files);
    const computedSrc = new Set(computed.map((item) => item.src));
    const located = scrape.locate(rendered.filter((item) => !computedSrc.has(item.src)), files, page, require('./templateRecordPictures').sharedWith);
    // Rendered pictures that could not be traced to a place in the code are still listed (the page writer places those).
    const traced = new Set(located.map((item) => item.src));
    const untraced = rendered.filter((item) => !computedSrc.has(item.src) && !traced.has(item.src)).map((item) => ({ kind: item.kind === 'background' ? 'image' : 'image', src: item.src, alt: item.card ? `the card "${item.card}"` : item.alt, section: item.section }));
    const all = [...located, ...computed, ...untraced];
    logger.info(`Pictures on the ${page.name} page: ${rendered.length} rendered, ${located.length} traced to the code, ${computed.length} computed per card, ${untraced.length} not traced.`);
    return all.slice(0, 40);
  }

  /** Pictures the owner's instruction asks for, made by the image model and saved to the site. Returns them as attachments ([] when none). */
  async makePagePictures({ job, site, files, page, photos, signal, nlu = null }) {
    const pictures = require('./templatePagePictures');
    const owner = require('./templateValidationService').ownerWords(job.instruction);
    // Wanted pictures are planned even when picture generation is off or fails: what cannot be made becomes a placeholder below.
    // "Rewrite this page for Saveetha Medical College" asks for no picture, but every picture on the page shows the old subject: new ones
    // are made for it (not when the owner gave photos, ticked sections, or asked only for fewer pictures).
    let rewriteFor = '';
    const read = nlu && nlu.source !== 'rules-fallback' ? nlu.intent : null;
    if (read) {
      // The NLU reading decides: new pictures asked for, or a whole page rewritten for a new subject (its old pictures show the old one).
      // Photos the owner attached are the pictures: none are made.
      const engine = require('../ai/intentUnderstandingService');
      const rewriting = !photos.length && !job.focusSection && engine.changesSubject(read) && ['entire_page', 'multiple_pages', 'entire_website'].includes(read.scope);
      if (photos.length || !pictures.maxPictures() || (!read.wants_pictures && !rewriting)) return [];
      if (!read.wants_pictures) rewriteFor = read.subject;
    } else if (!pictures.wantsPictures(owner, photos)) {
      const subject = !photos.length && !job.focusSection ? rewriteSubject(owner) : null;
      if (!subject || /\b(?:remove|delete|without|no)\s+(?:the\s+|all\s+|any\s+)?(?:images?|photos?|pictures?)\b/i.test(owner)) return [];
      rewriteFor = subject;
    }
    // Nothing can be planned (no picture planner, or a picture allowance of 0): planPictures would plan none, so the page is not rendered
    // to list its current pictures for it (a full browser render whose result would be discarded).
    if (!pictures.canPlan({ rewriteFor, deps: this.deps })) return [];
    let sections = [];
    const pageSource = (files.find((file) => file.path === page.componentPath) || {}).content || '';
    try { sections = require('./templatePageService').extractSections(pageSource).map((item) => item.name); } catch { /* sections are optional */ }
    // "Generate all images" means every picture the page shows now (and a background video), so the planner is told what they are. They
    // are read from the RENDERED page (what the visitor sees, card by card, with the section and the card each is in) and traced back to
    // where their path is written, so every new picture replaces one in its own place; the code is read when the page cannot be rendered.
    const existing = await this.pagePictures({ files, page, pageSource, signal });
    const brand = generator.brandOf(files);
    // A section drawn once per record (department cards): the picture planner is told the records, so "all the cards" is one picture each.
    const named = require('./templateValidationService').namedSections(job.instruction)[0];
    let section = null;
    try { section = named ? require('./templatePageService').resolveSection(files, page, named, job.focusSource || null) : null; } catch { section = null; }
    const planned = await pictures.planPictures({ ownerWords: read?.normalized_instruction ? `${owner}\n(Meaning: ${read.normalized_instruction})` : owner, wanted: read ? Boolean(read.wants_pictures || rewriteFor) : undefined, action: read?.picture_action || '', unnamed: Boolean(read && !job.focusSource), page, sections, website: brand || site.name, records: section?.records || [], recordsPath: section?.dataPath || '', focus: section?.name || '', rewriteFor, existing, replaceAll: (() => { const drive = this.deps.driveMedia !== undefined ? this.deps.driveMedia : this.driveFor(job); return Boolean(drive && drive.linked && !job.focusSection && !job.focusSource && (read ? read.picture_action === 'replace' : /\b(?:replace|change|swap|update|fetch|take|use)\b/i.test(owner))); })(), deps: this.deps, signal });
    await this.noteExtraTokens(job, Number(planned.usage?.total_tokens ?? planned.usage?.totalTokens ?? 0) || 0);
    if (!planned.pictures.length) return [];
    await this.progress(job.jobId, 'processing', `Creating the pictures for this page (${planned.pictures.length})`);
    // A page rewritten for a new subject gets pictures of THAT subject, not of what the site was before.
    // "Generate all images for the saveetha medical college": the pictures are of what the owner names, not of the site's current label.
    const subjectName = rewriteFor || (read ? read.subject || '' : require('../ai/intentUnderstandingService').namedSubject(owner) || '');
    const identity = subjectName ? { category: subjectName, name: subjectName } : (site.plan?.identity || { category: brand || site.name, name: brand || site.name });
    const outcome = await siteImages.generateSiteImages({ userId: job.userId, projectId: site.projectId, plan: { identity, images: pictures.entriesFor(planned.pictures, page, job.jobId).map((entry) => (rewriteFor ? { ...entry, replacesOld: true } : entry)) }, siteFiles: files, deps: this.reviewDeps(job), signal, persist: ({ file }) => this.persistPicture(job, file),
      // The owner sees the queue move: "Pictures ready: 3 of 28 (last: Biochemistry)".
      progress: async (list, entry) => {
        if (!entry) return;
        const done = list.filter((item) => item.status === 'ready').length;
        const label = String(entry.record || entry.alt || entry.subject || '').slice(0, 60);
        await this.progress(job.jobId, 'processing', `Pictures ready: ${done} of ${list.length}${label ? ` (last: ${label})` : ''}`);
      } });
    logger.info(`Template job ${job.jobId}: ${outcome.ready} of ${planned.pictures.length} picture(s) made for the ${page.name} page${outcome.notes.length ? ` (${outcome.notes.join('; ')})` : ''}.`);
    // A picture that could not be found is reported as MISSING. A placeholder is not a picture and is never counted as one: it is only made when
    // TEMPLATE_PLACEHOLDERS=true (or the owner asks for it); otherwise the owner is told exactly which picture is missing and why, and can
    // search again, upload a photo or ask for a placeholder.
    const images = [];
    const missing = [];
    for (const entry of outcome.images) {
      if (entry.status === 'ready') { images.push(entry); continue; }
      const reason = entry.diagnostics?.reason || entry.error || 'no picture came back';
      missing.push({ driveMiss: Boolean(entry.driveMiss), key: entry.key, subject: String(entry.subject || '').slice(0, 160), reason: String(reason).slice(0, 240), diagnostics: entry.diagnostics || null });
      if (String(process.env.TEMPLATE_PLACEHOLDERS || 'false').toLowerCase() !== 'true') continue;
      try {
        const file = pictures.placeholderFile(entry);
        await this.persistPicture(job, file);
        images.push({ ...entry, status: 'ready', placeholder: true, path: file.path.replace(/^public/, ''), width: 0, height: 0 });
      } catch (error) {
        logger.warn(`Template job ${job.jobId}: the placeholder for "${entry.key}" could not be saved: ${error.message}`);
      }
    }
    const real = images.filter((entry) => !entry.placeholder).length;
    const stageNote = (name, ok, detail) => ({ [`stages.${name}`]: { ok, detail: String(detail).slice(0, 300), at: new Date() } });
    const found = outcome.images.filter((entry) => entry.diagnostics?.pool > 0 || entry.status === 'ready').length;
    await TemplateGenerationJob.updateOne({ jobId: job.jobId, stages: null }, { $set: { stages: {} } }).catch(() => {});
    await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: {
      ...stageNote('image_discovery_completed', found > 0 || outcome.images.length === 0, found ? `the research found validated pictures of the organisation` : 'the research found no validated picture of the organisation'),
      ...stageNote('image_selection_completed', missing.length === 0, missing.length ? `${missing.length} of ${outcome.images.length} picture(s) have no suitable real photograph: ${missing.map((item) => `${item.key} (${item.reason})`).join('; ').slice(0, 220)}` : `${real} real photograph(s) selected`),
      ...stageNote('image_processing_completed', outcome.images.every((entry) => entry.status !== 'failed'), `${real} picture(s) made for their frames`),
      missingPictures: missing,
      imageCandidates: require('./templateBrowserResearch').poolSummary(identity?.name || '').slice(0, 80)
    } });
    logger.info(`[ASSET_STORAGE] Template job ${job.jobId}: ${real} real picture(s) stored for the ${page.name} page, ${missing.length} missing${missing.length ? ` (${missing.map((item) => item.key).join(', ')})` : ''}.`);
    await this.noteDriveMisses(job, missing.filter((item) => item.driveMiss).map((item) => ({ driveMiss: true, key: item.key, subject: item.subject, error: item.reason })));
    for (const item of missing.filter((entry) => !entry.driveMiss)) await addNotice(job, `No real photograph was found for "${item.subject || item.key}" (${item.reason}). Nothing was put in its place: search again, upload a photo, or ask for a placeholder.`);
    return pictures.asAttachments(images);
  }

  /** The pictures the owner tied to this page (and only those), as inputs for resolveAttachments. */
  async pageAttachmentInputs(site, page) {
    const uploads = require('./templateUploadService');
    const tagged = await TemplateAsset.find({ siteId: site._id, source: 'upload', deletedAt: null, pageIds: page._id }).sort({ createdAt: 1 }).limit(uploads.MAX_ATTACHMENTS).lean();
    return tagged.map((asset) => ({ path: uploads.toPublic(asset.projectPath), placement: asset.placement, note: asset.note }));
  }

  savePlan(jobId, plan, extra = {}) {
    return TemplateGenerationJob.updateOne({ jobId }, { $set: { plan, ...extra } });
  }

  /**
   * Writes every page of the site, in order, one at a time, with the existing page generator. Each page is checked and SAVED (with its
   * own revision) before the next one starts, so finished pages are in the preview while the rest are written, a failed page never
   * undoes the others, and a resumed job skips what is already saved. When all pages are done the whole site is checked once.
   */
  async runCustomize(job, signal) {
    let ctx = await this.context(job);
    await this.openMemory({ job, site: ctx.site, signal });
    // Whether this new website needs facts about a real organisation and/or photographs of it, decided once for every page of the job.
    await this.decideResearch({ job, site: ctx.site, signal });
    let tokens = job.usage?.totalTokens || 0;
    const tokensOf = (usage) => Number(usage?.totalTokens ?? usage?.total_tokens ?? 0) || 0;

    /* 1. Understand the website: category, sitemap, navigation, vocabulary, what to avoid. Saved on the site; every page job reads it. */
    let sitePlan = ctx.site.plan && ctx.site.plan.jobId === job.jobId ? ctx.site.plan : null;
    if (!sitePlan && planner.isEnabled(this.deps)) {
      await this.progress(job.jobId, 'processing', 'Planning the website', { progress: 6 });
      const created = await planner.createPlan({ template: ctx.template, pages: ctx.pages, files: ctx.files, brief: job.instruction, ownerName: planner.ownerNameFor(ctx.site.name, ctx.template), deps: this.deps, signal });
      tokens += tokensOf(created.usage);
      sitePlan = { ...created.plan, jobId: job.jobId, sitemapApplied: false, identityApplied: false };
      // A colour palette the owner chose is final: a palette guessed from the description never replaces it.
      if (ctx.site.theme?.colors) sitePlan.theme = null;
      await TemplateSite.updateOne({ _id: ctx.site._id }, { $set: { plan: sitePlan } });
    }
    const savePlanState = () => TemplateSite.updateOne({ _id: ctx.site._id }, { $set: { plan: sitePlan } });

    /* 2. Make the pages match the plan (existing page operations keep routes, menu and links consistent). */
    let plan;
    if (sitePlan && !sitePlan.sitemapApplied) {
      signal.throwIfAborted();
      await this.progress(job.jobId, 'processing', 'Setting up the pages', { progress: 10 });
      const planned = await planner.applySitemap({ user: job.userId, site: ctx.site, plan: sitePlan, exceptJobId: job.jobId });
      sitePlan.sitemapApplied = true;
      await savePlanState();
      plan = planned.map((page) => ({ pageId: String(page._id), name: page.name, route: page.route, state: 'queued', error: null, revision: null, attempts: 0 }));
      await TemplatePage.updateMany({ _id: { $in: planned.map((page) => page._id) } }, { $set: { status: 'ready', 'generation.state': 'queued', 'generation.error': null, 'generation.updatedAt': new Date(), lastError: null } });
      ctx = await this.context(job);
    } else {
      plan = (Array.isArray(job.plan) && job.plan.length ? job.plan : ctx.pages.map((page) => ({ pageId: String(page._id), name: page.name, route: page.route, state: 'queued', error: null, revision: null, attempts: 0 }))).map((entry) => ({ ...entry }));
    }
    await this.savePlan(job.jobId, plan);

    /* 2a. The owner's own photos (added while creating the site) go to the pages they belong to; the pictures planned for those spots are not made. */
    if (sitePlan && job.sitePhotos?.length && !sitePlan.photosApplied) {
      const routed = routePhotos(job.sitePhotos, ctx.pages, require('./templateUploadService').MAX_ATTACHMENTS);
      for (const { photo, page } of routed) {
        await TemplateAsset.updateOne({ siteId: ctx.site._id, projectPath: `public${photo.path}`, source: 'upload' }, { $addToSet: { pageIds: page._id }, $set: { ...(photo.placement ? { placement: photo.placement } : {}), ...(photo.note ? { note: photo.note } : {}) } });
      }
      const heroRoutes = new Set(routed.filter(({ photo }) => photo.placement === 'hero').map(({ page }) => page.route));
      if (heroRoutes.size) sitePlan.images = (sitePlan.images || []).filter((image) => !(image.aspect === '16:9' && heroRoutes.has(image.page)));
      sitePlan.photosApplied = true;
      await savePlanState();
    }

    /* 2b. Real pictures for the website (one AI photograph each, saved as soon as it exists). A picture that cannot be made leaves a neutral slot. */
    let imageSummary = null;
    if (sitePlan && !sitePlan.imagesApplied && sitePlan.images?.length) {
      signal.throwIfAborted();
      await this.progress(job.jobId, 'processing', 'Creating pictures for the website', { progress: 12 });
      const outcome = await siteImages.generateSiteImages({
        userId: job.userId, projectId: ctx.site.projectId, plan: sitePlan, siteFiles: ctx.files, deps: this.reviewDeps(job), signal,
        persist: ({ file }) => this.persistPicture(job, file),
        progress: async (list) => { sitePlan.images = list; await savePlanState(); }
      });
      sitePlan.images = outcome.images;
      sitePlan.imagesApplied = true;
      await savePlanState();
      imageSummary = { ready: outcome.ready, failed: outcome.failed, skipped: outcome.skipped, notes: outcome.notes };
      await this.noteDriveLinks(job).catch((error) => logger.warn(`Website job ${job.jobId}: Drive link summary failed: ${error.message}`));
      await this.noteDriveMisses(job, outcome.images);
      ctx = await this.context(job);
    }

    /* 3. The template's own identity (brand, menu, footer, sample data, title) becomes the website's. Pages may never touch these files. */
    if (sitePlan && !sitePlan.identityApplied) {
      signal.throwIfAborted();
      await this.progress(job.jobId, 'processing', 'Writing the website identity', { progress: 14 });
      let rewritten = null;
      try {
        rewritten = await identity.transformIdentity({ template: ctx.template, plan: sitePlan, files: ctx.files, deps: this.deps, signal, onState: () => {} });
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code !== 'IDENTITY_FAILED') throw error;
        // Self-healing: the pages are still written for the new website; the shared menu and records stay as they were (a retry tries again).
        logger.warn(`Website job ${job.jobId}: the website identity was kept as it was; the pages are written anyway. ${error.message}`);
        await addNotice(job, `The menu, footer and sample records were kept as they were: ${String(error.message).replace(/^The website identity (did not match the plan|could not be written):\s*/, '').slice(0, 240)}`);
      }
      if (rewritten) {
        tokens += tokensOf(rewritten.usage);
        // The model rewrites index.html and the data files; the owner's theme (fonts link, theme block) is put back exactly.
        if (ctx.site.theme) rewritten.files = require('./templateTheme').applyTheme(rewritten.files, ctx.site.theme, ctx.template);
        const diff = store.diffFiles(ctx.files, rewritten.files);
        if (diff.changed.length) {
          await this.applyChange({ job, site: ctx.site, page: null, pending: { changed: diff.changed, previous: diff.previous, assets: await collectAssets(rewritten.files, diff.changed.map((file) => file.path)), validation: { mode: 'identity' } }, revisionJobId: `${job.jobId}:identity`, instruction: 'Website identity' });
        }
        sitePlan.identityApplied = true;
        await savePlanState();
        ctx = await this.context(job);
      }
    }

    for (const entry of plan) if (entry.state === 'generating') entry.state = 'queued'; // an interrupted page starts again
    const total = plan.length;
    const doneCount = () => plan.filter((entry) => entry.state === 'completed').length;
    await this.savePlan(job.jobId, plan, { usage: { totalTokens: tokens } });
    let stoppedEarly = null;

    for (const entry of plan) {
      if (entry.state !== 'queued') continue;
      signal.throwIfAborted();
      ctx = await this.context(job); // the site as it is now: earlier pages are already saved
      const page = ctx.pages.find((item) => String(item._id) === entry.pageId);
      if (!page) { entry.state = 'failed'; entry.error = 'This page no longer exists.'; await this.savePlan(job.jobId, plan); continue; }
      entry.state = 'generating'; entry.attempts += 1; entry.error = null;
      await setGeneration(page._id, 'generating');
      await this.savePlan(job.jobId, plan);
      await this.progress(job.jobId, 'processing', `Writing ${page.name} (${doneCount() + 1} of ${total})`, { progress: Math.round(10 + (80 * doneCount()) / total) });
      try {
        await this.assertCredits(job); // every page is paid work: stop cleanly when the credits are used up
        const photos = await require('./templateUploadService').resolveAttachments(ctx.site, await this.pageAttachmentInputs(ctx.site, page));
        const written = plan.filter((item) => item.state === 'completed').map((item) => {
          const done = ctx.pages.find((other) => String(other._id) === item.pageId);
          const file = done && ctx.files.find((candidate) => candidate.path === done.componentPath);
          return { name: item.name, headings: file ? extractHeadings(String(file.content || '')).slice(0, 4) : [] };
        }).filter((item) => item.headings.length);
        // Self-healing per page, like a single-page job: a page that failed in a way a new try can fix is written once more, told what
        // went wrong; a rate limit is waited out first. The same problem twice is not tried a third time.
        let result;
        let lastProblem = '';
        for (let tryNumber = 1; ; tryNumber += 1) {
          try {
            result = await generator.regeneratePage({
              template: ctx.template, page, pages: ctx.pages, files: ctx.files, instruction: lastProblem ? `${pagePrompt(ctx.site, page)}\n\n(A previous try at this page failed: ${lastProblem}. Take a different, simpler and safer way: keep every import valid, close every tag, and fix exactly what was named.)` : pagePrompt(ctx.site, page), attachments: photos,
              deps: { ...this.deps, buildGate: null, onResearchProgress: this.researchWriter(job), onContext: this.contextWriter(job, page), ...(job.researchPlan ? { researchPolicy: job.researchPlan } : {}) }, signal, onState: () => {}, siteContext: { ...siteContextFor(ctx.site, ctx.pages, written, { plan: sitePlan, mode: 'website' }), rules: job.memory?.rules || '', decisions: job.memory?.decisions || [] }
            });
            break;
          } catch (error) {
            if (signal.aborted || tryNumber >= WEBSITE_PAGE_TRIES || !isHealable(error) || FATAL_PROVIDER.includes(error?.code)) throw error;
            logger.warn(`Website job ${job.jobId}: page ${page.name} try ${tryNumber} failed (${error?.code || 'error'}); trying once more.`);
            lastProblem = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 400);
            await this.progress(job.jobId, 'processing', `Improving ${page.name} (try ${tryNumber + 1} of ${WEBSITE_PAGE_TRIES})`);
            if (/RATE_LIMIT/.test(error?.code || '')) await new Promise((resolve) => setTimeout(resolve, 10000));
          }
        }
        signal.throwIfAborted();
        await this.recordContentValidation(job, page, result);
        const assets = await collectAssets(result.files, result.changedPaths);
        const pending = { pageId: String(page._id), changed: result.changed, previous: result.previous, assets, validation: { mode: result.report?.validationMode || null, status: result.report?.status || null, attempts: result.attempts } };
        await this.applyChange({ job, site: ctx.site, page, pending, revisionJobId: `${job.jobId}:${entry.pageId}:${entry.attempts}`, instruction: `Website generation: ${page.name}` });
        const fresh = await TemplatePage.findById(page._id);
        entry.revision = fresh?.currentRevision ?? null;
        tokens += result.usage?.totalTokens || 0;
        await this.chargeUsage(job, tokens); // charged as the pages are saved, so the balance and the next check are always current
        if (result.reviewNotes?.length) {
          // Saved and relevant, but the reviewer still had remarks: the owner is told, nothing is regenerated.
          entry.state = 'needs-review'; entry.error = result.reviewNotes.slice(0, 2).map((item) => item.message).join(' ').slice(0, 500);
          await setGeneration(page._id, 'needs-review', entry.error);
        } else {
          entry.state = 'completed';
          await setGeneration(page._id, 'completed');
        }
      } catch (error) {
        if (signal.aborted || error instanceof JobCancelled || error?.name === 'AbortError') { entry.state = 'queued'; await this.savePlan(job.jobId, plan); throw error; }
        entry.state = 'failed'; entry.error = String(error?.message || error).slice(0, 500);
        await setGeneration(page._id, 'failed', entry.error);
        logger.warn(`Website job ${job.jobId}: page ${page.name} failed: ${entry.error}`);
        if (FATAL_PROVIDER.includes(error?.code)) { stoppedEarly = error; await this.savePlan(job.jobId, plan, { usage: { totalTokens: tokens } }); break; }
      }
      await this.savePlan(job.jobId, plan, { usage: { totalTokens: tokens } });
    }

    if (stoppedEarly) {
      // The AI provider refused (no credit, bad key): the pages already saved stay; the rest go back to not started and nothing is marked done.
      await clearPending(plan);
      throw stoppedEarly;
    }
    const saved = () => plan.filter((entry) => entry.state === 'completed' || entry.state === 'needs-review').length;
    if (!saved()) {
      await clearPending(plan);
      throw Object.assign(new Error(plan.find((entry) => entry.state === 'failed')?.error || 'No page could be generated.'), { code: 'PAGE_VALIDATION_FAILED' });
    }

    // The whole site, once: every page file and route, links, pictures, then the build and a browser test of every route.
    await this.progress(job.jobId, 'validating', 'Checking the whole website', { progress: 92 });
    signal.throwIfAborted();
    ctx = await this.context(job);
    const flags = new Map();
    const flag = (pageId, message) => { if (!flags.has(pageId)) flags.set(pageId, []); flags.get(pageId).push(message); };
    const generatedIds = new Set(plan.filter((entry) => entry.state === 'completed' || entry.state === 'needs-review').map((entry) => entry.pageId));
    for (const found of templateValidation.finalSiteChecks(ctx.files, ctx.pages)) if (generatedIds.has(found.pageId)) flag(found.pageId, found.message);
    if (sitePlan?.images?.length) {
      // Every picture that was made exists as a readable image and is really placed on its page.
      const bad = await siteImages.checkPictures({ plan: sitePlan, files: ctx.files, pages: ctx.pages });
      for (const problem of bad) {
        const target = ctx.pages.find((page) => page.route === problem.route);
        if (problem.broken) { const entry = sitePlan.images.find((item) => item.key === problem.key); if (entry) { entry.status = 'failed'; entry.error = problem.message; } }
        if (target && generatedIds.has(String(target._id))) flag(String(target._id), problem.message);
      }
      // A picture that could not be made leaves its page on a neutral slot: say so on the page (Retry makes the picture again).
      const imageGen = require('./templateImageGenerator');
      for (const entry of sitePlan.images) {
        if (!entry.page || !(entry.status === 'failed' || entry.status === 'missing' || (entry.status === 'skipped' && imageGen.isEnabled(this.deps)))) continue;
        const target = ctx.pages.find((page) => page.route === entry.page);
        if (target && generatedIds.has(String(target._id))) flag(String(target._id), `A picture for this page could not be made (${String(entry.error || 'unknown reason').slice(0, 120)}), so it shows a neutral photo slot. Use Retry to make it again.`);
      }
      if (bad.length) { await savePlanState(); if (imageSummary) imageSummary.problems = bad.map((item) => item.message); }
    }
    if (sitePlan?.avoidTerms?.length) {
      // Anything of the template's original website that is still visible on a finished page.
      for (const page of ctx.pages) {
        if (!generatedIds.has(String(page._id))) continue;
        const source = ctx.files.find((file) => file.path === page.componentPath)?.content || '';
        const leaked = semantic.findAvoided(semantic.visibleText(source), sitePlan.avoidTerms);
        if (leaked.length) flag(String(page._id), `Still contains content from the template's original website: ${leaked.slice(0, 5).join(', ')}.`);
      }
    }
    if (sitePlan) {
      // The finished website as a whole: shared files, placeholders, brand-name consistency, menu links, pages left as the template had them.
      const homeId = String((ctx.pages.find((page) => page.route === '/') || ctx.pages[0])?._id || '');
      const problems = semantic.siteWideProblems({ plan: sitePlan, files: ctx.files, pages: ctx.pages, originalFiles: templateService.instantiateFiles(ctx.template), brief: ctx.site.brief || job.instruction });
      for (const problem of problems) {
        const target = problem.pageId || homeId;
        if (target && (problem.pageId ? generatedIds.has(target) : true)) flag(target, problem.message);
      }
    }
    let validation = { status: 'passed', mode: 'static-only', warning: null };
    const gate = this.deps.buildGate === undefined ? templateValidation.runBuildGate : this.deps.buildGate;
    if (gate) {
      try {
        const gated = await gate(ctx.files, { routes: ['/', ...ctx.pages.map((page) => page.route)], signal, maxRepairs: 0, onProgress: () => {} });
        validation = { status: gated.report?.status || 'passed', mode: gated.report?.validationMode || null, warning: null };
        const diff = store.diffFiles(ctx.files, gated.files);
        if (diff.changed.length) await this.applyChange({ job, site: ctx.site, page: null, pending: { changed: diff.changed, previous: diff.previous, assets: await collectAssets(gated.files, diff.changed.map((file) => file.path)), validation }, revisionJobId: `${job.jobId}:site` });
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') throw error;
        const reason = String(error?.report?.reason || error?.message || 'The build check failed.').slice(0, 400);
        validation = { status: 'failed', mode: error?.report?.validationMode || null, warning: reason };
        // Blame only the pages the build report points at; a problem it cannot attribute is reported, never "fixed" by regenerating.
        const text = JSON.stringify(error?.report?.history?.at(-1)?.diagnostics || []) + reason;
        for (const page of ctx.pages) if (generatedIds.has(String(page._id)) && (text.includes(page.componentPath) || text.includes(`Route ${page.route}`))) flag(String(page._id), `The site check reported a problem on this page: ${reason}`);
      }
    }
    for (const [pageId, messages] of flags) {
      const entry = plan.find((item) => item.pageId === pageId);
      if (entry) { entry.state = 'needs-review'; entry.error = messages.slice(0, 3).join(' ').slice(0, 500); }
      await setGeneration(pageId, 'needs-review', messages.slice(0, 3).join(' '));
    }

    // Google Drive videos: the best matching one is put behind the first section of the home page (and up to two more pages).
    try {
      const drive = this.deps.driveMedia !== undefined ? this.deps.driveMedia : this.driveFor(job);
      if (drive && (await drive.mode()).active && !(await drive.mode()).unavailable) {
        await this.progress(job.jobId, 'processing', 'Adding selected media to your website…', { progress: 96 });
        const fresh = await this.context(job);
        const done = await drive.placeVideos({ user: job.userId, site: fresh.site, pages: fresh.pages.filter((page) => generatedIds.has(String(page._id))), plan: sitePlan || {}, signal });
        for (const item of done.placed) await addNotice(job, `Video "${item.file}" from your Google Drive plays behind "${item.section}" on the ${item.page} page.`);
        for (const note of done.notes) await addNotice(job, note);
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      logger.warn(`Website job ${job.jobId}: Google Drive videos were not placed: ${error.message}`);
      await addNotice(job, `Videos from your Google Drive were not added: ${String(error.message).slice(0, 200)}`);
    }

    const attention = plan.filter((entry) => entry.state === 'failed' || entry.state === 'needs-review');
    const result = { pages: plan.map(({ pageId, name, route, state, error, revision }) => ({ pageId, name, route, state, error, revision })), completed: doneCount(), total, needsAttention: attention.length, validation, ...(imageSummary ? { images: imageSummary } : {}), notices: noticesOf(await TemplateGenerationJob.findOne({ jobId: job.jobId }).select('timeline').lean()) };
    // The finished website is saved as a version of its own (after every page is saved and checked). A failure here never undoes the pages.
    let resultVersion = null;
    try {
      const made = await versions.createVersion({
        site: ctx.site, user: job.userId, kind: 'generate', origin: 'ai', operation: 'generate-site', jobId: job.jobId, parentId: job.snapshotVersionId || undefined,
        name: sitePlan?.identity?.name ? `${sitePlan.identity.name} website generated` : 'Website generated',
        description: `${doneCount()} of ${total} pages written from the description${attention.length ? `; ${attention.length} need attention` : ''}.`,
        affectedPages: plan.filter((entry) => entry.state === 'completed' || entry.state === 'needs-review').map((entry) => entry.pageId)
      });
      resultVersion = made.version;
      await TemplateGenerationJob.updateOne({ jobId: job.jobId }, { $set: { resultVersionId: resultVersion._id } });
    } catch (error) { logger.error(`Website job ${job.jobId}: the result version could not be saved: ${error.message}`); }
    result.versionId = resultVersion ? String(resultVersion._id) : null;
    await this.progress(job.jobId, 'committing', 'Finishing', { progress: 98 });
    await this.savePlan(job.jobId, plan, { usage: { totalTokens: tokens } });
    await this.chargeOnce(await TemplateGenerationJob.findOne({ jobId: job.jobId }));
    const done = await this.move(job.jobId, 'completed', {
      stepName: attention.length ? `Finished: ${attention.length} page${attention.length === 1 ? '' : 's'} need attention` : 'Completed', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, pendingCommit: null, result
    });
    if (!done) throw new ConflictError('The job was no longer running when it finished.');
  }

  /* ------------------------------------------------ recovery ------------------------------------------------ */

  /** Takes over jobs whose process died (their lease expired). A saved-but-unfinished change is finished; the rest are re-run, a limited number of times. */
  async recover() {
    const orphan = { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lt: new Date() } }], leaseOwner: { $ne: INSTANCE_ID }, updatedAt: { $lt: new Date(Date.now() - LEASE_MS) } };
    const stale = await TemplateGenerationJob.find({ status: { $in: ACTIVE }, ...orphan });
    let resumed = 0;
    let abandoned = 0;
    for (const job of stale) {
      if (this.active.has(job.jobId)) continue;
      if (job.status === 'committing' && job.pendingCommit) {
        const claimed = await TemplateGenerationJob.findOneAndUpdate({ _id: job._id, status: 'committing', leaseOwner: job.leaseOwner }, { $set: lease() }, { new: true });
        if (claimed) { resumed += 1; this.finishCommit(claimed).catch((error) => this.fail(claimed, error)); }
        continue;
      }
      if (job.recoveryAttempts >= MAX_RECOVERIES) {
        const failed = await TemplateGenerationJob.findOneAndUpdate({ _id: job._id, status: { $in: ACTIVE } }, { $set: { status: 'failed', error: 'The generation was interrupted repeatedly. The page is unchanged.', errorCode: 'JOB_ABANDONED', completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, activeKey: null } });
        if (failed) { abandoned += 1; if (job.pageId) await setGeneration(job.pageId, 'failed', 'The generation was interrupted repeatedly. The page is unchanged.'); }
        continue;
      }
      const requeued = await TemplateGenerationJob.findOneAndUpdate({ _id: job._id, status: { $in: ACTIVE }, recoveryAttempts: job.recoveryAttempts, ...orphan }, { $set: { status: 'queued', stepName: 'Resuming', leaseOwner: null, leaseExpiresAt: null }, $inc: { recoveryAttempts: 1 } }, { new: true });
      if (requeued) { resumed += 1; this.schedule(requeued.jobId); }
    }
    return { resumed, abandoned };
  }

  startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.recover().catch((error) => logger.warn(`Template job recovery failed: ${error.message}`)), Number.parseInt(process.env.TEMPLATE_JOB_SWEEP_MS, 10) || 30000);
    this.sweeper.unref?.();
  }
}

module.exports = new TemplateJobManager();
module.exports.TemplateJobManager = TemplateJobManager;
module.exports.INSTANCE_ID = INSTANCE_ID;
module.exports.FROM = FROM;
module.exports.__test = { briefIsInstruction, siteContextFor, briefFromPlan, repeatSignature, pageMedia, computedPictureSets };
