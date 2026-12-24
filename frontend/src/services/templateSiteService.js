import api from './api';

// The template workspace API (/api/template-sites, /api/template-jobs). Every call is authenticated by the shared axios client.
const statusRequest = { timeout: 30000 };

export const templateSiteService = {
  listTemplates: () => api.get('/templates'),
  themeLibrary: () => api.get('/templates/theme/library'),
  templateSiteHtml: (id, version) => api.get(`/templates/${id}/site-html`, { params: { version }, timeout: 60000 }),
  templateThemeCss: (id, theme, version) => api.post(`/templates/${id}/theme-css`, { theme }, { params: { version } }),
  getTemplate: (id, version) => api.get(`/templates/${id}`, { params: { version } }),
  transcribeVoice: (wavBlob) => { const form = new FormData(); form.append('audio', wavBlob, 'voice.wav'); return api.post('/template-sites/transcribe', form, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 180000 }); },
  generateImage: (siteId, data) => api.post(`/template-sites/${siteId}/images/generate`, data, { timeout: 240000 }),
  // Google Drive (media source). Tokens never reach the browser: only the connected account and the settings.
  driveStatus: () => api.get('/drive/status'),
  driveConnect: () => api.post('/drive/connect'),
  driveCheckLinks: (text) => api.post('/drive/check-links', { text }),
  drivePreviewLink: (text) => api.post('/drive/preview-link', { text }, { timeout: 120000 }),
  driveLinkThumb: (fileId, access, size = 400) => api.get(`/drive/link-thumbnail/${encodeURIComponent(fileId)}?size=${size}${access === 'public' ? '&access=public' : ''}`, { responseType: 'blob', timeout: 60000 }),
  driveDisconnect: () => api.post('/drive/disconnect'),
  driveSettings: (useDriveMedia) => api.patch('/drive/settings', { useDriveMedia }),
  driveBrowse: (params) => api.get('/drive/browse', { params, timeout: 60000 }),
  driveBlob: (fileId, kind = 'thumbnail') => api.get(`/drive/files/${encodeURIComponent(fileId)}/${kind}`, { responseType: 'blob', timeout: 120000 }),
  uploadFromDrive: (siteId, fileId, { pageId = null, access = null } = {}) => api.post(`/template-sites/${siteId}/uploads/from-drive`, { fileId, pageId, access }, { timeout: 180000 }),
  listSites: () => api.get('/template-sites'),
  createSite: (data) => api.post('/template-sites', data),
  getSite: (siteId) => api.get(`/template-sites/${siteId}`),
  renameSite: (siteId, data) => api.patch(`/template-sites/${siteId}`, data),
  updateTheme: (siteId, theme) => api.put(`/template-sites/${siteId}/theme`, { theme }, { timeout: 120000 }),
  deleteSite: (siteId) => api.delete(`/template-sites/${siteId}`),

  listPages: (siteId) => api.get(`/template-sites/${siteId}/pages`),
  addPage: (siteId, data) => api.post(`/template-sites/${siteId}/pages`, data),
  getPage: (siteId, pageId) => api.get(`/template-sites/${siteId}/pages/${pageId}`),
  updatePage: (siteId, pageId, data) => api.patch(`/template-sites/${siteId}/pages/${pageId}`, data),
  deletePage: (siteId, pageId) => api.delete(`/template-sites/${siteId}/pages/${pageId}`),
  reorderPages: (siteId, pageIds) => api.patch(`/template-sites/${siteId}/pages/reorder`, { pageIds }),

  listRevisions: (siteId, pageId) => api.get(`/template-sites/${siteId}/pages/${pageId}/revisions`),
  // What a version changed, in words, kept with it for the version history.
  describeRevision: (siteId, pageId, number, body) => api.put(`/template-sites/${siteId}/pages/${pageId}/revisions/${number}/changes`, body),
  restoreSectionRevision: (siteId, pageId, number, body) => api.post(`/template-sites/${siteId}/pages/${pageId}/revisions/${number}/restore-section`, body),
  restoreRevision: (siteId, pageId, number) => api.post(`/template-sites/${siteId}/pages/${pageId}/revisions/${number}/restore`),

  // Website versions (the whole site), history, comparison and branches.
  listVersions: (siteId, filter = 'all') => api.get(`/template-sites/${siteId}/versions`, { params: { filter } }),
  history: (siteId, filter = 'all') => api.get(`/template-sites/${siteId}/history`, { params: { filter } }),
  getVersion: (siteId, versionId) => api.get(`/template-sites/${siteId}/versions/${versionId}`),
  saveVersion: (siteId, data) => api.post(`/template-sites/${siteId}/versions`, data),
  updateVersion: (siteId, versionId, data) => api.patch(`/template-sites/${siteId}/versions/${versionId}`, data),
  deleteVersion: (siteId, versionId) => api.delete(`/template-sites/${siteId}/versions/${versionId}`, { params: { confirm: true } }),
  restoreVersion: (siteId, versionId) => api.post(`/template-sites/${siteId}/versions/${versionId}/restore`, {}, { timeout: 120000 }),
  verifyVersion: (siteId, versionId) => api.post(`/template-sites/${siteId}/versions/${versionId}/verify`, {}, { timeout: 120000 }),
  previewVersion: (siteId, versionId) => api.get(`/template-sites/${siteId}/versions/${versionId}/preview`, { timeout: 120000 }),
  compareVersions: (siteId, { a, b, aSite, bSite }) => api.get(`/template-sites/${siteId}/versions/compare`, { params: { a, b, aSite, bSite }, timeout: 120000 }),
  comparePageRevision: (siteId, pageId, number) => api.get(`/template-sites/${siteId}/pages/${pageId}/revisions/${number}/compare`),
  createBranch: (siteId, versionId, name) => api.post(`/template-sites/${siteId}/versions/${versionId}/branch`, { name }, { timeout: 120000 }),
  listBranches: (siteId) => api.get(`/template-sites/${siteId}/branches`),
  promoteBranch: (siteId) => api.post(`/template-sites/${siteId}/promote`, {}, { timeout: 120000 }),
  assetVersions: (siteId, imageId) => api.get(`/template-sites/${siteId}/images/${imageId}/versions`),

  // Pictures: uploaded one request each (so progress and errors are per file), stored once per site, listed as the site's library.
  uploadPhoto: (siteId, file, { pageId = null, onProgress, signal } = {}) => {
    const form = new FormData();
    form.append('photo', file);
    if (pageId) form.append('pageId', pageId);
    return api.post(`/template-sites/${siteId}/uploads`, form, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000, signal,
      onUploadProgress: onProgress ? (event) => onProgress(event.total ? event.loaded / event.total : 0) : undefined
    });
  },
  // A picture chosen on the web: the server downloads it from the public address and stores it like an upload.
  uploadPhotoFromUrl: (siteId, url, { pageId = null } = {}) => api.post(`/template-sites/${siteId}/uploads/from-url`, { url, pageId }, { timeout: 120000 }),
  // PDF and PowerPoint documents: read in the background, reviewed, and the selected content added to a page.
  uploadDocument: (siteId, file, { onProgress, signal } = {}) => {
    const form = new FormData();
    form.append('document', file);
    return api.post(`/template-sites/${siteId}/documents`, form, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000, signal,
      onUploadProgress: onProgress ? (event) => onProgress(event.total ? event.loaded / event.total : 0) : undefined
    });
  },
  createDocumentFromUrl: (siteId, data) => api.post(`/template-sites/${siteId}/documents/from-url`, data, { timeout: 60000 }),
  importDriveDocuments: (siteId, text, fileIds = null) => api.post(`/template-sites/${siteId}/documents/from-drive`, { text, fileIds }, { timeout: 120000 }),
  listDocuments: (siteId) => api.get(`/template-sites/${siteId}/documents`),
  getDocument: (siteId, docId, { summary = false } = {}) => api.get(`/template-sites/${siteId}/documents/${docId}`, { params: summary ? { summary: 1 } : undefined, timeout: 60000 }),
  getDocumentAsset: (siteId, docId, key) => api.get(`/template-sites/${siteId}/documents/${docId}/assets/${key}`, { responseType: 'blob', timeout: 120000 }),
  cancelDocument: (siteId, docId) => api.post(`/template-sites/${siteId}/documents/${docId}/cancel`, {}),
  retryDocument: (siteId, docId) => api.post(`/template-sites/${siteId}/documents/${docId}/retry`, {}),
  deleteDocument: (siteId, docId) => api.delete(`/template-sites/${siteId}/documents/${docId}`),
  integrateDocument: (siteId, docId, data) => api.post(`/template-sites/${siteId}/documents/${docId}/integrate`, data, { timeout: 120000 }),
  listImages: (siteId) => api.get(`/template-sites/${siteId}/images`),
  updateImage: (siteId, imageId, data) => api.patch(`/template-sites/${siteId}/images/${imageId}`, data),
  deleteImage: (siteId, imageId, { force = false } = {}) => api.delete(`/template-sites/${siteId}/images/${imageId}`, { params: force ? { force: true } : undefined }),
  // The favicon: a library picture, or an icon file (.ico, .svg, .png, .jpg, .webp) sent straight to the site.
  getFavicon: (siteId) => api.get(`/template-sites/${siteId}/favicon`),
  setFavicon: (siteId, imageId) => api.post(`/template-sites/${siteId}/favicon`, { imageId }, { timeout: 60000 }),
  uploadFavicon: (siteId, file) => {
    const form = new FormData();
    form.append('favicon', file);
    return api.post(`/template-sites/${siteId}/favicon/upload`, form, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 60000 });
  },
  // One picture, found by the element that was clicked (only that picture changes).
  replacePicture: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/replace-picture`, data, { timeout: 120000 }),
  swapImage: (siteId, fromPath, imageId) => api.post(`/template-sites/${siteId}/images/swap`, { fromPath, imageId }, { timeout: 60000 }),
  removePicture: (siteId, fromPath) => api.post(`/template-sites/${siteId}/images/remove`, { fromPath }, { timeout: 60000 }),
  replaceImage: (siteId, imageId, file, { onProgress } = {}) => {
    const form = new FormData();
    form.append('photo', file);
    return api.post(`/template-sites/${siteId}/images/${imageId}/replace`, form, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 180000,
      onUploadProgress: onProgress ? (event) => onProgress(event.total ? event.loaded / event.total : 0) : undefined
    });
  },
  getImageFile: (siteId, imageId, { version = 'original' } = {}) => api.get(`/template-sites/${siteId}/images/${imageId}/file`, { params: version === 'enhanced' ? { version } : undefined, responseType: 'blob', timeout: 60000 }),
  // AI enhancement of an uploaded photo: start / retry it, and choose which version the website uses.
  enhanceImage: (siteId, imageId) => api.post(`/template-sites/${siteId}/images/${imageId}/enhance`),
  chooseEnhancement: (siteId, imageId, choice) => api.post(`/template-sites/${siteId}/images/${imageId}/enhancement`, { choice }),
  previewRevision: (siteId, pageId, number) => api.get(`/template-sites/${siteId}/pages/${pageId}/revisions/${number}/preview`, { timeout: 120000 }),
  generateSite: (siteId, data) => api.post(`/template-sites/${siteId}/generate`, data),
  editText: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/text`, data),
  editElements: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/elements`, data),
  stepElementEdit: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/elements/step`, data),
  inspectElement: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/elements/inspect`, data),
  setTextLink: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/text-link`, data),
  addImageSection: (siteId, pageId, layoutId, afterSectionId = null, ai = true) => api.post(`/template-sites/${siteId}/pages/${pageId}/sections/image-layout`, { layoutId, afterSectionId, ai }, { timeout: 420000 }),
  sectionLibraryInfo: () => api.get('/template-sites/section-library'),
  addLibrarySection: (siteId, pageId, templateId, afterSectionId = null, ai = false) => api.post(`/template-sites/${siteId}/pages/${pageId}/sections/library`, { templateId, afterSectionId, ai }, { timeout: 420000 }),
  changeImageLayout: (siteId, pageId, sectionId, layoutId, convert = false) => api.put(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}/image-layout`, { layoutId, convert }),
  inspectSectionLayout: (siteId, pageId, sectionId, family = null) => api.get(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}/layout`, { params: family ? { family } : undefined }),
  applySectionLayout: (siteId, pageId, sectionId, layoutId, acceptShared = false) => api.put(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}/layout`, { layoutId, acceptShared }),
  removeSection: (siteId, pageId, sectionId) => api.delete(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}`),
  locateSection: (siteId, pageId, texts) => api.post(`/template-sites/${siteId}/pages/${pageId}/sections/locate`, { texts }),
  getSectionBackground: (siteId, pageId, sectionId) => api.get(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}/background`),
  setSectionBackground: (siteId, pageId, sectionId, media) => api.put(`/template-sites/${siteId}/pages/${pageId}/sections/${encodeURIComponent(sectionId)}/background`, { media }),
  regeneratePage: (siteId, pageId, data) => api.post(`/template-sites/${siteId}/pages/${pageId}/regenerate`, data),
  retryPage: (siteId, pageId) => api.post(`/template-sites/${siteId}/pages/${pageId}/retry`, { idempotencyKey: `retry-${pageId}-${Date.now()}` }),
  getJob: (jobId) => api.get(`/template-jobs/${jobId}`, statusRequest),
  cancelJob: (jobId) => api.post(`/template-jobs/${jobId}/cancel`),
  // Image Research Preview of a website generation: review, change and approve the pictures the research browser found.
  decideImages: (jobId, body) => api.post(`/template-jobs/${jobId}/images/decision`, body),
  uploadReviewImage: (jobId, file, section) => {
    const form = new FormData();
    form.append('image', file);
    if (section) form.append('section', section);
    return api.post(`/template-jobs/${jobId}/images/upload`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  reviewImageBlob: (jobId, imageId, variant = 'thumb', version = '') => api.get(`/template-jobs/${jobId}/images/${imageId}/preview?variant=${variant}${version ? `&v=${encodeURIComponent(version)}` : ''}`, { responseType: 'blob' }),

  getPreview: (siteId, { pageId = null, hash = '' } = {}) => api.get(
    pageId ? `/template-sites/${siteId}/pages/${pageId}/preview` : `/template-sites/${siteId}/preview`,
    { params: hash ? { hash } : undefined, timeout: 120000 }
  )
};

/** The message the API gave for a failed call, in plain words. */
// Messages that read like a log (file paths, error codes, build or validation output, HTTP failures) are never shown to the owner.
const TECHNICAL = /\b(E[A-Z]{3,8}|AxiosError|TypeError|SyntaxError|ReferenceError|ValidationError|ECONN\w*|ETIMEDOUT|status code \d+|Network Error|stack|undefined|null|vite|rollup|esbuild|babel|docker|mongo\w*|openrouter|validation|build (?:failed|error)|diagnostic|opendir|permission denied)\b|\bsrc\/|\.jsx?\b|\bat \S+:\d+/i;
export function calmMessage(text, fallback = 'That did not go through this time. Please try again in a moment.') {
  const value = String(text || '').trim();
  if (!value || value.length > 240 || TECHNICAL.test(value)) return fallback;
  return value;
}

/** The server's own reason for a failed save, unfiltered (apiMessage hides anything that looks technical), so the owner can see why. */
export function serverReason(error, fallback) {
  const data = error?.response?.data?.error;
  const raw = String((typeof data === 'string' ? data : data?.message) || '').trim();
  const status = error?.response?.status;
  if (raw) return raw.slice(0, 400);
  if (status) return `${fallback} (the server answered ${status})`;
  return `${fallback} (${error?.message || 'no answer from the server'})`;
}

export function apiMessage(error, fallback = 'That did not go through this time. Please try again in a moment.') {
  const data = error?.response?.data?.error;
  const raw = typeof data === 'string' ? data : (data?.message || error?.message || '');
  return calmMessage(raw, fallback);
}

export default templateSiteService;
