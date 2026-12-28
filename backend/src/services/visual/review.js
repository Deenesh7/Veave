/**
 * Visual review of an edit that could not pass automatically (visual verdict REVIEW_REQUIRED or INCOMPLETE, services/visual/score.js).
 *
 * The candidate is NOT saved. It is kept on its job (GenerationJob.visualReview, job status "review") with what the owner needs to decide:
 * the verdict, its confidence and reasons, every unexpected change, the routes and window sizes compared, the validation checks, and
 * before/after screenshots. Only the files the edit changed are kept (with the files it removed), together with the project revision it
 * was made against and the fingerprint of the exact files the validation covered.
 *
 *   approve  claims the review (one approval only), checks that the project is still at that revision (else STALE_REVIEW: nothing is
 *            saved and the edit must be run again), rebuilds the candidate from the current files and checks its fingerprint, runs the
 *            build, security and runtime checks again (the same final gate as any save: they cannot be skipped by approving), and saves it
 *            through the normal save path (commitWorker.writeProject, which also refuses a project changed meanwhile), records the
 *            conversation checkpoint and usage, and charges the edit exactly once.
 *   discard  claims the review and drops the candidate. The project is untouched and nothing is charged (as for any edit not saved).
 *
 * A review that is not decided within VISUAL_REVIEW_RETENTION_HOURS expires (nothing saved). Screenshots are stored in S3 when it is
 * configured (s3BlobStorage named objects), otherwise in the VisualReviewShot collection, which removes them after the retention (TTL).
 * This is no history system: an approved edit is an ordinary saved revision.
 */
