/**
 * PDF-to-website projects: upload documents, read them (existing extraction engines), analyse them, plan the website, let the owner review
 * and approve the plan, and only then generate. Everything is stored on DocumentProject (and TemplateDocument for the documents), so an
 * unfinished project can be reopened and continues from the last stage that succeeded.
 *
 * The approval rule is enforced here, not in the browser: assertApproved() is the only door to generation, and a plan that was edited after it
 * was approved is no longer approved.
 */
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const DocumentProject = require('../../models/DocumentProject');
const TemplateDocument = require('../../models/TemplateDocument');
const documents = require('../templateSites/documents/documentService');
const store = require('../templateSites/documents/documentStore');
const contentIndex = require('./contentIndex');
const validator = require('./planValidator');
const ai = require('./documentAI');
const adapter = require('./generationAdapter');
const logger = require('../../utils/logger');
const { ValidationError, NotFoundError, ConflictError } = require('../../utils/errors');

const MAX_DOCUMENTS = Number.parseInt(process.env.DOCPROJECT_MAX_DOCUMENTS, 10) || 5;
const MAX_TOTAL_PAGES = Number.parseInt(process.env.DOCPROJECT_MAX_PAGES, 10) || 400;
const WAIT_MS = Number.parseInt(process.env.DOCPROJECT_WAIT_MS, 10) || 45 * 60 * 1000;
const STALE_MS = 90 * 1000;
const HISTORY_KEEP = 20;
const BUSY = ['extracting', 'analyzing', 'planning'];
const MUTABLE = ['draft', 'extracting', 'analyzing', 'planning', 'plan_ready', 'approved', 'completed', 'failed', 'cancelled'];

