import React from 'react';
import { Loader2, CheckCircle2, AlertCircle, FileText, RotateCcw, Trash2, XCircle } from 'lucide-react';
import { documentProjectService, errorMessage } from '../../services/documentProjectService';
import { formatSize } from './StartView';
import AddFiles from './AddFiles';

const STEPS = [
  { id: 'extracting', label: 'Reading the document' },
  { id: 'analyzing', label: 'Understanding the content' },
  { id: 'planning', label: 'Planning the website' }
];

/** Documents and the real stage of the work (taken from the server, never invented here). */
export default function ProcessingView({ project, onChange, onError }) {
  const failed = project.status === 'failed' || project.status === 'cancelled';
  const at = Math.max(0, STEPS.findIndex((step) => step.id === project.status));
  const run = async (action) => { try { onChange(await action()); } catch (failure) { onError(errorMessage(failure)); } };

  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-8">
      <h2 className="text-lg font-semibold text-zinc-900">{failed ? 'This needs your attention' : 'Preparing your website plan'}</h2>
      <ol className="mt-4 space-y-2" aria-label="Progress">
        {STEPS.map((step, index) => {
          const done = !failed && (index < at || ['plan_ready', 'approved'].includes(project.status));
          const current = !failed && index === at;
          return (
            <li key={step.id} className="flex items-center gap-3 text-sm">
              {done ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : current ? <Loader2 className="h-5 w-5 animate-spin text-zinc-900" /> : <span className="h-5 w-5 rounded-full border border-zinc-300" />}
              <span className={current ? 'font-medium text-zinc-900' : done ? 'text-zinc-700' : 'text-zinc-400'}>{step.label}</span>
              {current && <span className="text-xs text-zinc-500">{project.stage}</span>}
            </li>
          );
        })}
      </ol>

      {failed && (
        <div role="alert" className="mt-5 flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
          <div className="min-w-0 flex-1"><p className="font-medium">{project.stage}</p><p className="mt-1 text-xs">{project.error || 'The work stopped.'}</p></div>
          <button type="button" onClick={() => run(() => documentProjectService.process(project.id))} className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-red-700 px-3 text-xs font-semibold text-white hover:bg-red-800"><RotateCcw className="h-3.5 w-3.5" />Continue</button>
        </div>
      )}

      <div className="mt-8 flex items-center justify-between"><h3 className="text-sm font-semibold text-zinc-900">Files</h3>{!failed && project.status === 'extracting' ? null : <AddFiles project={project} onChange={onChange} onError={onError} />}</div>
      <ul className="mt-2 space-y-2">
        {project.documents.map((doc) => (
          <li key={doc.id} className="rounded-xl border border-[#E2E5E8] bg-white p-3">
            <div className="flex items-center gap-3">
              <FileText className="h-5 w-5 shrink-0 text-red-500" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-zinc-900">{doc.name}</p>
                <p className="text-xs text-zinc-500">{formatSize(doc.size)} · {doc.pageCount || '…'} {doc.format === 'pptx' ? 'slide(s)' : 'page(s)'}{doc.imageCount ? ` · ${doc.imageCount} picture(s)` : ''}{doc.scannedPages ? ` · ${doc.scannedPages} scanned page(s) read with OCR` : ''}</p>
              </div>
              <span className={`text-xs font-medium ${doc.status === 'failed' ? 'text-red-600' : doc.done ? 'text-emerald-600' : 'text-zinc-600'}`}>{doc.status === 'ready' ? 'Read' : doc.status === 'failed' ? 'Failed' : `${doc.progress}%`}</span>
              {doc.status === 'failed' && <button type="button" onClick={() => run(() => documentProjectService.retryDocument(project.id, doc.id))} aria-label={`Retry ${doc.name}`} className="rounded-md p-1.5 text-zinc-600 hover:bg-zinc-100"><RotateCcw className="h-4 w-4" /></button>}
              {!['generating'].includes(project.status) && <button type="button" onClick={() => run(() => documentProjectService.removeDocument(project.id, doc.id))} aria-label={`Remove ${doc.name}`} className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>}
            </div>
            {!doc.done && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-valuenow={doc.progress} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-zinc-900 transition-all" style={{ width: `${doc.progress}%` }} /></div>}
            {doc.status !== 'ready' && doc.stage && <p className="mt-1 text-xs text-zinc-500">{doc.error || doc.stage}</p>}
            {doc.warnings?.length > 0 && <ul className="mt-2 space-y-0.5 text-xs text-amber-700">{doc.warnings.slice(0, 4).map((warning, index) => <li key={index}>• {warning}</li>)}</ul>}
          </li>
        ))}
      </ul>

      {!failed && ['extracting', 'analyzing', 'planning'].includes(project.status) && (
        <button type="button" onClick={() => run(() => documentProjectService.cancel(project.id))} className="mt-6 inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-4 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><XCircle className="h-4 w-4" />Cancel</button>
      )}
    </div>
  );
}
