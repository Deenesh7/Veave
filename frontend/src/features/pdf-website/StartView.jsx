import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileText, UploadCloud, X, Loader2, ArrowRight, RefreshCw, AlertCircle, Trash2 } from 'lucide-react';
import DesignSystemPicker, { PRESETS, tokensOf } from './DesignSystemPicker';
import { documentProjectService, errorMessage } from '../../services/documentProjectService';
import { ConfirmDialog } from '../collaboration/ui';

const MAX_FILES = 5;
const MAX_MB = 60;
const DEFAULT_INSTRUCTIONS = 'Create a professional institutional website using this document. Organize the information into separate pages and preserve all important content.';
export const formatSize = (bytes) => (bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

const STATUS_TEXT = { draft: 'Not started', extracting: 'Reading', analyzing: 'Understanding', planning: 'Planning', plan_ready: 'Plan ready', approved: 'Approved', generating: 'Generating', completed: 'Website ready', failed: 'Needs attention', cancelled: 'Cancelled' };

export default function StartView() {
  const navigate = useNavigate();
  const input = useRef(null);
  const [files, setFiles] = useState([]); // { key, file, error, progress }
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState(DEFAULT_INSTRUCTIONS);
  const [theme, setTheme] = useState({ name: PRESETS[0].name, colors: { ...PRESETS[0].colors } });
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recent, setRecent] = useState([]);
  const [toDelete, setToDelete] = useState(null); // the project waiting for the delete confirmation

  const loadRecent = useCallback(() => documentProjectService.list().then(setRecent).catch(() => {}), []);
  useEffect(() => { loadRecent(); }, [loadRecent]);

  const add = (list) => {
    const incoming = [...list];
    setFiles((current) => {
      const next = [...current];
      for (const file of incoming) {
        const problem = !/\.(pdf|pptx)$/i.test(file.name) ? 'Only PDF or PowerPoint (.pptx) files can be used.' : file.size > MAX_MB * 1048576 ? `Larger than ${MAX_MB} MB.` : file.size === 0 ? 'The file is empty.' : '';
        if (next.length >= MAX_FILES) break;
        if (next.some((entry) => entry.file.name === file.name && entry.file.size === file.size)) continue;
        next.push({ key: `${file.name}-${file.size}-${next.length}`, file, error: problem, progress: 0 });
      }
      return next;
    });
  };
  const replace = (key, list) => { const file = list[0]; if (file) setFiles((current) => current.map((entry) => (entry.key === key ? { ...entry, file, error: !/\.(pdf|pptx)$/i.test(file.name) ? 'Only PDF or PowerPoint (.pptx) files can be used.' : '', progress: 0 } : entry))); };
  const remove = (key) => setFiles((current) => current.filter((entry) => entry.key !== key));

  const start = async () => {
    const usable = files.filter((entry) => !entry.error);
    if (!usable.length) { setError('Add at least one PDF or PowerPoint file.'); return; }
    setBusy(true); setError('');
    try {
      const project = await documentProjectService.create({ title: title.trim() || usable[0].file.name.replace(/\.(pdf|pptx)$/i, ''), instructions: instructions.trim(), designSystem: 'Custom', customTokens: tokensOf(theme) });
      for (const entry of usable) {
        try { await documentProjectService.addDocument(project.id, entry.file, (progress) => setFiles((current) => current.map((item) => (item.key === entry.key ? { ...item, progress } : item)))); } catch (failure) {
          setFiles((current) => current.map((item) => (item.key === entry.key ? { ...item, error: errorMessage(failure, 'The upload failed.') } : item)));
          throw failure;
        }
      }
      await documentProjectService.process(project.id);
      navigate(`/pdf-website/${project.id}`);
    } catch (failure) { setError(errorMessage(failure, 'The documents could not be uploaded.')); setBusy(false); }
  };

  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-8">
      <div className="mb-6">
        <h1 className="text-xl sm:text-2xl font-semibold text-zinc-900">PDF or PowerPoint to Website</h1>
        <p className="mt-1 text-sm text-zinc-500">Upload a PDF or a PowerPoint presentation. Veave reads it, plans a multi-page website for you to review and approve, and only then builds it.</p>
      </div>

      <div
        onDragOver={(event) => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={(event) => { event.preventDefault(); setDrag(false); add(event.dataTransfer.files); }}
        className={`rounded-2xl border-2 border-dashed p-8 text-center transition-colors ${drag ? 'border-zinc-900 bg-zinc-50' : 'border-[#D5D9DE] bg-white'}`}
      >
        <UploadCloud className="mx-auto h-8 w-8 text-zinc-400" />
        <p className="mt-3 text-sm font-medium text-zinc-900">Drag and drop PDF or PowerPoint files here</p>
        <p className="mt-1 text-xs text-zinc-500">Up to {MAX_FILES} files, {MAX_MB} MB each. Scanned PDFs and pictures in slides are read with OCR.</p>
        <button type="button" onClick={() => input.current?.click()} disabled={busy || files.length >= MAX_FILES} className="mt-4 inline-flex h-9 items-center rounded-lg bg-zinc-900 px-4 text-xs font-semibold text-white hover:bg-black disabled:opacity-50">Browse files</button>
        <input ref={input} type="file" accept="application/pdf,.pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation,.pptx" multiple hidden onChange={(event) => { add(event.target.files); event.target.value = ''; }} />
      </div>

      {files.length > 0 && (
        <ul className="mt-4 space-y-2" aria-label="Selected files">
          {files.map((entry) => (
            <li key={entry.key} className="flex items-center gap-3 rounded-xl border border-[#E2E5E8] bg-white p-3">
              <FileText className="h-5 w-5 shrink-0 text-red-500" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-zinc-900">{entry.file.name}</p>
                <p className="text-xs text-zinc-500">{formatSize(entry.file.size)}{entry.error ? <span className="ml-2 text-red-600">{entry.error}</span> : null}</p>
                {busy && !entry.error && <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-valuenow={entry.progress} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-zinc-900 transition-all" style={{ width: `${entry.progress}%` }} /></div>}
              </div>
              {!busy && (
                <>
                  <label className="cursor-pointer text-xs font-medium text-zinc-600 hover:text-zinc-900">Replace<input type="file" accept="application/pdf,.pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation,.pptx" hidden onChange={(event) => { replace(entry.key, event.target.files); event.target.value = ''; }} /></label>
                  <button type="button" aria-label={`Remove ${entry.file.name}`} onClick={() => remove(entry.key)} className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"><X className="h-4 w-4" /></button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="mt-6 space-y-4">
        <div>
          <label htmlFor="pdf-title" className="text-xs font-semibold text-zinc-700">Website name (optional)</label>
          <input id="pdf-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={160} placeholder="Taken from the file name" className="mt-1 h-10 w-full rounded-lg border border-[#D5D9DE] px-3 text-sm outline-none focus:border-zinc-900" />
        </div>
        <div>
          <label htmlFor="pdf-instructions" className="text-xs font-semibold text-zinc-700">Additional instructions</label>
          <textarea id="pdf-instructions" value={instructions} onChange={(event) => setInstructions(event.target.value)} rows={3} maxLength={8000} className="mt-1 w-full rounded-lg border border-[#D5D9DE] p-3 text-sm outline-none focus:border-zinc-900" />
        </div>
        <div>
          <span className="text-xs font-semibold text-zinc-700">Colours and theme</span>
          <div className="mt-1.5"><DesignSystemPicker value={theme} onChange={setTheme} /></div>
        </div>
      </div>

      {error && <p role="alert" className="mt-4 flex items-start gap-2 rounded-lg bg-red-50 p-3 text-xs text-red-700"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>}
      <button type="button" onClick={start} disabled={busy || !files.some((entry) => !entry.error)} className="mt-6 inline-flex h-11 items-center gap-2 rounded-xl bg-zinc-900 px-6 text-sm font-semibold text-white hover:bg-black disabled:opacity-50">
        {busy ? <><Loader2 className="h-4 w-4 animate-spin" />Uploading…</> : <>Read the file and plan the website<ArrowRight className="h-4 w-4" /></>}
      </button>

      {recent.length > 0 && (
        <section className="mt-10" aria-label="Your PDF and PowerPoint projects">
          <div className="mb-2 flex items-center justify-between"><h2 className="text-sm font-semibold text-zinc-900">Continue where you stopped</h2><button type="button" onClick={loadRecent} aria-label="Refresh" className="text-zinc-500 hover:text-zinc-900"><RefreshCw className="h-4 w-4" /></button></div>
          <ul className="divide-y divide-[#EEF0F2] overflow-hidden rounded-xl border border-[#E2E5E8] bg-white">
            {recent.map((project) => (
              <li key={project.id} className="flex items-center gap-3 p-3">
                <button type="button" onClick={() => navigate(`/pdf-website/${project.id}`)} className="min-w-0 flex-1 text-left">
                  <p className="truncate text-sm font-medium text-zinc-900">{project.title}</p>
                  <p className="text-xs text-zinc-500">{STATUS_TEXT[project.status] || project.status} · {new Date(project.updatedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</p>
                </button>
                <button type="button" aria-label={`Delete ${project.title}`} onClick={() => setToDelete(project)} className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        title="Delete this website?"
        description={toDelete ? `"${toDelete.title}" and its uploaded files will be deleted. This cannot be undone.` : ''}
        confirmLabel="Delete"
        onConfirm={async () => {
          try { await documentProjectService.remove(toDelete.id); } catch (e) { throw new Error(errorMessage(e, 'The website could not be deleted.')); }
          loadRecent();
        }}
      />
    </div>
  );
}