const active = new Map(); // projectId -> AbortController (pipelines running in THIS process)
const idOf = (user) => String(user?._id || user?.id || user || '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (value, max) => String(value ?? '').trim().slice(0, max);

function requireUser(user) {
  const id = idOf(user);
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('Sign in to use PDF to Website.');
  return id;
}

async function load(user, id, { allowDeleted = false } = {}) {
  const userId = requireUser(user);
  if (!mongoose.isValidObjectId(id)) throw new NotFoundError('Project');
  const project = await DocumentProject.findOne({ _id: id, userId, ...(allowDeleted ? {} : { deletedAt: null }) });
  if (!project) throw new NotFoundError('Project');
  // A run that stopped (the server restarted) is shown as failed, so it can be retried instead of looking busy forever.
  if (BUSY.includes(project.status) && !active.has(String(project._id)) && Date.now() - new Date(project.updatedAt).getTime() > STALE_MS) {
    project.status = 'failed'; project.errorCode = 'INTERRUPTED'; project.error = 'The work was interrupted (the server restarted). Continue to pick up where it stopped.'; project.stage = 'Interrupted';
    await project.save();
  }
  return project;
}

const set = (project, fields) => DocumentProject.updateOne({ _id: project._id }, { $set: fields }).catch((error) => logger.warn(`DocumentProject ${project._id} update failed: ${error.message}`));

/* -------------------------------------------------------------------------------------------- presenting */

function presentDocument(doc, scannedPages = 0) {
  return {
    id: String(doc._id), name: doc.name, format: doc.format, size: doc.size, status: doc.status, stage: doc.stage, progress: doc.progress, pageCount: doc.pageCount, pagesDone: doc.pagesDone,
    error: doc.error || null, errorCode: doc.errorCode || null, warnings: doc.warnings || [], imageCount: (doc.images || []).length, scannedPages,
    done: documents.TERMINAL.includes(doc.status), createdAt: doc.createdAt
  };
}

function present(project, docs = [], scanned = new Map()) {
  const { planHistory, approvedPlan, ...rest } = project.toObject ? project.toObject() : project;
  return {
    ...rest, id: String(project._id), _id: undefined, userId: undefined, __v: undefined,
    documents: docs.map((doc) => presentDocument(doc, scanned.get(String(doc._id)) || 0)),
    planHistory: (planHistory || []).map(({ plan, ...entry }) => entry),
    approved: isApproved(project),
    canGenerate: isApproved(project) && !['generating'].includes(project.status),
    hasApprovedPlan: Boolean(approvedPlan)
  };
}

const docsOf = (projectId) => TemplateDocument.find({ workflowId: projectId, deletedAt: null }).select('-pages -log -images.fileId').sort({ createdAt: 1, _id: 1 });

async function summarise(project) {
  const docs = await docsOf(project._id).lean();
  const withScans = await TemplateDocument.find({ workflowId: project._id, deletedAt: null }).select('pages.scanned').lean();
  const scanned = new Map(withScans.map((doc) => [String(doc._id), (doc.pages || []).filter((page) => page.scanned).length]));
  return present(project, docs, scanned);
}

/* -------------------------------------------------------------------------------------------- projects */

async function create(user, { title, instructions, designSystem, paletteId, customTokens, model, prompt } = {}) {
  const userId = requireUser(user);
  const project = await DocumentProject.create({
    userId, title: clip(title, 160) || 'Untitled website', instructions: clip(instructions, 8000), prompt: clip(prompt, 8000), designSystem: clip(designSystem, 80) || 'Modern',
    paletteId: paletteId || null, customTokens: customTokens && typeof customTokens === 'object' ? customTokens : null, model: clip(model, 80) || 'Veave AI', status: 'draft', stage: 'Add a PDF or PowerPoint file to begin'
  });
  return summarise(project);
}

async function list(user) {
  const userId = requireUser(user);
  const projects = await DocumentProject.find({ userId, deletedAt: null }).select('title status stage planRevision approvedPlanRevision projectId createdAt updatedAt error').sort({ updatedAt: -1 }).limit(100).lean();
  return projects.map((project) => ({ id: String(project._id), title: project.title, status: project.status, stage: project.stage, planRevision: project.planRevision, approved: project.approvedPlanRevision != null && project.approvedPlanRevision === project.planRevision && project.status === 'approved', projectId: project.projectId ? String(project.projectId) : null, error: project.error, createdAt: project.createdAt, updatedAt: project.updatedAt }));
}

async function get(user, id) {
  const project = await syncGeneration(await load(user, id));
  const summary = await summarise(project);
  return project.status === 'generating' || project.jobId ? { ...summary, generation: await generationProgress(project) } : summary;
}

async function update(user, id, { title, instructions, designSystem, paletteId, customTokens, model } = {}) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Wait until it finishes.', 'PROJECT_BUSY');
  const fields = {};
  if (title !== undefined) fields.title = clip(title, 160) || project.title;
  if (designSystem !== undefined) fields.designSystem = clip(designSystem, 80) || 'Modern';
  if (paletteId !== undefined) fields.paletteId = paletteId || null;
  if (customTokens !== undefined) fields.customTokens = customTokens && typeof customTokens === 'object' ? customTokens : null;
  if (model !== undefined) fields.model = clip(model, 80) || 'Veave AI';
  if (instructions !== undefined) fields.instructions = clip(instructions, 8000);
  const changesApproved = ['instructions', 'designSystem', 'paletteId', 'customTokens'].some((key) => fields[key] !== undefined && JSON.stringify(fields[key]) !== JSON.stringify(project[key]));
  if (changesApproved && project.approvedAt) Object.assign(fields, unapprove(project, 'The instructions or design changed after the plan was approved.'));
  await DocumentProject.updateOne({ _id: project._id }, { $set: fields });
  return get(user, id);
}

async function remove(user, id) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Cancel it first.', 'PROJECT_BUSY');
  active.get(String(project._id))?.abort();
  const docs = await TemplateDocument.find({ workflowId: project._id }).lean();
  for (const doc of docs) await documents.removeDocument(await TemplateDocument.findById(doc._id)).catch(() => {});
  await DocumentProject.updateOne({ _id: project._id }, { $set: { deletedAt: new Date() } });
  return { removed: true };
}

/* -------------------------------------------------------------------------------------------- documents */

/** What the documents had when the analysis was made: a change in any of them makes the analysis and plan stale. */
async function contentHashOf(projectId) {
  const docs = await TemplateDocument.find({ workflowId: projectId, deletedAt: null }).select('sha256 attempts').sort({ sha256: 1 }).lean();
  return crypto.createHash('sha256').update(docs.map((doc) => `${doc.sha256}:${doc.attempts || 0}`).join('|')).digest('hex');
}

/** Documents changed: the plan made from the old documents is kept in the history, but nothing from it stays approved. */
function resetContent(project, reason) {
  const fields = { ...unapprove(project), analysis: null, plan: null, planIssues: [], contentHash: null, contentStats: null, status: 'draft', stage: reason || 'Documents changed', error: null, errorCode: null };
  if (project.plan) fields.planHistory = [...(project.planHistory || []), historyEntry(project, 'removed', 'The plan was discarded because the documents changed.')].slice(-HISTORY_KEEP);
  return fields;
}

