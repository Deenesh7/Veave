/**
 * Image approval worker: the stage between "the research browser found pictures" and "the website is written".
 *
 *   prepare   the discovered pictures become review records (stored bytes, category, verification, recommended section) on the job
 *   wait      the job waits for the owner: approve a selection (with the website section of each), find more, regenerate, upload, or
 *             automatic approval. The wait is bounded (IMAGE_APPROVAL_TIMEOUT_MS): when it is not answered the validated pictures are approved.
 *   decide    the owner's decision (called by the API)
 * The job document is the only shared state, so a page reload (or another server process) shows exactly the same review, and the research
 * is never repeated when the owner comes back to it.
 */
const WebsiteJob = require('../../../models/GenerationJob');
const TemplateJob = require('../../../models/TemplateGenerationJob');
// The review lives on the job document of either flow: a Template Studio job (tjob_...) or a website generation job.
const GenerationJob = new Proxy({}, { get: (_, method) => (filter, ...rest) => (String(filter?.jobId || '').startsWith('tjob_') ? TemplateJob : WebsiteJob)[method](filter, ...rest) });
const JobImageAsset = require('../../../models/JobImageAsset');
const logger = require('../../../utils/logger');
const imageResearch = require('../research/imageResearch');

const timeoutMs = (env = process.env) => Number.parseInt(env.IMAGE_APPROVAL_TIMEOUT_MS, 10) || 15 * 60 * 1000;
const minRelevance = (env = process.env) => { const value = Number.parseFloat(env.IMAGE_AUTO_MIN_RELEVANCE); return Number.isFinite(value) ? value : 55; };
const pollMs = (env = process.env) => Number.parseInt(env.IMAGE_APPROVAL_POLL_MS, 10) || 1500;
const requestId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const sourcesOf = (records) => [...new Set(records.map((record) => record.sourcePage).filter(Boolean))].slice(0, 60);
const summaryOf = (records, rejected = []) => ({ valid: records.length, official: records.filter((record) => record.verification === 'official').length, thirdParty: records.filter((record) => record.verification === 'third-party').length, unverified: records.filter((record) => record.verification === 'unverified').length, rejected: rejected.slice(0, 40) });

/** Writes the review onto the job. Returns the stored state. */
async function prepare({ jobId, organization, officialUrl = '', discovered = [], selectedUrls = new Set(), rejected = [], mode = 'manual', env = process.env }) {
  const records = await imageResearch.buildRecords(jobId, discovered, { selectedUrls });
  // The review opens with a sensible selection: what the research chose, plus the validated pictures an automatic approval would take.
  const preselected = new Set(imageResearch.autoSelection(records, { minRelevance: minRelevance(env) }).map((item) => item.id));
  for (const record of records) if (preselected.has(record.id)) record.selected = true;
  const mappings = Object.fromEntries(records.filter((record) => record.selected).map((record) => [record.id, record.recommendedSection]));
  const state = {
    jobId, organization, officialUrl, state: records.length ? 'ready' : 'skipped', records, selected: Object.keys(mappings), mappings, sourceUrls: sourcesOf(records), validation: summaryOf(records, rejected),
    categories: imageResearch.CATEGORIES, sections: imageResearch.SECTION_OPTIONS, approval: { mode, status: records.length ? 'pending' : 'none', timeoutMs: timeoutMs(env) }, request: null, lastRequest: null,
    createdAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + timeoutMs(env)).toISOString(), version: 1
  };
  await GenerationJob.updateOne({ jobId }, { $set: { imageResearch: state } });
  return state;
}

const read = (jobId) => GenerationJob.findOne({ jobId }, { status: 1, imageResearch: 1, userId: 1 }).lean();

async function approveAuto(jobId, records, status) {
  const selected = imageResearch.autoSelection(records, { minRelevance: minRelevance() });
  const mappings = Object.fromEntries(selected.map((item) => [item.id, item.section]));
  await GenerationJob.updateOne({ jobId, 'imageResearch.state': { $in: ['ready', 'searching'] } }, { $set: { 'imageResearch.state': 'approved', 'imageResearch.selected': selected.map((item) => item.id), 'imageResearch.mappings': mappings, 'imageResearch.approval.status': status, 'imageResearch.approval.decidedAt': new Date().toISOString(), 'imageResearch.request': null } });
  return selected;
}

