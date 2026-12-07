import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Clock, AlertTriangle, X } from 'lucide-react';
import { useJobNoticeStore } from '../../store/jobNoticeStore';

const minutes = (seconds) => Math.max(1, Math.round(seconds / 60));

export default function JobNoticePopup() {
  const notice = useJobNoticeStore((s) => s.notice);
  const close = useJobNoticeStore((s) => s.close);

  useEffect(() => {
    if (!notice) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [notice, close]);

  if (!notice) return null;
  const blocked = notice.kind === 'blocked';
  const estimate = notice.estimate;
  const low = estimate?.expectedSeconds ? minutes(estimate.expectedSeconds) : null;
  const high = estimate?.maxSeconds ? Math.max(low || 1, minutes(estimate.maxSeconds)) : null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div role="dialog" aria-modal="true" aria-label={blocked ? 'A job is already running' : 'Generation started'} className="relative w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-2xl">
        <button type="button" onClick={close} aria-label="Close" className="absolute right-3 top-3 rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600"><X className="h-4 w-4" /></button>
        <div className={`mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full ${blocked ? 'bg-amber-100 text-amber-600' : 'bg-zinc-100 text-zinc-700'}`}>
          {blocked ? <AlertTriangle className="h-5 w-5" /> : <Clock className="h-5 w-5" />}
        </div>
        {blocked ? (
          <>
            <h3 className="text-base font-bold text-[#111827]">Please wait for the running job</h3>
            <p className="mt-1.5 text-sm text-[#64748B]">{notice.message}</p>
          </>
        ) : (
          <>
            <h3 className="text-base font-bold text-[#111827]">{notice.label || 'Your job has started'}</h3>
            {low ? (
              <p className="mt-1.5 text-sm text-[#64748B]">
                This usually takes <span className="font-semibold text-[#111827]">{low === high ? `about ${low} min` : `${low}–${high} min`}</span>, and can take a little longer. You can leave this page; it keeps working and you will be told when it is ready.
              </p>
            ) : (
              <p className="mt-1.5 text-sm text-[#64748B]">It keeps working in the background. You will be told when it is ready.</p>
            )}
          </>
        )}
        <button type="button" onClick={close} className="mt-5 w-full rounded-lg bg-zinc-900 py-2 text-sm font-medium text-white hover:bg-black">Got it</button>
      </div>
    </div>,
    document.body
  );
}
