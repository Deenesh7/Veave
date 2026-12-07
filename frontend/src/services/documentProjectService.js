import api from './api';

// PDF to Website (/api/document-projects). Every call is authenticated by the shared axios client.
const unwrap = (promise, key) => promise.then((response) => (key ? response.data[key] : response.data));

export const documentProjectService = {
  list: () => unwrap(api.get('/document-projects'), 'projects'),
  create: (data) => unwrap(api.post('/document-projects', data), 'project'),
  get: (id) => unwrap(api.get(`/document-projects/${id}`, { timeout: 30000 }), 'project'),
  update: (id, data) => unwrap(api.patch(`/document-projects/${id}`, data), 'project'),
  remove: (id) => unwrap(api.delete(`/document-projects/${id}`)),

  addDocument: (id, file, onProgress) => {
    const form = new FormData();
    form.append('document', file);
    return unwrap(api.post(`/document-projects/${id}/documents`, form, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000,
      onUploadProgress: (event) => { if (onProgress && event.total) onProgress(Math.round((event.loaded / event.total) * 100)); }
    }));
  },
  removeDocument: (id, docId) => unwrap(api.delete(`/document-projects/${id}/documents/${docId}`), 'project'),
  retryDocument: (id, docId) => unwrap(api.post(`/document-projects/${id}/documents/${docId}/retry`), 'project'),
  assetBlob: (id, docId, key) => api.get(`/document-projects/${id}/documents/${docId}/assets/${key}`, { responseType: 'blob', timeout: 60000 }).then((response) => response.data),
  content: (id) => unwrap(api.get(`/document-projects/${id}/content`, { timeout: 60000 }), 'content'),

  process: (id) => unwrap(api.post(`/document-projects/${id}/process`), 'project'),
  cancel: (id) => unwrap(api.post(`/document-projects/${id}/cancel`), 'project'),
  savePlan: (id, plan, baseRevision, summary) => unwrap(api.put(`/document-projects/${id}/plan`, { plan, baseRevision, summary }), 'project'),
  regenerate: (id, feedback) => unwrap(api.post(`/document-projects/${id}/plan/regenerate`, { feedback }), 'project'),
  placePictures: (id) => unwrap(api.post(`/document-projects/${id}/plan/place-pictures`), 'project'),
  addInstructions: (id, text, apply) => unwrap(api.post(`/document-projects/${id}/instructions`, { text, apply }), 'project'),
  approve: (id, revision) => unwrap(api.post(`/document-projects/${id}/approve`, { revision }), 'project'),
  generate: (id) => unwrap(api.post(`/document-projects/${id}/generate`), 'project'),
  cancelGeneration: (id) => unwrap(api.post(`/document-projects/${id}/generation/cancel`), 'project')
};

/** The message of a failed request, as the server worded it. */
export function errorMessage(error, fallback = 'Something went wrong.') {
  const failure = error?.response?.data?.error;
  return (typeof failure === 'object' ? failure?.message : failure) || error?.message || fallback;
}
export const errorCode = (error) => (typeof error?.response?.data?.error === 'object' ? error.response.data.error.code : null);