/** Applies a "find more" / "regenerate" request: runs the discovery, merges the new pictures, and puts the review back to ready. */
async function handleRequest({ jobId, request, current, discover, log }) {
  await GenerationJob.updateOne({ jobId }, { $set: { 'imageResearch.state': 'searching', 'imageResearch.request.status': 'running' } });
  let outcome = { message: '' };
  try {
    const regenerate = request.type === 'regenerate';
    const keep = regenerate ? current.records.filter((record) => record.origin === 'upload') : current.records;
    // Pictures the owner removed or already saw are not offered again (the browser is told which addresses are known).
    const exclude = [...current.records.map((record) => record.url).filter(Boolean), ...(current.removedUrls || [])];
    const found = await discover({ query: regenerate ? '' : request.query || '', exclude: regenerate ? (current.removedUrls || []) : exclude, regenerate });
    const fresh = await imageResearch.buildRecords(jobId, found.discovered, { selectedUrls: new Set(), existing: keep });
    const records = [...keep, ...fresh];
    const recommended = imageResearch.recommend(records);
    for (const record of records) if (!record.recommendedSection || fresh.includes(record)) record.recommendedSection = recommended[record.id];
    if (regenerate) await JobImageAsset.deleteMany({ jobId, imageId: { $nin: records.map((record) => record.id) } });
    const selected = (regenerate ? records.filter((record) => record.origin === 'upload') : records.filter((record) => (current.selected || []).includes(record.id))).map((record) => record.id);
    const mappings = Object.fromEntries(selected.map((id) => [id, (current.mappings || {})[id] || recommended[id]]));
    outcome = { message: fresh.length ? `${fresh.length} new picture${fresh.length === 1 ? '' : 's'} found.` : 'No new pictures were found.' };
    await GenerationJob.updateOne({ jobId }, { $set: { 'imageResearch.records': records, 'imageResearch.selected': selected, 'imageResearch.mappings': mappings, 'imageResearch.sourceUrls': sourcesOf(records), 'imageResearch.validation': summaryOf(records, found.rejected || []), 'imageResearch.state': 'ready', 'imageResearch.request': null, 'imageResearch.lastRequest': { id: request.id, type: request.type, status: 'done', message: outcome.message, at: new Date().toISOString() } } });
  } catch (error) {
    log?.warn(`image research request failed: ${error.message}`);
    await GenerationJob.updateOne({ jobId }, { $set: { 'imageResearch.state': 'ready', 'imageResearch.request': null, 'imageResearch.lastRequest': { id: request.id, type: request.type, status: 'failed', message: String(error.message).slice(0, 240), at: new Date().toISOString() } } });
  }
}

/**
 * Blocks until the review is approved (by the owner, automatically, or on timeout). Returns { selected: [{ id, section }], records, status }.
 * @param input { jobId, signal, mode, discover({ query, exclude, regenerate }) -> { discovered, rejected }, log, onWaiting() }
 */
async function wait({ jobId, signal, mode = 'manual', discover, log, env = process.env, onWaiting = () => {} }) {
  let doc = await read(jobId);
  if (!doc?.imageResearch || doc.imageResearch.state === 'skipped') return { selected: [], records: doc?.imageResearch?.records || [], status: 'skipped' };
  if (mode === 'auto') {
    const selected = await approveAuto(jobId, doc.imageResearch.records, 'auto-approved');
    return { selected, records: doc.imageResearch.records, status: 'auto-approved' };
  }
  onWaiting();
  const deadline = Date.parse(doc.imageResearch.deadlineAt) || Date.now() + timeoutMs(env);
  while (true) {
    signal?.throwIfAborted();
    try { doc = await read(jobId); } catch (error) {
      signal?.throwIfAborted();
      logger.warn(`Image review ${jobId}: database not reachable, retrying (${error.message})`);
      if (Date.now() > deadline + 60000) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      continue;
    }
    if (!doc || doc.status === 'cancelled') throw Object.assign(new Error('The job was cancelled.'), { name: 'AbortError' });
    const state = doc.imageResearch;
    if (state.state === 'approved') {
      const selected = (state.selected || []).map((id) => ({ id, section: state.mappings?.[id] || 'gallery' }));
      return { selected, records: state.records, status: state.approval?.status || 'approved', placeholders: state.placeholders || [] };
    }
    if (state.request && state.request.status !== 'running' && discover) { await handleRequest({ jobId, request: state.request, current: state, discover, log }); continue; }
    if (Date.now() > deadline) {
      const selected = await approveAuto(jobId, state.records, 'timed-out-auto-approved');
      return { selected, records: state.records, status: 'timed-out-auto-approved' };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs(env)));
  }
}