const sharp = require('sharp');
const GenerationJob = require('../../models/GenerationJob');
const Project = require('../../models/Project');
const VisualReviewShot = require('../../models/VisualReviewShot');
const blobs = require('../storage/s3BlobStorage');
const { ConflictError, NotFoundError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const reviewSettings = () => require('../../config/aiConfig').visualSettings().review;
const shotName = (jobId, key) => `visual-review/${jobId}/${key}.jpg`;

/** Stores one picture of a review (downscaled JPEG) and returns its key, or null when there is nothing to store. */
async function storeShot(jobId, key, buffer, { settings, expiresAt }) {
  if (!buffer) return null;
  const image = await sharp(buffer).resize({ width: settings.shotWidth, withoutEnlargement: true }).jpeg({ quality: settings.shotQuality }).toBuffer();
  if (blobs.isConfigured()) await blobs.putNamedObject(shotName(jobId, key), image, 'image/jpeg');
  else await VisualReviewShot.updateOne({ jobId, key }, { $set: { data: image, contentType: 'image/jpeg', expiresAt } }, { upsert: true });
  return key;
}

async function readShot(jobId, key) {
  if (blobs.isConfigured()) return blobs.getNamedObject(shotName(jobId, key));
  const doc = await VisualReviewShot.findOne({ jobId, key }).lean();
  return doc ? Buffer.from(doc.data.buffer || doc.data) : null;
}

async function deleteShots(jobId, shots = []) {
  try {
    if (blobs.isConfigured()) {
      for (const shot of shots) for (const key of [shot.before, shot.after].filter(Boolean)) await blobs.deleteNamedObject(shotName(jobId, key));
    } else await VisualReviewShot.deleteMany({ jobId });
  } catch (error) { logger.warn(`Visual review ${jobId}: screenshots could not be removed: ${error.message}`); }
}

const textOf = (file) => (file && file.encoding !== 'base64' ? String(file.content ?? '') : null);
/** The files `after` changes or adds against `before`, and the paths it removes. */
function changesOf(before = [], after = []) {
  const old = new Map(before.map((file) => [file.path, file]));
  const now = new Set(after.map((file) => file.path));
  const changed = after.filter((file) => {
    const was = old.get(file.path);
    if (!was) return true;
    if (file.encoding === 'base64' || was.encoding === 'base64') return file.encoding !== was.encoding || String(file.content || '') !== String(was.content || '') || JSON.stringify(file.blob || null) !== JSON.stringify(was.blob || null);
    return textOf(file) !== textOf(was);
  });
  return { changed, removed: [...old.keys()].filter((path) => !now.has(path)) };
}

/** The candidate: the current files with the held changes applied (both already hydrated). */
function applyChanges(current = [], changed = [], removed = []) {
  const drop = new Set([...removed, ...changed.map((file) => file.path)]);
  return [...current.filter((file) => !drop.has(file.path)), ...changed];
}

const trimFinding = (finding) => ({
  kind: finding.kind, class: finding.class, route: finding.route, viewport: finding.viewport, label: finding.label ? String(finding.label).slice(0, 120) : '', tag: finding.tag || '',
  src: finding.src || '', detail: String(finding.detail || '').slice(0, 300), reason: String(finding.reason || '').slice(0, 400), responsiveOnly: Boolean(finding.responsiveOnly), section: finding.section || finding.sectionBefore || null
});

/**
 * Holds a validated candidate for review (called by the job instead of saving). `files` are the exact final files the validation
 * covered (`fingerprint`), `verdictReport` the incremental validation report whose visualVerdict asked for review.
 */
async function holdForReview({ job, jobId, project, conversation, prompt, files, fingerprint, verdictReport, shots = [], validation = null, tokenUsage = null, changedPaths = [] }) {
  const settings = reviewSettings();
  const verdict = verdictReport.visualVerdict;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + settings.retentionHours * 3600 * 1000);
  const current = await blobs.hydrateFiles(project.files || []);
  const { changed, removed } = changesOf(current, files);
  const storedShots = [];
  for (const [index, shot] of shots.slice(0, settings.maxShots).entries()) {
    const id = `s${index}`;
    try {
      const before = await storeShot(jobId, `${id}-before`, shot.before, { settings, expiresAt });
      const after = await storeShot(jobId, `${id}-after`, shot.after, { settings, expiresAt });
      storedShots.push({ id, route: shot.route, viewport: shot.viewport, region: shot.region, unexpected: shot.unexpected, before, after });
    } catch (error) { logger.warn(`Job ${jobId}: a review screenshot could not be stored: ${error.message}`); }
  }
  const failedChecks = (verdictReport.checks || []).filter((item) => ['failed', 'review'].includes(item.status)).map((item) => ({ name: item.name, status: item.status, detail: String(item.detail || '').slice(0, 600) }));
  const review = {
    status: 'pending', outcome: verdict.outcome, confidence: verdict.confidence, factors: verdict.factors, reasons: verdict.reasons, counts: verdict.counts,
    planned: verdict.planned, compared: verdict.compared, notCompared: verdict.notCompared, region: verdict.region,
    routes: [...new Set((verdict.slots || []).map((slot) => slot.route))], viewports: [...new Set((verdict.slots || []).map((slot) => slot.viewport))],
    slots: verdict.slots, findings: (verdict.findings || []).filter((finding) => finding.class !== 'expected').concat((verdict.findings || []).filter((finding) => finding.class === 'expected')).slice(0, 60).map(trimFinding),
    checks: failedChecks, validationStatus: verdictReport.status, shots: storedShots,
    baseRevision: project.revision ?? 0, baseUpdatedAt: project.updatedAt || null, fingerprint,
    changes: await blobs.dehydrateFiles(changed), removed, changedPaths: changedPaths.slice(0, 50),
    prompt: String(prompt || '').slice(0, 2000), tokenUsage, createdAt: now, expiresAt
  };
  const summary = verdict.outcome === 'INCOMPLETE'
    ? `Waiting for your review: the visual comparison could not be completed (${String(verdict.reasons[0] || '').slice(0, 200)}). Nothing was saved.`
    : `Waiting for your review: ${verdict.counts.potential + verdict.counts.severe} change(s) outside your request were found. Nothing was saved.`;
  const held = await GenerationJob.findOneAndUpdate({ jobId, status: 'processing' }, {
    $set: {
      status: 'review', progress: 100, step: 4, stepName: summary, visualReview: review, validation,
      conversationId: conversation?.conversationId || job.conversationId || null, projectId: project._id,
      result: { review: true, project: { _id: project._id, name: project.name, description: project.description, settings: project.settings }, conversationId: conversation?.conversationId || null, changeSummary: summary }
    }
  }, { new: true });
  if (!held) { await deleteShots(jobId, storedShots); return null; } // cancelled meanwhile: nothing is kept
  logger.info(`Job ${jobId} held for visual review (${verdict.outcome}, confidence ${verdict.confidence}, ${storedShots.length} screenshot pair(s)).`);
  return held;
}

/** What the owner sees of a review (no file contents). */
function summarize(review) {
  if (!review) return null;
  const omit = ['changes', 'tokenUsage', 'fingerprint'];
  return { ...Object.fromEntries(Object.entries(review).filter(([key]) => !omit.includes(key))), changedFiles: (review.changes || []).map((file) => file.path), removedFiles: review.removed || [] };
}

