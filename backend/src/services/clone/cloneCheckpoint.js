const logger = require('../../utils/logger');

// A clone is built page by page. After each finished page the project's text files and the build bookkeeping are saved, so a job
// that is interrupted (restart, crash, closed laptop) continues after the last finished page instead of starting again.
// Nothing is trusted blindly on resume: binary files must be the same ones the fresh capture produced, otherwise the checkpoint is
// ignored and the clone is built from the start as before.

const MAX_BYTES = Math.max(1, Number.parseInt(process.env.CLONE_CHECKPOINT_MAX_BYTES, 10) || 12 * 1024 * 1024);

const isTextFile = (file) => Boolean(file) && typeof file.content === 'string' && (file.encoding || 'utf8') !== 'base64' && !file.isBinary && !file.blob;
const contentSize = (file) => {
  if (file.blob && Number.isFinite(file.blob.size)) return file.blob.size;
  if (Number.isFinite(file.size) && !file.content) return file.size;
  return file.encoding === 'base64' ? Buffer.byteLength(file.content || '', 'base64') : Buffer.byteLength(file.content || '', 'utf8');
};

/** The bookkeeping of a build in progress, as plain JSON. */
function packState({ sequentialStatus = [], skippedPaths = new Set(), unvalidatedPaths = new Set(), pageNotes = new Map(), successfulStagesByPath = new Map(), pageFocusFiles = new Map(), degradedStageCount = 0, mergeConflicts = 0 } = {}) {
  return JSON.stringify({
    sequentialStatus,
    skippedPaths: [...skippedPaths],
    unvalidatedPaths: [...unvalidatedPaths],
    pageNotes: [...pageNotes],
    successfulStagesByPath: [...successfulStagesByPath],
    pageFocusFiles: [...pageFocusFiles].map(([path, files]) => [path, [...files]]),
    degradedStageCount,
    mergeConflicts
  });
}

function unpackState(text) {
  const raw = JSON.parse(text || '{}');
  return {
    sequentialStatus: Array.isArray(raw.sequentialStatus) ? raw.sequentialStatus : [],
    skippedPaths: new Set(raw.skippedPaths || []),
    unvalidatedPaths: new Set(raw.unvalidatedPaths || []),
    pageNotes: new Map(raw.pageNotes || []),
    successfulStagesByPath: new Map(raw.successfulStagesByPath || []),
    pageFocusFiles: new Map((raw.pageFocusFiles || []).map(([path, files]) => [path, new Set(files)])),
    degradedStageCount: raw.degradedStageCount || 0,
    mergeConflicts: raw.mergeConflicts || 0
  };
}

/** The document to store for the current project files and bookkeeping, or null when it is too large to keep. */
function buildCheckpoint({ jobId, sourceUrl = '', files = [], doneQueues = [], state = {} }) {
  const textFiles = files.filter(isTextFile).map((file) => ({ path: file.path, content: file.content, ...(file.encoding ? { encoding: file.encoding } : {}) }));
  const bytes = textFiles.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'utf8'), 0);
  if (bytes > MAX_BYTES) return null;
  const binaryManifest = files.filter((file) => !isTextFile(file)).map((file) => ({ path: file.path, size: contentSize(file) }));
  return { jobId, sourceUrl, doneQueues: [...doneQueues], files: textFiles, binaryManifest, state: packState(state), bytes, updatedAt: new Date() };
}

/**
 * Puts a saved checkpoint onto the project files the fresh capture just produced.
 * Returns { ok: true, files, doneQueues, state } or { ok: false, reason }.
 */
function applyCheckpoint(freshFiles = [], checkpoint, { sourceUrl = '' } = {}) {
  if (!checkpoint) return { ok: false, reason: 'no checkpoint' };
  if (checkpoint.sourceUrl && sourceUrl && checkpoint.sourceUrl !== sourceUrl) return { ok: false, reason: 'the checkpoint is for another website' };
  const freshBinary = new Map(freshFiles.filter((file) => !isTextFile(file)).map((file) => [file.path, file]));
  for (const wanted of checkpoint.binaryManifest || []) {
    const have = freshBinary.get(wanted.path);
    if (!have) return { ok: false, reason: `the file ${wanted.path} is not in the new capture` };
    if (contentSize(have) !== wanted.size) return { ok: false, reason: `the file ${wanted.path} changed since the checkpoint` };
  }
  let state;
  try { state = unpackState(checkpoint.state); } catch (error) { return { ok: false, reason: `the saved state is unreadable (${error.message})` }; }
  const savedText = (checkpoint.files || []).map((file) => ({ path: file.path, content: file.content, ...(file.encoding ? { encoding: file.encoding } : {}) }));
  const savedPaths = new Set(savedText.map((file) => file.path));
  const files = [...freshFiles.filter((file) => !isTextFile(file) && !savedPaths.has(file.path)), ...savedText];
  return { ok: true, files, doneQueues: new Set(checkpoint.doneQueues || []), state };
}

/** Saves checkpoints one after another, so two pages that finish together never overwrite each other with older data. */
function createCheckpointWriter({ model, jobId, sourceUrl }) {
  let chain = Promise.resolve();
  return {
    save({ files, doneQueues, state }) {
      const doc = buildCheckpoint({ jobId, sourceUrl, files, doneQueues, state });
      if (!doc) {
        logger.warn(`Job ${jobId} checkpoint skipped: the project is larger than ${Math.round(MAX_BYTES / 1024 / 1024)} MB. The previous checkpoint is kept.`);
        return chain;
      }
      chain = chain.then(() => model.replaceOne({ jobId }, doc, { upsert: true }))
        .catch((error) => logger.warn(`Job ${jobId} checkpoint not saved: ${error.message}`));
      return chain;
    },
    flush: () => chain
  };
}

async function loadCheckpoint(model, jobId) {
  try { return await model.findOne({ jobId }).lean(); } catch (error) { logger.warn(`Job ${jobId} checkpoint not read: ${error.message}`); return null; }
}

async function clearCheckpoint(model, jobId) {
  try { await model.deleteOne({ jobId }); } catch (error) { logger.warn(`Job ${jobId} checkpoint not removed: ${error.message}`); }
}

module.exports = { buildCheckpoint, applyCheckpoint, packState, unpackState, createCheckpointWriter, loadCheckpoint, clearCheckpoint, isTextFile };