/* ---------------------------------------------------------- the owner's decisions (called by the API) ---------------------------------------------------------- */

const accessFor = (job, userId) => !job.userId || !userId || String(job.userId) === String(userId);

/**
 * @param action 'approve' | 'auto' | 'more' | 'regenerate' | 'remove' | 'select' | 'adjust' (fit, focal, section) | 'restore'
 * @returns {Promise<{ ok: boolean, code?: string, errors?: string[], state?: object }>}
 */
async function decide(jobId, userId, { action, selection = [], query = '', id = '', fit, focal, section, placeholders = [] } = {}) {
  const job = await read(jobId);
  if (!job || !job.imageResearch) return { ok: false, code: 'NOT_FOUND' };
  if (!accessFor(job, userId)) return { ok: false, code: 'FORBIDDEN' };
  const state = job.imageResearch;
  if (job.status !== 'processing' || state.state === 'approved') return { ok: false, code: 'NOT_WAITING' };
  if (state.state === 'searching' && action !== 'select') return { ok: false, code: 'BUSY' };
  if (action === 'approve') {
    const decision = imageResearch.normalizeDecision(state.records, selection);
    if (decision.errors.length) return { ok: false, code: 'INVALID', errors: decision.errors };
    const res = await GenerationJob.updateOne({ jobId, 'imageResearch.state': 'ready', 'imageResearch.request': null }, { $set: { 'imageResearch.state': 'approved', 'imageResearch.selected': decision.selected.map((item) => item.id), 'imageResearch.mappings': decision.mappings, 'imageResearch.approval.status': 'approved', 'imageResearch.approval.decidedAt': new Date().toISOString(), 'imageResearch.approval.by': userId ? String(userId) : null, 'imageResearch.placeholders': [...new Set((Array.isArray(placeholders) ? placeholders : []).filter((item) => imageResearch.SECTION_IDS.has(item)))] } });
    return res.modifiedCount ? { ok: true } : { ok: false, code: 'BUSY' };
  }
  if (action === 'auto') {
    const selected = await approveAuto(jobId, state.records, 'auto-approved');
    return { ok: true, selected };
  }
  if (action === 'select') {
    // Saves the owner's current selection and mapping without approving (so a reload shows the same choices).
    const decision = imageResearch.normalizeDecision(state.records, selection);
    await GenerationJob.updateOne({ jobId }, { $set: { 'imageResearch.selected': decision.selected.map((item) => item.id), 'imageResearch.mappings': decision.mappings } });
    // A picture moved to another kind of place is processed again for it (its frame and size change); the owner's own settings are kept.
    const { ROLE_OF_SECTION } = require('../images/processing/dimensions');
    for (const item of decision.selected) {
      const record = state.records.find((candidate) => candidate.id === item.id);
      if (!record || (ROLE_OF_SECTION[item.section] || 'content') === (ROLE_OF_SECTION[record.processed?.forSection] || 'content') && record.processed?.forSection) continue;
      try { await adjust(jobId, null, { id: item.id, section: item.section }); } catch { /* the next adjustment retries */ }
    }
    return { ok: true, errors: decision.errors };
  }
  if (action === 'adjust' || action === 'restore') return adjust(jobId, userId, { id, fit, focal, section, restore: action === 'restore' });
  if (action === 'more' || action === 'regenerate') {
    const res = await GenerationJob.updateOne({ jobId, 'imageResearch.state': 'ready', 'imageResearch.request': null }, { $set: { 'imageResearch.request': { id: requestId(), type: action, query: String(query || '').slice(0, 200), status: 'pending', at: new Date().toISOString() } } });
    return res.modifiedCount ? { ok: true } : { ok: false, code: 'BUSY' };
  }
  if (action === 'remove') {
    const record = state.records.find((item) => item.id === id);
    if (!record) return { ok: false, code: 'NOT_FOUND' };
    await GenerationJob.updateOne({ jobId }, { $pull: { 'imageResearch.records': { id } }, $addToSet: { 'imageResearch.removedUrls': record.url || `upload:${id}` }, $unset: { [`imageResearch.mappings.${id}`]: '' } });
    await GenerationJob.updateOne({ jobId }, { $pull: { 'imageResearch.selected': id } });
    return { ok: true };
  }
  return { ok: false, code: 'INVALID', errors: ['Unknown action.'] };
}

