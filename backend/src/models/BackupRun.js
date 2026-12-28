const mongoose = require('mongoose');

// One attempt to take a database backup (scheduled or manual), kept for the operator and for alerting. The backups themselves, and their
// manifests, live in S3: this record is history, not the source of truth (it would be lost with the database it describes).
const backupRunSchema = new mongoose.Schema({
  runId: { type: String, required: true, unique: true },
  backupId: { type: String, default: null, index: true },
  type: { type: String, enum: ['scheduled', 'manual', 'pre-restore'], required: true },
  status: { type: String, enum: ['RUNNING', 'VERIFIED', 'FAILED', 'SKIPPED'], required: true, index: true },
  attempts: { type: Number, default: 0 },
  host: { type: String, default: null },
  reason: { type: String, default: null }, // why a run was skipped
  error: { type: String, default: null },
  errorCode: { type: String, default: null },
  size: { type: Number, default: null },
  totalDocuments: { type: Number, default: null },
  durationMs: { type: Number, default: null },
  retention: { type: mongoose.Schema.Types.Mixed, default: undefined },
  startedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null }
}, { timestamps: true });

backupRunSchema.index({ status: 1, finishedAt: -1 });

module.exports = mongoose.models.BackupRun || mongoose.model('BackupRun', backupRunSchema);