function unapprove(project, note) {
  if (!project.approvedAt && project.approvedPlanRevision == null) return {};
  return { approvedAt: null, approvedPlanRevision: null, approvedPlan: null, approvedHash: null, approvedInstructions: '', ...(project.status === 'approved' ? { status: 'plan_ready', stage: note || 'The plan changed and needs approval again' } : {}) };
}

async function addDocument(user, id, { buffer, name, deps = {} }) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Wait until it finishes.', 'PROJECT_BUSY');
  const existing = await TemplateDocument.countDocuments({ workflowId: project._id, deletedAt: null });
  const { doc, reused } = await (async () => {
    // The same file is one document; a sixth different file is refused.
    if (existing >= MAX_DOCUMENTS) {
      const probe = crypto.createHash('sha256').update(buffer || Buffer.alloc(0)).digest('hex');
      const same = await TemplateDocument.findOne({ workflowId: project._id, sha256: probe, deletedAt: null });
      if (!same) throw new ValidationError(`A project can use up to ${MAX_DOCUMENTS} files.`);
    }
    return documents.ingestForWorkflow({ userId: project.userId, workflowId: project._id, buffer, name, deps: { ...deps } });
  })();
  if (!['pdf', 'pptx'].includes(doc.format)) { await documents.removeDocument(doc).catch(() => {}); throw new ValidationError('Only PDF or PowerPoint (.pptx) files can be used here.'); }
  if (!reused) await DocumentProject.updateOne({ _id: project._id }, { $set: { ...resetContent(project, 'Reading the new document'), status: 'extracting' } });
  return { document: presentDocument(doc), reused, project: await get(user, id) };
}

async function ownedDocument(project, docId) {
  if (!mongoose.isValidObjectId(docId)) throw new NotFoundError('Document');
  const doc = await TemplateDocument.findOne({ _id: docId, workflowId: project._id, deletedAt: null });
  if (!doc) throw new NotFoundError('Document');
  return documents.settleStale(doc);
}

async function removeDocument(user, id, docId) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Wait until it finishes.', 'PROJECT_BUSY');
  const doc = await ownedDocument(project, docId);
  await documents.removeDocument(doc);
  const left = await TemplateDocument.countDocuments({ workflowId: project._id, deletedAt: null });
  await DocumentProject.updateOne({ _id: project._id }, { $set: { ...resetContent(project, left ? 'A document was removed' : 'Add a PDF or PowerPoint file to begin'), status: left ? 'extracting' : 'draft' } });
  return get(user, id);
}

async function retryDocument(user, id, docId, { deps = {} } = {}) {
  const project = await load(user, id);
  const doc = await ownedDocument(project, docId);
  await documents.retryDocument(doc, deps);
  await DocumentProject.updateOne({ _id: project._id }, { $set: { status: 'extracting', stage: 'Reading the document again', error: null, errorCode: null } });
  return get(user, id);
}

async function cancelDocument(user, id, docId) {
  const project = await load(user, id);
  await documents.cancelDocument(await ownedDocument(project, docId));
  return get(user, id);
}

/** Bytes of a stored picture, or of the page picture, of one document of the project. */
async function assetOf(user, id, docId, key) {
  const project = await load(user, id);
  const doc = await ownedDocument(project, docId);
  if (key === 'original') return { buffer: await store.read(doc.fileId), mime: doc.mime, name: doc.name };
  if (/^page-\d+$/.test(key)) {
    const page = (doc.pages || []).find((entry) => entry.number === Number(key.slice(5)));
    if (!page?.previewId) throw new NotFoundError('File');
    return { buffer: await store.read(page.previewId), mime: page.previewMime || 'image/jpeg', name: `${key}.jpg` };
  }
  if (/^img-\d+$/.test(key)) {
    const got = await documents.imageBytes(doc, key);
    if (!got) throw new NotFoundError('File');
    return { buffer: got.buffer, mime: got.record.mime || 'image/png', name: `${key}.${(got.record.mime || 'image/png').split('/')[1]}` };
  }
  throw new NotFoundError('File');
}

/* -------------------------------------------------------------------------------------------- content for review */

const unitOf = (index, doc) => (index.documents.find((entry) => entry.index === doc)?.format === 'pptx' ? 'slide' : 'page');