/** Adds a picture the owner uploaded during the review. */
async function addUpload(jobId, userId, { buffer, name, section }) {
  const job = await read(jobId);
  if (!job?.imageResearch) return { ok: false, code: 'NOT_FOUND' };
  if (!accessFor(job, userId)) return { ok: false, code: 'FORBIDDEN' };
  if (job.status !== 'processing' || job.imageResearch.state === 'approved') return { ok: false, code: 'NOT_WAITING' };
  let record;
  try { record = await imageResearch.recordFromUpload(jobId, buffer, { name, section, organization: job.imageResearch.organization }); } catch (error) { return { ok: false, code: 'INVALID', errors: [error.message] }; }
  if (job.imageResearch.records.some((item) => item.id === record.id)) return { ok: false, code: 'DUPLICATE', errors: ['This picture is already in the review.'] };
  await GenerationJob.updateOne({ jobId }, { $push: { 'imageResearch.records': record, 'imageResearch.selected': record.id }, $set: { [`imageResearch.mappings.${record.id}`]: record.recommendedSection } });
  return { ok: true, record };
}

/** The bytes of one picture, for the job's owner: the thumbnail, the processed picture, or the untouched original. */
async function previewBytes(jobId, imageId, { variant = 'thumb' } = {}) {
  const row = await JobImageAsset.findOne({ jobId, imageId }).lean();
  if (!row) return null;
  const pick = variant === 'original' ? { data: row.full, mime: row.mime } : (variant === 'processed' && row.processed ? { data: row.processed, mime: 'image/webp' } : { data: row.thumb, mime: 'image/webp' });
  let data = Buffer.from(pick.data.buffer || pick.data);
  let mime = pick.mime || 'image/webp';
  // A vector original is shown as a picture (rasterised), never served as a document that could carry scripts.
  if (/svg/.test(mime)) { data = await require('sharp')(data).png().toBuffer(); mime = 'image/png'; }
  return { mime, data };
}

/**
 * Changes how one picture is processed (its fit, its focal point, its section) or puts the automatic settings back. The original is not touched:
 * the processed picture is simply made again from it.
 */
async function adjust(jobId, userId, { id, fit, focal, section, restore = false }) {
  const job = await read(jobId);
  if (!job?.imageResearch) return { ok: false, code: 'NOT_FOUND' };
  if (!accessFor(job, userId)) return { ok: false, code: 'FORBIDDEN' };
  if (job.status !== 'processing' || job.imageResearch.state === 'approved') return { ok: false, code: 'NOT_WAITING' };
  const record = job.imageResearch.records.find((item) => item.id === id);
  if (!record) return { ok: false, code: 'NOT_FOUND' };
  const next = { fit: restore ? 'auto' : (['auto', 'cover', 'contain', 'pad'].includes(fit) ? fit : (record.fit || 'auto')), focal: restore ? null : (focal && Number.isFinite(Number(focal.x)) && Number.isFinite(Number(focal.y)) ? { x: Math.min(1, Math.max(0, Number(focal.x))), y: Math.min(1, Math.max(0, Number(focal.y))) } : (record.focal || null)) };
  const target = section && imageResearch.SECTION_IDS.has(section) ? section : (job.imageResearch.mappings?.[id] || record.recommendedSection);
  if (record.category === 'faculty' && imageResearch.NO_PEOPLE.has(target)) return { ok: false, code: 'INVALID', errors: ['A photograph of a person cannot be used for that section.'] };
  let updated;
  try { updated = await imageResearch.processRecord(jobId, record, { section: target, ...next }); } catch (error) { return { ok: false, code: 'INVALID', errors: [String(error.message).slice(0, 200)] }; }
  await GenerationJob.updateOne({ jobId }, { $set: { 'imageResearch.records.$[r].fit': updated.fit, 'imageResearch.records.$[r].focal': updated.focal, 'imageResearch.records.$[r].processed': updated.processed, ...(section ? { [`imageResearch.mappings.${id}`]: target } : {}) } }, { arrayFilters: [{ 'r.id': id }] });
  return { ok: true, processed: updated.processed };
}

module.exports = { prepare, wait, decide, adjust, addUpload, previewBytes, handleRequest, timeoutMs };