/** Claims a pending review for one decision; a second click (or a second tab) finds it already claimed. */
async function claim(jobId, user, decision) {
  const job = await GenerationJob.findOne({ jobId }).lean();
  if (!job || !job.visualReview) throw new NotFoundError('Visual review');
  if (job.status !== 'review' || job.visualReview.status !== 'pending') throw new ConflictError(`This edit is no longer waiting for review (it is ${job.visualReview.status}).`, 'REVIEW_NOT_PENDING');
  if (new Date(job.visualReview.expiresAt).getTime() <= Date.now()) {
    await expireOne(job);
    throw new ConflictError('This review has expired, so the edit was not saved. Run the edit again.', 'REVIEW_EXPIRED');
  }
  const claimed = await GenerationJob.findOneAndUpdate({ jobId, status: 'review', 'visualReview.status': 'pending' },
    { $set: { 'visualReview.status': decision, 'visualReview.decidedAt': new Date(), 'visualReview.decidedBy': user ? String(user.id || user._id) : null } }, { new: true }).lean();
  if (!claimed) throw new ConflictError('This edit is no longer waiting for review.', 'REVIEW_NOT_PENDING');
  return claimed;
}

const finish = (jobId, status, set) => GenerationJob.updateOne({ jobId }, { $set: { status, ...set, completedAt: new Date() } });

/**
 * Approves a held edit. `validate(files)` runs the build, security and runtime checks (jobManager.validateCandidate with no
 * corrections); the save uses the existing save path. Throws a 409 ConflictError (nothing saved) when the project changed.
 */
async function approve({ jobId, user, validate }) {
  const job = await claim(jobId, user, 'approving');
  const review = job.visualReview;
  const fail = async (status, message, code) => {
    await finish(jobId, 'failed', { 'visualReview.status': status, 'visualReview.error': message, error: message, errorCode: code, stepName: message });
    throw new ConflictError(message, code);
  };
  let written = null;
  try {
    const project = await Project.findById(job.projectId);
    if (!project) return await fail('failed', 'The project no longer exists, so the edit was not saved.', 'REVIEW_PROJECT_GONE');
    if ((project.revision ?? 0) !== review.baseRevision) {
      return await fail('stale', `The project changed while this edit waited for review (revision ${review.baseRevision} -> ${project.revision ?? 0}), so it was not saved: it must be validated again. Run the edit again.`, 'STALE_REVIEW');
    }
    const finalGate = require('../ai/finalValidationGate');
    const current = await blobs.hydrateFiles(project.files || []);
    const candidate = applyChanges(current, await blobs.hydrateFiles(review.changes || []), review.removed || []);
    if (finalGate.fingerprint(candidate) !== review.fingerprint) return await fail('failed', 'The held edit no longer matches the files that were validated, so it was not saved. Run the edit again.', 'REVIEW_MISMATCH');
    // The build, security and runtime checks run again: approving the picture never skips them.
    const validated = await validate(candidate);
    const gate = await finalGate.ensureFinal({ files: candidate, validated, label: `Review ${jobId}`, revalidate: validate });
    finalGate.assertCommittable(gate.files, gate.validated, `Review ${jobId}`);
    const commitWorker = require('../ai/workers/commitWorker');
    const persisted = await blobs.dehydrateFiles(gate.files);
    const validation = { ...(gate.validated?.report || {}), incrementalVisual: job.validation?.incrementalVisual || null, visualReview: { approvedBy: review.decidedBy || null, approvedAt: new Date().toISOString(), outcome: review.outcome, confidence: review.confidence } };
    try {
      // One history transaction, written only at the revision the held edit was validated against (a stale approval matches nothing).
      written = await commitWorker.writeProject({ project, files: persisted, validation, jobId, kind: 'visual_review', label: `Approved after visual review: ${String(review.prompt || '').slice(0, 160)}` });
    } catch (error) {
      return await fail('stale', `The project changed while this edit was being saved, so it was not saved: ${error.message}`, 'STALE_REVIEW');
    }
    const saved = written.project;
    require('../search/projectIndexHooks').invalidate(saved._id);
    const Conversation = require('../../models/Conversation');
    const conversation = job.conversationId ? await Conversation.findOne({ conversationId: job.conversationId }) : null;
    const summary = `Saved after your visual review: "${String(review.prompt || '').slice(0, 60)}".`;
    const [, turn] = await Promise.all([
      commitWorker.syncProjectFilesTable(saved._id, job.userId, persisted),
      conversation ? commitWorker.recordConversationTurn({ conversation, prompt: review.prompt, changeSummary: summary, files: gate.files, activeCode: gate.files.find((file) => file.path === 'src/App.jsx')?.content, designTokens: {}, project: saved, validation, changedPaths: review.changedPaths || [] }) : null,
      commitWorker.recordUsage({ jobId, userId: job.userId, projectId: saved._id, tokenUsage: review.tokenUsage, durationMs: 0 })
    ]);
    // WP3: usage first, then the job is completed, then its credit hold is settled (never charged before completion; recovery settles an
    // interrupted settlement from the stored usage).
    await commitWorker.noteJobUsage({ jobId, tokenUsage: review.tokenUsage });
    await finish(jobId, 'completed', {
      'visualReview.status': 'approved', progress: 100, step: 4, stepName: summary, changeSummary: summary, validation,
      generationId: turn?.generationId || null, parentGenerationId: turn?.parentGenId || null,
      result: { project: { _id: saved._id, name: saved.name, description: saved.description, settings: saved.settings }, conversationId: job.conversationId || null, generationId: turn?.generationId || null, versionNumber: turn?.versionNumber || null, changeSummary: summary, credits: null, reviewed: true }
    });
    const credits = await commitWorker.settleJob({ jobId, tokenUsage: review.tokenUsage });
    return { project: saved, revision: saved.revision, credits };
  } catch (error) {
    // A failure after the write (bookkeeping): the approval's transaction is taken back, so a failed approval leaves no saved change.
    if (written?.transactionId) {
      await require('../history/projectHistory').rollbackTransaction(written.transactionId, { set: { validation: null } })
        .catch((rollbackError) => logger.error(`Review ${jobId}: could not take back the saved change after a failure: ${rollbackError.message}`));
    }
    // Any other failure (the checks did not pass, the database): nothing was saved, and the review cannot be retried as it was.
    // Nothing is charged for an edit that was not saved: its credit hold goes back.
    await require('../billing/billingService').release(`job:${jobId}`, 'visual review approval failed').catch(() => {});
    if (!(error instanceof ConflictError)) await finish(jobId, 'failed', { 'visualReview.status': 'failed', 'visualReview.error': String(error.message).slice(0, 600), error: `The edit was not saved: ${String(error.message).slice(0, 600)}`, stepName: 'The approved edit did not pass the final checks, so it was not saved.' });
    throw error;
  }
}

