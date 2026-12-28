/**
 * Billing recovery (WP3): finishes credit reservations left open by a crash, a restart, a lost job lease or a missed release.
 * Runs once at start-up and then every BILLING_RECOVERY_INTERVAL_MS. Resolvers decide from the work behind each reservation:
 *   job:<jobId>  background website job: completed → settle (from the usage stored before completion); failed, cancelled, blocked or
 *                gone → release; still running with a live lease → wait.
 *   req:<id>     in-request AI work (aiRequestBilling): completed → settle; failed, abandoned or gone → release; live → wait.
 *   op:...       a synchronous billed request (billedRequest): it finished with its HTTP call, so an expired one is released.
 */
const billing = require('./billingService');
const logger = require('../../utils/logger');

let timer = null;

function registerResolvers() {
  require('./aiRequestBilling'); // registers 'req'
  const GenerationJob = require('../../models/GenerationJob');
  billing.registerResolver('job', async (reservation) => {
    const jobId = String(reservation._id).slice(4);
    const job = await GenerationJob.findOne({ jobId }).select('status leaseExpiresAt updatedAt').lean();
    if (!job) return 'release';
    if (job.status === 'completed') return 'settle';
    // A running or queued job may still finish (jobManager resumes interrupted jobs; a job that cannot resume is marked failed, which
    // releases its hold), so its hold is kept until it ends.
    // A held visual review waits for the user's decision (approval settles, discard or expiry releases).
    if (['queued', 'processing', 'committing', 'review'].includes(job.status)) return 'wait';
    return 'release';
  });
  billing.registerResolver('op', async () => 'release');
}

function intervalMs() {
  const value = Number.parseInt(process.env.BILLING_RECOVERY_INTERVAL_MS, 10);
  return Number.isFinite(value) && value >= 10000 ? value : 5 * 60 * 1000;
}

/** Template jobs whose page charge failed (billingPending): the same difference is charged again (idempotent claim per job). */
async function retryTemplateCharges(limit = 50) {
  const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
  const pending = await TemplateGenerationJob.find({ billingPending: true }).limit(limit);
  if (!pending.length) return 0;
  const templateJobs = require('../templateSites/templateJobManager');
  const manager = templateJobs.instance || templateJobs;
  let retried = 0;
  for (const job of pending) {
    if (typeof manager.chargeOnce !== 'function') break;
    await manager.chargeOnce(job).catch((error) => logger.error(`Template job ${job.jobId}: charge retry failed: ${error.message}`));
    retried += 1;
  }
  return retried;
}

async function runOnce() {
  await retryTemplateCharges().catch((error) => logger.error(`Template charge retry failed: ${error.message}`));
  const report = await billing.recover();
  if (report.settled || report.released || report.failed) logger.warn(`Billing recovery: settled=${report.settled} released=${report.released} waiting=${report.waiting} failed=${report.failed}`);
  return report;
}

async function start() {
  registerResolvers();
  await runOnce().catch((error) => logger.error(`Billing recovery failed: ${error.message}`));
  if (!timer) {
    timer = setInterval(() => { runOnce().catch((error) => logger.error(`Billing recovery failed: ${error.message}`)); }, intervalMs());
    timer.unref?.();
  }
}

function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, runOnce, registerResolvers, retryTemplateCharges };
