import React from 'react';
import { Loader2, Check, X } from 'lucide-react';
import { useGenerationJobStore } from '../../store/generationJobStore';

// The stages of the backend research job (what the research browser actually did). Nothing here is timed or simulated.
export default function ResearchStages({ className = '' }) {
  const researchQueue = useGenerationJobStore((s) => s.researchQueue);
  const research = useGenerationJobStore((s) => s.research);
  if (!researchQueue?.stages?.length) return null;
  return (
    <div className={`text-left ${className}`} data-testid="research-progress">
      <ol className="space-y-1">
        {researchQueue.stages.map((stage) => (
          <li
            key={stage.id}
            className={`flex items-start gap-2 text-xs ${
              stage.status === 'done' ? 'text-emerald-600' : stage.status === 'active' ? 'text-[#111827] font-semibold' : stage.status === 'failed' ? 'text-red-600' : 'text-zinc-400'
            }`}
          >
            <span className={`mt-0.5 w-4 h-4 rounded-full flex items-center justify-center shrink-0 ${stage.status === 'done' ? 'bg-emerald-100' : stage.status === 'failed' ? 'bg-red-100' : 'bg-zinc-100'}`}>
              {stage.status === 'done' ? <Check className="w-2.5 h-2.5 stroke-[3]" /> : stage.status === 'failed' ? <X className="w-2.5 h-2.5 stroke-[3]" /> : stage.status === 'active' ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <span className="w-1 h-1 rounded-full bg-zinc-300" />}
            </span>
            <span className="min-w-0">
              <span className={stage.status === 'skipped' ? 'line-through decoration-zinc-300' : ''}>{stage.label}</span>
              {stage.detail && stage.status !== 'pending' ? <span className="block truncate font-normal text-[10px] text-zinc-400" title={stage.detail}>{stage.detail}</span> : null}
            </span>
          </li>
        ))}
      </ol>
      {research ? (
        <div className="mt-2 text-[10px] text-zinc-400">
          {research.organization ? `${research.organization} · ` : ''}{research.pages} pages read · {research.verifiedFacts} verified facts · {research.images} images
        </div>
      ) : null}
    </div>
  );
}
