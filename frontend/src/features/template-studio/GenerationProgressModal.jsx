import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, X, Minus, RotateCcw } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { stagesOf, wordingOf, elapsed } from './generationStages';

/**
 * The progress dialog of a page or section rewrite. It shows only what the job really did: the studio already follows the job
 * (followJob polls the status endpoint), and the stages are read from the steps the server wrote (job.timeline). No percentage, no timer
 * pretending to know what is left. Closing it never stops the job; the editor's status card opens it again.
 */

const TERMINAL = ['completed', 'failed', 'cancelled'];

const STYLE = `
@keyframes vgp-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
@keyframes vgp-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes vgp-orbit { to { transform: rotate(360deg); } }
@keyframes vgp-breathe { 0%, 100% { transform: scale(.82); opacity: .55; } 50% { transform: scale(1); opacity: 1; } }
@keyframes vgp-spin { to { transform: rotate(360deg); } }
.vgp-backdrop { animation: vgp-fade .18s ease-out both; }
.vgp-card { animation: vgp-in .26s cubic-bezier(.2,.8,.2,1) both; }
.vgp-orbit { animation: vgp-orbit 2.4s linear infinite; }
.vgp-core { animation: vgp-breathe 2.4s ease-in-out infinite; }
.vgp-spin { animation: vgp-spin .9s linear infinite; }
@media (prefers-reduced-motion: reduce) {
  .vgp-backdrop, .vgp-card, .vgp-orbit, .vgp-core, .vgp-spin { animation: none !important; }
}
`;

function Emblem({ status }) {
  if (status === 'completed') return <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#E8F0E8] text-[#4A6B4B]"><Check className="h-6 w-6" strokeWidth={2.5} /></span>;
  if (status === 'failed') return <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F6E7E3] text-[#A4493A]"><X className="h-6 w-6" strokeWidth={2.5} /></span>;
  if (status === 'cancelled') return <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#EFEBE2] text-[#7A7366]"><Minus className="h-6 w-6" strokeWidth={2.5} /></span>;
  // Working: a soft dot that breathes inside a slowly turning arc (CSS only; still under reduced motion).
  return (
    <span className="relative flex h-12 w-12 items-center justify-center" aria-hidden="true">
      <span className="absolute inset-0 rounded-full border-2 border-[#E9E4D7]" />
      <span className="vgp-orbit absolute inset-0 rounded-full border-2 border-transparent border-t-[#5E7B5F] border-r-[#5E7B5F]/40" />
      <span className="vgp-core h-3.5 w-3.5 rounded-full bg-[#5E7B5F]" />
    </span>
  );
}

function StageMark({ status }) {
  if (status === 'done') return <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#5E7B5F] text-white"><Check className="h-3 w-3" strokeWidth={3} /></span>;
  if (status === 'active') return <span className="relative flex h-5 w-5 items-center justify-center"><span className="vgp-spin absolute inset-0 rounded-full border-2 border-[#D9D2C3] border-t-[#5E7B5F]" /><span className="h-1.5 w-1.5 rounded-full bg-[#5E7B5F]" /></span>;
  if (status === 'failed') return <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#A4493A] text-white"><X className="h-3 w-3" strokeWidth={3} /></span>;
  if (status === 'skipped' || status === 'stopped') return <span className="flex h-5 w-5 items-center justify-center rounded-full border border-dashed border-[#CFC7B6] text-[#A39B8C]"><Minus className="h-3 w-3" /></span>;
  return <span className="block h-5 w-5 rounded-full border-2 border-[#E2DCCF] bg-white" />;
}

const NOTE = { skipped: 'Not needed', stopped: 'Stopped', failed: 'Stopped here' };

