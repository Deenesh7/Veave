/**
 * One entry of a project's unified history (services/history): a single write to the project's files, whoever made it (an AI job, a
 * manual save, the visual editor, Template Studio, a theme change, an upload, a restore, an undo or a redo).
 *
 * Lifecycle: `pending` is written before the project write, `committed` after it; `failed` when the write did not happen (a revision
 * conflict, an error, or recovery found no trace of it). The project write itself stores this transaction's id in
 * Project.lastTransactionId together with the new files and revision, which is how recovery tells a write that happened from one that
 * did not, even after later transactions changed the project again (a later transaction names this one as `prevTransactionId`).
 *
 * File contents are never copied here: every version of a file is a content-addressed object in storage (its sha256 is its name, and
 * such objects are never deleted), so a change keeps the blob reference and hash of the file before and after.
 */
const mongoose = require('mongoose');

const KINDS = [
  'ai_edit', 'manual_save', 'visual_edit', 'template_edit', 'theme', 'file_create', 'file_delete', 'file_rename', 'asset_upload',
  'asset_replace', 'site_change', 'visual_review', 'restore', 'import', 'undo', 'redo'
];
const STATUSES = ['pending', 'committed', 'failed'];

const versionSchema = new mongoose.Schema({
  sha256: { type: String, required: true },
  blob: { type: mongoose.Schema.Types.Mixed, required: true },
  encoding: { type: String, enum: ['utf8', 'base64'], default: 'utf8' },
  language: { type: String, default: 'plaintext' },
  size: { type: Number, default: 0 }
}, { _id: false });

const changeSchema = new mongoose.Schema({
  path: { type: String, required: true },          // where the file is after the change (for a delete: where it was)
  op: { type: String, enum: ['create', 'modify', 'delete', 'rename'], required: true },
  fromPath: { type: String, default: null },        // a rename: where the file was before
  before: { type: versionSchema, default: null },   // null for a create
  after: { type: versionSchema, default: null }     // null for a delete
}, { _id: false });

const transactionSchema = new mongoose.Schema({
  transactionId: { type: String, required: true, unique: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  kind: { type: String, enum: KINDS, required: true },
  label: { type: String, default: '' },
  status: { type: String, enum: STATUSES, default: 'pending' },
  failureReason: { type: String, default: null },
  baseRevision: { type: Number, required: true },
  resultRevision: { type: Number, default: null },
  // Project.lastTransactionId when this transaction was written: the chain recovery follows.
  prevTransactionId: { type: String, default: null },
  changes: { type: [changeSchema], default: [] },
  // Project fields other than files that this write set ({ name: value } before and after), e.g. the validation report.
  fields: { type: mongoose.Schema.Types.Mixed, default: null },
  revertsId: { type: String, default: null },      // an undo: the transaction it undid; a redo: the undo it reversed
  revertedById: { type: String, default: null },   // set once a committed undo (or redo) reversed this transaction
  idempotencyKey: { type: String, default: null },
  failedIdempotencyKey: { type: String, default: null }, // the key of a failed attempt, released so the same request can be retried
  jobId: { type: String, default: null },
  source: { type: String, default: null },          // which writer made it (route or service), for auditing
  meta: { type: mongoose.Schema.Types.Mixed, default: null },
  committedAt: { type: Date, default: null },
  rollingBack: { type: Boolean, default: false } // a rollback of this committed write is in progress (see projectHistory.rollbackTransaction)
}, { timestamps: true });

transactionSchema.index({ projectId: 1, status: 1, resultRevision: -1 });
transactionSchema.index({ projectId: 1, createdAt: -1 });
transactionSchema.index({ projectId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
transactionSchema.index({ projectId: 1, revertsId: 1 });
transactionSchema.index({ prevTransactionId: 1 });
transactionSchema.index({ status: 1, createdAt: 1 });
transactionSchema.index({ projectId: 1, jobId: 1 });

const ProjectTransaction = mongoose.model('ProjectTransaction', transactionSchema, 'project_transactions');
ProjectTransaction.KINDS = KINDS;
ProjectTransaction.STATUSES = STATUSES;
module.exports = ProjectTransaction;