/** The extracted content the review screen shows next to the plan: every item with its words, every picture with where it came from. */
async function content(user, id) {
  const project = await load(user, id);
  const index = await contentIndex.build(project._id);
  const docs = index.documents;
  return {
    stats: index.stats, documents: docs,
    pages: index.pages.map((page) => ({ document: page.doc, unit: unitOf(index, page.doc), number: page.number, title: page.title, scanned: page.scanned, itemIds: page.itemIds.filter((itemId) => index.items.get(itemId)?.covered) })),
    items: Object.fromEntries([...index.items.values()].filter((item) => item.covered).map((item) => [item.id, { unit: unitOf(index, item.doc), id: item.id, type: item.type, level: item.level, page: item.page, document: item.doc, text: item.text.slice(0, 1500), rows: item.rows ? item.rows.slice(0, 40) : null, listItems: item.listItems ? item.listItems.slice(0, 60) : null, unverified: item.flags.includes('needs-review') }])),
    images: Object.fromEntries([...index.images.values()].map((image) => [image.id, { unit: unitOf(index, image.doc), id: image.id, document: image.doc, localId: image.local, page: image.pages[0] ?? null, width: image.width, height: image.height, mime: image.mime, caption: image.caption, alt: image.alt || image.description, unsuitable: image.unsuitable, duplicateOf: image.duplicateOf, documentId: docs.find((entry) => entry.index === image.doc)?.id }]))
  };
}

/* -------------------------------------------------------------------------------------------- the pipeline */

function historyEntry(project, source, summary, plan = project.plan) {
  return { revision: project.planRevision, at: new Date(), source, summary: clip(summary, 300), hash: plan ? validator.hashOf(plan, project.instructions) : null, plan: plan || null };
}

class Stop extends Error { constructor(code, message) { super(message); this.code = code; } }

async function waitForDocuments(project, signal) {
  const started = Date.now();
  for (;;) {
    if (signal.aborted) throw new Stop('CANCELLED', 'Cancelled');
    const docs = await TemplateDocument.find({ workflowId: project._id, deletedAt: null }).select('-pages -images -log');
    if (!docs.length) throw new Stop('NO_DOCUMENT', 'Add a PDF or PowerPoint file first.');
    for (const doc of docs) await documents.settleStale(doc);
    const fresh = await TemplateDocument.find({ workflowId: project._id, deletedAt: null }).select('-pages -images -log').lean();
    const failed = fresh.filter((doc) => ['failed', 'cancelled'].includes(doc.status));
    if (failed.length) throw new Stop('DOCUMENT_FAILED', `${failed.map((doc) => `"${doc.name}"`).join(', ')} could not be read: ${failed[0].error || failed[0].stage}. Retry or remove it.`);
    const pending = fresh.filter((doc) => !documents.TERMINAL.includes(doc.status));
    if (!pending.length) return fresh;
    const done = fresh.reduce((sum, doc) => sum + (doc.progress || 0), 0) / fresh.length;
    await set(project, { stage: `Reading the document${fresh.length > 1 ? 's' : ''}: ${pending[0].stage || 'working'} (${Math.round(done)}%)`, status: 'extracting' });
    if (Date.now() - started > WAIT_MS) throw new Stop('READ_TIMEOUT', 'Reading the documents took too long.');
    await sleep(Number.parseInt(process.env.DOCPROJECT_POLL_MS, 10) || 1000);
  }
}

/**
 * Runs the stages that are missing: read -> analyse -> plan. A stage that already succeeded for the same documents is not repeated.
 * `regenerate` forces a new plan (from the current one and the owner's words); `feedback` is what the owner wants changed.
 */
