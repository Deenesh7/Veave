import api from './api';
import { API_URL } from '../config';
import { authFetch } from './session';

const newKey = (kind) => `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const agentService = {
  sendMessage: (projectId, message, image, selectedElement, signal) => {
    const headers = {
      'Content-Type': 'application/json',
    };
    return authFetch(`${API_URL}/agent/${projectId}`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        message,
        // The server reads the picture as `imageBase64`; one key per send so a retried request is never charged twice.
        imageBase64: image || undefined,
        idempotencyKey: newKey('agent'),
        selectedElement: selectedElement ? {
          tagName: selectedElement.tagName,
          text: selectedElement.text,
          selector: selectedElement.selector,
          sourceFile: selectedElement.sourceFile,
          sourceComponent: selectedElement.sourceComponent,
          sourceLine: selectedElement.sourceLine,
          sourceExact: selectedElement.sourceExact,
          componentId: selectedElement.componentId,
          componentName: selectedElement.componentName,
          componentFile: selectedElement.componentFile,
          componentTrail: selectedElement.componentTrail,
          className: selectedElement.className,
          // The structured identity of the selection (Phase 3): page, section, element, exact source column, component path, and the
          // project revision the preview was built from. The server checks it against the current files; nothing in it is trusted.
          elementId: selectedElement.elementId,
          elementPath: selectedElement.elementPath,
          sourceColumn: selectedElement.sourceColumn,
          pageId: selectedElement.pageId,
          sectionId: selectedElement.sectionId,
          route: selectedElement.route,
          componentPath: Array.isArray(selectedElement.componentPath) ? selectedElement.componentPath.map((part) => ({ id: part?.id, name: part?.name, filePath: part?.filePath })) : undefined,
          revision: selectedElement.revision
        } : null
      }),
    });
  },
  planBuild: (projectId, message, signal) => {
    const headers = { 'Content-Type': 'application/json' };
    return authFetch(`${API_URL}/agent/${projectId}/plan-build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message, idempotencyKey: newKey('plan') }),
      signal,
    });
  },
  decidePlan: (projectId, runId, decision) =>
    api.post(`/agent/${projectId}/plan-build/${runId}/decision`, { decision }),
  stopGeneration: (projectId, generationId) => api.post(`/agent/${projectId}/stop`, { generationId }),
};

