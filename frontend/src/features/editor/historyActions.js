import { useGenerationJobStore } from '../../store/generationJobStore';
import { useProjectStore } from '../../store/projectStore';
import { useProjectHistoryStore } from '../../store/projectHistoryStore';

/**
 * The editor toolbar's Undo / Redo use the project's unified history (backend services/history, GET/POST /history/projects/:id/...),
 * the same history every other undo uses. No second history is kept here.
 */

/** Whether Undo / Redo can be used now (the server reports canUndo / canRedo for the project; nothing while a step or a job runs). */
export function historyAvailability(state = useProjectHistoryStore.getState(), { busy = false } = {}) {
  const status = state.status || {};
  const locked = busy || state.busy || Boolean(status.jobRunning);
  return { canUndo: Boolean(status.canUndo) && !locked, canRedo: Boolean(status.canRedo) && !locked };
}

/**
 * Runs one Undo ('undo') or Redo ('redo') step and puts the project the server returns into the editor, so the code view and the
 * preview show exactly what was saved. Returns { ok: true } or { ok: false, error } (for example a conflict with edits made since,
 * in which case nothing was changed on the server and the editor keeps the current project).
 */
export async function runHistoryStep(direction, { projectId = null } = {}) {
  const projectStore = useProjectStore.getState();
  const id = projectId || projectStore.currentProject?._id;
  if (!id) return { ok: false, error: 'Open a project first.' };
  // Known to have nothing to step: nothing is sent.
  const known = useProjectHistoryStore.getState();
  if (known.projectId === id && known.status && !known.status[direction === 'undo' ? 'canUndo' : 'canRedo']) return { ok: false, error: direction === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.' };
  const generating = useGenerationJobStore.getState().isGenerating;
  const result = await useProjectHistoryStore.getState().step(id, direction, { blockedReason: generating ? 'An AI change is running. Wait for it to finish before using undo or redo.' : null });
  if (result.ok && result.project) {
    useProjectStore.getState().setCurrentProject(result.project);
    return { ok: true, project: result.project };
  }
  return { ok: false, error: result.message || (direction === 'undo' ? 'Undo failed.' : 'Redo failed.'), code: result.code || null, details: result.details || null };
}
