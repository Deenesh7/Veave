const mongoose = require('mongoose');

// What a clone job has built so far, saved after every finished page so that a restart, a crash or a closed laptop
// resumes from the saved pages instead of page 1 (see services/clone/cloneCheckpoint.js). One document per job.
const cloneCheckpointSchema = new mongoose.Schema({
  jobId: { type: String, required: true, unique: true, index: true },
  sourceUrl: { type: String, default: '' },
  doneQueues: { type: [String], default: [] },
  // Text files only. Binary files (images, fonts) are rebuilt by the capture; `binaryManifest` proves they are the same ones.
  files: { type: [{ _id: false, path: String, content: String, encoding: { type: String, default: undefined } }], default: [] },
  binaryManifest: { type: [{ _id: false, path: String, size: Number }], default: [] },
  // JSON text: the page statuses and notes contain keys that MongoDB would reject as field names.
  state: { type: String, default: '{}' },
  bytes: { type: Number, default: 0 },
  updatedAt: { type: Date, default: Date.now, index: { expires: 60 * 60 * 24 * 7 } }
});

module.exports = mongoose.model('CloneCheckpoint', cloneCheckpointSchema);
