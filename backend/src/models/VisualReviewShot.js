const mongoose = require('mongoose');

/**
 * A screenshot of an edit held for the owner's visual review (services/visual/review.js), kept here when S3 is not configured.
 * `expiresAt` is the review's retention (VISUAL_REVIEW_RETENTION_HOURS): MongoDB removes the picture after it (TTL index).
 */
const visualReviewShotSchema = new mongoose.Schema({
  jobId: { type: String, required: true, index: true },
  key: { type: String, required: true },
  contentType: { type: String, default: 'image/jpeg' },
  data: { type: Buffer, required: true },
  expiresAt: { type: Date, required: true }
}, { timestamps: true });

visualReviewShotSchema.index({ jobId: 1, key: 1 }, { unique: true });
visualReviewShotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('VisualReviewShot', visualReviewShotSchema);
