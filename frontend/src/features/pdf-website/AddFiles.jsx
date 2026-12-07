import React, { useRef, useState } from 'react';
import { Plus, Loader2 } from 'lucide-react';
import { documentProjectService, errorMessage } from '../../services/documentProjectService';

const OK = /\.(pdf|pptx)$/i;

/** Adds more PDF / PowerPoint files to a project (several at once). The plan is made again from all the files. */
export default function AddFiles({ project, onChange, onError, warnPlan = false }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const room = 5 - (project.documents?.length || 0);

  const pick = async (list) => {
    const files = [...list].filter((file) => OK.test(file.name)).slice(0, Math.max(0, room));
    if (!files.length) { onError(list.length ? 'Only PDF or PowerPoint (.pptx) files can be added.' : ''); return; }
    if (warnPlan && !window.confirm('Adding files makes a new plan from all the files. Your current plan and its approval will be replaced. Continue?')) return;
    setBusy(true);
    try {
      for (const file of files) await documentProjectService.addDocument(project.id, file);
      onChange(await documentProjectService.process(project.id));
    } catch (failure) { onError(errorMessage(failure, 'The files could not be added.')); } finally { setBusy(false); }
  };

  if (room <= 0) return <span className="text-[11px] text-zinc-500">5 files is the limit</span>;
  return (
    <>
      <button type="button" disabled={busy} onClick={() => input.current?.click()} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#D5D9DE] bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50">
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}Add PDF or PPT
      </button>
      <input ref={input} type="file" multiple hidden accept="application/pdf,.pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation,.pptx" onChange={(event) => { pick(event.target.files); event.target.value = ''; }} />
    </>
  );
}
