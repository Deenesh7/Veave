import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Crop, ExternalLink, Loader2, Maximize2, RefreshCw, Search, ShieldAlert, ShieldCheck, Trash2, Upload, X, Replace } from 'lucide-react';
import { useGenerationJobStore } from '../../store/generationJobStore';
import { aiCreationService } from '../../services/aiCreationService';

// Pictures are served to the signed-in owner only, so they are fetched with the app's credentials and shown from a local object address.
// `variant`: thumb (a small copy of the original), processed (what the website will use) or original (the untouched file). `version` makes a
// processed picture load again when its settings changed.
const blobCache = new Map();
// Where the pictures are fetched from: the website builder's job by default, or another flow's (Template Studio) through `source.blob`.
const defaultBlob = (jobId, imageId, variant, version) => aiCreationService.reviewImageBlob(jobId, imageId, variant, version);
const BlobSource = createContext(defaultBlob);
function useReviewImage(jobId, imageId, variant = 'thumb', version = '') {
  const fetchBlob = useContext(BlobSource);
  const key = `${jobId}/${imageId}/${variant}/${version}`;
  const [src, setSrc] = useState(blobCache.get(key) || '');
  useEffect(() => {
    if (!jobId || !imageId) return undefined;
    if (blobCache.has(key)) { setSrc(blobCache.get(key)); return undefined; }
    let alive = true;
    fetchBlob(jobId, imageId, variant, version).then((res) => {
      const url = URL.createObjectURL(res.data);
      blobCache.set(key, url);
      if (alive) setSrc(url);
    }).catch(() => {});
    return () => { alive = false; };
  }, [key, jobId, imageId, variant]);
  return src;
}

const QUALITY = {
  good: 'bg-emerald-50 text-emerald-700 border-emerald-200', acceptable: 'bg-amber-50 text-amber-700 border-amber-200', low: 'bg-orange-50 text-orange-700 border-orange-200', rejected: 'bg-red-50 text-red-700 border-red-200'
};
const FIT_LABEL = { cover: 'Cover (crop around the subject)', contain: 'Contain (whole picture)', pad: 'Pad (whole picture on a matching background)', auto: 'Automatic' };

const VERIFICATION = {
  official: { label: 'Verified: official source', tone: 'bg-emerald-50 text-emerald-700 border-emerald-200', Icon: ShieldCheck },
  'third-party': { label: 'Third-party source', tone: 'bg-amber-50 text-amber-700 border-amber-200', Icon: ShieldCheck },
  'owner-provided': { label: 'Uploaded by you', tone: 'bg-sky-50 text-sky-700 border-sky-200', Icon: ShieldCheck },
  unverified: { label: 'Not verified', tone: 'bg-red-50 text-red-700 border-red-200', Icon: ShieldAlert }
};
const PERSON_BLOCKED = new Set(['hero', 'about', 'logo', 'infrastructure', 'facilities', 'laboratories', 'research']);

