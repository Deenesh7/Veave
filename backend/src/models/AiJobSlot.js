/**
 * Atomic job admission (WP3 / F-AI3). A job can only start by holding its slot: `_id` is `<userId>` for a free account (one job at a
 * time, any lane) or `<userId>:<lane>` for a paid account (one job per lane). Inserting the document is the atomic step, so two
 * simultaneous starts cannot both pass; a slot whose job finished, failed or went stale is taken over with a compare-and-set on `holder`.
 */
const mongoose = require('mongoose');

const aiJobSlotSchema = new mongoose.Schema({
  _id: { type: String },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  holder: { type: String, required: true, index: true }, // the jobId holding the slot
  lane: { type: String, default: '' }
}, { timestamps: true, versionKey: false });

module.exports = mongoose.models.AiJobSlot || mongoose.model('AiJobSlot', aiJobSlotSchema);
