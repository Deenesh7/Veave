const siteService = require('../services/templateSites/templateSiteService');
const pageService = require('../services/templateSites/templatePageService');
const revisionService = require('../services/templateSites/templateRevisionService');
const jobs = require('../services/templateSites/templateJobManager');
const TemplateGenerationJob = require('../models/TemplateGenerationJob');
const logger = require('../utils/logger');
const TemplateRevision = require('../models/TemplateRevision');
const PublishedSite = require('../models/PublishedSite');
const uploads = require('../services/templateSites/templateUploadService');
const assets = require('../services/templateSites/templateAssetService');
const favicons = require('../services/templateSites/templateFaviconService');
const enhancements = require('../services/templateSites/templateEnhancementService');
const imageEnhancer = require('../services/templateSites/templateImageEnhancer');
const versionService = require('../services/templateSites/templateVersionService');
const versionRestore = require('../services/templateSites/templateVersionRestore');
const versionCompare = require('../services/templateSites/templateVersionCompare');
const branchService = require('../services/templateSites/templateBranchService');
const preview = require('../services/preview/previewService');
const speech = require('../services/templateSites/speechTranscriber');
const { NotFoundError } = require('../utils/errors');

const site = (doc, pageCount) => ({
  id: String(doc._id), name: doc.name, category: doc.category, description: doc.description, templateId: doc.templateId, templateVersion: doc.templateVersion,
  projectId: String(doc.projectId), typography: doc.typography || null, theme: doc.theme || null, brief: doc.brief || '', plan: doc.plan ? { category: doc.plan.identity?.category, name: doc.plan.identity?.name, pageLimit: doc.plan.pageLimit || null, theme: doc.plan.theme ? { mood: doc.plan.theme.mood, brand: doc.plan.theme.colors.brand, bg: doc.plan.theme.colors.bg } : null, images: (doc.plan.images || []).map((item) => ({ key: item.key, page: item.page, status: item.status || 'pending', error: item.error || null })) } : null, branchOf: doc.branchOf || null, promotedAt: doc.promotedAt || null, thumbnailUrl: doc.thumbnailUrl, revision: doc.revision, lastPageId: doc.lastPageId ? String(doc.lastPageId) : null,
  ...(pageCount !== undefined ? { pageCount } : {}), createdAt: doc.createdAt, updatedAt: doc.updatedAt
});

// Where a page is in website generation. Pages that never had a generation are "completed" once they were regenerated or edited (revision 1 is the template's own page), else "not-started".
const generationOf = (doc) => {
  const state = doc.generation?.state;
  if (doc.status === 'generating') return { state: 'generating', error: null };
  if (doc.status === 'failed') return { state: 'failed', error: doc.generation?.error || doc.lastError || null };
  if (state) return { state, error: doc.generation.error || null };
  return { state: doc.currentRevision > 1 ? 'completed' : 'not-started', error: null };
};

const page = (doc) => ({
  id: String(doc._id), siteId: String(doc.siteId), name: doc.name, description: doc.description, route: doc.route, componentPath: doc.componentPath,
  order: doc.order, status: doc.status, generation: generationOf(doc), currentRevision: doc.currentRevision, lastInstruction: doc.lastInstruction, lastError: doc.lastError, updatedAt: doc.updatedAt
});

const job = (doc) => ({
  id: doc.jobId, updatedAt: doc.updatedAt, siteId: String(doc.siteId), pageId: doc.pageId ? String(doc.pageId) : null, baseVersionId: doc.baseVersionId ? String(doc.baseVersionId) : null, sourceDocument: doc.sourceDocument ? { documentId: doc.sourceDocument.documentId, name: doc.sourceDocument.documentName } : null, queue: doc.sourceDocument?.queue ? { id: doc.sourceDocument.queue.id, index: doc.sourceDocument.queue.index, total: doc.sourceDocument.queue.total, labels: doc.sourceDocument.queue.steps.map((step) => step.label), nextJobId: doc.sourceDocument.queue.nextJobId || null, error: doc.sourceDocument.queue.error || null } : null, type: doc.type, status: doc.status, progress: doc.progress,
  stepName: doc.stepName, phase: doc.phase || '',
  // The steps the job really went through ({ state, step, phase, at }, the last 80): the studio's progress view is built from these, never simulated.
  timeline: (doc.timeline || []).slice(-80).map((entry) => ({ state: entry.state, step: entry.step, phase: entry.phase || '', at: entry.at })),
  error: doc.error, errorCode: doc.errorCode, result: doc.result, requirements: doc.requirements || [], outcome: doc.outcome || null, instruction: doc.instruction,
  attachments: doc.attachments || [], imageResearch: doc.imageResearch ? { ...doc.imageResearch, records: (doc.imageResearch.records || []).map(({ hash, ...record }) => record), missing: require('../services/ai/research/imageResearch').missingSections(doc.imageResearch.records || [], doc.imageResearch.selected || [], doc.imageResearch.mappings || {}) } : null, researchQueue: doc.researchQueue || null, stages: doc.stages || null, missingPictures: doc.missingPictures || [], contentValidation: doc.contentValidation || null, research: doc.research || null, plan: Array.isArray(doc.plan) ? doc.plan.map(({ pageId, name, route, state, error, revision }) => ({ pageId, name, route, state, error, revision })) : [], createdAt: doc.createdAt, completedAt: doc.completedAt, estimate: require('../services/ai/jobEstimate').forTemplateJob(doc)
});

