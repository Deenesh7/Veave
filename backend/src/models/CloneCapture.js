const mongoose = require('mongoose');

// One persisted website capture (deterministic cloning, WP1.1): METADATA ONLY. The capture itself (page HTML, stylesheets, screenshots,
// asset bytes, the manifest) lives in object storage (S3, or GridFS where S3 is not configured); see services/clone/capture/.
//
// Ownership: a capture belongs to the user who ran the clone job (userId, required) and to that job (jobId + revision). When a
// project is built from it, projectId names the project that references it.
//
// Expiry: expiresAt is the time after which an UNREFERENCED capture (no projectId) may be removed by the capture cleanup, which deletes
// the stored objects first and the record last. There is deliberately NO TTL index: MongoDB would delete the record and leave the
// stored objects behind with nothing pointing at them. A capture referenced by a project has no expiry (expiresAt null).
//
// Writing (WP1.6.2): one record per job revision (unique index), claimed atomically by one upload attempt at a time. The attempt that
// owns the record is storage.attemptId; every object it writes is under its own prefix captures/<captureId>/attempts/<attemptId>/, so
// two attempts never share an object. While writing, leaseExpiresAt is renewed; an attempt whose lease ran out (a crashed process) may
// be taken over by a retry, which records the old attempt in abandonedAttempts for the cleanup. Transitions are conditional updates
// on { status: 'writing', storage.attemptId }: writing -> complete, writing -> failed, and nothing else. A complete capture never changes.

const STATUSES = Object.freeze(['writing', 'complete', 'failed', 'abandoned']);
const PROVIDERS = Object.freeze(['s3', 'gridfs']);
const SHA256 = /^[a-f0-9]{64}$/;

const cloneCaptureSchema = new mongoose.Schema({
  captureId: { type: String, required: true, match: /^[A-Za-z0-9_.:-]{1,128}$/ },
  jobId: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  sourceUrl: { type: String, required: true },
  canonicalUrl: { type: String, default: null },
  schemaVersion: { type: Number, required: true, min: 1, validate: { validator: Number.isInteger, message: 'schemaVersion must be a whole number' } },
  revision: { type: Number, required: true, min: 0, default: 0, validate: { validator: Number.isInteger, message: 'revision must be a whole number' } },
  status: { type: String, required: true, enum: STATUSES, default: 'writing' },
  storage: {
    _id: false,
    provider: { type: String, required: true, enum: PROVIDERS },
    // The object-name prefix every object of the owning attempt is stored under: captures/<captureId>/attempts/<attemptId>/.
    prefix: { type: String, required: true, maxlength: 512 },
    // The upload attempt that owns the record (and wrote the stored objects of a complete capture).
    attemptId: { type: String, default: null, maxlength: 64 },
    // How many tries each object upload had when it was written (GridFS object ids are derived from the try number; see captureStorage).
    uploadAttempts: { type: Number, default: null, min: 1 },
    // GridFS only: the id of the stored manifest object (S3 objects are named by their key alone).
    manifestObjectId: { type: String, default: null, maxlength: 64 }
  },
  // While writing: until when the owning attempt holds the record. Cleared when the capture completes or fails.
  leaseExpiresAt: { type: Date, default: null },
  // Attempts that were taken over after their lease ran out: their objects (under their own prefix) are left for the cleanup.
  abandonedAttempts: {
    type: [new mongoose.Schema({ attemptId: String, prefix: String, provider: String, uploadAttempts: Number, at: Date }, { _id: false })],
    default: []
  },
  // Where the manifest is: "<provider>:<object name>", for example s3:captures/<captureId>/attempts/<attemptId>/manifest.json. A stored
  // manifest alone never makes a capture complete: only status "complete" on this record does.
  manifestRef: { type: String, default: null, maxlength: 1024 },
  manifestSha256: { type: String, default: null, match: SHA256 },
  // Uncompressed size of all parts (what CLONE_CAPTURE_MAX_BYTES limits) and the size actually stored after compression.
  totalBytes: { type: Number, default: 0, min: 0 },
  storedBytes: { type: Number, default: 0, min: 0 },
  pageCount: { type: Number, default: 0, min: 0 },
  contentHash: { type: String, default: null, match: SHA256 },
  selection: { type: [String], default: [] },
  completedAt: { type: Date, default: null },
  expiresAt: { type: Date, default: null },
  error: {
    type: new mongoose.Schema({ code: { type: String, maxlength: 120 }, message: { type: String, maxlength: 2000 }, cause: { type: String, maxlength: 200, default: null } }, { _id: false }),
    default: null
  },
  // Stored objects of a failed capture that could not be removed yet (object names only), for a later cleanup.
  cleanup: {
    type: new mongoose.Schema({ pendingKeys: { type: [String], default: [] }, error: { type: String, maxlength: 2000, default: null }, attemptedAt: { type: Date, default: null } }, { _id: false }),
    default: null
  }
}, { timestamps: true, versionKey: false });

// Only the lookups the capture store and the cleanup need, to keep writes cheap:
//   by capture id; by job (and revision: one record per revision of a job's capture); and the cleanup's scan of captures by status
//   and expiry. No index on contentHash: captures are not shared between jobs in this work package.
cloneCaptureSchema.index({ captureId: 1 }, { unique: true });
cloneCaptureSchema.index({ jobId: 1, revision: 1 }, { unique: true });
cloneCaptureSchema.index({ status: 1, expiresAt: 1 });

cloneCaptureSchema.pre('validate', function checkConsistency() {
  if (this.status === 'complete') {
    for (const field of ['manifestRef', 'manifestSha256', 'contentHash', 'completedAt']) {
      if (!this[field]) this.invalidate(field, `${field} is required for a complete capture`);
    }
  }
  if (!this.projectId && !this.expiresAt) this.invalidate('expiresAt', 'expiresAt is required while no project references the capture');
  if (this.status === 'failed' && !this.error?.code) this.invalidate('error', 'a failed capture records its error code');
});

const CloneCapture = mongoose.model('CloneCapture', cloneCaptureSchema);
CloneCapture.STATUSES = STATUSES;
CloneCapture.PROVIDERS = PROVIDERS;

module.exports = CloneCapture;
