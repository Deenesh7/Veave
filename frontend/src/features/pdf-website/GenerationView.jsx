import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, CheckCircle2, AlertCircle, ExternalLink, XCircle, Rocket, Pencil } from 'lucide-react';
import { documentProjectService, errorMessage } from '../../services/documentProjectService';

/** What the generation job is really doing (its own step text, progress and section counts), and what became of it. */
export default function GenerationView({ project, onChange, onError, onReview }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const job = project.generation;
  const last = (project.generations || [])[(project.generations || []).length - 1];
  const check = last?.contentCheck;
  const run = async (action) => { setBusy(true); try { onChange(await action()); } catch (failure) { onError(errorMessage(failure)); } finally { setBusy(false); } };

  if (project.status === 'generating') {
    const sections = job?.sections;
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-8">
        <div className="flex items-center gap-3"><Loader2 className="h-6 w-6 animate-spin text-zinc-900" /><h2 className="text-lg font-semibold text-zinc-900">Building your website</h2></div>
        <p className="mt-3 text-sm text-zinc-800" aria-live="polite">{job?.stepName || project.stage}</p>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-valuenow={job?.progress ?? 0} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-emerald-600 transition-all" style={{ width: `${job?.progress ?? 5}%` }} /></div>
        <p className="mt-1 text-xs text-zinc-500">{job?.progress ?? 0}%{sections ? ` · ${sections.completed} of ${sections.total} sections written` : ''}{job?.pages ? ` · ${job.pages.completed} of ${job.pages.total} pages complete` : ''}</p>
        {job?.validation?.stage && <p className="mt-1 text-xs text-zinc-500">Checking: {job.validation.stage}</p>}
        <p className="mt-4 text-xs text-zinc-500">The approved plan is being built. You can leave this page; the work continues and you can come back from “Continue where you stopped”.</p>
        <button type="button" disabled={busy} onClick={() => run(() => documentProjectService.cancelGeneration(project.id))} className="mt-5 inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-4 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><XCircle className="h-4 w-4" />Cancel generation</button>
      </div>
    );
  }

  if (project.status === 'completed') {
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-8">
        <div className="flex items-center gap-3"><CheckCircle2 className="h-7 w-7 text-emerald-600" /><h2 className="text-lg font-semibold text-zinc-900">Your website is ready</h2></div>
        {check && (
          <div className="mt-4 rounded-xl border border-[#E2E5E8] bg-white p-4 text-sm">
            <p className="font-medium text-zinc-900">Content from your file: {Math.round(check.ratio * 100)}% found on the website</p>
            {check.pictures && <p className="mt-0.5 text-xs text-zinc-500">{check.pictures.shown} of {check.pictures.expected} pictures from your files are on the website.</p>}
            <p className="mt-0.5 text-xs text-zinc-500">{check.present} of {check.checked} pieces of content checked. {check.missingCount ? `${check.missingCount} could not be matched; they may be reworded or missing.` : 'Nothing is missing.'}</p>
            {check.missing?.length > 0 && <ul className="mt-2 space-y-1 text-xs text-amber-800">{check.missing.slice(0, 5).map((entry) => <li key={entry.itemId}>• page or slide {entry.page}: {entry.text}</li>)}</ul>}
          </div>
        )}
        <div className="mt-5 flex flex-wrap gap-2">
          {project.projectId && <button type="button" onClick={() => navigate(`/editor/${project.projectId}`)} className="inline-flex h-10 items-center gap-2 rounded-xl bg-zinc-900 px-5 text-sm font-semibold text-white hover:bg-black"><ExternalLink className="h-4 w-4" />Open preview and editor</button>}
          <button type="button" onClick={onReview} className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#D5D9DE] px-4 text-sm font-medium text-zinc-700 hover:bg-zinc-50"><Pencil className="h-4 w-4" />Change the plan</button>
          <button type="button" disabled={busy} onClick={() => run(() => documentProjectService.generate(project.id))} className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#D5D9DE] px-4 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"><Rocket className="h-4 w-4" />Generate again from the same plan</button>
        </div>
      </div>
    );
  }

  // approved, and the last generation failed or was cancelled
  return (
    <div className="mx-auto w-full max-w-2xl p-4 sm:p-8">
      <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"><AlertCircle className="mt-0.5 h-5 w-5 shrink-0" /><div><p className="font-medium">{project.stage}</p><p className="mt-1 text-xs">{project.error}</p></div></div>
      <p className="mt-3 text-xs text-zinc-500">Your approved plan is kept. Nothing needs to be approved again.</p>
      <div className="mt-4 flex gap-2">
        <button type="button" disabled={busy} onClick={() => run(() => documentProjectService.generate(project.id))} className="inline-flex h-10 items-center gap-2 rounded-xl bg-emerald-600 px-5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"><Rocket className="h-4 w-4" />Generate again</button>
        <button type="button" onClick={onReview} className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#D5D9DE] px-4 text-sm font-medium text-zinc-700 hover:bg-zinc-50"><Pencil className="h-4 w-4" />Review the plan</button>
      </div>
    </div>
  );
}