const send = (res, body, status = 200) => res.status(status).json({ success: true, ...body });
const wrap = (handler) => async (req, res, next) => { try { await handler(req, res); } catch (error) { next(error); } };

exports.createSite = wrap(async (req, res) => {
  const { templateId, templateVersion, name, description, theme, typography, idempotencyKey } = req.body || {};
  const result = await siteService.createSite({ user: req.user, templateId, templateVersion, name, description, theme, typography, idempotencyKey });
  send(res, { site: site(result.site, result.pages.length), pages: result.pages.map(page) }, result.created ? 201 : 200);
});

exports.listSites = wrap(async (req, res) => {
  const entries = await siteService.listSites(req.user);
  const live = await PublishedSite.find({ projectId: { $in: entries.map((entry) => entry.site.projectId) }, status: 'published' }).select('projectId').lean();
  const published = new Set(live.map((record) => String(record.projectId)));
  send(res, { sites: entries.map((entry) => ({ ...site(entry.site, entry.pageCount), published: published.has(String(entry.site.projectId)) })) });
});

const healChecked = new Map(); // siteId -> the revision and page routes whose sample routes were last found fine

exports.getSite = wrap(async (req, res) => {
  const doc = await siteService.getSite(req.user, req.params.siteId);
  const pages = await pageService.listPagesFor(doc);
  const active = await TemplateGenerationJob.findOne({ siteId: doc._id, status: { $in: TemplateGenerationJob.ACTIVE_STATUSES } }).sort({ createdAt: -1 });
  // A detail page whose sample record was rewritten away would open on "not found": it is moved to a record that exists.
  // Reading every file of the site is slow, so it is only redone when the site changed since the last check.
  const checkKey = `${doc.revision || 0}:${pages.map((item) => `${item._id}${item.route}`).join('|')}`;
  if (!active && healChecked.get(String(doc._id)) !== checkKey) {
    await pageService.healSampleRoutes(doc, { pages }).then((moved) => { if (!moved.length) healChecked.set(String(doc._id), checkKey); }).catch((error) => logger.warn(`Sample routes of site ${doc._id} were not checked: ${error.message}`));
  }
  const allowed = await siteService.allowedPageIds(req.user, doc);
  const shown = allowed ? pages.filter((item) => allowed.has(String(item._id))) : pages;
  send(res, { site: site(doc, shown.length), pages: shown.map(page), activeJob: active ? job(active) : null });
});

exports.updateSite = wrap(async (req, res) => {
  const { name, description } = req.body || {};
  const doc = await siteService.renameSite(req.user, req.params.siteId, { name, description });
  send(res, { site: site(doc) });
});

exports.updateTheme = wrap(async (req, res) => {
  const result = await siteService.updateTheme(req.user, req.params.siteId, req.body?.theme === undefined ? null : req.body.theme);
  send(res, { site: site(result.site), adjusted: result.adjusted });
});

exports.deleteSite = wrap(async (req, res) => {
  await siteService.deleteSite(req.user, req.params.siteId);
  send(res, { deleted: true });
});

exports.listPages = wrap(async (req, res) => {
  const pages = await siteService.listPages(req.user, req.params.siteId);
  send(res, { pages: pages.map(page) });
});

exports.createPage = wrap(async (req, res) => {
  const { name, description, route } = req.body || {};
  const result = await pageService.addPage({ user: req.user, siteId: req.params.siteId, name, description, route });
  send(res, { page: page(result.page), warnings: result.warnings }, 201);
});

