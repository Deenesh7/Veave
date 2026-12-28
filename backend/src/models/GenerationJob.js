const mongoose = require('mongoose');

const generationJobSchema = new mongoose.Schema({
  jobId: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true
  },
  projectId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Project',
    default: null,
    index: true
  },
  conversationId: {
    type: String,
    default: null,
    index: true
  },
  generationId: {
    type: String,
    default: null,
    index: true
  },
  parentGenerationId: {
    type: String,
    default: null
  },
  changeSummary: {
    type: String,
    default: ''
  },
  type: {
    type: String,
    enum: ['generate', 'modify', 'screenshot', 'clone'],
    default: 'generate'
  },
  status: {
    type: String,
    // review: a finished edit held unsaved for the owner's visual review (services/visual/review.js); it ends approved (completed),
    // discarded (cancelled), stale or expired (failed).
    enum: ['queued', 'processing', 'committing', 'review', 'completed', 'failed', 'blocked', 'cancelled'],
    default: 'queued',
    index: true
  },
  progress: {
    type: Number,
    min: 0,
    max: 100,
    default: 0
  },
  step: {
    type: Number,
    default: 0
  },
  stepName: {
    type: String,
    default: 'Initializing generation...'
  },
  payload: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  result: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  error: {
    type: String,
    default: null
  },
  // Deep generation: the persistent plan/progress state (requirements, sitemap, per-section status, generated files) and its small summary.
  // Requirements extracted from the request and the verified, source-linked knowledge retrieved for them (reused when the job continues).
  knowledge: { type: mongoose.Schema.Types.Mixed, default: null },
  // Every picture the job selected or rejected (source, subject, section, hashes, reason): retries never re-select a rejected one.
  imageRegistry: { type: mongoose.Schema.Types.Mixed, default: null },
  // Image research: every picture the research browser found and validated (metadata only; the bytes are in JobImageAsset), what the owner
  // selected, which website section each one is for, and the approval that lets the website be written. See ai/research/imageResearch.js.
  imageResearch: { type: mongoose.Schema.Types.Mixed, default: null },
  deepGeneration: { type: mongoose.Schema.Types.Mixed, default: null },
  deepSummary: { type: mongoose.Schema.Types.Mixed, default: null },
  validation: { type: mongoose.Schema.Types.Mixed, default: null },
  analysis: { type: mongoose.Schema.Types.Mixed, default: null },
  // The held candidate of a visual review: verdict, findings, screenshots (references), the changed files, the project revision it was
  // made against and the fingerprint of the exact files the validation covered (services/visual/review.js).
  visualReview: { type: mongoose.Schema.Types.Mixed, default: null },
  usage: { type: mongoose.Schema.Types.Mixed, default: null },
  // Plan approval gate: { state: 'pending'|'approved'|'cancelled', plan, requestedAt, decidedAt }
  approval: { type: mongoose.Schema.Types.Mixed, default: null },
  // The document-to-website project this job builds from (its approved plan and source content are loaded from there).
  documentProjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentProject', default: null, index: true },
  completedAt: {
    type: Date,
    default: null
  },
  // Set atomically before the credit is deducted so a retried or recovered job can never bill twice.
  creditChargedAt: { type: Date, default: null },
  creditsCharged: { type: Number, default: 0 }, // set when its credit reservation is settled (billing/billingService, WP3)
  // How many times restart recovery re-ran this job; bounded so a job that crashes the server cannot loop forever.
  recoveryAttempts: { type: Number, default: 0 },
  // Lease: the process that is running this job renews it every few seconds. A job whose lease has expired has no live owner and
  // may be taken over; a job with a live lease is never started or recovered by another process.
  leaseOwner: { type: String, default: null },
  leaseExpiresAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  // Machine-readable failure reason (JOB_TIMEOUT, PROVIDER_AUTH, PROVIDER_CREDITS, PROVIDER_RATE_LIMIT, ...).
  errorCode: { type: String, default: null }
}, {
  timestamps: true
});

// TTL index to automatically clean up completed/failed jobs after 7 days
generationJobSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

module.exports = mongoose.model('GenerationJob', generationJobSchema);

