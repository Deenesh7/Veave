import React, { useCallback, useEffect, useState } from 'react';
import { HardDrive, Link2, CheckCircle2, AlertTriangle, X } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { Modal, PrimaryButton, GhostButton, Spinner, Skeleton, ink, muted, line } from './ui';

const Row = ({ label, value }) => <div className="flex items-center justify-between gap-3 text-xs"><dt className={muted}>{label}</dt><dd className={`text-right font-medium ${ink}`}>{value}</dd></div>;


// The preview of one file of a pasted link, fetched by the server (the page never sees a key or a Drive address).
function useLinkPreviewImage(id, access, size) {
  const [state, setState] = useState({ src: '', failed: false });
  useEffect(() => {
    let cancelled = false; let url = '';
    setState({ src: '', failed: false });
    templateSiteService.driveLinkThumb(id, access, size).then((res) => { if (cancelled) return; url = URL.createObjectURL(res.data); setState({ src: url, failed: false }); }).catch(() => { if (!cancelled) setState({ src: '', failed: true }); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [id, access, size]);
  return state;
}

const typeBadge = (file) => {
  const mime = String(file.mimeType || '');
  if (mime === 'application/pdf') return { label: 'PDF', color: '#D93025' };
  if (mime.startsWith('video/')) return { label: 'VID', color: '#7B3FA0' };
  if (mime.startsWith('image/')) return { label: 'IMG', color: '#C5221F' };
  if (/word|document/.test(mime)) return { label: 'DOC', color: '#1A73E8' };
  if (/sheet|excel/.test(mime)) return { label: 'XLS', color: '#188038' };
  if (/presentation|powerpoint/.test(mime)) return { label: 'PPT', color: '#E37400' };
  return { label: 'FILE', color: '#5F6368' };
};

// A file shown like a Google Drive card: its name with a type badge on top, the preview (the first page of a PDF) below. Click to open it larger.
function FileCard({ file, access, checked, onToggle, onOpen }) {
  const { src, failed } = useLinkPreviewImage(file.id, access, 400);
  const badge = typeBadge(file);
  return (
    <div className={`overflow-hidden rounded-lg bg-[#F1F3F4] ring-2 ${checked ? 'ring-[#5E7B5F]' : 'ring-transparent'}`}>
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <input type="checkbox" checked={checked} onChange={onToggle} aria-label={`Select ${file.name}`} className="h-3.5 w-3.5 shrink-0" />
        <span className="shrink-0 rounded-sm px-1 text-[8px] font-bold leading-4 text-white" style={{ background: badge.color }}>{badge.label}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[#202124]" title={file.name}>{file.name}</span>
      </div>
      <button type="button" onClick={onOpen} aria-label={`Open ${file.name}`} className="mx-1.5 mb-1.5 block aspect-[4/3] w-[calc(100%-0.75rem)] overflow-hidden rounded bg-white">
        {src ? <img src={src} alt="" className="h-full w-full object-cover object-top" /> : <span className="flex h-full w-full items-center justify-center">{failed ? <span className="px-2 text-center text-[10px] text-[#8A8374]">No preview</span> : <Spinner className="h-3 w-3" />}</span>}
      </button>
    </div>
  );
}

// Every file of the link, opened large inside Veave: left and right arrows (or the arrow keys) move through pictures, videos and documents
// (a PDF shows its first page). Each can be ticked from here.
function FileGallery({ files, index, setIndex, access, picked, onToggle, onClose, onAiChoose, busy }) {
  const file = files[index];
  const { src, failed } = useLinkPreviewImage(file.id, access, 1400);
  const go = (step) => setIndex((index + step + files.length) % files.length);
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); go(1); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const badge = typeBadge(file);
  const checked = Boolean(picked[file.id]);
  const count = Object.keys(picked).length;
  return (
    <div role="dialog" aria-modal="true" aria-label={file.name} className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-3" onClick={onClose}>
      <div className="flex h-full max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg bg-white shadow-xl" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-[#E5E7EB] px-3 py-2">
          <span className="shrink-0 rounded-sm px-1 text-[9px] font-bold leading-4 text-white" style={{ background: badge.color }}>{badge.label}</span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-[#202124]">{file.name}</span>
          <span className="shrink-0 text-xs text-[#5F6368]">{index + 1} / {files.length}</span>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-[#5F6368] hover:bg-[#F1F3F4]"><X className="h-4 w-4" /></button>
        </div>
        <div className="relative flex min-h-0 flex-1 items-center justify-center bg-[#F1F3F4]">
          {files.length > 1 ? <button type="button" onClick={() => go(-1)} aria-label="Previous file" className="absolute left-2 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/90 text-xl shadow hover:bg-white">‹</button> : null}
          {src ? <img src={src} alt={file.name} className="max-h-full max-w-full object-contain p-2" /> : failed ? <p className="text-sm text-[#5F6368]">No preview is available for this file.</p> : <Spinner className="h-5 w-5" />}
          {files.length > 1 ? <button type="button" onClick={() => go(1)} aria-label="Next file" className="absolute right-2 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/90 text-xl shadow hover:bg-white">›</button> : null}
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-[#E5E7EB] px-3 py-2">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[#202124]"><input type="checkbox" checked={checked} onChange={() => onToggle(file.id)} />Select this file</label>
          <a href={`https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`} target="_blank" rel="noopener noreferrer" className="text-xs text-[#1A73E8] underline">Open in Google Drive</a>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {count ? <span className="text-xs text-[#5F6368]">{count} selected</span> : null}
            <button type="button" disabled={busy} onClick={onAiChoose} className="rounded bg-[#2B2A27] px-3 py-1.5 text-xs font-medium text-white hover:bg-black disabled:opacity-50">{busy ? 'Working…' : count ? 'Add selected to the AI' : 'Let the AI choose'}</button>
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * The link box of the Google Drive window: paste a link, see at once whether it is public ("Anyone with the link") or private, and what is in
 * it (a grid of its pictures, counts, documents). A public link needs no Google sign-in at all.
 */
function LinkBox({ canConnect, onConnect, connecting, onDone }) {
  const [text, setText] = useState('');
  const [state, setState] = useState({ status: 'idle' });
  const [picked, setPicked] = useState({});   // ticked file ids
  const [adding, setAdding] = useState(false);
  const [opened, setOpened] = useState(-1); // index of the file shown large, -1 for none
  const activePageId = useTemplateStudioStore((store) => store.activePageId);
  useEffect(() => {
    const value = text.trim();
    setPicked({}); setOpened(-1);
    if (!value) { setState({ status: 'idle' }); return undefined; }
    let alive = true;
    setState({ status: 'checking' });
    const timer = setTimeout(() => {
      templateSiteService.drivePreviewLink(value).then((res) => { if (alive) setState({ status: 'done', preview: res.data.preview }); }).catch((e) => { if (alive) setState({ status: 'error', message: apiMessage(e, 'The link could not be checked.') }); });
    }, 600);
    return () => { alive = false; clearTimeout(timer); };
  }, [text]);
  // The link goes into the page's saved prompt (the box shows only "Google Drive connected"). Ticked files are kept on it as "#only=ids", so the AI uses
  // only those; with nothing ticked the AI chooses from the whole folder.
  const addToInstructions = (ids = []) => {
    const store = useTemplateStudioStore.getState();
    const base = (text.match(/https?:\/\/[^\s#]+/) || [text.trim()])[0];
    if (!store.activePageId) return;
    const url = ids.length ? `${base}#only=${ids.join(',')}` : base;
    const now = (store.drafts?.[store.activePageId] || '').replace(new RegExp(`\\n?${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\S*`, 'g'), '');
    store.setDraft(store.activePageId, `${now}${now && !now.endsWith('\n') ? '\n' : ''}${url}`);
    store.flash('success', ids.length ? 'The link was added. The AI will use only the files you ticked.' : 'The link was added to the AI instructions.');
  };
  const preview = state.status === 'done' ? state.preview : null;
  const toggle = (id) => setPicked((now) => { const next = { ...now }; if (next[id]) delete next[id]; else next[id] = true; return next; });
  const pickedPictures = preview?.ok ? preview.items.filter((item) => picked[item.id]) : [];
  const pickedDocs = preview?.ok ? (preview.documents || []).filter((doc) => picked[doc.id]) : [];
  // "Let the AI choose": the link goes into the AI instructions (the AI picks the right pictures from the whole folder when the page is
  // written) and its documents go to the AI as reading material. Nothing is copied by hand.
  const letAiChoose = async () => {
    const store = useTemplateStudioStore.getState();
    if (!store.activeSiteId || adding) return;
    setAdding(true); setOpened(-1);
    addToInstructions();
    if (preview?.documents?.length) await store.openDocumentsFromDrive(text, preview.documents.map((doc) => doc.id), { quiet: true });
    store.flash('success', 'The link is in the AI instructions: the AI will choose the pictures from it when it writes the page.');
    setAdding(false); onDone?.();
  };
  const addSelected = async () => {
    const store = useTemplateStudioStore.getState();
    if (!store.activeSiteId || adding) return;
    setAdding(true); setOpened(-1);
    let added = 0; let failed = 0;
    for (const item of pickedPictures) {
      try { await templateSiteService.uploadFromDrive(store.activeSiteId, item.id, { pageId: store.activePageId, access: preview.access }); added += 1; } catch { failed += 1; }
    }
    if (added) await store.loadImages();
    addToInstructions([...pickedPictures, ...pickedDocs].map((item) => item.id));
    if (pickedDocs.length) await store.openDocumentsFromDrive(text, pickedDocs.map((doc) => doc.id), { quiet: true });
    store.flash(failed ? 'info' : 'success', `${added ? `${added} picture${added === 1 ? '' : 's'} added to your photos. ` : ''}${failed ? `${failed} could not be copied. ` : ''}The link was added to the AI instructions.`);
    setPicked({}); setAdding(false); onDone?.();
  };
  const shown = preview?.ok ? [...preview.items.slice(0, 24), ...(preview.documents || [])] : [];
  return (
    <div className="space-y-2">
      <div className={`flex items-center gap-1.5 rounded-md border ${line} bg-[#FBF9F4] px-2 py-1.5`}>
        <Link2 className="h-3.5 w-3.5 shrink-0 text-[#8A8374]" />
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Paste a Google Drive folder or file link" aria-label="Google Drive link" spellCheck={false}
          className={`min-w-0 flex-1 bg-transparent text-xs ${ink} placeholder:text-[#A59E90] focus:outline-none`} />
        {text ? <button type="button" onClick={() => setText('')} aria-label="Clear the link" className="rounded p-0.5 text-[#8A8374] hover:bg-[#EFEBE1]"><X className="h-3 w-3" /></button> : null}
      </div>
      {state.status === 'checking' ? <p role="status" className={`flex items-center gap-2 text-xs ${muted}`}><Spinner className="h-3 w-3" />Checking the link…</p> : null}
      {state.status === 'error' ? <p role="alert" className="rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">{state.message}</p> : null}
      {preview && !preview.ok ? (
        <div role="alert" className="space-y-1.5 rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">
          <p className="flex items-start gap-1.5"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span><strong>{preview.code === 'BAD_LINK' ? 'Not a Google Drive link.' : preview.code === 'NEEDS_ACCESS' || preview.code === 'LINK_FORBIDDEN' ? 'Private, or not available.' : 'Could not be checked.'}</strong> {preview.message}</span></p>
          {canConnect && (preview.code === 'NEEDS_ACCESS' || preview.code === 'LINK_FORBIDDEN') ? <button type="button" disabled={connecting} onClick={onConnect} className="rounded bg-[#5E7B5F] px-2 py-1 font-medium text-white hover:bg-[#4E6A50] disabled:opacity-60">Connect Google Drive</button> : null}
        </div>
      ) : null}
      {preview?.ok ? (
        <div className="space-y-2.5 rounded-md bg-white/70 p-3">
          <p className={`flex items-start gap-1.5 text-xs ${preview.access === 'public' ? 'text-[#3F6B43]' : ink}`}><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span><strong>{preview.access === 'public' ? 'Public' : 'Opened with your Google account'}</strong>{preview.access === 'public' ? ': anyone with the link can view it. No Google sign-in needed.' : '.'}</span></p>
          <p className={`text-xs ${ink}`}><strong>{preview.kind === 'folder' ? 'Folder' : 'File'}:</strong> {preview.name}</p>
          <p className={`text-[11px] ${muted}`}>
            {[`${preview.counts.images} picture${preview.counts.images === 1 ? '' : 's'}`, preview.counts.videos ? `${preview.counts.videos} video${preview.counts.videos === 1 ? '' : 's'}` : '', preview.counts.documents ? `${preview.counts.documents} document${preview.counts.documents === 1 ? '' : 's'}` : '', preview.counts.folders > 1 ? `${preview.counts.folders} folders` : ''].filter(Boolean).join(' · ')}
            {preview.counts.duplicates ? ` · ${preview.counts.duplicates} duplicate${preview.counts.duplicates === 1 ? '' : 's'} skipped` : ''}
          </p>
          {!preview.counts.images && !preview.counts.videos && !preview.counts.documents ? <p className="rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">Nothing Veave can use was found here (pictures, videos, PDF, Word, PowerPoint, Excel or Google documents).</p> : null}
          {shown.length ? (
            <div className="grid max-h-[46vh] grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3">
              {shown.map((item) => <FileCard key={item.id} file={item} access={preview.access} checked={Boolean(picked[item.id])} onToggle={() => toggle(item.id)} onOpen={() => setOpened(Math.max(0, shown.findIndex((entry) => entry.id === item.id)))} />)}
            </div>
          ) : null}
          {preview.counts.images + preview.counts.videos > preview.items.slice(0, 24).length ? <p className={`text-[11px] ${muted}`}>Showing {preview.items.slice(0, 24).length} of {preview.counts.images + preview.counts.videos}{preview.truncated ? ' (a very large folder: only the first files are read)' : ''}. All of them can be used.</p> : null}
          {shown.length ? (
            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <button type="button" onClick={() => setPicked(Object.fromEntries(shown.map((item) => [item.id, true])))} className="font-medium text-[#5E7B5F] underline">Select all</button>
              <button type="button" disabled={!Object.keys(picked).length} onClick={() => setPicked({})} className="font-medium text-[#5E7B5F] underline disabled:no-underline disabled:opacity-40">Deselect all</button>
              <span className={muted} aria-live="polite">{Object.keys(picked).length} of {shown.length} selected</span>
            </div>
          ) : null}
          {preview.problems?.length ? <p className="text-[11px] text-[#7A5A1E]">{preview.problems[0]}</p> : null}
          <div className="flex flex-wrap gap-2 pt-0.5">
            {shown.length ? <button type="button" onClick={() => setOpened(0)} className="rounded border border-[#5E7B5F] px-2.5 py-1 text-xs font-medium text-[#3F6B43] hover:bg-[#EEF3EE]">Open all {shown.length} files</button> : null}
            {shown.length ? <button type="button" disabled={adding || !activePageId || !(pickedPictures.length + pickedDocs.length)} onClick={addSelected} className="rounded bg-[#2B2A27] px-2.5 py-1 text-xs font-medium text-white hover:bg-black disabled:opacity-40">{adding ? 'Adding…' : `Add selected files${pickedPictures.length + pickedDocs.length ? ` (${pickedPictures.length + pickedDocs.length})` : ''}`}</button> : null}
            <button type="button" disabled={!activePageId || adding} onClick={letAiChoose} title="The AI picks the right pictures from this link" className="rounded bg-[#2B2A27] px-2.5 py-1 text-xs font-medium text-white hover:bg-black disabled:opacity-50">Let the AI choose</button>
            <button type="button" disabled={!activePageId} onClick={addToInstructions} title={activePageId ? '' : 'Open a page first'} className="rounded bg-[#5E7B5F] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#4E6A50] disabled:opacity-50">Only add the link</button>
          </div>
        </div>
      ) : null}
      {opened >= 0 && shown[opened] ? <FileGallery files={shown} index={opened} setIndex={setOpened} access={preview.access} picked={picked} onToggle={toggle} onClose={() => setOpened(-1)} busy={adding} onAiChoose={Object.keys(picked).length ? addSelected : letAiChoose} /> : null}
    </div>
  );
}

/**
 * The media source settings: connect or disconnect Google Drive, and the "Use Google Drive Media" switch. The switch is saved on the
 * server, so it is remembered for every later generation; the page only ever sees the connected account's e-mail address.
 */
export default function DriveMediaSettings() {
  const flash = useTemplateStudioStore((state) => state.flash);
  const [open, setOpen] = useState(false);
  const [drive, setDrive] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    try { setDrive((await templateSiteService.driveStatus()).data.drive); setError(null); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be checked.')); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  // Google sends the browser back here (?drive=connected or ?drive=error&message=...).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('drive');
    if (!result) return;
    if (result === 'connected') { flash('success', 'Google Drive is connected. Turn on "Use Google Drive Media" to let the AI use your files.'); setOpen(true); refresh(); }
    else flash('error', params.get('message') || 'Google Drive could not be connected.');
    params.delete('drive'); params.delete('message');
    const rest = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
  }, [flash, refresh]);

  // Going to Google replaces this page. When the owner comes back with the Back button the browser may restore this page exactly as it
  // was left (button still marked busy), and a sign-in that is walked away from never reports back: the button must not stay stuck.
  useEffect(() => {
    const restored = (event) => { if (event.persisted) { setBusy((now) => (now === 'connect' ? '' : now)); refresh(); } };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, [refresh]);
  useEffect(() => {
    if (busy !== 'connect') return undefined;
    const giveUp = setTimeout(() => { setBusy((now) => (now === 'connect' ? '' : now)); setError('Google Drive was not connected. Try again when you are ready.'); }, 2 * 60 * 1000);
    return () => clearTimeout(giveUp);
  }, [busy]);
  const connect = async () => {
    setBusy('connect'); setError(null);
    try { window.location.assign((await templateSiteService.driveConnect()).data.url); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be connected.')); setBusy(''); }
  };
  const cancelConnect = () => { setBusy(''); setError(null); };
  // The instruction box asks to connect when a Drive link is pasted: it opens this window, where the owner confirms.
  useEffect(() => {
    const ask = () => { setOpen(true); refresh(); };
    window.addEventListener('studio-drive-connect', ask);
    return () => window.removeEventListener('studio-drive-connect', ask);
  }, [refresh]);
  const disconnect = async () => {
    setBusy('disconnect');
    try { setDrive((await templateSiteService.driveDisconnect()).data.drive); flash('info', 'Google Drive was disconnected. Pictures and videos already added to your websites stay.'); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be disconnected.')); }
    finally { setBusy(''); }
  };
  const toggle = async () => {
    if (!drive || busy) return;
    setBusy('toggle'); setError(null);
    try { setDrive((await templateSiteService.driveSettings(!drive.useDriveMedia)).data.drive); }
    catch (e) { setError(apiMessage(e, 'The setting could not be saved.')); }
    finally { setBusy(''); }
  };

  const on = Boolean(drive?.useDriveMedia);
  const needsReconnect = drive && (drive.status === 'needs-reconnect' || (on && !drive.connected));
  return (
    <>
      {/* The Drive button now lives in the Photos and Videos box (ImageLibrary), which opens this window. */}
      <Modal open={open} size="xl" onClose={() => { setOpen(false); if (busy === 'connect') cancelConnect(); }} title="Google Drive">
        {!drive && !error ? <Skeleton className="h-48" /> : null}
        {error ? <p role="alert" className="mb-3 rounded-md border border-[#E2DCCF] bg-[#FBF9F4] p-2 text-xs text-[#A4493A]">{error}</p> : null}
        {drive ? (
          <div className="grid gap-6 md:grid-cols-5 md:gap-0">
            {/* LEFT: a public link, no sign-in */}
            <section className="min-w-0 md:col-span-3 md:pr-6" aria-label="Public Google Drive link">
              <h4 className={`flex items-center gap-2 text-base font-medium ${ink}`}><Link2 className="h-4 w-4 text-[#5E7B5F]" aria-hidden="true" />Public Google Drive link</h4>
              <p className={`mt-1 text-xs leading-snug ${muted}`}>Import files without signing in. Paste a folder or file link that is shared with <strong>&quot;Anyone with the link&quot; (Viewer)</strong>. You do not need to connect your Google account or own the Drive.</p>
              <div className="mt-3">
                {drive.publicLinks === false ? <p role="alert" className="rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">Public links are not switched on for this server yet. Ask the administrator to set the Google API key, or connect your Google Drive on the right.</p> : <LinkBox canConnect={drive.configured && !drive.connected} onConnect={connect} connecting={busy === 'connect'} onDone={() => setOpen(false)} />}
              </div>
            </section>
            {/* RIGHT: the user's own Drive (private files) */}
            <section className={`min-w-0 border-t ${line} pt-6 md:col-span-2 md:border-l md:border-t-0 md:pl-6 md:pt-0`} aria-label="Connect Google Drive">
              <h4 className={`flex items-center gap-2 text-base font-medium ${ink}`}><HardDrive className="h-4 w-4 text-[#5E7B5F]" aria-hidden="true" />{drive.connected ? 'Your Google Drive' : 'Connect your Google Drive'}</h4>
              {drive.status === 'needs-reconnect' && !drive.connected ? <p role="alert" className="mt-2 rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">Your Google Drive connection expired or was revoked. Connect it again to use your private files.</p> : null}
              {drive.connected ? (
                <div className="mt-3 space-y-3">
                  <p className="inline-flex items-center gap-1.5 rounded-full bg-[#E8F0E8] px-2.5 py-1 text-xs font-medium text-[#3F6B43]"><CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />Connected{drive.email ? ` · ${drive.email}` : ''}</p>
                  <div className={`flex items-start justify-between gap-3 rounded-md bg-white/70 p-3`}>
                    <div className="min-w-0">
                      <p className={`text-sm font-medium ${ink}`}>Use Google Drive Media</p>
                      <p className={`mt-0.5 text-xs leading-snug ${muted}`}>The AI searches your Drive for the pictures and videos each section needs and puts the best ones in. It does not search the web or make pictures instead.</p>
                    </div>
                    <button type="button" role="switch" aria-checked={on} aria-label="Use Google Drive Media" disabled={Boolean(busy) || (!drive.connected && !on)} onClick={toggle}
                      className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:cursor-not-allowed disabled:opacity-60 ${on ? 'border-[#5E7B5F] bg-[#5E7B5F]' : 'border-[#CFC8B6] bg-[#D9D4C7]'}`}>
                      <span className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white shadow transition-transform ${on ? 'translate-x-[18px]' : 'translate-x-[2px]'}`}>{busy === 'toggle' ? <Spinner className="h-2.5 w-2.5 text-[#5E7B5F]" /> : null}</span>
                    </button>
                  </div>
                  {!drive.configured ? <p className={`rounded-md bg-white/70 p-3 text-xs ${muted}`}>Google Drive is not set up on this server yet. Ask the administrator to enable it.</p> : (
                    <div className={`space-y-2 rounded-md bg-white/70 p-3`}>
                      <dl className="space-y-1.5">
                        <Row label="Connected account" value={drive.connected ? (drive.email || 'Google account') : 'Not connected'} />
                        <Row label="Media source" value={on ? 'Google Drive' : 'Veave sources (web research, stock, AI)'} />
                        <Row label="Automatic selection" value={on ? 'Enabled' : 'Off'} />
                        <Row label="Image selection" value={on ? 'Automatic' : '—'} />
                        <Row label="Video selection" value={on ? 'Automatic' : '—'} />
                      </dl>
                      {needsReconnect ? <p role="alert" className="rounded bg-[#FBF1DC] p-2 text-xs text-[#7A5A1E]">{drive.status === 'needs-reconnect' ? 'Your Google Drive connection expired or was revoked.' : 'Google Drive is switched on for media but is not connected.'} Reconnect it so the AI can use your files.</p> : null}
                      <div className="flex flex-wrap gap-2 pt-1">
                        {drive.connected ? (
                          <>
                            <GhostButton disabled={Boolean(busy)} onClick={connect}>Reconnect</GhostButton>
                            <GhostButton disabled={Boolean(busy)} onClick={disconnect} className="!text-[#A4493A]">{busy === 'disconnect' ? <Spinner className="h-3 w-3" /> : null}Disconnect</GhostButton>
                          </>
                        ) : <><PrimaryButton disabled={Boolean(busy)} onClick={connect}>{busy === 'connect' ? <Spinner className="h-4 w-4" /> : null}{drive.status === 'needs-reconnect' ? 'Reconnect Google Drive' : 'Connect Google Drive'}</PrimaryButton>{busy === 'connect' ? <GhostButton onClick={cancelConnect}>Cancel</GhostButton> : null}</>}
                      </div>
                      <p className={`text-[11px] leading-snug ${muted}`}>Veave asks Google for read-only access to your Drive files. It cannot change or delete anything. Pictures and videos the AI uses are copied into your website's own storage, so they keep working if you disconnect.</p>
                    </div>
                  )}

                </div>
              ) : (
                <div className="mt-3 space-y-3">
                  <p className={`text-xs leading-snug ${muted}`}>Sign in with your own Google account to use private files, and folders that were shared with that account.</p>
                  <ul className={`space-y-1.5 text-xs ${ink}`}>
                    {['Browse private files and folders', 'Select images, PDFs and videos', 'Import files directly into Veave'].map((item) => <li key={item} className="flex items-start gap-1.5"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" aria-hidden="true" />{item}</li>)}
                  </ul>
                  <p className={`rounded-md bg-white/70 p-2.5 text-[11px] leading-snug ${muted}`}><strong className={ink}>Read-only access.</strong> Veave can read files but never change, move or delete anything. You can disconnect at any time.</p>
                  {drive.configured ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <PrimaryButton disabled={Boolean(busy)} onClick={connect}>{busy === 'connect' ? <Spinner className="h-4 w-4" /> : null}{drive.status === 'needs-reconnect' ? 'Reconnect Google Drive' : 'Connect Google Drive'}</PrimaryButton>
                      {busy === 'connect' ? <GhostButton onClick={cancelConnect}>Cancel</GhostButton> : null}
                    </div>
                  ) : <p className={`text-xs ${muted}`}>Signing in with Google is not set up on this server yet. Public links on the left still work.</p>}
                </div>
              )}
            </section>
          </div>
        ) : null}
        <p className={`mt-5 border-t ${line} pt-3 text-[11px] leading-snug ${muted}`}>Either way, the pictures the AI uses are copied into your website&apos;s own storage, so they keep working if you disconnect.</p>
      </Modal>
    </>
  );
}