exports.getPage = wrap(async (req, res) => {
  const { site: owner, page: doc } = await siteService.getPage(req.user, req.params.siteId, req.params.pageId);
  await siteService.rememberPage(req.user, owner._id, doc._id);
  // Never hide a failure behind an empty list: the panel shows "could not be read" with a retry instead of invented sections.
  const sectionList = await pageService.describeSectionItems(owner, doc);
  const chrome = await pageService.describeChrome(owner, doc);
  send(res, { page: { ...page(doc), sections: sectionList.map((item) => item.name), sectionList, chrome } });
});

exports.updatePage = wrap(async (req, res) => {
  const { name, description, route } = req.body || {};
  const result = await pageService.renamePage({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, name, description, route });
  send(res, { page: page(result.page) });
});

exports.editText = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateTextEditor').editText({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, oldText: req.body?.oldText, newText: req.body?.newText, source: req.body?.source || null, scope: req.body?.scope, expectedRevision: req.body?.expectedRevision });
  send(res, result);
});

exports.stepElementEdit = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateElementEditor').stepRevision({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, number: req.body?.number, direction: req.body?.direction, expectedRevision: req.body?.expectedRevision, expectedSourceRevision: req.body?.expectedSourceRevision });
  send(res, result);
});
exports.editElements = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateElementEditor').editElements({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, ops: req.body?.ops, texts: req.body?.texts, links: req.body?.links, acceptShared: req.body?.acceptShared === true, scope: req.body?.scope, expectedRevision: req.body?.expectedRevision, expectedSourceRevision: req.body?.expectedSourceRevision });
  send(res, result);
});

exports.inspectElement = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateElementEditor').inspect({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, ref: req.body?.ref });
  send(res, result);
});

exports.resolveElement = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateElementEditor').resolve({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, ref: req.body?.ref, operation: req.body?.operation, scope: req.body?.scope, attrs: req.body?.attrs });
  send(res, result);
});

exports.setTextLink = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateTextEditor').setLink({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, text: req.body?.text, part: req.body?.part, url: req.body?.url, source: req.body?.source || null });
  send(res, result);
});

exports.removeSection = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionRemover').removeSection({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId });
  send(res, result);
});

exports.imageLayouts = wrap(async (req, res) => {
  send(res, { layouts: require('../services/templateSites/templateImageLayouts').catalog() });
});

exports.addImageSection = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateImageSections').addImageSection({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, layoutId: req.body?.layoutId, afterSectionId: req.body?.afterSectionId || null, title: req.body?.title || '', ai: req.body?.ai !== false });
  send(res, result);
});

exports.sectionLibrary = wrap(async (_req, res) => {
  const { credits, aiPictures } = require('../services/templateSites/templateSectionLibraryService').catalog();
  send(res, { credits, aiPictures });
});
exports.addLibrarySection = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionLibraryService').addSection({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, templateId: req.body?.templateId, afterSectionId: req.body?.afterSectionId || null, ai: req.body?.ai === true });
  send(res, result);
});
exports.changeImageLayout = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateImageSections').changeImageLayout({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId, layoutId: req.body?.layoutId, convert: req.body?.convert === true });
  send(res, result);
});

exports.inspectSectionLayout = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionLayoutService').inspectSection({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId, family: req.query?.family || null });
  send(res, result);
});

exports.applySectionLayout = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionLayoutService').applyLayout({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId, layoutId: req.body?.layoutId, acceptShared: req.body?.acceptShared === true });
  send(res, result);
});

exports.setSectionBackground = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionBackground').setSectionBackground({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId, media: req.body?.media || null });
  send(res, result);
});

exports.locateSection = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionBackground').locateSection({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, texts: req.body?.texts });
  send(res, result);
});

exports.getSectionBackground = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templateSectionBackground').getSectionBackground({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, sectionId: req.params.sectionId });
  send(res, result);
});

exports.deletePage = wrap(async (req, res) => {
  const result = await pageService.deletePage({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId });
  send(res, { deleted: true, retargeted: result.retargeted });
});

exports.reorderPages = wrap(async (req, res) => {
  const result = await pageService.reorderPages({ user: req.user, siteId: req.params.siteId, pageIds: req.body?.pageIds });
  send(res, { pages: result.pages.map(page) });
});

exports.listRevisions = wrap(async (req, res) => {
  const result = await revisionService.listRevisions(req.user, req.params.siteId, req.params.pageId);
  send(res, { revisions: result.revisions.map((revision) => ({ number: revision.number, kind: revision.kind, instruction: revision.instruction, section: revision.section || null, current: revision.current, restoredFrom: revision.restoredFrom, createdAt: revision.createdAt, changes: revision.changes || [], changeNotes: revision.changeNotes || [] })) });
});

