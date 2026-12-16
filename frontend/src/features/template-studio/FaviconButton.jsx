import React, { useEffect, useRef, useState } from 'react';
import { Image as ImageIcon, FolderOpen, UploadCloud, AlertCircle } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService, serverReason } from '../../services/templateSiteService';
import { Modal, IconButton, GhostButton, PrimaryButton, Spinner, ink, muted, line } from './ui';
import ImageChangeModal, { Thumb } from './ImageChangeModal';

// What a favicon may be. The server checks the real bytes again; this only gives an instant, clear message.
export const FAVICON_TYPES = { 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/webp': 'WebP', 'image/svg+xml': 'SVG', 'image/x-icon': 'ICO', 'image/vnd.microsoft.icon': 'ICO' };
export const FAVICON_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'ico', 'svg'];
export const FAVICON_MAX_BYTES = 5 * 1024 * 1024;
const MIN_SIDE = 16;

/** A message a person can act on, or null when the file may be used. */
export function checkFaviconFile(file) {
  if (!file) return 'Choose an icon file.';
  const extension = (file.name.split('.').pop() || '').toLowerCase();
  if (!FAVICON_EXTENSIONS.includes(extension) && !FAVICON_TYPES[file.type]) return `“${file.name}” cannot be used. Use a JPG, JPEG, PNG, WebP, ICO or SVG file.`;
  if (file.size === 0) return 'The file is empty.';
  if (file.size > FAVICON_MAX_BYTES) return `The file is larger than ${FAVICON_MAX_BYTES / 1048576} MB. A favicon should be small; export it at 512 × 512 pixels.`;
  return null;
}

/** Loads the picture to learn its size; resolves with { width, height } or rejects when the browser cannot read it. */
const measure = (url) => new Promise((resolve, reject) => {
  const image = new Image();
  image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
  image.onerror = () => reject(new Error('unreadable'));
  image.src = url;
});

function Preview({ src, thumb = null, children }) {
  return (
    <div className={`flex items-center gap-4 rounded-md border ${line} bg-white px-3 py-3`}>
      {src ? [16, 32, 48].map((size) => <img key={size} src={src} alt="" width={size} height={size} style={{ width: size, height: size }} className="object-contain" />) : <span className="block h-12 w-12 shrink-0 overflow-hidden rounded border border-[#E2DCCF]">{thumb}</span>}
      <div className="min-w-0 text-sm">{children}</div>
    </div>
  );
}

