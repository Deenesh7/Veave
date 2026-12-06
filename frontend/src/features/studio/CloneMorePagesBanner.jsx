import React, { useEffect, useState } from 'react';
import { Layers, X } from 'lucide-react';
import { aiCreationService } from '../../services/aiCreationService';

/**
 * Shown on a cloned website that holds only some of the real site's pages. One click adds the next batch to this same
 * project (the server re-crawls the real site and builds just the pages the project lacks); nothing is created or replaced.
 */
export function CloneMorePagesBanner({ projectId, isGenerating, onConfirm }) {
  const [progress, setProgress] = useState(null);
  const [dismissedFor, setDismissedFor] = useState(null);

  useEffect(() => {
    if (!projectId || isGenerating) return undefined;
    let cancelled = false;
    aiCreationService.getCloneProgress(projectId)
      .then((res) => { if (!cancelled) setProgress(res.data?.progress || null); })
      .catch(() => { if (!cancelled) setProgress(null); });
    return () => { cancelled = true; };
  }, [projectId, isGenerating]);

  if (!progress?.isClone || !progress.remaining || isGenerating || dismissedFor === `${projectId}:${progress.built}`) return null;
  const next = Math.min(progress.batchSize, progress.remaining);

  return (
    <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-40 max-w-[92%] bg-zinc-900 text-white pl-4 pr-3 py-3 rounded-2xl shadow-2xl border border-white/20 flex items-center gap-3 text-xs">
      <Layers size={18} className="shrink-0 text-indigo-300" />
      <div className="leading-snug">
        <p className="font-bold">Only {progress.built} of {progress.total} pages are cloned so far.</p>
        <p className="text-zinc-300">Clone the next {next} page{next === 1 ? '' : 's'} and add {next === 1 ? 'it' : 'them'} to this website?</p>
      </div>
      <button
        type="button"
        onClick={() => onConfirm(next)}
        className="shrink-0 rounded-full bg-indigo-500 hover:bg-indigo-400 px-4 py-2 font-bold"
      >
        Clone next {next}
      </button>
      <button
        type="button"
        aria-label="Not now"
        onClick={() => setDismissedFor(`${projectId}:${progress.built}`)}
        className="shrink-0 rounded-full p-1.5 text-zinc-400 hover:text-white hover:bg-white/10"
      >
        <X size={14} />
      </button>
    </div>
  );
}
