import api from './api';
import { API_URL } from '../config';

export const agentService = {
  sendMessage: (projectId, message, image, selectedElement) => {
    const token = localStorage.getItem('veave_token');
    const headers = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return fetch(`${API_URL}/agent/${projectId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message,
        image,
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
          className: selectedElement.className
        } : null
      }),
    });
  },
  planBuild: (projectId, message, signal) => {
    const token = localStorage.getItem('veave_token');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${API_URL}/agent/${projectId}/plan-build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message }),
      signal,
    });
  },
  decidePlan: (projectId, runId, decision) =>
    api.post(`/agent/${projectId}/plan-build/${runId}/decision`, { decision }),
  stopGeneration: (projectId) => api.post(`/agent/${projectId}/stop`),
};