exports.getRevision = wrap(async (req, res) => {
  const { site: owner, page: doc } = await siteService.getPage(req.user, req.params.siteId, req.params.pageId);
  const revision = await TemplateRevision.findOne({ siteId: owner._id, pageId: doc._id, number: Number(req.params.number) }).lean();
  if (!revision) throw new NotFoundError('Revision');
  send(res, { revision: { number: revision.number, kind: revision.kind, instruction: revision.instruction, createdAt: revision.createdAt, files: revision.files.filter((file) => !file.deleted).map((file) => ({ path: file.path, content: file.content })) } });
});

exports.restoreRevision = wrap(async (req, res) => {
  const result = await revisionService.restoreRevision({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, number: req.params.number });
  send(res, { unchanged: result.unchanged, page: page(result.page) });
});

exports.describeRevision = wrap(async (req, res) => {
  send(res, await revisionService.describeRevision({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, number: req.params.number, changes: req.body?.changes, notes: req.body?.notes }));
});

exports.restoreSectionRevision = wrap(async (req, res) => {
  const result = await revisionService.restoreSectionRevision({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, number: req.params.number, which: req.body?.which === 'before' ? 'before' : 'after', sectionId: req.body?.sectionId, sectionName: req.body?.sectionName });
  send(res, { unchanged: result.unchanged, page: page(result.page) });
});

exports.generateSite = wrap(async (req, res) => {
  const doc = await jobs.startCustomize({ user: req.user, siteId: req.params.siteId, brief: req.body?.brief, photos: req.body?.photos, idempotencyKey: req.body?.idempotencyKey });
  send(res, { job: job(doc) }, 202);
});

exports.transcribeVoice = wrap(async (req, res) => {
  if (!req.file?.buffer?.length) return res.status(400).json({ success: false, error: { message: 'No audio was received.', statusCode: 400 } });
  const text = await speech.transcribe({ buffer: req.file.buffer, format: 'wav' });
  send(res, { text });
});

exports.uploadPhoto = wrap(async (req, res) => {
  const { photo, reused } = await uploads.addUpload({ user: req.user, siteId: req.params.siteId, buffer: req.file?.buffer, originalName: req.file?.originalname, pageId: req.body?.pageId });
  let result = photo;
  // Every new photo is enhanced automatically in the background; the upload itself never waits for it or fails because of it.
  if (!reused && photo.kind !== 'video' && imageEnhancer.autoEnabled()) {
    result = await enhancements.queueEnhancement({ user: req.user, siteId: req.params.siteId, assetId: photo.id, auto: true }).catch(() => photo);
  }
  send(res, { photo: { ...result, reused } }, reused ? 200 : 201);
});

// A picture chosen on the web (for example from Google Images): fetched by the server from a public address only, then stored exactly like an upload.
const { fetchPicture } = require('../services/templateSites/templateImageImportService');

exports.uploadPhotoFromUrl = wrap(async (req, res) => {
  const picture = await fetchPicture(req.body?.url);
  const { photo, reused } = await uploads.addUpload({ user: req.user, siteId: req.params.siteId, buffer: picture.buffer, originalName: picture.name, pageId: req.body?.pageId });
  send(res, { photo: { ...photo, reused } }, reused ? 200 : 201);
});

// A picture or video the owner picked in the Google Drive tab: downloaded by the server with their stored authorisation, validated like any
// upload and stored once per site. The Drive file id is kept on the asset; no Drive link or token is ever placed in the website.
exports.uploadPhotoFromDrive = wrap(async (req, res) => {
  const { ValidationError } = require('../utils/errors');
  const drive = require('../services/drive/googleDriveService');
  const TemplateAsset = require('../models/TemplateAsset');
  const fileId = String(req.body?.fileId || '');
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(fileId)) throw new ValidationError('Choose a file from your Google Drive.');
  const owner = await siteService.getSite(req.user, req.params.siteId);
  const userId = String(req.user._id || req.user.id);
  // A file of a pasted public link is read the public way (no sign-in); otherwise with this user's own authorisation.
  const access = req.body?.access === 'public' ? { anonymous: true } : null;
  const meta = await drive.getFile(userId, fileId, access);
  // Already imported from this exact version of the file: the existing library entry is used, nothing is downloaded again.
  const known = await TemplateAsset.findOne({ siteId: owner._id, driveFileId: fileId, driveModifiedTime: meta.modifiedTime || '', deletedAt: null });
  if (known) return send(res, { photo: { ...uploads.present(known), reused: true } });
  const video = String(meta.mimeType).startsWith('video/');
  const limit = video ? (Number.parseInt(process.env.TEMPLATE_VIDEO_MAX_BYTES, 10) || 25 * 1024 * 1024) : (Number.parseInt(process.env.TEMPLATE_UPLOAD_MAX_BYTES, 10) || 8 * 1024 * 1024);
  let buffer;
  try { ({ buffer } = await drive.download(userId, fileId, { maxBytes: video ? limit : 40 * 1024 * 1024, access })); } catch (error) { throw error; }
  // A large photograph is reduced to the size the site stores; Drive keeps the original.
  if (!video && buffer.length > limit) buffer = await require('sharp')(buffer).rotate().resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  const { photo, reused } = await uploads.addUpload({ user: req.user, siteId: req.params.siteId, buffer, originalName: meta.name, pageId: req.body?.pageId });
  await TemplateAsset.updateOne({ _id: photo.id }, { $set: { driveFileId: fileId, driveName: String(meta.name || '').slice(0, 200), driveModifiedTime: meta.modifiedTime || '' } });
  send(res, { photo: { ...photo, reused } }, reused ? 200 : 201);
});

