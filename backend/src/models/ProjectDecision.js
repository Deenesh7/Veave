const mongoose = require('mongoose');

// A lasting instruction the user gave for a project ("never change the logo"). Only the user's own words are stored; nothing is inferred.
// A decision is never overwritten: it is replaced or revoked, and its history stays.
const projectDecisionSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  text: { type: String, required: true, maxlength: 600 },
  key: { type: String, required: true }, // the text without case and punctuation: the same rule is active once
  protective: { type: Boolean, default: false }, // "never change X", as opposed to "always use X"
  subjects: { type: [String], default: [] },
  about: { type: String, default: '', maxlength: 300 }, // the element that was selected when the user said "this"
  // What the model understood (see context/memoryOps.js). `text` stays the owner's own words; rules saved before this existed have none of these.
  meaning: { type: String, default: '', maxlength: 600 },     // the rule as one clear English sentence: what duplicate checks, ranking and compliance checks read
  language: { type: String, default: '', maxlength: 20 },
  polarity: { type: String, enum: ['requires', 'forbids', ''], default: '' },
  appliesTo: { type: String, default: '', maxlength: 300 },    // free text: what the rule concerns ("" = the whole project)
  confidence: { type: Number, default: null },
  rationale: { type: String, default: '', maxlength: 300 },
  relatedTo: { type: [mongoose.Schema.Types.ObjectId], default: [] },     // rules this one is about, without replacing them
  conflictsWith: { type: [mongoose.Schema.Types.ObjectId], default: [] }, // rules that stay in force although this one disagrees: the newer one wins where they differ
  status: { type: String, enum: ['active', 'replaced', 'revoked'], default: 'active' },
  version: { type: Number, default: 1 },
  source: {
    jobId: { type: String, default: null },
    conversationId: { type: String, default: null },
    projectRevision: { type: Number, default: null },
    route: { type: String, default: null }
  },
  replaces: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  replacedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  history: [{ _id: false, at: { type: Date, default: Date.now }, action: String, text: String, userId: mongoose.Schema.Types.ObjectId, jobId: String, words: String, rationale: String }]
}, { timestamps: true });

projectDecisionSchema.index({ projectId: 1, key: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
projectDecisionSchema.index({ projectId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('ProjectDecision', projectDecisionSchema);
