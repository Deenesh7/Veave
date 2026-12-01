const mongoose = require('mongoose');

// One row per call to OpenRouter, as OpenRouter answered it: the real model, the tokens and the cost it charged (USD).
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  model: { type: String, default: '', index: true },
  provider: { type: String, default: '' },          // the company that served it (as OpenRouter reports)
  generationId: { type: String, default: '' },      // OpenRouter's own id of the request ("gen-…")
  kind: { type: String, default: 'chat' },          // chat | image
  feature: { type: String, default: '' },           // what the user was doing (the job type, the route)
  inputTokens: { type: Number, default: 0 },
  outputTokens: { type: Number, default: 0 },
  totalTokens: { type: Number, default: 0 },
  cost: { type: Number, default: 0 },
  durationMs: { type: Number, default: 0 },
  ok: { type: Boolean, default: true }
}, { timestamps: { createdAt: true, updatedAt: false } });

schema.index({ createdAt: -1 });
schema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('OpenRouterCall', schema);