/** The button in the Pages header: opens a dialog to upload or pick the site's favicon, see it, and save it. */
export default function FaviconButton({ disabled = false }) {
  const siteId = useTemplateStudioStore((state) => state.activeSiteId);
  const flash = useTemplateStudioStore((state) => state.flash);
  const [open, setOpen] = useState(false);
  const [library, setLibrary] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [current, setCurrent] = useState(null); // { favicon, preview } of the saved icon
  const [pending, setPending] = useState(null); // { kind: 'file'|'library', file?, image?, url, name, width, height }
  const input = useRef(null);

  useEffect(() => () => { if (pending?.url?.startsWith('blob:')) URL.revokeObjectURL(pending.url); }, [pending]);

  useEffect(() => {
    if (!open || !siteId) return;
    let live = true;
    templateSiteService.getFavicon(siteId).then((response) => { if (live) setCurrent(response.data); }).catch(() => { if (live) setCurrent(null); });
    return () => { live = false; };
  }, [open, siteId]);

  const close = () => { if (busy) return; setOpen(false); setPending(null); setError(null); };

  const fromFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const problem = checkFaviconFile(file);
    if (problem) { setError(problem); return; }
    const url = URL.createObjectURL(file);
    try {
      const size = await measure(url);
      if (Math.min(size.width, size.height) < MIN_SIDE && !/\.(ico|svg)$/i.test(file.name)) { URL.revokeObjectURL(url); setError(`That picture is too small (${size.width} × ${size.height}). A favicon needs at least ${MIN_SIDE} × ${MIN_SIDE} pixels; 512 × 512 is best.`); return; }
      setError(null); setPending({ kind: 'file', file, url, name: file.name, ...size });
    } catch {
      // An .ico some browsers cannot draw is still checked by the server.
      if (/\.ico$/i.test(file.name)) { setError(null); setPending({ kind: 'file', file, url, name: file.name, width: null, height: null }); }
      else { URL.revokeObjectURL(url); setError(`“${file.name}” could not be read. It may be damaged; export it again as a PNG.`); }
    }
  };

  const fromLibrary = (image) => {
    const extension = (image.name?.split('.').pop() || image.path?.split('.').pop() || '').toLowerCase();
    if (extension && !FAVICON_EXTENSIONS.includes(extension)) { setError(`“${image.name}” is a ${extension.toUpperCase()} picture. Use a JPG, JPEG, PNG, WebP, ICO or SVG picture.`); return; }
    if (image.width && image.height && Math.min(image.width, image.height) < MIN_SIDE) { setError(`That picture is too small (${image.width} × ${image.height}). A favicon needs at least ${MIN_SIDE} × ${MIN_SIDE} pixels; 512 × 512 is best.`); return; }
    setError(null); setPending({ kind: 'library', image, name: image.name, width: image.width || null, height: image.height || null });
  };

  const save = async () => {
    if (!pending) return;
    setError(null); setBusy(true);
    try {
      const result = (await (pending.kind === 'file' ? templateSiteService.uploadFavicon(siteId, pending.file) : templateSiteService.setFavicon(siteId, pending.image.id))).data;
      useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
      const note = result.source?.square === false ? ' The picture is not square, so it was fitted inside a square with transparent edges.' : '';
      flash('success', `The favicon was updated.${note} It is in the website's code and shows on the tab of the published website.`);
      setPending(null); setOpen(false);
    } catch (failure) { setError(serverReason(failure, 'The favicon could not be saved')); }
    finally { setBusy(false); }
  };

  const sizeText = pending?.width ? `${pending.width} × ${pending.height}` : null;

  return (
    <>
      <IconButton label="Set the site icon (favicon)" disabled={disabled} onClick={() => { setError(null); setPending(null); setOpen(true); }}><ImageIcon className="h-4 w-4" /></IconButton>
      <Modal open={open && !library} onClose={close} title="Site icon (favicon)">
        <p className={`text-sm ${muted}`}>Upload your favicon. Recommended: a square PNG, 512 × 512 pixels.</p>
        <p className={`mt-1 text-xs ${muted}`}>JPG, PNG, WebP, ICO or SVG. We resize it for every browser and phone and add it to your website automatically.</p>
        <div className="mt-4 space-y-2">
          {pending ? (
            <Preview src={pending.url || null} thumb={pending.kind === 'library' ? <Thumb siteId={siteId} image={pending.image} /> : null}>
              <p className={`truncate font-medium ${ink}`}>{pending.name}</p>
              <p className={muted}>{sizeText ? `${sizeText} · ` : ''}Not saved yet</p>
            </Preview>
          ) : current?.favicon && current.preview ? (
            <Preview src={current.preview}><p className={`font-medium ${ink}`}>Current favicon</p><p className={muted}>{current.favicon.source?.name || 'Saved on this website'}</p></Preview>
          ) : null}
        </div>
        {error ? <p role="alert" className="mt-4 flex items-start gap-2 rounded-md border border-[#E3B5AE] bg-[#FBEDEA] px-3 py-2 text-sm text-[#8A2E22]"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{error}</p> : null}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <input ref={input} type="file" hidden accept=".jpg,.jpeg,.png,.webp,.ico,.svg,image/jpeg,image/png,image/webp,image/svg+xml,image/x-icon,image/vnd.microsoft.icon" onChange={fromFile} />
          <GhostButton onClick={() => input.current?.click()} disabled={busy}><UploadCloud className="mr-1 inline h-4 w-4" />Upload a file</GhostButton>
          <GhostButton onClick={() => { setError(null); setLibrary(true); }} disabled={busy}><FolderOpen className="mr-1 inline h-4 w-4" />Choose from library</GhostButton>
          <PrimaryButton onClick={save} disabled={busy || !pending}>{busy ? <Spinner className="h-4 w-4" /> : null}Save favicon</PrimaryButton>
        </div>
      </Modal>
      {open && library ? <ImageChangeModal target={{}} title="Choose the favicon" onChoose={fromLibrary} onClose={() => setLibrary(false)} /> : null}
    </>
  );
}
