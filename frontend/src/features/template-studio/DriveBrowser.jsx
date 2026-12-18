import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Folder, ChevronRight, Search, Film, ImageOff, Eye, RefreshCw, Check } from 'lucide-react';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { PrimaryButton, GhostButton, Spinner, Skeleton, inputClass, ink, muted, line } from './ui';

/** A Drive preview picture, fetched with the app's own sign-in (the Drive link and token never reach the page). */
function DriveThumb({ fileId, kind }) {
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let url = null; let cancelled = false;
    templateSiteService.driveBlob(fileId, 'thumbnail').then((res) => { if (cancelled) return; url = URL.createObjectURL(res.data); setSrc(url); }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [fileId]);
  if (src) return <img src={src} alt="" className="h-full w-full object-cover" />;
  return <span className={`flex h-full w-full items-center justify-center bg-[#EFEBE1] ${muted}`}>{failed ? (kind === 'video' ? <Film className="h-5 w-5" /> : <ImageOff className="h-5 w-5" />) : <Spinner className="h-4 w-4" />}</span>;
}

function Preview({ file }) {
  const [src, setSrc] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let url = null; let cancelled = false;
    setSrc(null); setError(null);
    templateSiteService.driveBlob(file.id, 'preview').then((res) => { if (cancelled) return; url = URL.createObjectURL(res.data); setSrc(url); }).catch((e) => { if (!cancelled) setError(apiMessage(e, 'The preview could not be loaded.')); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [file.id]);
  if (error) return <p role="alert" className="p-3 text-xs text-[#A4493A]">{error}</p>;
  if (!src) return <div className="flex h-40 items-center justify-center"><Spinner /></div>;
  return file.kind === 'video' ? <video src={src} controls muted playsInline className="max-h-56 w-full rounded bg-black" /> : <img src={src} alt={file.name} className="max-h-56 w-full rounded object-contain" />;
}

/**
 * The Google Drive source of the Replace picture window: folders, name search, picture/video filter, thumbnails, a preview, and
 * "Use this image / video", which imports the file into the site's own storage (the library) and selects it.
 */
export default function DriveBrowser({ siteId, pageId, videoOk, disabled, onImported }) {
  const [drive, setDrive] = useState(null);
  const [trail, setTrail] = useState([{ id: 'root', name: 'My Drive' }]);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const [kind, setKind] = useState(videoOk ? 'all' : 'image');
  const [data, setData] = useState({ folders: [], files: [], nextPageToken: '' });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [picked, setPicked] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const folder = trail[trail.length - 1];

  useEffect(() => { templateSiteService.driveStatus().then((res) => setDrive(res.data.drive)).catch((e) => setError(apiMessage(e, 'Google Drive could not be checked.'))); }, []);

  const load = useCallback(async (more = false) => {
    setLoading(true); setError(null);
    try {
      const res = await templateSiteService.driveBrowse({ folderId: folder.id, q: active, kind, pageToken: more ? data.nextPageToken : '' });
      setData((previous) => (more ? { ...res.data, folders: previous.folders, files: [...previous.files, ...res.data.files] } : res.data));
    } catch (e) {
      const reconnect = e?.response?.data?.error?.code === 'REAUTH' || e?.response?.data?.error?.code === 'NOT_CONNECTED';
      if (reconnect) setDrive((previous) => ({ ...previous, connected: false, status: e.response.data.error.code === 'REAUTH' ? 'needs-reconnect' : 'disconnected' }));
      setError(apiMessage(e, 'Your Google Drive could not be read.'));
    } finally { setLoading(false); }
  }, [folder.id, active, kind, data.nextPageToken]);

  const first = useRef(true);
  useEffect(() => { if (drive?.connected) { first.current = false; setPicked(null); setPreviewing(false); load(false); } }, [drive?.connected, folder.id, active, kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const connect = async () => {
    try { const res = await templateSiteService.driveConnect(); window.location.assign(res.data.url); }
    catch (e) { setError(apiMessage(e, 'Google Drive could not be connected.')); }
  };

  const use = async () => {
    if (!picked || importing || disabled) return;
    setImporting(true); setError(null);
    try {
      const res = await templateSiteService.uploadFromDrive(siteId, picked.id, { pageId });
      await onImported(res.data.photo);
    } catch (e) { setError(apiMessage(e, 'That file could not be imported from your Google Drive.')); }
    finally { setImporting(false); }
  };

  if (!drive) return error ? <p role="alert" className="text-xs text-[#A4493A]">{error}</p> : <Skeleton className="h-40 w-full" />;
  if (!drive.configured) return <p className={`rounded-md border ${line} bg-white p-3 text-xs ${muted}`}>Google Drive is not set up on this server yet. Ask the administrator to enable it.</p>;
  if (!drive.connected) {
    return (
      <div className={`space-y-2 rounded-md border ${line} bg-white p-4 text-center`}>
        <p className={`text-sm ${ink}`}>{drive.status === 'needs-reconnect' ? 'Your Google Drive connection expired or was revoked.' : 'Connect your Google Drive to pick pictures and videos from it.'}</p>
        <PrimaryButton onClick={connect}>{drive.status === 'needs-reconnect' ? 'Reconnect Google Drive' : 'Connect Google Drive'}</PrimaryButton>
        {error ? <p role="alert" className="text-xs text-[#A4493A]">{error}</p> : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); setActive(query.trim()); }}>
        <div className="relative min-w-0 flex-1">
          <Search className={`pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${muted}`} aria-hidden="true" />
          <input value={query} onChange={(event) => { setQuery(event.target.value); if (!event.target.value) setActive(''); }} placeholder="Search your Drive by file name" aria-label="Search Google Drive" className={`${inputClass} !py-1.5 pl-8 text-xs`} />
        </div>
        <div role="group" aria-label="Show" className={`flex shrink-0 overflow-hidden rounded-md border ${line} text-[11px]`}>
          {[['all', 'All'], ['image', 'Images'], ...(videoOk ? [['video', 'Videos']] : [])].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)} className={`px-2 py-1.5 ${kind === value ? 'bg-[#E8F0E8] font-medium text-[#33503A]' : `bg-white ${muted}`}`}>{label}</button>
          ))}
        </div>
        <button type="button" onClick={() => load(false)} aria-label="Refresh" className={`rounded-md border ${line} bg-white p-1.5 ${muted}`}><RefreshCw className="h-3.5 w-3.5" /></button>
      </form>
      <nav aria-label="Folders" className={`flex flex-wrap items-center gap-1 text-[11px] ${muted}`}>
        {active ? <span>Results for “{active}” <button type="button" className="underline" onClick={() => { setQuery(''); setActive(''); }}>clear</button></span> : trail.map((item, index) => (
          <React.Fragment key={item.id}>{index ? <ChevronRight className="h-3 w-3" aria-hidden="true" /> : null}<button type="button" disabled={index === trail.length - 1} onClick={() => setTrail(trail.slice(0, index + 1))} className={index === trail.length - 1 ? `font-medium ${ink}` : 'underline'}>{item.name}</button></React.Fragment>
        ))}
      </nav>
      {error ? <p role="alert" className="text-xs text-[#A4493A]">{error}</p> : null}
      <div className={`max-h-56 overflow-y-auto rounded-md border ${line} bg-white p-2`}>
        {loading && !data.files.length && !data.folders.length ? <div className="grid grid-cols-4 gap-2"><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /></div> : null}
        {!active && data.folders.length ? <ul className="mb-2 grid grid-cols-2 gap-1.5">{data.folders.map((item) => (
          <li key={item.id}><button type="button" onClick={() => setTrail([...trail, item])} className={`flex w-full items-center gap-1.5 rounded border ${line} px-2 py-1.5 text-left text-xs hover:bg-[#EFEBE1]`}><Folder className="h-3.5 w-3.5 shrink-0 text-[#7A7366]" /><span className="truncate">{item.name}</span></button></li>
        ))}</ul> : null}
        {data.files.length ? <ul className="grid grid-cols-4 gap-2 sm:grid-cols-5">{data.files.map((file) => (
          <li key={file.id}>
            <button type="button" onClick={() => { setPicked(file); setPreviewing(false); }} aria-pressed={picked?.id === file.id} title={file.name} className={`relative block aspect-square w-full overflow-hidden rounded border-2 ${picked?.id === file.id ? 'border-[#5E7B5F]' : 'border-transparent hover:border-[#B9B2A2]'}`}>
              <DriveThumb fileId={file.id} kind={file.kind} />
              {file.kind === 'video' ? <span className="absolute bottom-1 left-1 rounded bg-black/65 px-1 text-[9px] text-white"><Film className="mr-0.5 inline h-2.5 w-2.5" />{file.durationSeconds ? `${Math.round(file.durationSeconds)}s` : 'video'}</span> : null}
              {picked?.id === file.id ? <span className="absolute left-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#5E7B5F] text-white"><Check className="h-3 w-3" /></span> : null}
            </button>
          </li>
        ))}</ul> : null}
        {!loading && !data.files.length && !data.folders.length ? <p className={`p-4 text-center text-xs ${muted}`}>{active ? 'No pictures or videos match that name.' : 'This folder has no pictures or videos.'}</p> : null}
        {data.nextPageToken ? <div className="mt-2 text-center"><GhostButton className="!px-3 !py-1 text-xs" disabled={loading} onClick={() => load(true)}>{loading ? <Spinner className="h-3 w-3" /> : null}Load more</GhostButton></div> : null}
      </div>
      {picked ? (
        <div className={`space-y-2 rounded-md border ${line} bg-[#FBF9F4] p-2`}>
          <p className={`truncate text-xs ${ink}`}><span className="font-medium">{picked.name}</span>{picked.width ? ` · ${picked.width} × ${picked.height}px` : ''}{picked.size ? ` · ${(picked.size / 1048576).toFixed(1)} MB` : ''}</p>
          {previewing ? <Preview file={picked} /> : null}
          <div className="flex gap-2">
            <GhostButton className="!px-3 !py-1 text-xs" onClick={() => setPreviewing((on) => !on)}><Eye className="h-3.5 w-3.5" />{previewing ? 'Hide preview' : 'Preview'}</GhostButton>
            <PrimaryButton className="!px-3 !py-1 text-xs" disabled={importing || disabled} onClick={use}>{importing ? <Spinner className="h-3.5 w-3.5" /> : null}{picked.kind === 'video' ? 'Use this video' : 'Use this image'}</PrimaryButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}