async function pipeline(projectId, { regenerate = false, feedback = '', deps = {} } = {}) {
  const key = String(projectId);
  const controller = new AbortController();
  active.set(key, controller);
  const beat = setInterval(() => { DocumentProject.updateOne({ _id: projectId }, { $set: { updatedAt: new Date() } }, { timestamps: false }).catch(() => {}); }, 15000);
  beat.unref?.();
  const fail = async (error) => {
    const code = controller.signal.aborted ? 'CANCELLED' : (error?.code || 'FAILED');
    const message = code === 'CANCELLED' ? 'Cancelled' : String(error?.message || 'The work failed.').slice(0, 400);
    logger.warn(`DocumentProject ${key} stopped: ${code} ${message}`);
    await DocumentProject.updateOne({ _id: projectId }, { $set: { status: code === 'CANCELLED' ? 'cancelled' : 'failed', errorCode: code, error: message, stage: code === 'CANCELLED' ? 'Cancelled' : 'Stopped: needs your attention' } });
  };
  try {
    let project = await DocumentProject.findById(projectId);
    await set(project, { status: 'extracting', stage: 'Reading the documents', error: null, errorCode: null });
    await waitForDocuments(project, controller.signal);
    const index = await contentIndex.build(project._id);
    if (index.pages.length > MAX_TOTAL_PAGES) throw new Stop('TOO_LARGE', `The documents have ${index.pages.length} pages; the limit for one website is ${MAX_TOTAL_PAGES}.`);
    if (!index.stats.coverableItems) throw new Stop('NO_CONTENT', 'No readable text was found in the documents. If they are scans, the text could not be recognised.');
    const hash = await contentHashOf(project._id);
    project = await DocumentProject.findById(projectId);
    const sameDocuments = project.contentHash === hash;
    await set(project, { contentStats: index.stats });

    let analysis = project.analysis;
    if (!analysis || !sameDocuments) {
      await set(project, { status: 'analyzing', stage: 'Understanding the document content' });
      analysis = await ai.analyse({ index, instructions: project.instructions, deps, signal: controller.signal });
      await set(project, { analysis, contentHash: hash });
    }

    if (project.plan && !regenerate && sameDocuments) {
      await set(project, { status: project.approvedAt ? 'approved' : 'plan_ready', stage: 'Plan ready for your review' });
      return;
    }
    project = await DocumentProject.findById(projectId);
    await set(project, { status: 'planning', stage: project.plan ? 'Revising the website plan' : 'Planning the website' });
    const result = await ai.plan({ index, analysis, instructions: project.instructions, design: { designSystem: project.designSystem, customTokens: project.customTokens }, previous: project.plan && regenerate ? stripDerived(project.plan) : null, feedback, deps, signal: controller.signal });
    project = await DocumentProject.findById(projectId);
    const revision = project.planRevision + 1;
    const next = { ...project.toObject(), plan: result.plan, planRevision: revision };
    await DocumentProject.updateOne({ _id: projectId }, { $set: {
      plan: result.plan, planIssues: result.issues, planRevision: revision, status: 'plan_ready', stage: result.approvable ? 'Plan ready for your review' : 'Plan ready: some things need fixing before approval', error: null, errorCode: null,
      planHistory: [...(project.planHistory || []), historyEntry(next, regenerate ? 'regenerated' : 'ai', feedback ? `Revised: ${feedback}` : 'Plan written by the AI', result.plan)].slice(-HISTORY_KEEP), ...unapprove(project)
    } });
  } catch (error) {
    await fail(error);
  } finally {
    clearInterval(beat);
    active.delete(key);
  }
}

const stripDerived = (plan) => { const { coverage, traceability, imageMap, unplacedImages, ...core } = plan || {}; return core; };

/** Starts (or continues) the work in the background and returns at once; the screen follows the project's status. */
async function process_(user, id, { regenerate = false, feedback = '', deps = {} } = {}) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated.', 'PROJECT_BUSY');
  if (active.has(String(project._id))) return get(user, id);
  const count = await TemplateDocument.countDocuments({ workflowId: project._id, deletedAt: null });
  if (!count) throw new ValidationError('Add a PDF or PowerPoint file first.');
  if (regenerate && !project.plan) regenerate = false;
  // WP3: the document analysis and the plan are paid AI work: the credits are held now (a refusal reaches the user before the 202),
  // charged for the real usage when the work ends well, and returned when it fails or is cancelled.
  const billedRun = await require('../billing/billingService').holdThenRun({
    ref: `doc:${project._id}:${crypto.randomUUID()}`, userId: user._id || user.id, projectId: null, operation: 'document-processing',
    credits: require('../billing/billingService').estimateCredits(require('../../config/billingConfig').operationSettings('document-processing').tokens), budget: 'build'
  });
  await DocumentProject.updateOne({ _id: project._id }, { $set: { status: 'extracting', stage: 'Starting', error: null, errorCode: null } });
  setImmediate(() => {
    billedRun(async () => {
      await pipeline(project._id, { regenerate, feedback: clip(feedback, 4000), deps });
      const after = await DocumentProject.findById(project._id).select('status errorCode').lean();
      if (['failed', 'cancelled'].includes(after?.status)) throw Object.assign(new Error(`document work ${after.status}`), { code: after.errorCode || 'FAILED' });
    }).catch((error) => { if (!['FAILED', 'CANCELLED'].includes(error?.code) && !/document work/.test(error?.message || '')) logger.error(`DocumentProject pipeline crashed: ${error.stack || error.message}`); });
  });
  return get(user, id);
}