function Card({ jobId, record, selected, section, sections, busy, onToggle, onSection, onRemove, onReplace, onPreview, onAdjust }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const processed = record.processed;
  const src = useReviewImage(jobId, record.id, showOriginal || !processed || processed.error ? 'thumb' : 'processed', processed?.at || '');
  const verification = VERIFICATION[record.verification] || VERIFICATION.unverified;
  const host = record.sourceHost || (() => { try { return new URL(record.sourcePage).hostname.replace(/^www\./, ''); } catch { return 'unknown'; } })();
  const replaceInput = useRef(null);
  return (
    <div className={`group relative flex flex-col overflow-hidden rounded-xl border bg-white transition ${selected ? 'border-emerald-500 ring-2 ring-emerald-500/30' : 'border-zinc-200'}`} data-testid="image-card">
      <button type="button" onClick={onToggle} disabled={busy} className="relative block aspect-[4/3] w-full overflow-hidden bg-zinc-100 text-left" aria-pressed={selected} aria-label={selected ? 'Deselect this image' : 'Select this image'}>
        {src ? <img src={src} alt={record.alt || record.title || 'Discovered image'} className="h-full w-full object-cover" loading="lazy" /> : <span className="flex h-full items-center justify-center"><Loader2 className="h-4 w-4 animate-spin text-zinc-400" /></span>}
        <span className={`absolute left-2 top-2 flex h-6 w-6 items-center justify-center rounded-full border-2 ${selected ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-white bg-black/30 text-transparent'}`}><Check className="h-3.5 w-3.5 stroke-[3]" /></span>
        <span className="absolute right-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-white">{Math.round(record.relevance || 0)}% relevant</span>
      </button>
      <div className="flex flex-1 flex-col gap-1.5 p-2.5 text-left">
        <p className="line-clamp-2 text-xs font-medium text-zinc-900" title={record.title || record.alt}>{record.title || record.alt || 'Untitled image'}</p>
        <div className="flex flex-wrap items-center gap-1">
          <span className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] ${verification.tone}`}><verification.Icon className="h-3 w-3" />{verification.label}</span>
          <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600">{record.width}×{record.height} {String(record.format || '').toUpperCase()}</span>
        </div>
        {record.sourcePage ? (
          <a href={record.sourcePage} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 truncate text-[11px] text-zinc-500 hover:text-zinc-800" title={record.sourcePage}><ExternalLink className="h-3 w-3 shrink-0" /><span className="truncate">{host}</span></a>
        ) : <span className="text-[11px] text-zinc-500">{host}</span>}
        <p className="text-[10px] text-zinc-400" title={record.license?.detail}>Licence: {record.license?.status || 'unknown'}</p>
        {processed && !processed.error ? (
          <div className="rounded-lg bg-zinc-50 p-1.5 text-[10px] leading-4 text-zinc-600" data-testid="processing-info">
            <div className="flex items-center justify-between gap-1">
              <span className="font-medium text-zinc-800">{showOriginal ? 'Original' : 'Processed'}</span>
              <button type="button" onClick={() => setShowOriginal((value) => !value)} className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-100">Show {showOriginal ? 'processed' : 'original'}</button>
            </div>
            <div>Original {processed.original.width}×{processed.original.height} → {processed.output.width}×{processed.output.height} for {processed.target.note} ({processed.target.width}×{processed.target.height})</div>
            <div>{FIT_LABEL[processed.strategy] || processed.strategy}{processed.cropped && processed.cropped !== '0%' ? ` · ${processed.cropped} trimmed` : ''} · focal {Math.round(processed.focal.x * 100)}% / {Math.round(processed.focal.y * 100)}%{processed.manualFocal ? ' (yours)' : ''}</div>
            <div className="flex items-center gap-1"><span className={`rounded-full border px-1.5 py-px ${QUALITY[processed.quality?.level] || QUALITY.acceptable}`} title={processed.quality?.label}>{processed.quality?.level || 'checked'}</span><span className="truncate" title={processed.quality?.label}>{processed.quality?.label}</span></div>
          </div>
        ) : (processed?.error ? <p className="text-[10px] text-red-600">Could not be processed: {processed.error}</p> : null)}
        <label className="mt-auto flex items-center gap-1.5 text-[11px] text-zinc-500">
          Use for
          <select value={section} onChange={(event) => onSection(event.target.value)} disabled={busy} className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-1 py-0.5 text-[11px] text-zinc-800">
            {sections.map((option) => <option key={option.id} value={option.id} disabled={record.category === 'faculty' && PERSON_BLOCKED.has(option.id)}>{option.label}</option>)}
          </select>
        </label>
        <div className="flex items-center gap-1 pt-0.5">
          <button type="button" onClick={onPreview} className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-1.5 py-1 text-[11px] text-zinc-600 hover:bg-zinc-50"><Maximize2 className="h-3 w-3" />Preview</button>
          <button type="button" onClick={onAdjust} disabled={busy || !processed || Boolean(processed?.error)} className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-1.5 py-1 text-[11px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-40" data-testid="adjust-image"><Crop className="h-3 w-3" />Adjust</button>
          <button type="button" onClick={() => replaceInput.current?.click()} disabled={busy} className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-1.5 py-1 text-[11px] text-zinc-600 hover:bg-zinc-50" title="Upload your own picture instead of this one"><Replace className="h-3 w-3" />Replace</button>
          <button type="button" onClick={onRemove} disabled={busy} className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-red-600 hover:bg-red-50" title="Remove from the review"><Trash2 className="h-3 w-3" />Remove</button>
          <input ref={replaceInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) onReplace(file); }} />
        </div>
      </div>
    </div>
  );
}

function Lightbox({ jobId, record, onClose }) {
  const original = useReviewImage(jobId, record.id, 'original');
  const processed = useReviewImage(jobId, record.id, 'processed', record.processed?.at || '');
  const info = record.processed;
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-6" onClick={onClose} role="dialog" aria-label="Image preview">
      <div className="max-h-full w-full max-w-6xl overflow-auto rounded-xl bg-white p-3" onClick={(event) => event.stopPropagation()}>
        <div className="grid gap-3 md:grid-cols-2">
          <figure><figcaption className="mb-1 text-xs font-medium text-zinc-700">Original{info ? ` · ${info.original.width}×${info.original.height}` : ''}</figcaption>{original ? <img src={original} alt={record.alt || record.title} className="max-h-[65vh] w-full rounded-lg bg-zinc-100 object-contain" /> : <Loader2 className="mx-auto h-5 w-5 animate-spin text-zinc-400" />}</figure>
          <figure><figcaption className="mb-1 text-xs font-medium text-zinc-700">Processed for the website{info && !info.error ? ` · ${info.output.width}×${info.output.height} · ${info.strategy}` : ''}</figcaption>{processed ? <img src={processed} alt={record.alt || record.title} className="max-h-[65vh] w-full rounded-lg bg-zinc-100 object-contain" /> : <Loader2 className="mx-auto h-5 w-5 animate-spin text-zinc-400" />}</figure>
        </div>
        <div className="mt-2 flex items-center justify-between gap-3 text-xs text-zinc-600">
          <span className="truncate">{record.title || record.alt}</span>
          {record.sourcePage ? <a href={record.sourcePage} target="_blank" rel="noreferrer noopener" className="inline-flex shrink-0 items-center gap-1 text-zinc-800 underline">Original source <ExternalLink className="h-3 w-3" /></a> : null}
          <button type="button" onClick={onClose} className="rounded-md border border-zinc-200 px-2 py-1">Close</button>
        </div>
      </div>
    </div>
  );
}

/** Choose contain or cover, click the picture to set the focal point, or restore the automatic settings. The original is never changed. */
function AdjustDialog({ jobId, record, section, onClose, onApply }) {
  const processed = record.processed;
  const original = useReviewImage(jobId, record.id, 'original');
  const result = useReviewImage(jobId, record.id, 'processed', processed?.at || '');
  const [fit, setFit] = useState(record.fit || 'auto');
  const [focal, setFocal] = useState(record.focal || (processed?.focal ? { x: processed.focal.x, y: processed.focal.y } : { x: 0.5, y: 0.5 }));
  const [busy, setBusy] = useState(false);
  const run = async (body) => { setBusy(true); try { await onApply({ action: 'adjust', id: record.id, section, ...body }); } finally { setBusy(false); } };
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-6" onClick={onClose} role="dialog" aria-label="Adjust image">
      <div className="max-h-full w-full max-w-5xl overflow-auto rounded-xl bg-white p-4 text-left" onClick={(event) => event.stopPropagation()}>
        <h3 className="text-sm font-semibold text-zinc-900">Adjust the picture for {processed?.target?.note || 'its section'}</h3>
        <p className="mt-0.5 text-xs text-zinc-500">The target is {processed?.target?.width}×{processed?.target?.height}. Click the original to say where the important subject is; the crop is placed on it. Your original file is never changed.</p>
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-1 text-xs font-medium text-zinc-700">Original {processed?.original?.width}×{processed?.original?.height} — click to set the focal point</p>
            <div className="relative cursor-crosshair overflow-hidden rounded-lg bg-zinc-100" onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); setFocal({ x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)), y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) }); }} data-testid="focal-area">
              {original ? <img src={original} alt="Original" className="block max-h-[55vh] w-full object-contain" draggable={false} /> : <Loader2 className="mx-auto my-10 h-5 w-5 animate-spin text-zinc-400" />}
              <span className="pointer-events-none absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-emerald-500/60 shadow" style={{ left: `${focal.x * 100}%`, top: `${focal.y * 100}%` }} />
            </div>
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-zinc-700">Processed {processed?.output?.width}×{processed?.output?.height} · {FIT_LABEL[processed?.strategy] || processed?.strategy}</p>
            <div className="overflow-hidden rounded-lg bg-zinc-100">{result ? <img src={result} alt="Processed" className="block max-h-[55vh] w-full object-contain" /> : <Loader2 className="mx-auto my-10 h-5 w-5 animate-spin text-zinc-400" />}</div>
            <p className="mt-1 text-[11px] text-zinc-500">{processed?.reason}</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          <label className="flex items-center gap-1.5">Fit
            <select value={fit} onChange={(event) => setFit(event.target.value)} className="rounded-md border border-zinc-200 px-2 py-1" data-testid="fit-select">{Object.entries(FIT_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
          </label>
          <span className="text-zinc-500">Focal point {Math.round(focal.x * 100)}% / {Math.round(focal.y * 100)}%</span>
          <button type="button" disabled={busy} onClick={() => run({ fit, focal })} className="ml-auto rounded-lg bg-zinc-900 px-3 py-1.5 font-medium text-white hover:bg-zinc-700 disabled:opacity-50" data-testid="apply-adjust">{busy ? 'Processing…' : 'Apply'}</button>
          <button type="button" disabled={busy} onClick={() => run({ action: 'restore' })} className="rounded-lg border border-zinc-300 px-3 py-1.5 hover:bg-zinc-50 disabled:opacity-50">Restore automatic settings</button>
          <button type="button" onClick={onClose} className="rounded-lg border border-zinc-200 px-3 py-1.5">Close</button>
        </div>
      </div>
    </div>
  );
}

export default function ImageResearchPreview({ source = null }) {
  const storeReview = useGenerationJobStore((s) => s.imageResearch);
  const storeJobId = useGenerationJobStore((s) => s.activeJobId);
  const storeError = useGenerationJobStore((s) => s.imageReviewError);
  const storeDecide = useGenerationJobStore((s) => s.decideImages);
  const storeUpload = useGenerationJobStore((s) => s.uploadReviewImage);
  const review = source ? source.review : storeReview;
  const jobId = source ? source.jobId : storeJobId;
  const error = source ? source.error : storeError;
  const decideImages = source ? source.decide : storeDecide;
  const uploadReviewImage = source ? source.upload : storeUpload;
  const [selection, setSelection] = useState({});
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState(null);
  const [adjusting, setAdjusting] = useState(null);
  const [placeholders, setPlaceholders] = useState({});
  const [uploadSection, setUploadSection] = useState('gallery');
  const [working, setWorking] = useState(false);
  const knownIds = useRef(new Set());
  const saveTimer = useRef(null);
  const uploadInput = useRef(null);

  const records = review?.records || [];
  const sections = review?.sections || [];
  // The server's selection is the starting point; pictures that arrive later (find more, uploads) join without disturbing the owner's choices.
  useEffect(() => {
    setSelection((current) => {
      const next = { ...current };
      for (const record of records) {
        if (knownIds.current.has(record.id)) continue;
        knownIds.current.add(record.id);
        const chosen = (review.selected || []).includes(record.id);
        next[record.id] = { selected: chosen, section: review.mappings?.[record.id] || record.recommendedSection || 'gallery' };
      }
      return next;
    });
  }, [records, review?.selected, review?.mappings]);

  const chosen = useMemo(() => records.filter((record) => selection[record.id]?.selected), [records, selection]);
  const groups = useMemo(() => (review?.categories || []).map((category) => ({ ...category, items: records.filter((record) => record.category === category.id) })).filter((group) => group.items.length), [records, review?.categories]);
  const searching = review?.state === 'searching' || Boolean(review?.request);
  // Core sections that have no selected photograph: shown as missing, never silently filled.
  const missing = (review?.missing ? ['hero', 'about'] : []).filter((core) => !chosen.some((record) => (selection[record.id]?.section || record.recommendedSection) === core));

  const payload = (state) => records.filter((record) => state[record.id]?.selected).map((record) => ({ id: record.id, section: state[record.id].section }));
  const save = (state) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { decideImages({ action: 'select', selection: payload(state) }); }, 700);
  };
  useEffect(() => () => clearTimeout(saveTimer.current), []);
  const change = (id, patch) => setSelection((current) => { const next = { ...current, [id]: { ...current[id], ...patch } }; save(next); return next; });
  const run = async (fn) => { setWorking(true); try { await fn(); } finally { setWorking(false); } };

  if (!review || !['ready', 'searching'].includes(review.state)) return null;
  const busy = working || searching;
  const deadline = review.deadlineAt ? new Date(review.deadlineAt) : null;

  return createPortal(
    <BlobSource.Provider value={source?.blob || defaultBlob}>
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-zinc-950/60 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Image Research Preview" data-testid="image-research-preview">
      <div className="flex max-h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 px-5 py-4 text-left">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-zinc-900">Image Research Preview</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Organization: <span className="font-medium text-zinc-800">{review.organization || 'unknown'}</span> · {records.length} validated picture{records.length === 1 ? '' : 's'} from {review.sourceUrls?.length || 0} source page{review.sourceUrls?.length === 1 ? '' : 's'} · {review.validation?.rejected?.length || 0} rejected
            </p>
            <p className="mt-1 text-xs text-zinc-500">Choose the pictures your website may use and where each goes. Nothing is built until you approve{deadline ? `; if there is no answer by ${deadline.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} the validated pictures are approved automatically` : ''}.</p>
          </div>
          <span className="shrink-0 rounded-full bg-zinc-100 px-2.5 py-1 text-xs text-zinc-700">{chosen.length} selected</span>
        </div>

        <div className="relative flex-1 overflow-y-auto px-5 py-4">
          {searching ? <div className="sticky top-0 z-10 mb-3 flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-2 text-xs text-white"><Loader2 className="h-3.5 w-3.5 animate-spin" />The research browser is looking for more pictures…</div> : null}
          {review.lastRequest && !searching ? <p className={`mb-3 rounded-lg px-3 py-2 text-xs ${review.lastRequest.status === 'failed' ? 'bg-red-50 text-red-700' : 'bg-zinc-100 text-zinc-700'}`}>{review.lastRequest.message}</p> : null}
          {error ? <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">{error}</p> : null}
          {missing.length ? (
            <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-3 text-left text-xs text-amber-900" data-testid="missing-assets">
              <p className="font-semibold">No photograph is selected for: {missing.map((section) => sections.find((option) => option.id === section)?.label || section).join(', ')}</p>
              <p className="mt-1">Nothing is put there on its own. Find more pictures, upload your own, or explicitly allow a plain "Image to be added" placeholder for that section. Without one of these the website is generated, but it is reported as missing a required picture.</p>
              <div className="mt-2 flex flex-wrap gap-3">
                {missing.map((section) => (
                  <label key={section} className="flex items-center gap-1.5"><input type="checkbox" checked={Boolean(placeholders[section])} onChange={(event) => setPlaceholders((current) => ({ ...current, [section]: event.target.checked }))} />Use a placeholder for {sections.find((option) => option.id === section)?.label || section}</label>
                ))}
              </div>
            </div>
          ) : null}
          {groups.map((group) => (
            <section key={group.id} className="mb-6 text-left">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">{group.label} <span className="font-normal text-zinc-400">({group.items.length})</span></h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {group.items.map((record) => (
                  <Card
                    key={record.id} jobId={jobId} record={record} sections={sections} busy={busy}
                    selected={Boolean(selection[record.id]?.selected)} section={selection[record.id]?.section || record.recommendedSection || 'gallery'}
                    onToggle={() => change(record.id, { selected: !selection[record.id]?.selected })}
                    onSection={(value) => change(record.id, { section: value, selected: true })}
                    onRemove={() => run(() => decideImages({ action: 'remove', id: record.id }))}
                    onReplace={(file) => run(async () => { const section = selection[record.id]?.section || record.recommendedSection || 'gallery'; const done = await uploadReviewImage(file, section); if (done.ok) await decideImages({ action: 'remove', id: record.id }); })}
                    onPreview={() => setPreview(record)}
                    onAdjust={() => setAdjusting(record.id)}
                  />
                ))}
              </div>
            </section>
          ))}
          {!groups.length ? <p className="py-10 text-center text-sm text-zinc-500">No pictures are left in the review. Find more pictures or upload your own.</p> : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-200 bg-zinc-50 px-5 py-3">
          <div className="flex min-w-[220px] flex-1 items-center gap-2">
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="What else should be shown? (optional, e.g. laboratories)" className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs" disabled={busy} />
            <button type="button" disabled={busy} onClick={() => run(() => decideImages({ action: 'more', query }))} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50"><Search className="h-3.5 w-3.5" />Find More Images</button>
          </div>
          <button type="button" disabled={busy} onClick={() => run(() => decideImages({ action: 'regenerate' }))} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50"><RefreshCw className="h-3.5 w-3.5" />Regenerate Image Research</button>
          <div className="flex items-center gap-1.5">
            <select value={uploadSection} onChange={(event) => setUploadSection(event.target.value)} className="rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs" disabled={busy} aria-label="Section for the uploaded picture">{sections.map((option) => <option key={option.id} value={option.id} disabled={PERSON_BLOCKED.has(option.id) && false}>{option.label}</option>)}</select>
            <button type="button" disabled={busy} onClick={() => uploadInput.current?.click()} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50"><Upload className="h-3.5 w-3.5" />Upload image</button>
            <input ref={uploadInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) run(() => uploadReviewImage(file, uploadSection)); }} />
          </div>
          <button type="button" disabled={busy} onClick={() => run(() => decideImages({ action: 'auto' }))} className="rounded-lg px-3 py-1.5 text-xs text-zinc-600 underline hover:text-zinc-900 disabled:opacity-50" title="Approve the pictures that were validated as relevant, without choosing">Skip: approve validated pictures automatically</button>
          <button type="button" disabled={busy} onClick={() => run(() => decideImages({ action: 'approve', selection: payload(selection), placeholders: missing.filter((section) => placeholders[section]) }))} className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:bg-zinc-700 disabled:opacity-50" data-testid="approve-images">
            {working ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}Approve Selected Images ({chosen.length})
          </button>
        </div>
      </div>
      {preview ? <Lightbox jobId={jobId} record={records.find((item) => item.id === preview.id) || preview} onClose={() => setPreview(null)} /> : null}
      {adjusting && records.find((item) => item.id === adjusting) ? <AdjustDialog key={`${adjusting}-${records.find((item) => item.id === adjusting).processed?.at || ''}`} jobId={jobId} record={records.find((item) => item.id === adjusting)} section={selection[adjusting]?.section || records.find((item) => item.id === adjusting).recommendedSection} onClose={() => setAdjusting(null)} onApply={(body) => decideImages(body)} /> : null}
    </div>
    </BlobSource.Provider>,
    document.body
  );
}
