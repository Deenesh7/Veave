import React from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { Modal, GhostButton, ink, muted, line } from './ui';

/**
 * Asked when a video is put behind a section: does it play with its sound, or silently? The answer is kept with that section's video in the
 * website's code, so every page, the preview and the published website follow it. `ask` is { resolve(sound | null), count } or null.
 */
export default function VideoSoundAsk({ ask, zClass = 'z-[100]' }) {
  const answer = (value) => ask?.resolve(value);
  const several = (ask?.count || 1) > 1;
  return (
    <Modal open={Boolean(ask)} onClose={() => answer(null)} title={several ? 'Play these videos with sound?' : 'Play this video with sound?'} zClass={zClass}>
      <p className={`text-sm leading-relaxed ${ink}`}>{several ? 'They play' : 'It plays'} behind this section. Choose whether visitors hear {several ? 'their' : 'its'} sound.</p>
      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        <button type="button" autoFocus onClick={() => answer(true)} className={`flex items-start gap-3 rounded-lg border ${line} bg-white p-3 text-left hover:border-[#5E7B5F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F]`}>
          <Volume2 className={`mt-0.5 h-5 w-5 shrink-0 ${ink}`} aria-hidden="true" />
          <span><span className={`block text-sm font-semibold ${ink}`}>With audio</span><span className={`block text-xs ${muted}`}>The sound plays once the visitor clicks or taps the page (browsers allow no sound before that).</span></span>
        </button>
        <button type="button" onClick={() => answer(false)} className={`flex items-start gap-3 rounded-lg border ${line} bg-white p-3 text-left hover:border-[#5E7B5F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F]`}>
          <VolumeX className={`mt-0.5 h-5 w-5 shrink-0 ${ink}`} aria-hidden="true" />
          <span><span className={`block text-sm font-semibold ${ink}`}>Without audio</span><span className={`block text-xs ${muted}`}>Always muted, with the volume at zero. No sound at all, anywhere.</span></span>
        </button>
      </div>
      <div className="mt-4 flex justify-end"><GhostButton onClick={() => answer(null)}>Cancel</GhostButton></div>
    </Modal>
  );
}