async function cancel(user, id) {
  const project = await load(user, id);
  const controller = active.get(String(project._id));
  if (controller) controller.abort();
  else if (BUSY.includes(project.status)) await DocumentProject.updateOne({ _id: project._id }, { $set: { status: 'cancelled', stage: 'Cancelled' } });
  return get(user, id);
}

/* -------------------------------------------------------------------------------------------- the plan: edit and approve */

async function savePlan(project, rawPlan, { source, summary }) {
  const index = await contentIndex.build(project._id);
  const result = validator.validate(rawPlan, index);
  const revision = project.planRevision + 1;
  const next = { ...project.toObject(), plan: result.plan, planRevision: revision };
  await DocumentProject.updateOne({ _id: project._id }, { $set: {
    plan: result.plan, planIssues: result.issues, planRevision: revision, status: 'plan_ready', stage: result.approvable ? 'Plan updated: review and approve' : 'Plan updated: some things need fixing before approval',
    planHistory: [...(project.planHistory || []), historyEntry(next, source, summary, result.plan)].slice(-HISTORY_KEEP), ...unapprove(project)
  } });
  return result;
}

/** The owner's edits. `baseRevision` must be the revision the owner was looking at, so two editors never overwrite each other silently. */
async function updatePlan(user, id, { plan, baseRevision, summary } = {}) {
  const project = await load(user, id);
  if (!project.plan) throw new ConflictError('There is no plan to edit yet.', 'NO_PLAN');
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Wait until it finishes.', 'PROJECT_BUSY');
  if (BUSY.includes(project.status)) throw new ConflictError('The plan is being written. Wait until it is ready.', 'PROJECT_BUSY');
  if (baseRevision !== undefined && Number(baseRevision) !== project.planRevision) throw new ConflictError('The plan was changed somewhere else. Reload it and edit again.', 'PLAN_REVISION_CONFLICT', { current: project.planRevision });
  if (!plan || typeof plan !== 'object') throw new ValidationError('Send the plan to save.');
  await savePlan(project, plan, { source: 'user', summary: summary || 'Edited by the owner' });
  return get(user, id);
}

/** The owner adds requirements after seeing the plan. Saved at once; they change what the approved plan means, so approval is withdrawn. */
async function addInstructions(user, id, { text, apply = false } = {}) {
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is being generated. Wait until it finishes.', 'PROJECT_BUSY');
  const added = clip(text, 4000);
  if (!added) throw new ValidationError('Write the instruction to add.');
  const merged = clip(`${project.instructions ? `${project.instructions}\n` : ''}${added}`, 8000);
  await DocumentProject.updateOne({ _id: project._id }, { $set: { instructions: merged, ...unapprove(project, 'Instructions were added: approve the plan again') } });
  if (apply && project.plan) return process_(user, id, { regenerate: true, feedback: added });
  return get(user, id);
}

/** Finds a place for every usable picture the plan left out (a plan made before the pictures were checked, or edited since). One AI call; the result needs approval again. */
async function placeRemainingPictures(user, id, { deps = {} } = {}) {
  const project = await load(user, id);
  if (!project.plan) throw new ConflictError('There is no plan yet.', 'NO_PLAN');
  if (BUSY.includes(project.status) || project.status === 'generating') throw new ConflictError('Wait until the current work finishes.', 'PROJECT_BUSY');
  const index = await contentIndex.build(project._id);
  const raw = stripDerived(project.plan);
  const completed = await ai.completeImages({ rawPlan: raw, index, deps });
  if (JSON.stringify(completed) !== JSON.stringify(raw)) await savePlan(project, completed, { source: 'ai', summary: 'Pictures that were not placed were given a place' });
  return get(user, id);
}

async function regeneratePlan(user, id, { feedback = '', deps = {} } = {}) {
  return process_(user, id, { regenerate: true, feedback, deps });
}

