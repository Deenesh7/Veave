import React, { useState } from 'react';
import { Check, Undo2, FileText } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { GhostButton, PrimaryButton, Spinner, ink, muted, line } from './ui';

/** After content from a document was added: the owner reviews the result in the preview, then keeps it or undoes it (the website before the change is restored). */
export default function DocumentUpdateReview() {
  const update = useTemplateStudioStore((state) => state.documentUpdate);
  const job = useTemplateStudioStore((state) => state.job);
  const keep = useTemplateStudioStore((state) => state.keepDocumentUpdate);
  const undo = useTemplateStudioStore((state) => state.undoDocumentUpdate);
  const [undoing, setUndoing] = useState(false);
  if (!update || update.status === 'kept' || update.status === 'undone') return null;
  const mine = job && job.id === update.jobId;
  if (!mine) return null;
  const more = job.status === 'completed' && job.queue && job.queue.index + 1 < job.queue.total && !job.queue.error;
  const part = job.queue && job.queue.total > 1 ? ` (part ${Math.min(job.queue.total, job.queue.index + (more ? 2 : 1))} of ${job.queue.total}: ${job.queue.labels?.[Math.min(job.queue.total - 1, job.queue.index + (more ? 1 : 0))] || ''})` : '';
  if (!['completed'].includes(job.status) || more) return ['failed', 'cancelled'].includes(job.status) ? null : (
    <p className={`flex items-center gap-2 rounded-md border ${line} bg-[#F3EFE5] px-3 py-2 text-xs ${ink}`}><Spinner className="h-3.5 w-3.5 text-[#5E7B5F]" />Updating the website with the selected content{update.documentName ? ` from "${update.documentName}"` : ''}{part}…</p>
  );
  return (
    <div role="status" className={`rounded-md border border-[#B9CDB9] bg-[#EEF4EE] p-3 text-xs ${ink}`}>
      <p className="flex items-start gap-2 font-medium"><FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" />The selected content{update.documentName ? ` from "${update.documentName}"` : ''} was added to the page.</p>
      <p className={`mt-1 ${muted}`}>Look at the preview. Keep the change, or undo it to bring back the page as it was.</p>
      <div className="mt-2 flex gap-2">
        <PrimaryButton onClick={keep} className="!px-3 !py-1.5 text-xs"><Check className="h-3.5 w-3.5" />Keep changes</PrimaryButton>
        <GhostButton disabled={undoing || !update.baseVersionId} onClick={async () => { setUndoing(true); await undo(); setUndoing(false); }} className="!px-3 !py-1.5 text-xs">{undoing ? <Spinner className="h-3.5 w-3.5" /> : <Undo2 className="h-3.5 w-3.5" />}Undo</GhostButton>
      </div>
    </div>
  );
}
