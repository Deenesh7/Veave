import { useCallback, useEffect, useRef, useState } from 'react';
import { documentProjectService, errorMessage } from '../../services/documentProjectService';

const BUSY = ['extracting', 'analyzing', 'planning', 'generating'];

/** The project, kept up to date from the server while it is working (the server is the only source of progress). */
export default function useDocumentProject(id) {
  const [project, setProject] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(Boolean(id));
  const timer = useRef(null);
  const alive = useRef(true);

  const apply = useCallback((next) => { if (alive.current && next) { setProject(next); setError(''); } return next; }, []);

  const refresh = useCallback(async () => {
    if (!id) return null;
    try { return apply(await documentProjectService.get(id)); } catch (failure) {
      if (alive.current) setError(errorMessage(failure, 'The project could not be loaded.'));
      return null;
    } finally { if (alive.current) setLoading(false); }
  }, [id, apply]);

  useEffect(() => {
    alive.current = true;
    setProject(null); setLoading(Boolean(id));
    refresh();
    return () => { alive.current = false; clearTimeout(timer.current); };
  }, [id, refresh]);

  const busy = project && (BUSY.includes(project.status) || project.documents?.some((doc) => !doc.done));
  useEffect(() => {
    clearTimeout(timer.current);
    if (!id || !busy) return undefined;
    timer.current = setTimeout(refresh, 1500);
    return () => clearTimeout(timer.current);
  }, [id, busy, project, refresh]);

  return { project, setProject: apply, error, setError, loading, refresh, busy: Boolean(busy) };
}