/** Approve the plan the owner is looking at. The revision must be the current one, and the plan must have no errors. */
async function approve(user, id, { revision } = {}) {
  const project = await load(user, id);
  if (BUSY.includes(project.status) || project.status === 'generating') throw new ConflictError('The plan is not ready.', 'PROJECT_BUSY');
  if (!project.plan) throw new ConflictError('There is no plan to approve.', 'NO_PLAN');
  if (revision === undefined || Number(revision) !== project.planRevision) throw new ConflictError('The plan changed. Review the latest version and approve it.', 'PLAN_REVISION_CONFLICT', { current: project.planRevision });
  const index = await contentIndex.build(project._id);
  const checked = validator.validate(stripDerived(project.plan), index);
  if (!checked.approvable) throw new ConflictError(`The plan has ${checked.errors.length} problem(s) to fix before it can be approved: ${checked.errors.slice(0, 3).map((issue) => issue.message).join(' ')}`, 'PLAN_INVALID', { issues: checked.errors });
  const hash = validator.hashOf(checked.plan, project.instructions);
  await DocumentProject.updateOne({ _id: project._id }, { $set: {
    status: 'approved', stage: 'Plan approved', approvedAt: new Date(), approvedPlanRevision: project.planRevision, approvedPlan: checked.plan, approvedInstructions: project.instructions, approvedHash: hash, planIssues: checked.issues, error: null, errorCode: null
  } });
  return get(user, id);
}

const APPROVED_STATUSES = ['approved', 'generating', 'completed'];
function isApproved(project) {
  if (!project || !APPROVED_STATUSES.includes(project.status) || !project.approvedAt || !project.approvedPlan) return false;
  if (project.approvedPlanRevision == null || project.approvedPlanRevision !== project.planRevision) return false;
  if (project.approvedHash !== validator.hashOf(project.plan, project.instructions)) return false;
  return project.approvedHash === validator.hashOf(project.approvedPlan, project.approvedInstructions);
}

/** The gate to generation. Throws unless the plan the owner approved is exactly the current plan. */
function assertApproved(project) {
  if (!project?.plan) throw new ConflictError('There is no website plan yet.', 'NO_PLAN');
  if (!isApproved(project)) throw new ConflictError('The website plan has not been approved (or it changed after it was approved). Review the plan and approve it before generating.', 'PLAN_NOT_APPROVED');
  return project;
}

/* -------------------------------------------------------------------------------------------- generation */

/**
 * Starts the website generation for the approved plan on the existing job pipeline (jobManager). Refused unless the plan the owner approved
 * is exactly the current plan; the job checks the same rule again before it writes anything.
 */
async function generate(user, id, { deps = {} } = {}) {
  const userId = requireUser(user);
  const project = await load(user, id);
  if (project.status === 'generating') throw new ConflictError('The website is already being generated.', 'PROJECT_BUSY');
  if (BUSY.includes(project.status)) throw new ConflictError('The plan is not ready yet.', 'PROJECT_BUSY');
  assertApproved(project);
  // The same plan, credit and storage checks as a prompt-based creation, before any AI work.
  try {
    const usageService = require('../billing/usageService');
    const { creditsForTokens } = require('../billing/plans');
    await usageService.assertCanCreate(userId, { newProject: true });
    await usageService.assertCanUseAI(userId, {});
    const sections = (project.approvedPlan.pages || []).reduce((sum, page) => sum + (page.sections || []).length, 0);
    await usageService.assertCanSpendCredits(userId, creditsForTokens(Math.min(1200000, 60000 + sections * 14000)), { estimate: true });
  } catch (error) {
    if (error.code === 'PLAN_LIMIT_REACHED') throw new ConflictError(error.message, 'PLAN_LIMIT_REACHED');
    throw error;
  }
  // Only one generation at a time: the state change and the check of the approval are one atomic step.
  const claimed = await DocumentProject.findOneAndUpdate({ _id: project._id, status: { $in: ['approved', 'completed'] }, approvedHash: project.approvedHash, approvedPlanRevision: project.planRevision }, { $set: { status: 'generating', stage: 'Starting the website generation', error: null, errorCode: null } }, { new: true });
  if (!claimed) throw new ConflictError('The plan changed while the generation was starting. Review it and approve it again.', 'PLAN_NOT_APPROVED');
  try {
    const jobManager = deps.jobManager || require('../ai/jobManager');
    const job = await jobManager.createJob({
      type: 'generate',
      payload: { prompt: adapter.briefOf(claimed), designSystem: claimed.designSystem, paletteId: claimed.paletteId || undefined, customTokens: claimed.customTokens || undefined, model: claimed.model, deepGeneration: true, imageApproval: 'off', approvedHash: claimed.approvedHash, source: 'pdf-to-website' },
      userId, documentProjectId: claimed._id
    });
    await DocumentProject.updateOne({ _id: claimed._id }, { $set: { jobId: job.jobId, stage: 'Generating the website' }, $push: { generations: { jobId: job.jobId, planRevision: claimed.planRevision, approvedHash: claimed.approvedHash, startedAt: new Date(), status: 'running' } } });
  } catch (error) {
    await DocumentProject.updateOne({ _id: claimed._id }, { $set: { status: 'approved', stage: 'The generation could not start', error: String(error.message).slice(0, 300), errorCode: error.code || 'GENERATION_START_FAILED' } });
    throw error;
  }
  return get(user, id);
}

