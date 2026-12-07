import React, { useEffect, useState } from 'react';

const minutes = (seconds) => Math.max(1, Math.round(seconds / 60));

/** "Usually takes 3–5 min" for a running job, from the estimate the server sends (expected time, then expected time plus a buffer). */
export default function JobTimeEstimate({ estimate, startedAt, className = '' }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  if (!estimate?.expectedSeconds) return null;

  const from = startedAt ? new Date(startedAt).getTime() : null;
  const elapsed = from && Number.isFinite(from) ? Math.max(0, (now - from) / 1000) : null;
  const low = minutes(estimate.expectedSeconds);
  const high = Math.max(low, minutes(estimate.maxSeconds));
  const range = low === high ? `about ${low} min` : `${low}–${high} min`;

  let text = `Usually takes ${range}`;
  if (elapsed !== null && elapsed > estimate.maxSeconds) text = 'Taking longer than usual. It is still working, you can leave this page.';
  else if (elapsed !== null && elapsed > 60) text = `About ${Math.max(1, minutes(estimate.maxSeconds - elapsed))} min left at most · usually ${range}`;

  return <p className={`text-[11px] text-[#64748B] ${className}`}>{text}</p>;
}
