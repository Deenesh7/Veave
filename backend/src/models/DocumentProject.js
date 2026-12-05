const mongoose = require('mongoose');

// A document-to-website workflow on the Create page: the uploaded documents (stored as TemplateDocument records with workflowId), what the AI
// understood from them, the website plan (as generated and as the owner edited it), the approval, and the generation jobs that built from it.
// It has no expiry: the owner can come back to an unfinished project, and the documents are not read again.
const STATUSES = ['draft', 'extracting', 'analyzing', 'planning', 'plan_ready', 'approved', 'generating', 'completed', 'failed', 'cancelled'];

const documentProjectSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, default: 'Untitled website', maxlength: 160 },
  status: { type: String, enum: STATUSES, default: 'draft', index: true },
  stage: { type: String, default: '' },
  // The settings of the Create page when the workflow started (the design system and model the generation will use).
  prompt: { type: String, default: '', maxlength: 8000 },
  designSystem: { type: String, default: 'Modern' },
  paletteId: { type: String, default: null },
  customTokens: { type: mongoose.Schema.Types.Mixed, default: null },
  model: { type: String, default: 'Veave AI' },
  // Extra instructions the owner added while reviewing the plan; the approved plan and these are the source of truth for generation.
  instructions: { type: String, default: '', maxlength: 8000 },
  analysis: { type: mongoose.Schema.Types.Mixed, default: null },
  plan: { type: mongoose.Schema.Types.Mixed, default: null },
  planRevision: { type: Number, default: 0 },
  planHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
  contentStats: { type: mongoose.Schema.Types.Mixed, default: null },
  approvedAt: { type: Date, default: null },
  approvedPlanRevision: { type: Number, default: null },
  error: { type: String, default: null },
  errorCode: { type: String, default: null },
  generations: { type: [mongoose.Schema.Types.Mixed], default: [] },
  jobId: { type: String, default: null },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  deletedAt: { type: Date, default: null }
}, { timestamps: true });

documentProjectSchema.index({ userId: 1, updatedAt: -1 });

module.exports = mongoose.models.DocumentProject || mongoose.model('DocumentProject', documentProjectSchema);
module.exports.STATUSES = STATUSES;
