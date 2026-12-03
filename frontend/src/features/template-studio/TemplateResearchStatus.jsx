import React from 'react';
import { Check, Loader2, X, AlertTriangle } from 'lucide-react';
import { ink, muted, line } from './ui';

// What the research browser really did for this job (the backend's stages), and what the checks found afterwards. Nothing is timed or simulated.
export default function TemplateResearchStatus({ job, className = '' }) {
  const stages = (job?.researchQueue?.stages || []).filter((stage) => stage.status !== 'pending');
  const validations = Object.values(job?.contentValidation || {}).filter((entry) => entry && !entry.ok);
  const missing = job?.missingPictures || [];
  if (!stages.length && !validations.length && !missing.length) return null;
  const running = job && !['completed', 'failed', 'cancelled'].includes(job.status);
  return (
    <div className={`text-left ${className}`} data-testid="template-research-status">
      {stages.length && (running || job?.researchQueue?.stages?.some((stage) => stage.status === 'failed')) ? (
        <ol className="space-y-1" aria-label="Research progress">
          {stages.map((stage) => (
            <li key={stage.id} className={`flex items-start gap-2 text-xs ${stage.status === 'done' ? 'text-emerald-700' : stage.status === 'active' ? `font-semibold ${ink}` : stage.status === 'failed' ? 'text-red-600' : muted}`}>
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                {stage.status === 'done' ? <Check className="h-3 w-3 stroke-[3]" /> : stage.status === 'failed' ? <X className="h-3 w-3 stroke-[3]" /> : stage.status === 'active' ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
              </span>
              <span className="min-w-0">
                <span className={stage.status === 'skipped' ? 'line-through' : ''}>{stage.label}</span>
                {stage.detail ? <span className={`block truncate text-[10px] font-normal ${muted}`} title={stage.detail}>{stage.detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {!running && (validations.length || missing.length) ? (
        <div className={`mt-2 space-y-1.5 rounded-md border border-[#E7D6A9] bg-[#FBF1DC] p-2.5 text-[11px] leading-snug text-[#7A5A1E] ${line}`} role="status">
          {validations.map((entry) => (
            <p key={entry.page} className="flex gap-1.5"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /><span><span className="font-medium">{entry.page}:</span> {entry.issues.filter((issue) => issue.severity === 'blocking').map((issue) => issue.message).join(' ') || 'Some wording is not backed by the research.'}</span></p>
          ))}
          {missing.length ? <p className="flex gap-1.5"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /><span>{missing.length} picture{missing.length === 1 ? '' : 's'} could not be found for the organisation: {missing.slice(0, 4).map((item) => item.subject || item.key).join(', ')}.</span></p> : null}
        </div>
      ) : null}
    </div>
  );
}