// One picture of the page, found by the element that was clicked (not by its address): only that picture changes.
exports.replacePicture = wrap(async (req, res) => {
  const result = await require('../services/templateSites/templatePictureReplace').replacePicture({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, ref: req.body?.ref, imageId: req.body?.imageId, version: req.body?.version, kind: req.body?.kind, alt: req.body?.alt, acceptShared: req.body?.acceptShared === true, scope: req.body?.scope });
  send(res, result);
});

exports.listImages = wrap(async (req, res) => {
  send(res, { images: await assets.listAssets(req.user, req.params.siteId) });
});

exports.enhanceImage = wrap(async (req, res) => {
  send(res, { image: await enhancements.queueEnhancement({ user: req.user, siteId: req.params.siteId, assetId: req.params.imageId }) }, 202);
});

exports.chooseEnhancement = wrap(async (req, res) => {
  send(res, await enhancements.choose({ user: req.user, siteId: req.params.siteId, assetId: req.params.imageId, choice: req.body?.choice }));
});

exports.imageFile = wrap(async (req, res) => {
  const file = await assets.readAssetFile(req.user, req.params.siteId, req.params.imageId, { version: req.query.version === 'enhanced' ? 'enhanced' : 'original' });
  res.set({ ...require('../services/preview/assetSecurity').assetHeaders(file.mime), 'Cache-Control': 'private, max-age=3600' });
  res.send(file.buffer);
});

exports.updateImage = wrap(async (req, res) => {
  send(res, { image: await assets.updateAsset(req.user, req.params.siteId, req.params.imageId, req.body || {}) });
});

exports.deleteImage = wrap(async (req, res) => {
  send(res, await assets.removeAsset(req.user, req.params.siteId, req.params.imageId, { force: String(req.query?.force || '') === 'true' }));
});

exports.generateImageFromPrompt = wrap(async (req, res) => {
  const photo = await require('../services/templateSites/templateImagePromptService').generateFromPrompt({ user: req.user, siteId: req.params.siteId, prompt: req.body?.prompt, aspect: req.body?.aspect });
  send(res, { photo }, 201);
});

exports.swapImage = wrap(async (req, res) => {
  const result = await assets.swapImageReference({ user: req.user, siteId: req.params.siteId, fromPath: req.body?.fromPath, imageId: req.body?.imageId });
  send(res, result);
});

exports.setFavicon = wrap(async (req, res) => {
  send(res, await favicons.setFromLibrary({ user: req.user, siteId: req.params.siteId, imageId: req.body?.imageId }));
});

exports.uploadFavicon = wrap(async (req, res) => {
  send(res, await favicons.setFromUpload({ user: req.user, siteId: req.params.siteId, buffer: req.file?.buffer, originalName: req.file?.originalname || 'favicon' }));
});

exports.getFavicon = wrap(async (req, res) => {
  send(res, await favicons.describe({ user: req.user, siteId: req.params.siteId }));
});

exports.removePicture = wrap(async (req, res) => {
  send(res, await assets.removePictureEverywhere({ user: req.user, siteId: req.params.siteId, fromPath: req.body?.fromPath }));
});

exports.replaceImage = wrap(async (req, res) => {
  const result = await assets.replaceAsset({ user: req.user, siteId: req.params.siteId, assetId: req.params.imageId, buffer: req.file?.buffer, originalName: req.file?.originalname });
  send(res, result);
});

