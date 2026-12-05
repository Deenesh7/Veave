const mongoose = require('mongoose');

// A PDF or PowerPoint file the owner added to ONE template site, and what was read out of it (text, tables, pictures, charts, per page or
// slide). The file and every extracted picture live in GridFS; this record keeps the structure and the progress of the reading job.
const STATUSES = ['queued', 'fetching', 'reading', 'extracting-text', 'extracting-images', 'processing-tables', 'understanding', 'ready', 'failed', 'cancelled'];

const templateDocumentSchema = new mongoose.Schema({
  siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'TemplateSite', default: null, index: true },
  // A document added on the Create page belongs to a document-to-website project instead of a template site (exactly one of the two is set).
  workflowId: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentProject', default: null, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, maxlength: 200 },
  format: { type: String, enum: ['pdf', 'pptx', 'ppt', 'docx', 'doc', 'xlsx', 'xls', 'image', 'html', 'web'], required: true },
  mime: { type: String, default: '' },
  size: { type: Number, default: 0 },
  sha256: { type: String, required: true },
  // Where it came from: a file the owner uploaded, or an address ({ type: 'url', url, finalUrl, contentType, options }).
  source: { type: mongoose.Schema.Types.Mixed, default: { type: 'upload' } },
  parentId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  children: { type: [mongoose.Schema.Types.Mixed], default: [] },
  extraction: { type: mongoose.Schema.Types.Mixed, default: null },
  log: { type: [mongoose.Schema.Types.Mixed], default: [] },
  fileId: { type: String, default: '' },
  status: { type: String, enum: STATUSES, default: 'queued', index: true },
  stage: { type: String, default: 'Waiting to start' },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  pageCount: { type: Number, default: 0 },
  pagesDone: { type: Number, default: 0 },
  error: { type: String, default: null },
  errorCode: { type: String, default: null },
  attempts: { type: Number, default: 0 },
  cancelRequested: { type: Boolean, default: false },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  overview: { type: mongoose.Schema.Types.Mixed, default: null },
  pages: { type: [mongoose.Schema.Types.Mixed], default: [] },
  images: { type: [mongoose.Schema.Types.Mixed], default: [] },
  warnings: { type: [String], default: [] },
  deletedAt: { type: Date, default: null }
}, { timestamps: true });

templateDocumentSchema.index({ siteId: 1, sha256: 1 });

module.exports = mongoose.models.TemplateDocument || mongoose.model('TemplateDocument', templateDocumentSchema);
module.exports.STATUSES = STATUSES;
