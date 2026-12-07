import React from 'react';
import { Loader2 } from 'lucide-react';

// A page being built: each block fills in when the generation job reaches its share of the work (the job's own progress).
const BLOCKS = [
  { id: 'header', from: 8 },
  { id: 'hero', from: 25 },
  { id: 'cards', from: 45 },
  { id: 'split', from: 60 },
  { id: 'stats', from: 72 },
  { id: 'footer', from: 82 }
];

const line = (w, tone = 'bg-zinc-200') => <div className={`h-2.5 rounded-full ${tone}`} style={{ width: w }} />;

function Block({ ready, active, children, className = '' }) {
  return (
    <div className={`transition-all duration-700 ${ready ? 'opacity-100 translate-y-0' : 'opacity-40 translate-y-1'} ${active ? 'animate-pulse' : ''} ${className}`}>
      {children}
    </div>
  );
}

export function StudioProgressiveSkeleton({ progress = null, currentStepName = 'Designing components...' }) {
  const value = Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0;
  const reached = BLOCKS.filter((block) => value >= block.from).length;
  const state = (id) => { const index = BLOCKS.findIndex((block) => block.id === id); return { ready: index < reached, active: index === reached - 1 }; };
  const fill = (id, on, off = 'bg-zinc-100') => (state(id).ready ? on : off);

  return (
    <div className="h-full w-full select-none bg-[#F1F2F4] p-3 sm:p-5">
      <div className="flex h-full w-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm">
        <div className="flex items-center gap-3 border-b border-zinc-200 bg-zinc-50 px-3 py-2">
          <span className="flex gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-zinc-300" /><span className="h-2.5 w-2.5 rounded-full bg-zinc-300" /><span className="h-2.5 w-2.5 rounded-full bg-zinc-300" /></span>
          <span className="mx-auto h-5 w-full max-w-sm rounded-md bg-white ring-1 ring-zinc-200" />
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-6 px-6 py-5 sm:px-10">
            <Block {...state('header')} className="flex shrink-0 items-center justify-between gap-6">
              <div className="flex items-center gap-3"><div className={`h-8 w-8 rounded-lg ${fill('header', 'bg-zinc-800', 'bg-zinc-200')}`} />{line('7rem', fill('header', 'bg-zinc-400'))}</div>
              <div className="hidden items-center gap-6 sm:flex">{['3rem', '4rem', '3.5rem', '3rem'].map((w, i) => <div key={i}>{line(w, fill('header', 'bg-zinc-300'))}</div>)}<div className={`h-8 w-20 rounded-md ${fill('header', 'bg-zinc-800', 'bg-zinc-200')}`} /></div>
            </Block>

            <Block {...state('hero')} className="grid shrink-0 items-center gap-8 md:grid-cols-2">
              <div className="space-y-3">
                <div className={`h-6 w-3/4 rounded-md ${fill('hero', 'bg-zinc-800', 'bg-zinc-200')}`} />
                <div className={`h-6 w-1/2 rounded-md ${fill('hero', 'bg-zinc-800', 'bg-zinc-200')}`} />
                <div className="space-y-2 pt-2">{line('92%', fill('hero', 'bg-zinc-300'))}{line('84%', fill('hero', 'bg-zinc-300'))}{line('66%', fill('hero', 'bg-zinc-300'))}</div>
                <div className="flex gap-3 pt-2"><div className={`h-9 w-28 rounded-md ${fill('hero', 'bg-zinc-800', 'bg-zinc-200')}`} /><div className={`h-9 w-24 rounded-md ${fill('hero', 'bg-zinc-200')}`} /></div>
              </div>
              <div className={`aspect-[16/10] w-full rounded-xl ${fill('hero', 'bg-gradient-to-br from-zinc-200 to-zinc-300', 'bg-zinc-100')}`} />
            </Block>

            <Block {...state('cards')} className="grid shrink-0 gap-4 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="space-y-3 rounded-xl border border-zinc-200 p-4">
                  <div className={`h-20 rounded-lg ${fill('cards', 'bg-zinc-200')}`} />{line('70%', fill('cards', 'bg-zinc-400'))}{line('95%', fill('cards', 'bg-zinc-200'))}{line('60%', fill('cards', 'bg-zinc-200'))}
                </div>
              ))}
            </Block>

            <Block {...state('split')} className="grid shrink-0 items-center gap-8 md:grid-cols-2">
              <div className={`aspect-[16/10] rounded-xl ${fill('split', 'bg-gradient-to-br from-zinc-300 to-zinc-200')}`} />
              <div className="space-y-2.5"><div className={`h-5 w-2/3 rounded-md ${fill('split', 'bg-zinc-700', 'bg-zinc-200')}`} />{line('96%', fill('split', 'bg-zinc-300'))}{line('90%', fill('split', 'bg-zinc-300'))}{line('78%', fill('split', 'bg-zinc-300'))}{line('88%', fill('split', 'bg-zinc-300'))}</div>
            </Block>

            <Block {...state('stats')} className="grid shrink-0 grid-cols-4 gap-4">
              {[0, 1, 2, 3].map((i) => <div key={i} className="space-y-2 text-center"><div className={`mx-auto h-6 w-16 rounded-md ${fill('stats', 'bg-zinc-700', 'bg-zinc-200')}`} /><div className="mx-auto w-20">{line('100%', fill('stats', 'bg-zinc-300'))}</div></div>)}
            </Block>

            <Block {...state('footer')} className="mt-auto flex shrink-0 items-center justify-between border-t border-zinc-200 pt-4">
              {line('9rem', fill('footer', 'bg-zinc-400'))}<div className="flex gap-4">{['3rem', '3rem', '3rem'].map((w, i) => <div key={i}>{line(w, fill('footer', 'bg-zinc-300'))}</div>)}</div>
            </Block>
          </div>
        </div>

        <div className="flex items-center gap-3 border-t border-zinc-200 bg-white px-4 py-3" role="status" aria-live="polite">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-zinc-700" />
          <p className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-800">{currentStepName}</p>
          <span className="shrink-0 text-xs tabular-nums text-zinc-500">{Math.round(value)}%</span>
        </div>
        <div className="h-1 bg-zinc-100"><div className="h-full bg-zinc-900 transition-all duration-700" style={{ width: `${value}%` }} /></div>
      </div>
    </div>
  );
}
