const mongoose = require('mongoose');

// The pictures of one image-research job (found by the research browser, or uploaded by the owner while reviewing them). The bytes are kept so
// the review screen can show a preview and the approved pictures can be saved into the website without downloading anything again.
const jobImageAssetSchema = new mongoose.Schema({
  jobId: { type: String, required: true, index: true },
  imageId: { type: String, required: true },
  mime: { type: String, default: 'image/webp' },
  thumb: { type: Buffer, required: true },
  // The ORIGINAL bytes exactly as they were found or uploaded (never changed, never re-encoded). Everything shown or built is derived from them.
  full: { type: Buffer, required: true },
  // The processed picture for the place it was approved for (a WebP preview of what the website will use), replaced whenever the settings change.
  processed: { type: Buffer, default: null },
  sha256: { type: String, default: '' },
  hash: { type: String, default: '' }
}, { timestamps: true });

jobImageAssetSchema.index({ jobId: 1, imageId: 1 }, { unique: true });
// Same lifetime as the generation job that owns them.
jobImageAssetSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

module.exports = mongoose.model('JobImageAsset', jobImageAssetSchema);
