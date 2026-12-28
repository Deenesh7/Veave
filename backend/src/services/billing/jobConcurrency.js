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
// How long a just-taken slot counts as live before its job exists (the job is stored right after the credit hold).
const SLOT_GRACE_MS = 2 * 60 * 1000;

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
async function assertCanStart(userId, lane, { ignoreJobId = null, workspace = false, ignoreRequestId = null } = {}) {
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
  // A paid AI request running inside an HTTP call (code assistant, agent chat, plan and build) is website work too (aiRequestBilling).
  const requestActive = await require('./aiRequestBilling').hasActiveRequest(userId, { ignoreId: ignoreRequestId });

  // The template workspace already guards its own pages and sites, so for a paid account only a template started from the picker counts.
  const sameLane = active.some((job) => laneOfGeneration(job) === lane) || (lane === LANES.WEBSITE && requestActive) || (lane === LANES.TEMPLATE && !workspace && Boolean(templateActive));
  const anyLane = active.length > 0 || Boolean(templateActive) || requestActive;

  if (free && anyLane) {
    throw new ConflictError('Your plan runs one generation at a time. Wait for the current one to finish, or upgrade to run a website and a template together.', 'JOB_ALREADY_RUNNING');
  }
  if (!free && sameLane) {
    throw new ConflictError(lane === LANES.TEMPLATE
      ? 'A template generation is already running. Wait for it to finish or cancel it first.'
      : 'A website is already being created, cloned or edited by the AI. Wait for it to finish or cancel it first.', 'JOB_ALREADY_RUNNING');
  }
}

/**
 * Takes the account's job slot for `jobId` atomically (after assertCanStart, which also counts template jobs and in-request AI work).
 * Unlimited accounts take none. Throws the same 409 as assertCanStart when a live job holds it. Returns the slot id, or null.
 */
async function acquireSlot(userId, lane, jobId) {
  if (!userId) return null;
  if (await require('./usageService').hasUnlimitedCredits(userId)) return null;
  const AiJobSlot = require('../../models/AiJobSlot');
  const slotId = (await isFreeAccount(userId)) ? String(userId) : `${userId}:${lane}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await AiJobSlot.create({ _id: slotId, userId, holder: jobId, lane });
      return slotId;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    const slot = await AiJobSlot.findById(slotId).lean();
    if (!slot) continue;
    if (slot.holder === jobId) return slotId;
    const holder = await GenerationJob.findOne({ jobId: slot.holder }).select('status updatedAt').lean();
    // A slot is taken just before its job is stored: a holder with no job yet is live while the slot is fresh (SLOT_GRACE_MS).
    const live = holder
      ? GENERATION_ACTIVE.includes(holder.status) && Date.now() - new Date(holder.updatedAt).getTime() < STALE_MS
      : Date.now() - new Date(slot.updatedAt).getTime() < SLOT_GRACE_MS;
    if (live) throw new ConflictError('A generation is already running for your account. Wait for it to finish or cancel it first.', 'JOB_ALREADY_RUNNING');
    // The holder finished, failed or went stale: take the slot over (only one taker wins).
    const taken = await AiJobSlot.findOneAndUpdate({ _id: slotId, holder: slot.holder }, { $set: { holder: jobId, lane } }, { new: true }).lean();
    if (taken) return slotId;
  }
  throw new ConflictError('A generation is already running for your account. Wait for it to finish or cancel it first.', 'JOB_ALREADY_RUNNING');
}

/** Frees the slot `jobId` holds, if any (a finished job; a missed call is harmless: a dead holder is taken over). */
async function releaseSlot(jobId) {
  if (!jobId) return;
  await require('../../models/AiJobSlot').deleteMany({ holder: jobId }).catch(() => {});
}

module.exports = { LANES, laneOfGeneration, assertCanStart, acquireSlot, releaseSlot, GENERATION_ACTIVE };
