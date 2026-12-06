import api from './api';
import { API_URL } from '../config';

// Legacy synchronous endpoints also run the full build/browser gate. The main
// composer uses persistent jobs instead, so it can show progress and reconnect.
const validationTimeout = { timeout: 2400000 };
// Polling is serialized in generationJobStore. The status endpoint only reads one document, so a request that takes longer than
// this is a dead connection; without a limit one hung request would block every later poll for the job.
const jobStatusRequest = { timeout: 30000 };

export const aiCreationService = {
  transcribeWhisper: (formData) => api.post('/ai/whisper', formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  enhancePrompt: (data) => api.post('/ai/enhance-prompt', data),
  generate: (data) => api.post('/ai/generate', data, validationTimeout),
  modify: (data) => api.post('/ai/modify', data, validationTimeout),
  streamGenerate: (data) => fetch(`${API_URL}/ai/stream-generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(localStorage.getItem('veave_token') ? { Authorization: `Bearer ${localStorage.getItem('veave_token')}` } : {})
    },
    body: JSON.stringify(data)
  }),
  recreateScreenshot: (data) => api.post('/ai/screenshot', data, validationTimeout),
  importGitHub: (data) => api.post('/ai/github-import', data, validationTimeout),
  importFigma: (data) => api.post('/ai/figma-import', data, validationTimeout),
  generateSlideDeck: (data) => api.post('/ai/slide-deck', data),
  // Persistent Background Generation Job APIs
  startJob: (data) => api.post('/ai/jobs/start', data),
  getJobStatus: (jobId) => api.get(`/ai/jobs/${jobId}`, jobStatusRequest),
  getActiveJob: (params) => api.get('/ai/jobs/active', { params, ...jobStatusRequest }),
  cancelJob: (jobId) => api.post(`/ai/jobs/${jobId}/cancel`),
  // For a cloned project: pages built, pages left on the real website, and the size of the next batch.
  getCloneProgress: (projectId) => api.get(`/ai/projects/${projectId}/clone-progress`),
  // `selectedPaths` is the approved page list; the server re-prices it from its own plan and ignores any client numbers.
  decidePlan: (jobId, decision, selectedPaths) => api.post(`/ai/jobs/${jobId}/decision`, selectedPaths ? { decision, selectedPaths } : { decision }),
  // Image Research Preview: review, change and approve the pictures the research browser found before the website is written.
  decideImages: (jobId, body) => api.post(`/ai/jobs/${jobId}/images/decision`, body),
  uploadReviewImage: (jobId, file, section) => {
    const form = new FormData();
    form.append('image', file);
    if (section) form.append('section', section);
    return api.post(`/ai/jobs/${jobId}/images/upload`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  reviewImageBlob: (jobId, imageId, variant = 'thumb', version = '') => api.get(`/ai/jobs/${jobId}/images/${imageId}/preview?variant=${variant}${version ? `&v=${encodeURIComponent(version)}` : ''}`, { responseType: 'blob' }),
  scrapeMorePlanPages: (jobId, paths = []) => api.post(`/ai/jobs/${jobId}/plan/scrape`, { paths }),
  // Stateful Conversation & Generation History APIs
  getConversation: (id) => api.get(`/ai/conversations/${id}`),
  rollbackGeneration: (id, generationId) => api.post(`/ai/conversations/${id}/rollback/${generationId}`, {}, validationTimeout),
  undoLastGeneration: (id) => api.post(`/ai/conversations/${id}/undo`, {}, validationTimeout),
  redoGeneration: (id) => api.post(`/ai/conversations/${id}/redo`, {}, validationTimeout),
};

export default aiCreationService;

