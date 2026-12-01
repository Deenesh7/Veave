import React, { useEffect, useRef, useState } from 'react';
import { Mic, X, Check, Loader2 } from 'lucide-react';
import { templateSiteService } from '../../services/templateSiteService';

const MAX_SECONDS = 240;
const WARN_SECONDS = 30;
const TARGET_RATE = 16000;
const STEP = 4;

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

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

// A live, scrolling waveform of the microphone level; it fills whatever width it is given and redraws when that width changes.
function Waveform({ analyser }) {
  const canvas = useRef(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el || !analyser) return undefined;
    const ctx = el.getContext('2d');
    const data = new Uint8Array(analyser.fftSize);
    let levels = [];
    let frame = 0;
    let last = 0;
    let width = 0;
    let height = 0;
    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      width = el.clientWidth;
      height = el.clientHeight;
      el.width = Math.max(1, Math.round(width * ratio));
      el.height = Math.max(1, Math.round(height * ratio));
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    resize();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(el);
    let level = 0;
    let flip = 1;
    const draw = (now) => {
      frame = requestAnimationFrame(draw);
      const slots = Math.max(2, Math.floor(width / STEP) + 2);
      if (now - last > 40) {
        last = now;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) { const v = (data[i] - 128) / 128; sum += v * v; }
        const loud = Math.min(1, Math.sqrt(sum / data.length) * 7);
        // Up fast when you speak, down slowly when it goes quiet; below a small floor it is a flat line.
        level = loud > level ? loud : level * 0.72;
        const shown = level < 0.04 ? 0 : level;
        flip = -flip;
        levels.push(shown * flip);
      }
      if (levels.length > slots) levels = levels.slice(levels.length - slots);
      ctx.clearRect(0, 0, width, height);
      const mid = height / 2;
      const amp = mid - 2;
      ctx.strokeStyle = '#3F5E41';
      ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(0, mid);
      for (let i = 0; i < slots; i += 1) {
        const index = levels.length - slots + i;
        const value = index >= 0 ? levels[index] : 0;
        ctx.lineTo(i * STEP, mid - value * amp);
      }
      ctx.stroke();
    };
    frame = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
  }, [analyser]);
  return <canvas ref={canvas} aria-hidden="true" className="h-6 w-16 min-w-[2rem] max-w-[6rem] flex-1 sm:w-24" />;
}

// A mic for the AI instruction box: record with a live waveform, then transcribe on the server and hand the text to onText.
export default function VoiceInputButton({ onText, disabled }) {
  const [state, setState] = useState('idle'); // idle | recording | transcribing
  const [error, setError] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [analyser, setAnalyser] = useState(null);
  const recorder = useRef(null);
  const stream = useRef(null);
  const meter = useRef(null);
  const timer = useRef(null);
  const tick = useRef(null);
  const cancelled = useRef(false);

  const release = () => {
    clearTimeout(timer.current);
    clearInterval(tick.current);
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    meter.current?.close().catch(() => {});
    meter.current = null;
    setAnalyser(null);
  };
  useEffect(() => () => { cancelled.current = true; if (recorder.current?.state === 'recording') recorder.current.stop(); release(); }, []);

  const start = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { setError('Voice input is not supported in this browser.'); return; }
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch { setError('Microphone access was blocked.'); return; }
    cancelled.current = false;
    const chunks = [];
    const rec = new MediaRecorder(stream.current);
    recorder.current = rec;
    rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    rec.onstop = async () => {
      release();
      if (cancelled.current) { setState('idle'); return; }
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
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const context = new Ctx();
      const node = context.createAnalyser();
      node.fftSize = 512;
      context.createMediaStreamSource(stream.current).connect(node);
      meter.current = context;
      setAnalyser(node);
    } catch { /* the recording still works without the waveform */ }
    rec.start();
    setSeconds(0);
    setState('recording');
    const began = Date.now();
    tick.current = setInterval(() => setSeconds(Math.min(MAX_SECONDS, Math.floor((Date.now() - began) / 1000))), 250);
    timer.current = setTimeout(() => rec.state === 'recording' && rec.stop(), MAX_SECONDS * 1000);
  };

  const finish = () => recorder.current?.state === 'recording' && recorder.current.stop();
  const cancel = () => { cancelled.current = true; setError(''); if (recorder.current?.state === 'recording') recorder.current.stop(); else release(); };
  const recording = state === 'recording';
  const busy = state === 'transcribing';
  const left = MAX_SECONDS - seconds;

  return (
    <div className="flex min-w-0 items-center gap-1.5" onKeyDown={(event) => { if (recording && event.key === 'Escape') { event.stopPropagation(); cancel(); } }}>
      {error && !recording ? <span role="alert" className="text-[11px] text-[#A4493A]">{error}</span> : null}
      {recording ? (
        <div role="status" aria-live="polite" className="flex h-8 min-w-0 items-center gap-1.5 rounded-full border border-[#DDD6C8] bg-white pl-0.5 pr-0.5">
          <button type="button" onClick={cancel} aria-label="Cancel recording" title="Cancel (Esc)"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[#7A7366] transition hover:bg-[#EFEBE1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F]"><X className="h-3.5 w-3.5" /></button>
          <Waveform analyser={analyser} />
          <span className={`shrink-0 font-mono text-[11px] tabular-nums ${left <= WARN_SECONDS ? 'text-[#A4493A]' : 'text-[#3A362E]'}`} title={`Up to ${clock(MAX_SECONDS)}`}>{left <= WARN_SECONDS ? clock(left) : clock(seconds)}</span>
          <button type="button" onClick={finish} aria-label="Stop and transcribe" title="Done"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#3F5E41] text-white transition hover:bg-[#2F4A31] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F]"><Check className="h-3.5 w-3.5" /></button>
        </div>
      ) : (
        <button type="button" onClick={start} disabled={disabled || busy}
          aria-label={busy ? 'Transcribing' : 'Dictate instruction with your voice'} title={busy ? 'Transcribing…' : 'Speak your instruction'}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#DDD6C8] bg-white text-[#3F5E41] transition hover:bg-[#E8F0E8] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:opacity-60">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
        </button>
      )}
    </div>
  );
}
