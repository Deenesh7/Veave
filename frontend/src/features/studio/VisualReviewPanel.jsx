import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, Loader2, X, Eye } from 'lucide-react';
import { useGenerationJobStore } from '../../store/generationJobStore';
import { aiCreationService } from '../../services/aiCreationService';

// Phase 4 visual review: an edit the visual check could not pass on its own (REVIEW_REQUIRED or INCOMPLETE) waits here, unsaved,
// for the owner's decision. Approve re-runs the build checks on the server and saves only if the project has not changed since;
// Discard leaves the project as it is.

const OUTCOME_TITLES = {
  REVIEW_REQUIRED: 'This edit changed more than you asked for',
  INCOMPLETE: 'This edit could not be fully checked'
};
const CLASS_LABELS = { expected: 'Requested', consequence: 'Follows from the request', potential: 'Not requested', severe: 'Not requested · serious' };
const percent = (value) => `${Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 100)}%`;
const findingKey = (finding, index) => `${finding.route}|${finding.viewport}|${finding.kind}|${finding.label}|${index}`;

/** One screenshot, loaded through the signed-in API client (an <img src> cannot send the sign-in header). */
function Shot({ jobId, shotId, side, label }) {
  const [url, setUrl] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true; let objectUrl = null;
    setUrl(null); setFailed(false);
    aiCreationService.getVisualReviewShot(jobId, shotId, side)
      .then((res) => { if (!alive) return; objectUrl = URL.createObjectURL(res.data); setUrl(objectUrl); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [jobId, shotId, side]);
  return (
    <figure className="min-w-0 flex-1">
      <figcaption className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#71717A]">{label}</figcaption>
      <div className="flex min-h-[160px] items-start justify-center overflow-auto rounded-xl border border-[#E4E4E7] bg-[#FAFAFA]" style={{ maxHeight: 420 }}>
        {url ? <img src={url} alt={`${label} screenshot`} className="block h-auto w-full" data-testid={`visual-review-shot-${side}`} />
          : failed ? <p className="p-6 text-xs text-[#71717A]">This screenshot is not available.</p>
            : <Loader2 className="m-6 h-5 w-5 animate-spin text-[#A1A1AA]" aria-label="Loading screenshot" />}
      </div>
    </figure>
  );
}

function FindingRow({ finding }) {
  const unintended = finding.class === 'potential' || finding.class === 'severe';
  return (
    <li className={`rounded-xl border px-3 py-2 text-xs ${unintended ? (finding.class === 'severe' ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50') : 'border-[#E4E4E7] bg-white'}`} data-testid="visual-review-finding" data-class={finding.class}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-semibold text-[#171717]">{finding.label || finding.tag || finding.kind}</span>
        <span className="rounded bg-white/70 px-1.5 font-mono text-[10px] text-[#71717A]">{finding.kind}</span>
        <span className="text-[10px] text-[#71717A]">{finding.route} · {finding.viewport}</span>
        <span className="ml-auto text-[10px] font-medium text-[#52525B]">{CLASS_LABELS[finding.class] || finding.class}</span>
      </div>
      {finding.detail ? <p className="mt-1 text-[#3F3F46]">{finding.detail}</p> : null}
      {finding.reason ? <p className="mt-0.5 text-[#71717A]">{finding.reason}</p> : null}
    </li>
  );
}

export default function VisualReviewPanel() {
  const jobId = useGenerationJobStore((s) => s.activeJobId);
  const review = useGenerationJobStore((s) => s.visualReview);
  const busy = useGenerationJobStore((s) => s.visualReviewBusy);
  const error = useGenerationJobStore((s) => s.visualReviewError);
  const decide = useGenerationJobStore((s) => s.decideVisualReview);
  const dismiss = useGenerationJobStore((s) => s.dismissVisualReview);
  const [shotIndex, setShotIndex] = useState(0);

  const findings = review?.findings;
  const unintended = useMemo(() => (findings || []).filter((item) => item.class === 'potential' || item.class === 'severe'), [findings]);
  const intended = useMemo(() => (findings || []).filter((item) => item.class === 'expected' || item.class === 'consequence'), [findings]);
  if (!review) return null;
  const shots = review.shots || [];
  const shot = shots[Math.min(shotIndex, Math.max(0, shots.length - 1))];
  const pending = review.status === 'pending' && !error?.final;

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40 p-3 sm:p-6" role="dialog" aria-modal="true" aria-labelledby="visual-review-title" data-testid="visual-review-panel">
      <div className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-[22px] bg-white shadow-2xl">
        <header className="flex items-start gap-3 border-b border-[#F4F4F5] px-5 py-4">
          <Eye className="mt-0.5 h-5 w-5 shrink-0 text-[#171717]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <h2 id="visual-review-title" className="text-base font-bold text-[#171717]">{OUTCOME_TITLES[review.outcome] || 'Review this edit'}</h2>
            <p className="mt-0.5 text-xs text-[#71717A]">Nothing has been saved yet. Your project stays as it is until you approve.</p>
          </div>
          {!pending ? <button type="button" onClick={dismiss} className="rounded-full p-1.5 text-[#71717A] hover:bg-[#F4F4F5]" aria-label="Close"><X className="h-4 w-4" /></button> : null}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error ? (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800" role="alert" data-testid="visual-review-error">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">{error.code === 'STALE_REVIEW' ? 'Your project changed while this edit waited for review.' : 'The decision could not be completed.'}</p>
                <p className="mt-0.5">{error.message}</p>
                {error.final ? <p className="mt-0.5">Nothing was saved. Run the edit again to check it against the current project.</p> : null}
              </div>
            </div>
          ) : null}

          <section className="mb-4 grid gap-2 text-xs sm:grid-cols-4" aria-label="Summary">
            <div className="rounded-xl border border-[#E4E4E7] px-3 py-2"><p className="text-[#71717A]">Confidence</p><p className="text-sm font-bold text-[#171717]" data-testid="visual-review-confidence">{percent(review.confidence)}</p></div>
            <div className="rounded-xl border border-[#E4E4E7] px-3 py-2"><p className="text-[#71717A]">Pages</p><p className="truncate text-sm font-bold text-[#171717]" title={(review.routes || []).join(', ')}>{(review.routes || []).join(', ') || '—'}</p></div>
            <div className="rounded-xl border border-[#E4E4E7] px-3 py-2"><p className="text-[#71717A]">Screen sizes</p><p className="text-sm font-bold capitalize text-[#171717]">{(review.viewports || []).join(', ') || '—'}</p></div>
            <div className="rounded-xl border border-[#E4E4E7] px-3 py-2"><p className="text-[#71717A]">Checked</p><p className="text-sm font-bold text-[#171717]">{review.compared ?? 0} of {review.planned ?? 0}</p></div>
          </section>

          {(review.reasons || []).length ? (
            <section className="mb-4" aria-label="Reasons">
              <h3 className="mb-1.5 text-xs font-bold text-[#171717]">Why this needs your review</h3>
              <ul className="list-disc space-y-0.5 pl-5 text-xs text-[#3F3F46]" data-testid="visual-review-reasons">{review.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
            </section>
          ) : null}

          {shots.length ? (
            <section className="mb-4" aria-label="Before and after">
              <div className="mb-2 flex flex-wrap gap-1.5" role="tablist" aria-label="Screenshots">
                {shots.map((item, index) => (
                  <button key={item.id} type="button" role="tab" aria-selected={index === shotIndex} onClick={() => setShotIndex(index)}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${index === shotIndex ? 'border-[#171717] bg-[#171717] text-white' : 'border-[#E4E4E7] bg-white text-[#3F3F46] hover:bg-[#FAFAFA]'}`}>
                    {item.route} · {item.viewport}{item.region && item.region !== 'page' ? ` · ${item.region}` : ''}{item.unexpected ? ` · ${item.unexpected} not requested` : ''}
                  </button>
                ))}
              </div>
              {shot ? <div className="flex flex-col gap-3 sm:flex-row"><Shot jobId={jobId} shotId={shot.id} side="before" label="Before" /><Shot jobId={jobId} shotId={shot.id} side="after" label="After" /></div> : null}
            </section>
          ) : <p className="mb-4 text-xs text-[#71717A]">No screenshots were kept for this review.</p>}

          <section className="mb-4" aria-label="Changes not requested">
            <h3 className="mb-1.5 text-xs font-bold text-[#171717]">Changes you did not ask for ({unintended.length})</h3>
            {unintended.length ? <ul className="space-y-1.5" data-testid="visual-review-unintended">{unintended.map((item, index) => <FindingRow key={findingKey(item, index)} finding={item} />)}</ul>
              : <p className="text-xs text-[#71717A]">None found.</p>}
          </section>
          <section className="mb-4" aria-label="Requested changes">
            <h3 className="mb-1.5 text-xs font-bold text-[#171717]">Changes you asked for ({intended.length})</h3>
            {intended.length ? <ul className="space-y-1.5" data-testid="visual-review-intended">{intended.map((item, index) => <FindingRow key={findingKey(item, index)} finding={item} />)}</ul>
              : <p className="text-xs text-[#71717A]">None detected.</p>}
          </section>
          {(review.checks || []).length ? (
            <section className="mb-2" aria-label="Validation">
              <h3 className="mb-1.5 text-xs font-bold text-[#171717]">Checks</h3>
              <ul className="space-y-1 text-xs" data-testid="visual-review-checks">
                {review.checks.map((item) => <li key={item.name} className="rounded-lg bg-[#FAFAFA] px-2.5 py-1.5"><span className="font-mono font-semibold">{item.name}</span> <span className="text-[#71717A]">({item.status})</span>{item.detail ? <span className="text-[#3F3F46]"> — {item.detail}</span> : null}</li>)}
              </ul>
            </section>
          ) : null}
          {(review.changedFiles || []).length ? <p className="text-[11px] text-[#A1A1AA]">Files in this edit: {review.changedFiles.join(', ')}</p> : null}
        </div>

        {pending ? (
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-[#F4F4F5] px-5 py-3">
            <p className="mr-auto text-[11px] text-[#71717A]">Approving runs the build checks again and saves only if your project has not changed since.</p>
            <button type="button" disabled={Boolean(busy)} onClick={() => decide('discard')} data-testid="visual-review-discard"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#E4E4E7] bg-white px-4 py-2 text-xs font-semibold text-[#171717] hover:bg-[#FAFAFA] disabled:opacity-50">
              {busy === 'discard' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />} Discard
            </button>
            <button type="button" disabled={Boolean(busy)} onClick={() => decide('approve')} data-testid="visual-review-approve"
              className="inline-flex items-center gap-1.5 rounded-full bg-[#171717] px-4 py-2 text-xs font-semibold text-white hover:bg-black disabled:opacity-50">
              {busy === 'approve' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />} Approve and save
            </button>
          </footer>
        ) : null}
      </div>
    </div>,
    document.body
  );
}
