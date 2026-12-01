import React, { useEffect, useRef, useState } from 'react';
import { Mic, Square, Loader2 } from 'lucide-react';
import { templateSiteService } from '../../services/templateSiteService';

const MAX_SECONDS = 240;
const TARGET_RATE = 16000;

// Browsers record webm/ogg/mp4; the speech model takes WAV, so the clip is decoded and re-encoded as 16 kHz mono PCM.
async function toWav(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.ceil(decoded.duration * TARGET_RATE);
    const offline = new OfflineAudioContext(1, frames, TARGET_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const samples = (await offline.startRendering()).getChannelData(0);
    const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const text = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, samples.length * 2, true);
    samples.forEach((value, i) => { const clamped = Math.max(-1, Math.min(1, value)); view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true); });
    return new Blob([view], { type: 'audio/wav' });
  } finally { ctx.close(); }
}

// A mic for the AI instruction box: record, transcribe on the server, hand the text to onText.
export default function VoiceInputButton({ onText, disabled }) {
  const [state, setState] = useState('idle'); // idle | recording | transcribing
  const [error, setError] = useState('');
  const recorder = useRef(null);
  const stream = useRef(null);
  const timer = useRef(null);
  const button = useRef(null);
  const meter = useRef(null);
  const frame = useRef(0);
  const peak = useRef(0);
  const [heard, setHeard] = useState(false);

  const release = () => {
    clearTimeout(timer.current);
    cancelAnimationFrame(frame.current);
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    meter.current?.close().catch(() => {});
    meter.current = null;
    if (button.current) { button.current.style.transform = ''; button.current.style.boxShadow = ''; }
    setHeard(false);
  };

  // The round button itself shows what the microphone hears: it vibrates and glows with your voice, and stays plain when it is silent.
  const watchLevel = (mediaStream) => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const context = new Ctx();
      const node = context.createAnalyser();
      node.fftSize = 512;
      context.createMediaStreamSource(mediaStream).connect(node);
      meter.current = context;
      const data = new Uint8Array(node.fftSize);
      let level = 0;
      let isHeard = false;
      let quietSince = performance.now();
      const loop = (now) => {
        frame.current = requestAnimationFrame(loop);
        node.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) { const v = (data[i] - 128) / 128; sum += v * v; }
        const loud = Math.min(1, Math.sqrt(sum / data.length) * 8);
        level = loud > level ? loud : level * 0.8;
        peak.current = Math.max(peak.current, loud);
        const speaking = level > 0.06;
        if (speaking) quietSince = now;
        const nowHeard = now - quietSince < 600;
        if (nowHeard !== isHeard) { isHeard = nowHeard; setHeard(nowHeard); }
        const el = button.current;
        if (!el) return;
        if (speaking) {
          const jitter = (Math.random() - 0.5) * level * 2.5;
          el.style.transform = `translate(${jitter}px, ${(Math.random() - 0.5) * level * 2.5}px) scale(${1 + level * 0.35})`;
          el.style.boxShadow = `0 0 0 ${2 + level * 8}px rgba(94, 123, 95, ${0.15 + level * 0.3})`;
        } else { el.style.transform = ''; el.style.boxShadow = ''; }
      };
      frame.current = requestAnimationFrame(loop);
    } catch { /* recording still works without the level display */ }
  };
  useEffect(() => () => { if (recorder.current?.state === 'recording') recorder.current.ondataavailable = recorder.current.onstop = null; release(); }, []);

  const start = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { setError('Voice input is not supported in this browser.'); return; }
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch { setError('Microphone access was blocked.'); return; }
    peak.current = 0;
    watchLevel(stream.current);
    const chunks = [];
    const rec = new MediaRecorder(stream.current);
    recorder.current = rec;
    rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    rec.onstop = async () => {
      const silent = peak.current < 0.02;
      release();
      if (silent) { setError('No sound was picked up. Check that the right microphone is selected and not muted.'); setState('idle'); return; }
      setState('transcribing');
      try {
        const wav = await toWav(new Blob(chunks, { type: rec.mimeType }));
        const { data } = await templateSiteService.transcribeVoice(wav);
        const text = (data?.text || '').trim();
        if (text) onText(text); else setError('No speech was heard.');
      } catch (err) {
        setError(err?.response?.data?.error?.message || 'The recording could not be transcribed.');
      } finally { setState('idle'); }
    };
    rec.start();
    setState('recording');
    timer.current = setTimeout(() => rec.state === 'recording' && rec.stop(), MAX_SECONDS * 1000);
  };

  const stop = () => recorder.current?.state === 'recording' && recorder.current.stop();
  const recording = state === 'recording';
  const busy = state === 'transcribing';

  return (
    <div className="flex items-center gap-2">
      {error ? <span role="alert" className="text-[11px] text-[#A4493A]">{error}</span> : null}
      {recording ? <span className={`text-[11px] ${heard ? 'text-[#3F5E41]' : 'text-[#7A7366]'}`}>{heard ? 'Hearing you… tap to stop' : 'Silent… speak now, tap to stop'}</span> : null}
      {busy ? <span className="text-[11px] text-[#7A7366]">Transcribing…</span> : null}
      <button ref={button} type="button" onClick={recording ? stop : start} disabled={disabled || busy}
        aria-label={recording ? 'Stop recording' : 'Dictate instruction with your voice'} title={recording ? 'Stop recording' : 'Speak your instruction'}
        className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:opacity-50 ${recording ? (heard ? 'border-[#3F5E41] bg-[#3F5E41] text-white' : 'border-[#A4493A] bg-[#A4493A] text-white') : 'border-[#DDD6C8] bg-white text-[#3F5E41] hover:bg-[#E8F0E8]'}`}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : recording ? <Square className="h-3.5 w-3.5" /> : <Mic className="h-4 w-4" />}
      </button>
    </div>
  );
}