/** A past revision of a page, compiled and shown read-only (nothing is saved). */
exports.previewRevision = wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { site: owner, page: doc } = await siteService.getPage(req.user, req.params.siteId, req.params.pageId);
  const revision = await TemplateRevision.findOne({ siteId: owner._id, pageId: doc._id, number: Number(req.params.number) }).lean();
  if (!revision) throw new NotFoundError('Revision');
  const files = revision.files.filter((file) => !file.deleted && /^src\//.test(file.path) && file.content && !revisionService.NOT_RESTORED.has(file.path));
  if (!files.length) throw new NotFoundError('Revision files');
  const result = await preview.compileWithOverrides(owner.projectId, files);
  if (!result) throw new NotFoundError('Preview');
  send(res, { preview: { html: result.html, token: require('../services/preview/previewAssetToken').issue(result.token), route: doc.route, number: revision.number } });
});

exports.regeneratePage = wrap(async (req, res) => {
  const doc = await jobs.startRegenerate({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, instruction: req.body?.instruction, attachments: req.body?.attachments, focusSection: req.body?.focusSection, focusSource: req.body?.focusSource || null, idempotencyKey: req.body?.idempotencyKey });
  send(res, { job: job(doc) }, 202);
});

exports.retryPage = wrap(async (req, res) => {
  const doc = await jobs.startRetryPage({ user: req.user, siteId: req.params.siteId, pageId: req.params.pageId, idempotencyKey: req.body?.idempotencyKey });
  send(res, { job: job(doc) }, 202);
});

exports.getJob = wrap(async (req, res) => {
  const doc = await jobs.getJob(req.user, req.params.jobId);
  send(res, { job: job(doc) });
});

