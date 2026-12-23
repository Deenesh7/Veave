/**
 * Earlier edits, compacted. The prompt shows the last messages word for word; this adds one line for each older request that matters here
 * (it changed the same files, or it is among the newest) and the requests that failed since the last success. Requests are quoted, never
 * reworded, and what is not listed is counted.
 */
const GenerationJob = require('../../models/GenerationJob');
const tokenBudget = require('./tokenBudget');

const SHOWN = 2; // turns the prompt already shows word for word (its last 4 messages)
const LINES = 6;                       // the least that is always shown when the budget allows
// The share of the task's token allowance that older requests may use (the rest is code and rules); lines are added until it is spent.
const share = () => (Number(process.env.MEMORY_HISTORY_SHARE) > 0 ? Number(process.env.MEMORY_HISTORY_SHARE) : 0.03);
const short = (text, length = 160) => { const line = String(text || '').replace(/\s+/g, ' ').trim(); return line.length > length ? `${line.slice(0, length - 3)}...` : line; };

function earlierBlock({ history, targetPaths = [], failed = [], model = null, size = 'section' }) {
  const targets = new Set(targetPaths);
  const older = history.slice(SHOWN).filter((turn) => !turn.rulesOnly).map((turn, index) => ({ ...turn, index, related: (turn.changedPaths || []).some((path) => targets.has(path)) }));
  const ranked = [...older.filter((turn) => turn.related), ...older.filter((turn) => !turn.related)];
  const lineOf = (turn) => `- "${short(turn.instruction)}"${turn.changedPaths?.length ? ` (changed ${turn.changedPaths.slice(0, 4).join(', ')}${turn.changedPaths.length > 4 ? ` and ${turn.changedPaths.length - 4} more` : ''})` : ''}`;
  // As many as fit in the budget (Tamil and other scripts cost more tokens per character, which estimate() knows), never fewer than LINES.
  const allowed = Math.floor(tokenBudget.budgetFor({ model, size }).allowance * share());
  let used = 0; const chosen = [];
  for (const turn of ranked) { const cost = tokenBudget.estimate(lineOf(turn), { kind: 'prose', model }); if (chosen.length >= LINES && used + cost > allowed) break; used += cost; chosen.push(turn); }
  chosen.sort((a, b) => a.index - b.index);
  const lines = chosen.map(lineOf);
  if (older.length > chosen.length) lines.push(`- ${older.length - chosen.length} more earlier request(s), not listed.`);
  const parts = [];
  if (lines.length) parts.push(`EARLIER EDITS (already done, newest first; background only, do not redo them, and do not undo them unless asked):\n${lines.join('\n')}`);
  if (failed.length) parts.push(`ASKED BUT NOT DONE (these edits failed and changed nothing; background only, the current request decides what to do):\n${failed.map((text) => `- "${short(text)}"`).join('\n')}`);
  return parts.join('\n\n');
}

/** Requests that failed after the last edit that worked, newest first. */
async function failedSince(projectId, jobId) {
  const jobs = await GenerationJob.find({ projectId, type: 'modify', jobId: { $ne: jobId }, status: { $in: ['completed', 'failed', 'blocked'] } }).sort({ createdAt: -1 }).limit(4).select('status payload.prompt').lean();
  const end = jobs.findIndex((job) => job.status === 'completed');
  return [...new Set((end < 0 ? jobs : jobs.slice(0, end)).map((job) => job.payload?.prompt).filter(Boolean))].slice(0, 2);
}

module.exports = { earlierBlock, failedSince };
