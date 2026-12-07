import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Loader2, AlertCircle } from 'lucide-react';
import { toast } from '../../store/toastStore';
import StartView from './StartView';
import ProcessingView from './ProcessingView';
import PlanReview from './PlanReview';
import GenerationView from './GenerationView';
import useDocumentProject from './useDocumentProject';

/** The PDF to Website workflow. The screen shown follows the project's status on the server, so a reload or a return later resumes it. */
export default function PdfWebsitePage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { project, setProject, error, setError, loading } = useDocumentProject(id);
  const [reviewing, setReviewing] = useState(false);
  // When the website finishes while this page is open, go straight to its preview and editor.
  const wasGenerating = useRef(false);
  useEffect(() => {
    if (!project) return;
    if (project.status === 'generating') wasGenerating.current = true;
    else if (project.status === 'completed' && wasGenerating.current && project.projectId) { wasGenerating.current = false; navigate(`/editor/${project.projectId}`, { replace: true }); }
    else if (project.status !== 'completed') wasGenerating.current = false;
  }, [project, navigate]);

  const onError = useCallback((message, code) => { toast.error(message); if (code === 'PLAN_REVISION_CONFLICT') window.location.reload(); }, []);

  if (!id) return <StartView />;
  if (loading && !project) return <div className="grid min-h-[50vh] place-items-center"><Loader2 className="h-6 w-6 animate-spin text-zinc-400" aria-label="Loading" /></div>;
  if (!project) return <div className="mx-auto max-w-md p-8 text-center"><AlertCircle className="mx-auto h-8 w-8 text-red-500" /><p className="mt-2 text-sm text-zinc-700">{error || 'This project was not found.'}</p><button type="button" onClick={() => navigate('/pdf-website')} className="mt-4 text-xs font-medium text-zinc-900 underline">Back to PDF to Website</button></div>;

  const status = project.status;
  let body;
  if (['generating', 'completed'].includes(status) && !reviewing) body = <GenerationView project={project} onChange={setProject} onError={onError} onReview={() => setReviewing(true)} />;
  else if (project.plan && ['plan_ready', 'approved', 'completed'].includes(status) || (reviewing && project.plan)) body = <PlanReview key={project.id} project={project} onChange={(next) => { setReviewing(false); setProject(next); }} onError={onError} />;
  else if (status === 'approved' && project.error && !reviewing) body = <GenerationView project={project} onChange={setProject} onError={onError} onReview={() => setReviewing(true)} />;
  else body = <ProcessingView project={project} onChange={setProject} onError={onError} />;

  return (
    <div className="w-full">
      <div className="flex items-center gap-2 border-b border-[#E2E5E8] bg-white px-4 py-2.5">
        <button type="button" onClick={() => navigate('/pdf-website')} aria-label="Back to PDF to Website" className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"><ArrowLeft className="h-4 w-4" /></button>
        <h1 className="truncate text-sm font-semibold text-zinc-900">{project.title}</h1>
        <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600">{project.stage}</span>
      </div>
      {body}
    </div>
  );
}