export default function GenerationProgressModal() {
  const open = useTemplateStudioStore((s) => s.progressOpen);
  const job = useTemplateStudioStore((s) => s.job);
  const lastRequest = useTemplateStudioStore((s) => s.lastRequest);
  const retrying = useTemplateStudioStore((s) => Boolean(s.busy?.regenerate));
  const close = useTemplateStudioStore((s) => s.closeProgress);
  const regenerate = useTemplateStudioStore((s) => s.regenerate);
  const status = String(job?.status || '');
  const running = Boolean(job) && !TERMINAL.includes(status);
  const [now, setNow] = useState(() => Date.now());
  const dialogRef = useRef(null);

  // The clock of real elapsed time ticks only while the dialog is open and the job runs: it re-renders this dialog alone.
  useEffect(() => {
    if (!open || !running) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, running]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } };
    window.addEventListener('keydown', onKey, true);
    dialogRef.current?.focus({ preventScroll: true });
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, close]);

  const mine = Boolean(job) && (!job.type || job.type === 'page-regenerate');
  const sameRequest = Boolean(lastRequest && job?.pageId && lastRequest.pageId === job.pageId);
  const focusName = String((sameRequest ? lastRequest.focusSection : '') || job?.focusSection || '').trim();
  // Finished with everything done: nothing to confirm or review, the dialog makes way for the result by itself. It stays only when part of
  // the request could not be done, so that is not missed.
  const finished = mine && status === 'completed' && (!job.outcome?.state || job.outcome.state === 'COMPLETED');
  // Closes onto the result: a rewritten section is brought into view and outlined in the preview (asked again while the preview reloads
  // with the new version, as the page route is). After a whole-page rewrite the preview already shows that page.
  const showResult = () => {
    close();
    if (focusName) [0, 900, 2200].forEach((ms) => setTimeout(() => window.dispatchEvent(new CustomEvent('studio-scroll-section', { detail: { name: focusName } })), ms));
  };
  useEffect(() => { if (open && finished) showResult(); }, [open, finished]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !mine || finished) return null;
  const { stages, active, detail } = stagesOf(job);
  const { title, description } = wordingOf(job, { focusName });
  const failures = status === 'completed' ? (job.outcome?.failures || []).slice(0, 4) : [];
  const retry = async () => { if (!sameRequest || retrying) return; await regenerate(lastRequest.instruction, lastRequest.attachments, lastRequest.focusSection, lastRequest.typed, lastRequest.focusSource || null, lastRequest.focusSections || null); };

  return createPortal(
    <div className="vgp-backdrop fixed inset-0 z-[100] flex items-center justify-center bg-[#1F1C17]/35 p-4 backdrop-blur-[2px]" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <style>{STYLE}</style>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="vgp-title" aria-describedby="vgp-desc"
        className="vgp-card relative w-full max-w-[440px] rounded-2xl border border-[#E2DCCF] bg-[#FDFCF9] shadow-[0_24px_60px_-20px_rgba(31,28,23,.35),0_2px_6px_rgba(31,28,23,.06)] outline-none">
        <button type="button" onClick={close} aria-label={running ? 'Hide (the update keeps running)' : 'Close'} className="absolute right-3 top-3 rounded-lg p-1.5 text-[#A39B8C] hover:bg-[#F1EDE4] hover:text-[#2B2823]"><X className="h-4 w-4" /></button>

        <div className="px-6 pb-5 pt-6">
          <div className="flex items-start gap-4">
            <Emblem status={status} />
            <div className="min-w-0 flex-1 pr-6">
              <h3 id="vgp-title" className="font-serif text-[19px] leading-snug text-[#2B2823]">{title}</h3>
              {focusName ? <p className="mt-0.5 truncate text-xs font-medium uppercase tracking-wide text-[#7A7366]">Section: {focusName}</p> : null}
            </div>
          </div>
          <p id="vgp-desc" className="mt-3 text-[13.5px] leading-relaxed text-[#5E584C]">{description}</p>
          {status === 'failed' && job.error ? <p className="mt-2 rounded-lg bg-[#F6E7E3]/60 px-3 py-2 text-[13px] leading-relaxed text-[#7E3A2E]">{job.error}</p> : null}
          {failures.length ? (
            <ul className="mt-2 space-y-1 rounded-lg bg-[#FBF5E6] px-3 py-2 text-[12.5px] text-[#6B5A2E]">
              {failures.map((failure, index) => <li key={index}>• {failure.description || failure.message || failure.reason || String(failure)}</li>)}
            </ul>
          ) : null}
        </div>

        <ol className="mx-6 space-y-0 border-t border-[#ECE7DC] py-3" aria-label="Progress">
          {running && !active ? <li className="pb-1.5 text-[12px] text-[#7A7366]" aria-live="polite">{detail}…</li> : null}
          {stages.map((stage) => (
            <li key={stage.id} className="flex items-start gap-3 py-1.5" aria-current={stage.status === 'active' ? 'step' : undefined}>
              <span className="mt-px shrink-0"><StageMark status={stage.status} /></span>
              <span className="min-w-0 flex-1">
                <span className={`block text-[13.5px] ${stage.status === 'active' ? 'font-semibold text-[#2B2823]' : stage.status === 'done' ? 'text-[#2B2823]' : stage.status === 'failed' ? 'font-medium text-[#A4493A]' : 'text-[#A39B8C]'}`}>
                  {stage.label}
                  {NOTE[stage.status] ? <span className="ml-1.5 text-[11.5px] font-normal text-[#A39B8C]">· {NOTE[stage.status]}</span> : null}
                </span>
                {stage.id === active && detail ? <span className="mt-0.5 block truncate text-[12px] text-[#7A7366]" aria-live="polite" title={detail}>{detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>

        <div className="flex items-center justify-between gap-3 rounded-b-2xl border-t border-[#ECE7DC] bg-[#F7F4EE] px-6 py-3.5">
          <span className="text-[12px] text-[#7A7366]">
            {running ? <>Running for {elapsed(job.createdAt, now)}</> : status === 'failed' ? 'Nothing from this attempt was saved.' : status === 'completed' ? 'The previous version is in Version history.' : ''}
          </span>
          <div className="flex items-center gap-2">
            {running ? <button type="button" onClick={close} className="rounded-lg border border-[#E2DCCF] bg-white px-3.5 py-2 text-[13px] font-medium text-[#2B2823] hover:bg-[#FBF9F4]">Continue working</button> : null}
            {status === 'failed' && sameRequest ? <button type="button" onClick={retry} disabled={retrying} className="flex items-center gap-1.5 rounded-lg bg-[#2B2823] px-3.5 py-2 text-[13px] font-medium text-white hover:bg-black disabled:opacity-50"><RotateCcw className="h-3.5 w-3.5" />Try again</button> : null}
            {status === 'completed' ? <button type="button" onClick={showResult} autoFocus className="rounded-lg bg-[#2B2823] px-3.5 py-2 text-[13px] font-medium text-white hover:bg-black">{focusName ? 'Show the section' : 'Show the page'}</button> : null}
            {(status === 'failed' || status === 'cancelled') ? <button type="button" onClick={close} className="rounded-lg border border-[#E2DCCF] bg-white px-3.5 py-2 text-[13px] font-medium text-[#2B2823] hover:bg-[#FBF9F4]">Close</button> : null}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
