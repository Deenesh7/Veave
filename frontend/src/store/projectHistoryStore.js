import { create } from 'zustand';
import api from '../services/api';
import { getKnownRevision, noteRevision } from '../utils/projectRevisions';

// The one client of the project's unified history (backend services/history): every mounted undo / redo of saved changes goes through
// here. A step is sent once (a second click while one is on its way does nothing), names the revision the user is looking at (a project
// changed meanwhile is refused, never overwritten) and carries a fresh idempotency key (a retried request cannot step twice).
const newKey = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

const failureOf = (error, fallback) => {
  const body = error?.response?.data?.error;
  const message = (typeof body === 'object' ? body?.message : body) || error?.message || fallback;
  return { code: typeof body === 'object' ? body?.code || null : null, message, details: typeof body === 'object' ? body?.details || null : null };
};

export const useProjectHistoryStore = create((set, get) => ({
  projectId: null,
  status: null,     // { enabled, canUndo, canRedo, undo, redo, revision, jobRunning, redoInvalidatedBy }
  busy: false,      // a step is on its way
  conflict: null,   // the last refused step's structured report: { direction, transactionId, conflicts: [{ path, reason, regions }] }
  error: null,

  /** Forget everything about the previous project (called when another project is opened). */
  reset: (projectId = null) => set({ projectId, status: null, busy: false, conflict: null, error: null }),

  clearProblem: () => set({ conflict: null, error: null }),

  refresh: async (projectId) => {
    if (!projectId) return null;
    if (get().projectId !== projectId) set({ projectId, status: null, conflict: null, error: null });
    try {
      const res = await api.get(`/history/projects/${projectId}/transactions/status`);
      const status = res.data?.data || null;
      if (get().projectId === projectId) set({ status });
      return status;
    } catch {
      return null;
    }
  },

  /**
   * One undo or redo of a saved change. Returns { ok, project, reversed } or { ok: false, code, message, details }.
   * `blockedReason` (for example an AI job running) refuses the step before anything is sent.
   */
  step: async (projectId, direction, { revision = null, blockedReason = null, changeRevision = null, transactionId = null } = {}) => {
    if (!projectId || get().busy) return { ok: false, skipped: true };
    if (blockedReason) {
      set({ error: blockedReason, conflict: null });
      return { ok: false, code: 'BLOCKED', message: blockedReason };
    }
    const expectedRevision = revision ?? getKnownRevision(projectId) ?? get().status?.revision ?? null;
    set({ busy: true, conflict: null, error: null });
    try {
      // An undo may name the one saved change to take back (by id, or by the revision its save produced); later changes are kept.
      const target = direction === 'undo' ? { ...(transactionId ? { transactionId } : {}), ...(changeRevision !== null && changeRevision !== undefined ? { changeRevision } : {}) } : {};
      const res = await api.post(`/history/projects/${projectId}/${direction}`, { expectedRevision, ...target }, { headers: { 'Idempotency-Key': newKey() } });
      const project = res.data?.project || null;
      if (project) noteRevision(project);
      if (get().projectId === projectId) set({ status: res.data?.status || null });
      return { ok: true, project, reversed: res.data?.reversed || null, replayed: Boolean(res.data?.replayed) };
    } catch (error) {
      const failure = failureOf(error, `${direction === 'undo' ? 'Undo' : 'Redo'} failed.`);
      set({ conflict: failure.code === 'HISTORY_CONFLICT' ? failure.details : null, error: failure.message });
      await get().refresh(projectId);
      return { ok: false, ...failure };
    } finally {
      set({ busy: false });
    }
  }
}));

/** A short description of a refused step's conflicts, for a message: "src/App.jsx (lines 4-6), src/index.css". */
export function describeConflicts(conflict) {
  const list = conflict?.conflicts || [];
  return list.map((item) => {
    const regions = (item.regions || []).map((region) => (region.startLine === region.endLine ? `line ${region.startLine}` : `lines ${region.startLine}-${region.endLine}`));
    return regions.length ? `${item.path} (${regions.join(', ')})` : item.path;
  }).join(', ');
}