/** Discards a held edit: the project is not touched and nothing is charged. */
async function discard({ jobId, user }) {
  const job = await claim(jobId, user, 'discarded');
  await finish(jobId, 'cancelled', { stepName: 'Discarded after visual review. The project was not changed.', 'result.changeSummary': 'Discarded after visual review.' });
  await require('../billing/billingService').release(`job:${jobId}`, 'discarded after visual review').catch(() => {});
  await deleteShots(jobId, job.visualReview.shots || []);
  return { discarded: true };
}

async function expireOne(job) {
  const done = await GenerationJob.updateOne({ jobId: job.jobId, status: 'review', 'visualReview.status': 'pending' },
    { $set: { status: 'failed', 'visualReview.status': 'expired', error: 'The visual review expired before a decision, so the edit was not saved.', stepName: 'Review expired; the project was not changed.', completedAt: new Date() } });
  if (done.modifiedCount) {
    await deleteShots(job.jobId, job.visualReview?.shots || []);
    await require('../billing/billingService').release(`job:${job.jobId}`, 'visual review expired').catch(() => {});
  }
  return done.modifiedCount > 0;
}

/** Ends every review past its retention (called by the job cleanup). Returns how many expired. */
async function expireReviews(now = new Date()) {
  const due = await GenerationJob.find({ status: 'review', 'visualReview.status': 'pending', 'visualReview.expiresAt': { $lte: now } }).select('jobId visualReview.shots').lean();
  let count = 0;
  for (const job of due) if (await expireOne(job)) count += 1;
  return count;
}

/** The bytes of one screenshot of a review (`side` before or after), or null. */
async function shot(jobId, shotId, side) {
  const job = await GenerationJob.findOne({ jobId }).select('visualReview.shots').lean();
  const entry = (job?.visualReview?.shots || []).find((item) => item.id === shotId);
  const key = entry && (side === 'before' ? entry.before : side === 'after' ? entry.after : null);
  return key ? readShot(jobId, key) : null;
}

module.exports = { holdForReview, approve, discard, expireReviews, summarize, shot, changesOf, applyChanges, storeShot, readShot };
