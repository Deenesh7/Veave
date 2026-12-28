const mongoose = require('mongoose');

// A background AI job of the template workspace (regenerate one page, or customise a whole new site). Same lease / timeout /
// error-code conventions as GenerationJob, but with its own state machine (validating and repairing are real states here).
const STATUSES = ['queued', 'processing', 'validating', 'repairing', 'committing', 'completed', 'failed', 'cancelled'];
const ACTIVE = ['queued', 'processing', 'validating', 'repairing', 'committing'];

const templateGenerationJobSchema = new mongoose.Schema({
  jobId: { type: String, required: true, unique: true },
  siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'TemplateSite', required: true, index: true },
  pageId: { type: mongoose.Schema.Types.ObjectId, ref: 'TemplatePage', default: null, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { type: String, enum: ['page-regenerate', 'site-customize'], required: true },
  instruction: { type: String, default: '', maxlength: 4000 },
  // The section the owner had selected in the Content panel when sending the instruction (a name from the page's own section list).
  focusSection: { type: String, default: '', maxlength: 120 },
  // Where the section the owner opened is in the code, as the preview's component identity reported it: { file, line, component, trail }.
  focusSource: { type: mongoose.Schema.Types.Mixed, default: null },
  // Photos the user attached to the instruction: paths of pictures already uploaded to the site (e.g. /assets/images/uploaded-ab12.jpg).
  attachments: { type: [String], default: [] },
  // Per-photo placement the owner chose: [{ path, placement, note }].
  // Website generation: one entry per page, in order: [{ pageId, name, route, state: queued|generating|completed|failed|needs-review, error, revision, attempts }]. Saved after every page, so a resumed job skips the finished ones.
  plan: { type: mongoose.Schema.Types.Mixed, default: [] },
  // Version control: the version the job started from, the safety snapshot taken before it, the version it produced, and what it was.
  baseVersionId: { type: mongoose.Schema.Types.ObjectId, default: null },
  snapshotVersionId: { type: mongoose.Schema.Types.ObjectId, default: null },
  resultVersionId: { type: mongoose.Schema.Types.ObjectId, default: null },
  operation: { type: String, default: null },
  // A page job that rewrites the page for the planned website (retry of a page), instead of editing it.
  rewrite: { type: Boolean, default: false },
  // What the instruction was understood to mean (intent, scope, operations, confidence, the policy applied): see intentUnderstandingService.
  intent: { type: mongoose.Schema.Types.Mixed, default: null },
  // The resolved task (what kind of change it is, where it lives in the code, what may change, what is checked) and the phase the agent is in.
  task: { type: mongoose.Schema.Types.Mixed, default: null },
  phase: { type: String, default: '' },
  // Facts looked up on the web for this job (what was found and from which pages), when the owner asked for a search.
  research: { type: mongoose.Schema.Types.Mixed, default: null },
  attachmentPlacements: { type: mongoose.Schema.Types.Mixed, default: [] },
  // Content the owner selected from an uploaded PDF or presentation: { documentId, documentName, itemIds, assets, pages }.
  sourceDocument: { type: mongoose.Schema.Types.Mixed, default: null },
  // Set on a job that carries one page of a request about several pages: the job that was asked first.
  fanOutOf: { type: String, default: null },
  status: { type: String, enum: STATUSES, default: 'queued', index: true },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  stepName: { type: String, default: 'Queued' },
  error: { type: String, default: null },
  errorCode: { type: String, default: null },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  // The validated change waiting to be saved (set when the job enters `committing`), so an interrupted save is finished, not regenerated.
  pendingCommit: { type: mongoose.Schema.Types.Mixed, default: null },
  // The job's AI execution budget record (services/ai/executionBudget): calls by kind, tokens, models, fallbacks and why it stopped.
  aiBudget: { type: mongoose.Schema.Types.Mixed, default: null },
  // The final validation gate (services/ai/finalValidationGate): whether the exact final files had to be built again, and which changed.
  finalValidation: { type: mongoose.Schema.Types.Mixed, default: null },
  attempts: { type: Number, default: 0 },
  repairRounds: { type: Number, default: 0 },
  // Charge once per job (same claim pattern as GenerationJob).
  // Photos the owner added while creating the site: [{ path, placement, note }]. They are given to the pages they belong to once the sitemap exists.
  sitePhotos: { type: mongoose.Schema.Types.Mixed, default: [] },
  creditChargedAt: { type: Date, default: null },
  // Credits already taken for this job, and the tokens already recorded in the usage log: a job is charged as it goes and never twice.
  creditsCharged: { type: Number, default: 0 },
  tokensRecorded: { type: Number, default: 0 },
  // Tokens spent before the page was written (understanding and rewriting the website for a one-page transformation).
  extraTokens: { type: Number, default: 0 },
  usage: { type: mongoose.Schema.Types.Mixed, default: null },
  // Where the time went: when each step started, and how long each AI call or the build took (for finding what is slow).
  timeline: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // What each stage of the picture work really achieved (discovery, selection, processing, asset check), with the reason when it did not.
  stages: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // Pictures that were asked for and could not be found: [{ key, subject, reason, diagnostics }].
  missingPictures: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // Every validated picture the research found for the organisation (no bytes): the candidates the slots were chosen from.
  imageCandidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // The research stages as they really happened (searching, exploring pages, extracting, verifying, mapping), and the content check of the page against that research.
  // The Image Research Preview: the pictures the research browser found for the organisation and what the owner approved.
  imageResearch: { type: mongoose.Schema.Types.Mixed, default: null },
  researchQueue: { type: mongoose.Schema.Types.Mixed, default: null },
  researchPolicy: { type: mongoose.Schema.Types.Mixed, default: null }, // what outside research this job was authorised to use (content, images), decided once and kept for every retry
  contentValidation: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // The typed research records, the planned sections and the final content report of each page (per page id).
  knowledge: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // Per page: which files, rules and facts the writer was given, why, and the tokens (services/context/templatePacket). No source text.
  context: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // The research evidence of each page (per page id): every verified fact with its source, category and status, what was never found or
  // could not be stored, and the coverage report (found -> passed to the writer -> on the page, or why not).
  evidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  // The execution profile of the job: every stage with its duration, model calls, tokens and research calls (utils/jobProfiler).
  profile: { type: mongoose.Schema.Types.Mixed, default: null },
  callTimings: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // What the request REQUIRES (explicit, implied, optional), written down before the work starts, and how the finished work measured up:
  // { state: COMPLETED | PARTIALLY_COMPLETED | FAILED | NEEDS_USER_INPUT, requirements[], failures[], stages[], summary }.
  requirements: { type: [mongoose.Schema.Types.Mixed], default: [] },
  outcome: { type: mongoose.Schema.Types.Mixed, default: null },
  leaseOwner: { type: String, default: null },
  leaseExpiresAt: { type: Date, default: null },
  recoveryAttempts: { type: Number, default: 0 },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  idempotencyKey: { type: String, default: null },
  activeKey: { type: String, default: null },
  // WP3: a credit charge for this job failed and is retried by billing recovery (services/billing/recovery).
  billingPending: { type: Boolean, default: false, index: true }
}, { timestamps: true });

// One running job per page: a second regenerate of the same page while one is active is refused, not queued behind it. `activeKey` is
// set while the job is active and cleared when it ends, so the rule is a plain unique index that every MongoDB version supports.
templateGenerationJobSchema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } });
templateGenerationJobSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });

const model = mongoose.model('TemplateGenerationJob', templateGenerationJobSchema);
model.STATUSES = STATUSES;
model.ACTIVE_STATUSES = ACTIVE;
module.exports = model;
