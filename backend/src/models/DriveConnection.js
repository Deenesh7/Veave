const mongoose = require('mongoose');

// One user's Google Drive connection. The OAuth tokens are stored encrypted (AES-256-GCM, bound to the owner) and are never sent to the
// browser. The "Use Google Drive Media" choice lives here so it is remembered for every later generation, also while Drive is disconnected.
const driveConnectionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  status: { type: String, enum: ['connected', 'disconnected', 'needs-reconnect'], default: 'disconnected' },
  googleEmail: { type: String, default: '' },
  googleName: { type: String, default: '' },
  refreshTokenEnc: { type: String, default: '', select: false },
  accessTokenEnc: { type: String, default: '', select: false },
  accessTokenExpiresAt: { type: Date, default: null },
  scope: { type: String, default: '' },
  useDriveMedia: { type: Boolean, default: false },
  connectedAt: { type: Date, default: null },
  disconnectedAt: { type: Date, default: null },
  lastError: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('DriveConnection', driveConnectionSchema);
