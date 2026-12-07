/**
 * Which generation jobs one account may run at the same time.
 *
 * Every job belongs to a pipeline ("lane"):
 *   - 'website'  building a website from a prompt, a screenshot, an import, or cloning one (clone and create share this lane)
 *   - 'template' starting from a template, and every job of the template workspace
 *
 * Post Paid accounts run any number of jobs at once.
 * Free accounts run ONE job at a time, whatever its lane. Paid accounts run one job per lane, so a website being created
 * never runs beside a clone, while a template job runs in its own pipeline beside it.
 */
const GenerationJob = require('../../models/GenerationJob');
const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
const User = require('../../models/User');
const { ConflictError } = require('../../utils/errors');
const { resolvePlanName } = require('./plans');

const LANES = { WEBSITE: 'website', TEMPLATE: 'template' };
const GENERATION_ACTIVE = ['queued', 'processing', 'committing'];
// A job nobody has touched for this long is stale (its worker is gone) and must not lock the account out.
const STALE_MS = Number.parseInt(process.env.JOB_LOCK_STALE_MS, 10) || 3 * 60 * 60 * 1000;

/** The lane of a background-generation job (a job with a template starts in the template pipeline). */
const laneOfGeneration = (job) => (job?.payload?.templateId ? LANES.TEMPLATE : LANES.WEBSITE);

async function isFreeAccount(userId) {
  const user = await User.findById(userId).select('plan').lean();
  return !user || resolvePlanName(user.plan) === 'Free Tier';
}

/**
 * Throws a 409 when this account may not start another job in `lane` now.
 * `ignoreJobId` leaves out a job that is already stored (so it never blocks itself).
 */
async function assertCanStart(userId, lane, { ignoreJobId = null, workspace = false } = {}) {
  if (!userId) return;
  // Post Paid accounts (and the root, credits-exempt accounts and the people they sponsor) have no limit on how many generations run at once,
  // in any lane, for any number of projects. Everyone else keeps the plan rules below.
  if (await require('./usageService').hasUnlimitedCredits(userId)) return;
  const since = new Date(Date.now() - STALE_MS);
  const free = await isFreeAccount(userId);

  const generationFilter = { userId, status: { $in: GENERATION_ACTIVE }, updatedAt: { $gte: since } };
  if (ignoreJobId) generationFilter.jobId = { $ne: ignoreJobId };
  const active = await GenerationJob.find(generationFilter).select('payload.templateId type').lean();
  const templateActive = await TemplateGenerationJob.exists({ userId, status: { $in: TemplateGenerationJob.ACTIVE_STATUSES }, updatedAt: { $gte: since } });

  // The template workspace already guards its own pages and sites, so for a paid account only a template started from the picker counts.
  const sameLane = active.some((job) => laneOfGeneration(job) === lane) || (lane === LANES.TEMPLATE && !workspace && Boolean(templateActive));
  const anyLane = active.length > 0 || Boolean(templateActive);

  if (free && anyLane) {
    throw new ConflictError('Your plan runs one generation at a time. Wait for the current one to finish, or upgrade to run a website and a template together.', 'JOB_ALREADY_RUNNING');
  }
  if (!free && sameLane) {
    throw new ConflictError(lane === LANES.TEMPLATE
      ? 'A template generation is already running. Wait for it to finish or cancel it first.'
      : 'A website is already being created or cloned. Wait for it to finish or cancel it first.', 'JOB_ALREADY_RUNNING');
  }
}

module.exports = { LANES, laneOfGeneration, assertCanStart, GENERATION_ACTIVE };