/* Image Research Preview of a job: the same review as the website builder's, held on the template job. */
const approval = () => require('../services/ai/workers/imageApprovalWorker');
const IMAGE_FAILURES = { NOT_FOUND: [404, 'There is no image review for this job.'], FORBIDDEN: [403, 'This job belongs to another account.'], NOT_WAITING: [409, 'The image review is no longer open: the website is already being written.'], BUSY: [409, 'The pictures are still being searched. Wait a moment.'] };
const imageOutcome = (res, outcome) => {
  if (outcome.ok) return res.status(200).json({ success: true, ...(outcome.selected ? { selected: outcome.selected } : {}), ...(outcome.record ? { record: outcome.record } : {}), ...(outcome.errors?.length ? { warnings: outcome.errors } : {}) });
  const [status, message] = IMAGE_FAILURES[outcome.code] || [400, 'The request failed.'];
  return res.status(status).json({ success: false, code: outcome.code, error: outcome.errors?.[0] || message, errors: outcome.errors || undefined });
};
exports.decideImages = wrap(async (req, res) => {
  await jobs.getJob(req.user, req.params.jobId);
  const { action, selection, query, id, fit, focal, section, placeholders } = req.body || {};
  if (!['approve', 'auto', 'more', 'regenerate', 'remove', 'select', 'adjust', 'restore'].includes(action)) return res.status(400).json({ success: false, error: 'Unknown action.' });
  return imageOutcome(res, await approval().decide(req.params.jobId, siteService.idOf(req.user), { action, selection, query, id, fit, focal, section, placeholders }));
});
exports.uploadReviewImage = wrap(async (req, res) => {
  await jobs.getJob(req.user, req.params.jobId);
  if (!req.file?.buffer?.length) return res.status(400).json({ success: false, error: 'Choose a picture to upload.' });
  if (!/^image\/(?:png|jpe?g|webp|gif|avif)$/i.test(req.file.mimetype || '')) return res.status(415).json({ success: false, error: 'Upload a PNG, JPEG, WebP, GIF or AVIF picture.' });
  return imageOutcome(res, await approval().addUpload(req.params.jobId, siteService.idOf(req.user), { buffer: req.file.buffer, name: req.file.originalname, section: req.body?.section }));
});
exports.previewReviewImage = wrap(async (req, res) => {
  await jobs.getJob(req.user, req.params.jobId);
  const variant = ['thumb', 'processed', 'original'].includes(req.query.variant) ? req.query.variant : 'thumb';
  const found = await approval().previewBytes(req.params.jobId, req.params.imageId, { variant });
  if (!found) return res.status(404).json({ success: false, error: 'Picture not found.' });
  res.set({ 'Content-Type': found.mime, 'Cache-Control': variant === 'processed' ? 'no-store' : 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  return res.send(found.data);
});

exports.cancelJob = wrap(async (req, res) => {
  const doc = await jobs.cancelJob(req.user, req.params.jobId);
  send(res, { job: job(doc) });
});

/** The compiled website of the site (served to a sandboxed iframe by the frontend). The page version also says which route to show. */
async function previewFor(req, res, pageId = null) {
  res.set('Cache-Control', 'no-store');
  let owner = pageId ? (await siteService.getPage(req.user, req.params.siteId, pageId)).site : await siteService.getSite(req.user, req.params.siteId);
  await require('../services/templateSites/templateTextEditor').waitForActiveEdits(owner.projectId);
  owner = await siteService.getSite(req.user, req.params.siteId);
  const pages = await siteService.listPages(req.user, owner._id);
  const selected = pageId ? pages.find((item) => String(item._id) === String(pageId)) : null;
  const doc = await preview.ensurePrecompiled(owner.projectId);
  if (!doc) throw new NotFoundError('Preview');
  // The hash the studio keeps covers the compiler too: a fixed preview runtime with the same site files is a new document, not "unchanged".
  const documentHash = `${doc.sourceHash}:${doc.compilerVersion || ''}`;
  const base = { status: doc.status, sourceHash: documentHash, compiledAt: doc.compiledAt, error: doc.error || null, siteRevision: owner.revision, route: selected?.route || '/', pages: pages.map((item) => ({ id: String(item._id), name: item.name, route: item.route })) };
  if (doc.status !== 'ready') return send(res, { preview: base });
  const clientHash = String(req.query.hash || '');
  if (clientHash && clientHash === documentHash) return send(res, { preview: { ...base, token: require('../services/preview/previewAssetToken').issue(doc.token), unchanged: true } });
  return send(res, { preview: { ...base, token: require('../services/preview/previewAssetToken').issue(doc.token), html: await preview.htmlOf(doc), bytes: doc.bytes } });
}

exports.getSitePreview = wrap((req, res) => previewFor(req, res));
exports.getPagePreview = wrap((req, res) => previewFor(req, res, req.params.pageId));


/* ------------------------------------------------ website versions, branches, comparison ------------------------------------------------ */

exports.listVersions = wrap(async (req, res) => send(res, await versionService.listVersions(req.user, req.params.siteId, { filter: String(req.query.filter || 'all') })));
exports.history = wrap(async (req, res) => send(res, await versionService.history(req.user, req.params.siteId, { filter: String(req.query.filter || 'all') })));
exports.getVersion = wrap(async (req, res) => send(res, { version: await versionService.getVersion(req.user, req.params.siteId, req.params.versionId) }));

exports.saveVersion = wrap(async (req, res) => {
  const owner = await siteService.getSite(req.user, req.params.siteId);
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new (require('../utils/errors').ValidationError)('Give the version a name.');
  const { version, created } = await versionService.createVersion({ site: owner, user: req.user, kind: 'manual', name, description: req.body?.description, origin: 'user', operation: 'manual-save', protectedFlag: Boolean(req.body?.protected) });
  send(res, { version: versionService.present(version, null), created }, created ? 201 : 200);
});

exports.updateVersion = wrap(async (req, res) => send(res, { version: await versionService.updateVersion(req.user, req.params.siteId, req.params.versionId, req.body || {}) }));
exports.deleteVersion = wrap(async (req, res) => send(res, await versionService.deleteVersion(req.user, req.params.siteId, req.params.versionId, { confirm: String(req.query.confirm || req.body?.confirm) === 'true' })));
exports.verifyVersion = wrap(async (req, res) => send(res, await versionService.verify(req.user, req.params.siteId, req.params.versionId)));

exports.restoreVersion = wrap(async (req, res) => {
  const result = await versionRestore.restoreVersion({ user: req.user, siteId: req.params.siteId, versionId: req.params.versionId });
  send(res, result);
});

exports.previewVersion = wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const owner = await siteService.getSite(req.user, req.params.siteId);
  const version = await versionService.getVersionDoc(owner, req.params.versionId);
  if (version.status !== 'complete') throw new NotFoundError('Version');
  const { hydrateFiles } = require('../services/storage/s3BlobStorage');
  const refs = await versionService.snapshotFiles(version);
  const files = [...(await hydrateFiles(refs.filter((file) => file.encoding !== 'base64'))), ...refs.filter((file) => file.encoding === 'base64')];
  const result = await preview.compileFilesPreview(owner.projectId, files);
  send(res, { preview: { html: result.html, token: require('../services/preview/previewAssetToken').issue(result.token), route: '/', number: version.number, name: version.name } });
});