/** Where the generation is, from the job itself (its real step and progress), and what became of it. */
async function syncGeneration(project) {
  if (project.status !== 'generating' || !project.jobId) return project;
  const GenerationJob = require('../../models/GenerationJob');
  const job = await GenerationJob.findOne({ jobId: project.jobId }).select('status error errorCode projectId stepName progress deepSummary analysis.document completedAt').lean();
  const finish = async (fields, generation) => {
    const generations = (project.generations || []).map((entry) => (entry.jobId === project.jobId ? { ...entry, ...generation, finishedAt: new Date() } : entry));
    await DocumentProject.updateOne({ _id: project._id }, { $set: { ...fields, generations } });
    return DocumentProject.findById(project._id);
  };
  if (!job) return finish({ status: 'approved', stage: 'The generation job was not found', error: 'The generation job could not be found. Generate again.', errorCode: 'JOB_NOT_FOUND' }, { status: 'failed' });
  if (job.status === 'completed') {
    let contentCheck = null;
    try {
      const Project = require('../../models/Project');
      const { hydrateFiles } = require('../storage/s3BlobStorage');
      const built = await Project.findById(job.projectId).select('files');
      const files = built?.files?.length ? await hydrateFiles(built.files) : [];
      const index = await contentIndex.build(project._id);
      contentCheck = adapter.verifyContent({ files, plan: project.approvedPlan, index });
    } catch (error) { logger.warn(`Content check of ${project._id} failed: ${error.message}`); }
    return finish({ status: 'completed', stage: 'Website ready', projectId: job.projectId, error: null, errorCode: null }, { status: 'completed', projectId: job.projectId, contentCheck });
  }
  if (['failed', 'cancelled'].includes(job.status)) {
    return finish({ status: 'approved', stage: job.status === 'cancelled' ? 'The generation was cancelled' : 'The generation failed', error: String(job.error || 'The generation did not finish.').slice(0, 400), errorCode: job.errorCode || job.status.toUpperCase() }, { status: job.status, error: job.error || null });
  }
  return project;
}

/** The job's own report: what it is doing now, how far it is, which sections are written. */
async function generationProgress(project) {
  if (!project.jobId) return null;
  const GenerationJob = require('../../models/GenerationJob');
  const job = await GenerationJob.findOne({ jobId: project.jobId }).select('status progress step stepName error errorCode deepSummary stages analysis.stages validation.status validation.stage deepGeneration.shell deepGeneration.pages').lean();
  if (!job) return null;
  return { jobId: project.jobId, status: job.status, progress: job.progress, stepName: job.stepName, error: job.error || null, errorCode: job.errorCode || null, sections: job.deepSummary?.sections || null, pages: job.deepSummary?.pages || null, shell: job.deepGeneration?.shell?.status || null, pageList: (job.deepGeneration?.pages || []).map((page) => ({ id: page.id, name: page.name, route: page.route, status: page.status, sections: (page.sections || []).map((section) => ({ id: section.id, heading: section.heading, status: section.status })) })), stages: job.analysis?.stages || null, validation: job.validation ? { status: job.validation.status, stage: job.validation.stage } : null };
}

async function cancelGeneration(user, id) {
  const project = await load(user, id);
  if (project.status !== 'generating' || !project.jobId) throw new ConflictError('No website is being generated.', 'NOT_GENERATING');
  await require('../ai/jobManager').cancelJob(project.jobId);
  return get(user, id);
}

module.exports = {
  generate, cancelGeneration, generationProgress,
  create, list, get, update, remove, addDocument, removeDocument, retryDocument, cancelDocument, assetOf, content, process: process_, cancel,
  updatePlan, addInstructions, regeneratePlan, placeRemainingPictures, approve, isApproved, assertApproved, load, active, present, summarise, stripDerived, contentHashOf, MAX_DOCUMENTS
};