exports.compareVersions = wrap(async (req, res) => {
  const ref = (value, fallbackSite) => (String(value) === 'current' ? { siteId: fallbackSite, current: true } : { siteId: fallbackSite, versionId: String(value) });
  const siteA = req.query.aSite || req.params.siteId;
  const siteB = req.query.bSite || req.params.siteId;
  send(res, { comparison: await versionCompare.compare(req.user, ref(req.query.a || 'current', siteA), ref(req.query.b || 'current', siteB)) });
});
exports.comparePage = wrap(async (req, res) => send(res, { comparison: await versionCompare.comparePageRevision(req.user, req.params.siteId, req.params.pageId, req.params.number) }));

exports.createBranch = wrap(async (req, res) => {
  const { site: branch, pages } = await branchService.createBranch({ user: req.user, siteId: req.params.siteId, versionId: req.params.versionId, name: req.body?.name });
  send(res, { site: site(branch, pages.length), pages: pages.map(page) }, 201);
});
exports.listBranches = wrap(async (req, res) => send(res, { branches: await branchService.listBranches(req.user, req.params.siteId) }));
exports.promoteBranch = wrap(async (req, res) => send(res, await branchService.promoteBranch({ user: req.user, siteId: req.params.siteId })));
exports.assetVersions = wrap(async (req, res) => send(res, await versionService.assetVersions(req.user, req.params.siteId, req.params.imageId)));

/* PDF and PowerPoint documents: read in the background, reviewed by the owner, and the selected content handed to the page writer. */
const documents = require('../services/templateSites/documents/documentService');
exports.uploadDocument = wrap(async (req, res) => {
  const result = await documents.create({ user: req.user, siteId: req.params.siteId, buffer: req.file?.buffer, originalName: req.file?.originalname });
  send(res, result, result.reused ? 200 : 202);
});
exports.uploadDocumentFromUrl = wrap(async (req, res) => {
  const { url, ...options } = req.body || {};
  const result = await documents.createFromUrl({ user: req.user, siteId: req.params.siteId, url, options });
  send(res, result, result.reused ? 200 : 202);
});
// Documents behind Google Drive links written in the instruction (public links need no Google sign-in): read by the site's document reader.
exports.uploadDocumentsFromDrive = wrap(async (req, res) => {
  const userId = String(req.user._id || req.user.id);
  const result = await require('../services/drive/driveDocumentImport').importLinkDocuments({ user: req.user, userId, siteId: req.params.siteId, text: String(req.body?.text || '').slice(0, 4000), only: Array.isArray(req.body?.fileIds) ? req.body.fileIds.map(String).slice(0, 12) : null });
  send(res, result, result.imported.length ? 202 : 200);
});
exports.documentEngines = wrap(async (req, res) => { await siteService.getSite(req.user, req.params.siteId); send(res, await documents.engineStatus()); });
exports.listDocuments = wrap(async (req, res) => send(res, { documents: await documents.list(req.user, req.params.siteId) }));
exports.getDocument = wrap(async (req, res) => { res.set('Cache-Control', 'no-store'); send(res, { document: await documents.get(req.user, req.params.siteId, req.params.docId, { full: req.query.summary !== '1' }) }); });
exports.documentAsset = wrap(async (req, res) => {
  const file = await documents.assetOf(req.user, req.params.siteId, req.params.docId, req.params.key);
  const original = req.params.key === 'original';
  res.set({ 'Content-Type': file.mime, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", ...(original ? { 'Content-Disposition': `inline; filename="${encodeURIComponent(file.name)}"` } : {}) });
  res.send(file.buffer);
});
exports.cancelDocument = wrap(async (req, res) => send(res, { document: await documents.cancel(req.user, req.params.siteId, req.params.docId) }));
exports.retryDocument = wrap(async (req, res) => send(res, { document: await documents.retry(req.user, req.params.siteId, req.params.docId) }, 202));
exports.deleteDocument = wrap(async (req, res) => send(res, await documents.remove(req.user, req.params.siteId, req.params.docId)));
exports.integrateDocument = wrap(async (req, res) => {
  const result = await documents.integrate({ user: req.user, siteId: req.params.siteId, docId: req.params.docId, pageId: req.body?.pageId, itemIds: req.body?.itemIds, note: req.body?.note, sectionNumber: req.body?.sectionNumber, sectionName: req.body?.sectionName, sectionMode: req.body?.sectionMode, mode: req.body?.mode, split: req.body?.split, idempotencyKey: req.body?.idempotencyKey });
  send(res, { job: job(result.job), stored: result.stored, itemCount: result.itemCount, parts: result.parts, mode: result.mode, droppedDuplicates: result.droppedDuplicates }, 202);
});
