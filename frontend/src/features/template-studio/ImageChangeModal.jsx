import React, { useEffect, useRef, useState } from 'react';
import { HardDrive, UploadCloud, Globe, Check, ImageOff, Film, Link2, Youtube, X, Sparkles, ArrowUp, Trash2 } from 'lucide-react';
import { useTemplateStudioStore, MEDIA_TYPES } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { Modal, ConfirmModal, PrimaryButton, GhostButton, Spinner, Skeleton, ink, muted, line } from './ui';
import { validatePhotoFile, isVideoFile, matchSection, wholeSectionNote, parseYouTubeUrl, YOUTUBE_OVERLAYS, youtubeBackgroundNote } from './panelLogic';
import { useImageSrc } from './imageUtils';
import CompareSlider from './CompareSlider';
import DriveBrowser from './DriveBrowser';
import VideoSoundAsk from './VideoSoundAsk';

// The address the website names for a picture: the preview serves the site's files under /api/preview-assets/<token>/…, the code names them as /…
export const pathInCode = (src) => {
  const match = /\/api\/preview-assets\/[a-f0-9]+(\/[^?#]*)/i.exec(src || '');
  if (match) { try { return decodeURI(match[1]); } catch { return match[1]; } }
  return String(src || '').split(/[?#]/)[0];
};

export function Thumb({ siteId, image }) {
  const { src, failed } = useImageSrc(siteId, image, { skip: image.kind === 'video' });
  if (image.kind === 'video') return <span className="flex h-full w-full items-center justify-center bg-[#2B2823] text-white" title={image.name}><Film className="h-4 w-4" aria-hidden="true" /></span>;
  if (src) return <img src={src} alt={image.alt || image.name} loading="lazy" draggable={false} className="h-full w-full object-cover" />;
  if (failed) return <span className={`flex h-full w-full items-center justify-center ${muted}`}><ImageOff className="h-5 w-5" /></span>;
  return <Skeleton className="h-full w-full !rounded-none" />;
}

/** The finished enhancement next to the original: a slider, or both pictures side by side, with their sizes. */
function EnhanceResult({ siteId, image, compare, rejected, busy, onUse, onReject, onRestore }) {
  const e = image.enhancement || {};
  const [view, setView] = useState('slider');
  const before = useImageSrc(siteId, image, { full: true });
  const after = useImageSrc(siteId, image, { full: true, version: 'enhanced' });
  const aspect = image.width && image.height ? image.width / image.height : 4 / 3;
  const size = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`);
  const ready = before.src && after.src;
  const tile = (label, src, tone, meta) => (
    <figure className="min-w-0">
      <div className={`relative overflow-hidden rounded border bg-[#EFEBE1] ${tone}`} style={{ aspectRatio: Math.min(Math.max(aspect, 0.6), 2) }}>
        {src ? <img src={src} alt={`${label} picture`} draggable={false} className="h-full w-full object-contain" /> : <Skeleton className="h-full w-full !rounded-none" />}
        <span className="absolute left-1 top-1 rounded bg-black/65 px-1.5 py-px text-[10px] font-medium text-white">{label}</span>
      </div>
      <figcaption className={`mt-1 truncate text-[11px] ${muted}`}>{meta}</figcaption>
    </figure>
  );
  return (
    <div className="mt-2 rounded-md border border-[#B8CBB9] bg-white/70 p-2">
      <div className="mb-1.5 flex items-center gap-2">
        <p className="flex min-w-0 flex-1 items-center gap-1 truncate text-xs font-medium text-[#33503A]"><Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{compare ? 'Enhanced by the AI. Compare it with your original, then press the button to use it.' : `${image.name}: enhanced`}</p>
        <div role="tablist" aria-label="How to compare" className="flex shrink-0 overflow-hidden rounded border border-[#B8CBB9] text-[11px]">
          {[['slider', 'Slider'], ['side', 'Side by side']].map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={view === value} onClick={() => setView(value)} className={`px-2 py-0.5 ${view === value ? 'bg-[#5E7B5F] text-white' : 'bg-white text-[#33503A]'}`}>{label}</button>)}
        </div>
      </div>
      {rejected ? (
        <p className="mb-1.5 flex items-center gap-2 rounded border border-[#E5C4BC] bg-[#FBEFEC] px-2 py-1 text-xs text-[#A4493A]"><X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 flex-1">Rejected. Your original picture will be used.</span><button type="button" onClick={onRestore} className="shrink-0 font-medium underline underline-offset-2">Use the enhanced one instead</button></p>
      ) : null}
      {view === 'slider' && ready ? <CompareSlider before={before.src} after={after.src} aspect={Math.min(Math.max(aspect, 0.6), 2)} /> : (
        <div className="grid grid-cols-2 gap-2">
          {tile('Original', before.src, 'border-[#CFC8B6]', `${image.width} × ${image.height}px · ${size(image.size)}`)}
          {tile('Enhanced', after.src, 'border-[#5E7B5F]', `${e.enhancedWidth || image.width} × ${e.enhancedHeight || image.height}px · ${size(e.enhancedSize)}`)}
        </div>
      )}
      {view === 'slider' && ready ? <p className={`mt-1 text-[11px] ${muted}`}>Original {image.width} × {image.height}px · {size(image.size)}  →  Enhanced {e.enhancedWidth || image.width} × {e.enhancedHeight || image.height}px · {size(e.enhancedSize)}</p> : null}
      {rejected ? null : (
        <div className="mt-2 flex items-center justify-end gap-2">
          <button type="button" disabled={busy} onClick={onReject} aria-label="Reject the enhanced picture and keep the original" title="Reject: keep my original" className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#E5C4BC] bg-white px-3 text-xs font-medium text-[#A4493A] hover:bg-[#FBEFEC] disabled:opacity-50"><X className="h-4 w-4" aria-hidden="true" />Keep original</button>
          <button type="button" disabled={busy} onClick={onUse} aria-label="Use the enhanced picture" title="Use the enhanced picture" className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[#5E7B5F] px-3 text-xs font-medium text-white hover:bg-[#3F5E41] disabled:opacity-50"><Check className="h-4 w-4" aria-hidden="true" />Use enhanced</button>
        </div>
      )}
    </div>
  );
}

const ENHANCE_STAGES = ['Uploading image', 'Analyzing image', 'Enhancing image with AI', 'Processing completed'];

/**
 * What the AI is doing to one picture while the switch is on: sent to the image model, progress, then the result next to the original.
 * The picture is used (enhanced) only when the owner presses the main button.
 */
function EnhanceStatus({ siteId, image, compare, onRetry, rejected, busy, onUse, onReject, onRestore }) {
  const e = image.enhancement || {};
  const before = useImageSrc(siteId, image, { full: true, skip: !compare || e.status !== 'completed' });
  const after = useImageSrc(siteId, image, { full: true, version: 'enhanced', skip: !compare || e.status !== 'completed' });
  const stage = e.status === 'queued' || e.status === 'analyzing' ? 1 : e.status === 'enhancing' ? 2 : e.status === 'completed' ? 3 : 0;
  const aspect = image.width && image.height ? image.width / image.height : 4 / 3;
  if (e.active || e.status === 'queued') {
    return (
      <div className="mt-2 rounded-md border border-[#B8CBB9] bg-white/70 p-2" role="status" aria-live="polite">
        <p className={`flex items-center gap-1.5 text-xs font-medium ${ink}`}><Spinner className="h-3 w-3 text-[#5E7B5F]" />{e.step || 'Sending the picture to the AI…'}</p>
        <ol className="mt-1.5 flex gap-1" aria-label="Enhancement progress">
          {ENHANCE_STAGES.map((label, index) => <li key={label} title={label} className={`h-1 flex-1 rounded ${index < stage ? 'bg-[#5E7B5F]' : index === stage ? 'animate-pulse bg-[#5E7B5F]/60' : 'bg-[#E2DCCF]'}`} />)}
        </ol>
        <p className={`mt-1 text-[11px] ${muted}`}>{image.name}: the AI is improving it. The AI model usually answers in 15 to 40 seconds.</p>
      </div>
    );
  }
  if (e.status === 'failed' || e.status === 'skipped') {
    return (
      <div className="mt-2 rounded-md border border-[#E5C4BC] bg-[#FBEFEC] p-2" role="alert">
        <p className="text-xs text-[#A4493A]">{e.error || 'The enhancement did not finish.'}</p>
        <button type="button" onClick={onRetry} className="mt-1 text-xs font-medium text-[#A4493A] underline underline-offset-2">Try again</button>
      </div>
    );
  }
  if (e.status === 'completed') {
    return <EnhanceResult siteId={siteId} image={image} compare={compare} rejected={rejected} busy={busy} onUse={onUse} onReject={onReject} onRestore={onRestore} />;
  }
  return null;
}

/** Opened by the image button in the preview: pick a picture from the library or upload one (it is stored in the site's storage), then use it. */
export default function ImageChangeModal({ target, onClose, mode = 'swap', onPick = null, onVideo = null, onDone = null, zClass = 'z-50', container = null, onRemove = null, onChoose = null, onChooseMany = null, title = '', multiple = false }) {
  const background = mode === 'background';
  // A video put behind the section: with sound or without, asked first. Resolves with the media marked (sound: true / false), or null when cancelled.
  const [soundAsk, setSoundAsk] = useState(null);
  const withSound = (media) => {
    const list = Array.isArray(media) ? media : [media];
    const count = list.filter((item) => item && (item.kind === 'video' || item.kind === 'youtube')).length;
    if (!count) return Promise.resolve(media);
    return new Promise((resolve) => setSoundAsk({ count, resolve: (sound) => {
      setSoundAsk(null);
      if (sound === null) { resolve(null); return; }
      const mark = (item) => (item && (item.kind === 'video' || item.kind === 'youtube') ? { ...item, sound } : item);
      resolve(Array.isArray(media) ? media.map(mark) : mark(media));
    } }));
  };
  // A video cannot replace a picture, but when the section of the picture is known it can play behind that section.
  const videoOk = background || Boolean(target.section) || Boolean(onVideo);
  // A section has ONE background: only one picture or video can be chosen for it. Several pictures can be chosen only when adding pictures
  // to a section (and of those, at most one video, which goes behind the section).
  const many = multiple;
  const canYouTube = videoOk;
  const { activeSiteId: siteId, activePageId, images, imagesLoaded, loadImages, flash, pageSections, regenerate, removeImage: removeLibraryImage } = useTemplateStudioStore();
  const [chosenId, setChosenId] = useState(null);
  const [deleting, setDeleting] = useState(null);   // the library picture or video the owner is about to delete
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [chosenIds, setChosenIds] = useState([]);       // adding pictures to a section: several pictures can be picked
  const [uploading, setUploading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState(null);
  const [dragging, setDragging] = useState(false);
  const input = useRef(null);
  const [source, setSource] = useState('upload');   // background mode: 'upload' (picture or video file) or 'youtube' (a link)
  const [ytUrl, setYtUrl] = useState('');
  const [overlay, setOverlay] = useState('dark');
  const youtube = parseYouTubeUrl(ytUrl);
  const fromPath = pathInCode(target.src);
  const library = (images || []).filter((image) => (videoOk || image.kind !== 'video') && !image.deletedAt);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [unusedOnly, setUnusedOnly] = useState(false);
  const needle = libraryQuery.trim().toLowerCase();
  const visible = library.filter((image) => (!needle || [image.name, image.alt, image.caption, ...(image.tags || [])].some((text) => String(text || '').toLowerCase().includes(needle))) && (!unusedOnly || !(image.usedOn || []).length));
  const isChosen = (id) => (many ? chosenIds.includes(id) : chosenId === id);
  const choose = (id) => {
    if (!many) { setChosenId(id); return; }
    const isVideo = (key) => library.find((image) => image.id === key)?.kind === 'video';
    // Only one video: it would be the section's background, and a section has one.
    setChosenIds((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...(isVideo(id) ? list.filter((item) => !isVideo(item)) : list), id]));
  };
  // Selected without being unticked (an upload or an import of a file the library already holds).
  const select = (id) => {
    if (!many) { setChosenId(id); return; }
    const isVideo = (key) => library.find((image) => image.id === key)?.kind === 'video';
    setChosenIds((list) => (list.includes(id) ? list : [...(isVideo(id) ? list.filter((item) => !isVideo(item)) : list), id]));
  };
  const chosen = library.find((image) => image.id === chosenId) || null;
  const chosenIsVideo = chosen?.kind === 'video';
  const [prompt, setPrompt] = useState('');
  const [generating, setGenerating] = useState(false);
  const [enhance, setEnhance] = useState(false);          // improve the chosen picture(s) with AI before using them
  const [enhanceNote, setEnhanceNote] = useState('');
  const [rejected, setRejected] = useState([]);           // ids of pictures whose enhanced version the owner turned down: the original is used
  const alive = useRef(true);
  // Set again on every mount: in development React mounts, unmounts and mounts again, and the flag must not stay false after that.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const busy = uploading || applying || generating;
  // The picture is made in the shape it will be shown in: the section background is wide, a picture on the page keeps its own shape.
  const aspect = (() => {
    const ratio = background || !target.width || !target.height ? 16 / 9 : target.width / target.height;
    return [['16:9', 16 / 9], ['4:3', 4 / 3], ['1:1', 1]].reduce((best, item) => (Math.abs(item[1] - ratio) < Math.abs(best[1] - ratio) ? item : best))[0];
  })();

  useEffect(() => { if (!imagesLoaded) loadImages(); }, [imagesLoaded, loadImages]);

  const upload = async (fileList) => {
    const files = Array.from(fileList || []).slice(0, 8);
    if (!files.length || busy) return;
    // Every file goes into the library; when only one can be used, the first one is the one selected.
    for (let index = 0; index < files.length; index += 1) await uploadOne(files[index], many || index === 0);
  };

  const generate = async () => {
    const text = prompt.trim();
    if (text.length < 3 || busy) return;
    setError(null); setGenerating(true);
    try {
      const res = await templateSiteService.generateImage(siteId, { prompt: text, aspect });
      const photo = res.data.photo;
      await loadImages();
      select(photo.id);
      setPrompt('');
      // The new picture is in the library and selected: the owner looks at it, and can make another or choose a different one, then confirms.
      flash('success', 'The picture was made and added to your library. It is selected: press the button below to use it.');
    } catch (failure) {
      setError(apiMessage(failure, 'The picture could not be made. Please try again.'));
    } finally {
      setGenerating(false);
    }
  };

  const pickUploaded = (id) => select(id);
  const uploadOne = async (file, select = true) => {
    if (!videoOk && isVideoFile(file)) { setError('A video cannot replace a picture. To play a video, open the section with its pen icon and use the Background button.'); return; }
    const problem = validatePhotoFile(file, { allowVideo: videoOk });
    if (problem) { setError(problem); return; }
    setError(null); setUploading(true);
    try {
      const res = await templateSiteService.uploadPhoto(siteId, file, { pageId: activePageId });
      if (select) pickUploaded(res.data.photo.id);
      await loadImages();
    } catch (failure) {
      setError(apiMessage(failure, 'The picture could not be uploaded.'));
    } finally {
      setUploading(false);
    }
  };

  // A picture address (copied from Google Images, for example) is fetched into the library and selected.
  const [address, setAddress] = useState('');
  const [fetching, setFetching] = useState(false);
  const [sharedAsk, setSharedAsk] = useState(null);     // the picture belongs to something used in several places: ask before changing all of them
  const [globalOffer, setGlobalOffer] = useState(false); // the element could not be replaced: offer the explicit "everywhere this picture is used"
  const [candidates, setCandidates] = useState([]);   // pictures found on a web page the owner pasted instead of a picture address
  const [imported, setImported] = useState(null);     // the picture just fetched from an address, shown before it is confirmed
  const looksLikeAddress = (text) => /^(https?:\/\/|data:image\/|\/\/)\S+$/i.test(text);
  const addAddress = async (value) => {
    const url = String(value || '').trim();
    if (busy || fetching) return;
    if (!url) return;
    if (!looksLikeAddress(url)) { setCandidates([]); setError('That is not a web address. Paste a link that starts with http:// or https://.'); return; }
    setError(null); setCandidates([]); setFetching(true);
    try {
      const res = await templateSiteService.uploadPhotoFromUrl(siteId, url, { pageId: activePageId });
      if (!alive.current) return;
      const photo = res.data.photo;
      choose(photo.id);
      setImported(photo);
      setAddress('');
      await loadImages();
    } catch (failure) {
      // The address stays in the box so it can be corrected; a web page may offer the pictures it contains.
      if (alive.current) {
        setImported(null);
        setCandidates(failure?.response?.data?.error?.details?.candidates || []);
        setError(apiMessage(failure, 'That picture could not be added.'));
      }
    } finally {
      if (alive.current) setFetching(false);
    }
  };
  const browseGoogle = () => window.open(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent('photos')}`, '_blank', 'noopener');
  // Anything pasted while this window is open: a copied picture, or a copied picture address.
  useEffect(() => {
    const onPaste = (event) => {
      if (event.defaultPrevented || /^(TEXTAREA|INPUT)$/.test(event.target?.tagName) || event.target?.isContentEditable || event.target?.id === 'bg-youtube-url') return;
      const files = Array.from(event.clipboardData?.files || []).filter((file) => /^image\//i.test(file.type));
      if (files.length) { event.preventDefault(); upload(files); return; }
      const text = (event.clipboardData?.getData('text/plain') || '').trim();
      if (looksLikeAddress(text) && !parseYouTubeUrl(text).ok) { event.preventDefault(); setAddress(text); addAddress(text); }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  });

  // The switch really sends the chosen picture(s) to the image model right away; the result comes back into this box.
  const chosenList = (many ? chosenIds : [chosenId]).map((id) => library.find((image) => image.id === id)).filter((image) => image && image.kind !== 'video');
  const chosenKey = chosenList.map((image) => image.id).join(',');
  const asked = useRef(new Set());
  useEffect(() => {
    if (!enhance) return;
    chosenList.forEach((image) => {
      const status = image.enhancement?.status;
      if (asked.current.has(image.id) || image.enhancement?.active || status === 'completed') return;
      asked.current.add(image.id);
      useTemplateStudioStore.getState().enhanceImage(image.id);
    });
  }, [enhance, chosenKey, imagesLoaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const retryEnhance = (image) => { asked.current.add(image.id); useTemplateStudioStore.getState().enhanceImage(image.id); };

  // With the switch on, the chosen picture is first improved by the AI (the original is always kept) and the improved one is used.
  // The enhancement runs on the server; this waits for it, and stops with a message when it fails, so nothing is used half-done.
  const withEnhancement = async (image) => {
    if (!enhance || image.kind === 'video' || rejected.includes(image.id)) return image;
    const store = useTemplateStudioStore.getState();
    const latest = () => (useTemplateStudioStore.getState().images || []).find((item) => item.id === image.id) || image;
    let live = latest();
    if (live.enhancement?.status !== 'completed') {
      if (!live.enhancement?.active) {
        try { const res = await templateSiteService.enhanceImage(siteId, image.id); live = { ...live, ...res.data.image }; }
        catch (failure) { if (failure?.response?.status !== 409) throw new Error(apiMessage(failure, 'The enhancement could not be started.')); await store.loadImages(); live = latest(); }
      }
      setEnhanceNote('Enhancing with AI… this can take a minute. You can cancel and use the original.');
      for (let round = 0; round < 180 && live.enhancement?.status !== 'completed'; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!alive.current) throw new Error('Cancelled');
        await useTemplateStudioStore.getState().loadImages();
        live = latest();
        if (live.enhancement?.status === 'failed' || live.enhancement?.status === 'skipped') throw new Error(live.enhancement.error || 'The enhancement failed. Turn the switch off to use the original picture.');
      }
      if (live.enhancement?.status !== 'completed') throw new Error('The enhancement is taking longer than expected. Try again in a moment, or turn the switch off to use the original.');
    }
    const done = live.enhancement;
    return { ...live, path: done.enhancedPath || live.path, width: done.enhancedWidth || live.width, height: done.enhancedHeight || live.height, version: 'enhanced' };
  };

  // The section the picture is in: by its name or position, otherwise by the texts it shows (the preview and the page code do not always
  // name a section alike). It is never guessed: when the section cannot be found nothing is changed.
  const findSection = async () => {
    const sections = Array.isArray(pageSections?.[activePageId]) ? pageSections[activePageId] : [];
    const found = matchSection(sections, { domId: target.section?.domId || '', name: target.section?.name || '', index: Number.isInteger(target.section?.index) ? target.section.index : -1 });
    if (found >= 0) return sections[found];
    const texts = Array.isArray(target.section?.texts) ? target.section.texts : [];
    if (!texts.length) return null;
    try {
      const res = await templateSiteService.locateSection(siteId, activePageId, texts);
      const hit = res.data?.section;
      return hit ? (sections.find((item) => item.id === hit.id) || { id: hit.id, name: hit.name }) : null;
    } catch { return null; }
  };
  const putBehindSection = async (asked) => {
    const media = await withSound(asked);
    if (!media) return false;
    setError(null); setApplying(true);
    const section = await findSection();
    if (!section) { setApplying(false); setError('This section could not be found in the page, so nothing was changed. Open the section with its pen icon and use Background there.'); return false; }
    const result = await useTemplateStudioStore.getState().setSectionBackground(section.id, media);
    setApplying(false);
    if (!result.ok) { setError(result.error); return false; }
    flash('success', media.kind === 'youtube' ? 'The YouTube video now plays behind the section.' : 'The background was saved.');
    onDone?.(); onClose();
    return true;
  };

  const applyYouTube = async () => {
    if (!youtube.ok || busy) return;
    const plain = { kind: 'youtube', id: `youtube:${youtube.id}`, youtubeId: youtube.id, url: ytUrl.trim(), name: 'YouTube video', overlay };
    if (background || onVideo) {
      const media = await withSound(plain);
      if (!media) return;
      if (background) onPick?.([media]); else onVideo(media);
      onClose(); return;
    }
    const media = plain;
    // Opened from a picture of the page: the video goes behind the section that holds the picture, straight into the code (no AI, so it can
    // never end up on the whole page).
    await putBehindSection(media);
  };

  const apply = async ({ everywhere = false, sharedOk = false } = {}) => {
    if (background) {
      let picked = chosen ? [chosen] : [];
      if (!picked.length || busy) return;
      if (enhance && picked.some((image) => image.kind !== 'video')) {
        setError(null); setApplying(true);
        try { picked = await Promise.all(picked.map(withEnhancement)); }
        catch (failure) { if (alive.current) { setError(failure.message); setApplying(false); setEnhanceNote(''); } return; }
        if (!alive.current) return;
        setApplying(false);
      }
      const marked = await withSound(picked.map((image) => ({ ...image, overlay })));
      if (!marked) return;
      onPick?.(marked); onClose(); return;
    }
    if (multiple) {
      const list = chosenIds.map((id) => library.find((image) => image.id === id)).filter(Boolean);
      if (!list.length || busy) return;
      const videos = list.filter((image) => image.kind === 'video');
      let pictures = list.filter((image) => image.kind !== 'video');
      if (enhance && pictures.length) {
        setError(null); setApplying(true);
        try { pictures = await Promise.all(pictures.map(withEnhancement)); }
        catch (failure) { if (alive.current) { setError(failure.message); setApplying(false); setEnhanceNote(''); } return; }
        if (!alive.current) return;
        setApplying(false);
      }
      // Asked first, so nothing is used when the question is cancelled.
      const markedVideos = videos.length ? await withSound(videos.map((image) => ({ ...image, overlay }))) : [];
      if (!markedVideos) return;
      if (pictures.length) { if (onChooseMany) onChooseMany(pictures); else pictures.forEach((image) => onChoose?.(image)); }
      if (markedVideos.length) onVideo?.(markedVideos);
      onClose(); return;
    }
    if (!chosenId || busy) return;
    if (chosenIsVideo && onVideo) { const media = await withSound({ ...chosen, overlay }); if (!media) return; onVideo(media); onClose(); return; }
    if (onChoose) {
      if (!chosen || chosenIsVideo) return;
      if (!enhance) { onChoose(chosen); onClose(); return; }
      setError(null); setApplying(true);
      try { const entry = await withEnhancement(chosen); if (!alive.current) return; onChoose(entry); onClose(); }
      catch (failure) { if (alive.current) { setError(failure.message); setApplying(false); setEnhanceNote(''); } }
      return;
    }
    if (chosenIsVideo) { await putBehindSection({ ...chosen, overlay }); return; }
    let picked = chosen;
    if (enhance && chosen && !chosenIsVideo) {
      setError(null); setApplying(true);
      try { picked = await withEnhancement(chosen); }
      catch (failure) { if (alive.current) { setError(failure.message); setApplying(false); setEnhanceNote(''); } return; }
      setApplying(false);
    }
    if (target.placeholder) {
      // An empty picture frame names no file in the code, so the AI puts the chosen picture into that frame (only in its section).
      const name = target.section?.name || '';
      const wording = `Put this picture in the empty picture frame${target.alt ? ` described as "${target.alt.replace(/"/g, "'").slice(0, 120)}"` : ''}${name ? ` in the "${name.replace(/"/g, "'")}" section` : ''}. Fill the frame with it whole (object-contain or its own proportions, never stretched), keep the section's text and layout, and change nothing else.`;
      setApplying(true);
      const started = await regenerate(wording, [{ path: picked.path, placement: name ? `section:${name}` : 'section', note: 'Fills the empty picture frame' }], name);
      setApplying(false);
      if (started) onClose(); else setError('The picture could not be placed. Please try again.');
      return;
    }
    setError(null); setApplying(true);
    try {
      if (target.ref && activePageId && !everywhere) {
        // The element that was clicked is replaced, found by its place in the code: pictures that are not written as a plain address (a
        // background, a <picture>, a field of a list item) work the same, and another place using the same picture is left alone.
        try { await templateSiteService.replacePicture(siteId, activePageId, { ref: target.ref, imageId: chosenId, version: picked?.version === 'enhanced' ? 'enhanced' : 'original', kind: target.kind || 'auto', ...(sharedOk ? { acceptShared: true } : {}) }); }
        catch (failure) {
          const code = failure?.response?.data?.error?.code;
          if (code === 'SHARED_COMPONENT' || code === 'SHARED_TEMPLATE') { setApplying(false); setSharedAsk(apiMessage(failure, 'This picture is part of something used in several places.')); return; }
          setApplying(false); setError(`${apiMessage(failure, 'The picture could not be changed.')}`); setGlobalOffer(true); return;
        }
      } else {
        await templateSiteService.swapImage(siteId, fromPath, chosenId);
        // The website uses the enhanced version of the chosen picture (the original stays in the library).
        if (picked?.version === 'enhanced') await templateSiteService.chooseEnhancement(siteId, chosenId, 'enhanced');
      }
      useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
      loadImages();
      flash('success', 'The picture was changed.');
      onDone?.();
      onClose();
    } catch (failure) {
      setError(apiMessage(failure, 'The picture could not be changed.'));
      setApplying(false);
    }
  };


  const overlayPicker = (
    <fieldset>
      <legend className={`mb-1 text-[11px] font-medium uppercase tracking-wide ${muted}`}>Overlay for readable text</legend>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        {YOUTUBE_OVERLAYS.map((item) => (
          <button key={item.value} type="button" aria-pressed={overlay === item.value} onClick={() => setOverlay(item.value)} title={item.hint}
            className={`rounded-md border px-2 py-1.5 text-xs font-medium ${overlay === item.value ? 'border-[#5E7B5F] bg-[#E8F0E8] text-[#3F5E41]' : `${line} bg-white ${ink} hover:border-[#B9B2A2]`}`}>{item.label}</button>
        ))}
      </div>
    </fieldset>
  );

  const promptBar = (
    <form onSubmit={(event) => { event.preventDefault(); generate(); }} className="mt-4">
      <div className={`flex items-center gap-1.5 rounded-full border bg-white py-1 pl-3 pr-1 shadow-sm transition focus-within:border-[#5E7B5F] focus-within:ring-2 focus-within:ring-[#5E7B5F]/25 ${generating ? 'border-[#5E7B5F] ring-2 ring-[#5E7B5F]/25' : 'border-[#DDD6C8]'}`}>
        <Sparkles className={`h-4 w-4 shrink-0 text-[#5E7B5F] ${generating ? 'animate-pulse' : ''}`} aria-hidden="true" />
        <input id="image-prompt" type="text" value={prompt} maxLength={500} disabled={busy} onChange={(event) => setPrompt(event.target.value)}
          placeholder={generating ? 'Making your picture…' : 'Describe a new image…'} aria-label="Describe the picture you want"
          className={`min-w-0 flex-1 bg-transparent py-1.5 text-sm ${ink} placeholder:text-[#A59E90] focus:outline-none disabled:cursor-wait`} />
        <button type="submit" disabled={prompt.trim().length < 3 || busy} aria-label="Generate the picture" title="Generate the picture"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#5E7B5F] text-white transition hover:bg-[#3F5E41] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-[#CFC8B6]">
          {generating ? <Spinner className="h-4 w-4" /> : <ArrowUp className="h-4 w-4" />}
        </button>
      </div>
    </form>
  );

  return (
    <Modal open onClose={busy && !(applying && enhance) ? () => {} : onClose} title={title || (background ? 'Set the background of this section' : onChoose ? 'Add an image to this section' : 'Change this image')} wide zClass={zClass} container={container}>
      <div className={`grid gap-4 ${background ? '' : 'sm:grid-cols-[230px_1fr]'}`}>
        {background ? null : <div>
          <p className={`mb-1 text-[11px] font-medium uppercase tracking-wide ${muted}`}>Now</p>
          <div className={`relative flex aspect-square items-center justify-center overflow-hidden rounded-md border ${line} bg-[#EFEBE1]`}>
            {target.src ? <img src={target.src} alt={target.alt || 'Current picture'} className={`h-full w-full object-cover transition duration-500 ${generating ? 'scale-110 blur-md' : ''}`} /> : <ImageOff className={`h-6 w-6 ${muted}`} />}
            {onRemove && target.src && !generating ? <button type="button" onClick={onRemove} disabled={busy} title="Delete this picture" aria-label="Delete the current picture" className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-lg border border-white/80 bg-[#A4493A]/95 text-white shadow transition hover:bg-[#8F3E31] disabled:opacity-50"><Trash2 className="h-3.5 w-3.5" /></button> : null}
            {generating ? <span className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-white/30 text-[#3F5E41]" role="status"><Spinner className="h-6 w-6" /><span className="text-xs font-medium">Making your picture…</span></span> : null}
          </div>
          {target.width ? <p className={`mt-1 text-[11px] ${muted}`}>Shown at {target.width} × {target.height}px</p> : null}
          {promptBar}
        </div>}
        <div className="min-w-0 space-y-3">
          <div role="tablist" aria-label="Picture source" className={`grid gap-1 rounded-lg border ${line} bg-[#EFEBE1] p-1 ${canYouTube ? 'grid-cols-3' : 'grid-cols-2'}`}>
            {[['upload', background ? 'Image / video upload' : 'Image upload', UploadCloud], ...(canYouTube ? [['youtube', 'YouTube URL', Youtube]] : []), ['drive', 'Google Drive', HardDrive]].map(([value, label, Icon]) => (
              <button key={value} type="button" role="tab" aria-selected={source === value} disabled={busy} onClick={() => { setSource(value); setError(null); }}
                className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${source === value ? 'bg-white text-[#2B2823] shadow-sm' : `${muted} hover:text-[#2B2823]`}`}>
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}
              </button>
            ))}
          </div>
          {source === 'drive' ? (
            <>
              <DriveBrowser siteId={siteId} pageId={activePageId} videoOk={videoOk} disabled={busy}
                onImported={async (photo) => { select(photo.id); await loadImages(); setSource('upload'); setError(null); flash('success', `${photo.kind === 'video' ? 'The video' : 'The picture'} was imported from Google Drive into your library and is selected: press the button below to use it.`); }} />
              <div className="flex justify-end"><GhostButton disabled={busy} onClick={onClose}>Cancel</GhostButton></div>
            </>
          ) : null}
          {source === 'drive' ? null : canYouTube && source === 'youtube' ? (
            <div className="space-y-3">
              <div>
                <label htmlFor="bg-youtube-url" className={`mb-1 block text-[11px] font-medium uppercase tracking-wide ${muted}`}>YouTube link</label>
                <div className="relative">
                  <Link2 className={`pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 ${muted}`} aria-hidden="true" />
                  <input id="bg-youtube-url" type="url" inputMode="url" autoFocus value={ytUrl} onChange={(event) => setYtUrl(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); applyYouTube(); } }}
                    placeholder="https://www.youtube.com/watch?v=…" aria-invalid={Boolean(ytUrl.trim() && !youtube.ok)} aria-describedby="bg-youtube-help"
                    className={`w-full rounded-md border bg-white py-2 pl-9 pr-3 text-sm ${ink} placeholder:text-[#A59E90] focus:outline-none focus:ring-1 ${ytUrl.trim() && !youtube.ok ? 'border-[#A4493A] focus:border-[#A4493A] focus:ring-[#A4493A]' : 'border-[#E2DCCF] focus:border-[#5E7B5F] focus:ring-[#5E7B5F]'}`} />
                </div>
                {ytUrl.trim() && !youtube.ok ? <p id="bg-youtube-help" role="alert" className="mt-1 text-xs text-[#A4493A]">{youtube.error}</p> : <p id="bg-youtube-help" className={`mt-1 text-[11px] ${muted}`}>Works with youtube.com/watch?v=…, youtu.be/… and youtube.com/shorts/… links.</p>}
              </div>
              {youtube.ok ? (
                <div className={`relative aspect-video overflow-hidden rounded-md border ${line} bg-[#2B2823]`} style={{ containerType: 'size' }}>
                  <img src={`https://i.ytimg.com/vi/${youtube.id}/hqdefault.jpg`} alt="" aria-hidden="true" className="absolute inset-0 h-full w-full object-cover" draggable={false} />
                  <iframe key={youtube.id} title="Live preview of the YouTube background" tabIndex={-1} loading="lazy" allow="autoplay; encrypted-media" referrerPolicy="strict-origin-when-cross-origin"
                    src={`https://www.youtube-nocookie.com/embed/${youtube.id}?autoplay=1&mute=1&loop=1&playlist=${youtube.id}&start=0&controls=0&playsinline=1&modestbranding=1&rel=0&iv_load_policy=3&disablekb=1&fs=0`}
                    style={{ position: 'absolute', top: '50%', left: '50%', width: 'max(100cqw, 177.78cqh)', height: 'max(100cqh, 56.25cqw)', maxWidth: 'none', transform: 'translate(-50%, -50%)', border: 0, pointerEvents: 'none' }} />
                  {YOUTUBE_OVERLAYS.find((item) => item.value === overlay)?.color ? <span className="pointer-events-none absolute inset-0" style={{ background: YOUTUBE_OVERLAYS.find((item) => item.value === overlay).color }} /> : null}
                  <span className="pointer-events-none absolute inset-0 flex items-center justify-center"><span className="rounded bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white">Your section text appears here</span></span>
                </div>
              ) : null}
              {overlayPicker}
              <p className={`text-[11px] ${muted}`}>The video becomes the background of the whole section: it plays muted on a loop, with no player controls, and fills the section on desktop, tablet and mobile. Your text and layout stay on top.</p>
              <div className="flex justify-end gap-2">
                <GhostButton disabled={busy} onClick={onClose}>Cancel</GhostButton>
                <PrimaryButton disabled={!youtube.ok || busy} onClick={applyYouTube}>{applying ? <Spinner className="h-4 w-4" /> : null}Use as background</PrimaryButton>
              </div>
            </div>
          ) : (<>
          <div
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
            onDrop={(event) => { event.preventDefault(); setDragging(false); upload(event.dataTransfer.files); }}
            className={`rounded-md border border-dashed px-3 py-3 text-center ${dragging ? 'border-[#5E7B5F] bg-[#E8F0E8]' : 'border-[#CFC8B6] bg-white'}`}>
            <p className={`flex items-center justify-center gap-1.5 text-xs ${ink}`}>
              {uploading ? <Spinner className="h-4 w-4" /> : <UploadCloud className={`h-4 w-4 ${muted}`} aria-hidden="true" />}
              {uploading ? 'Uploading…' : <>Drop pictures, or <button type="button" disabled={busy} onClick={() => input.current?.click()} className="font-medium text-[#5E7B5F] underline underline-offset-2">upload from your computer</button></>}
            </p>
            <p className={`mt-0.5 text-[11px] ${muted}`}>{videoOk ? 'PNG, JPEG, WebP, GIF, AVIF (8 MB) · MP4, MOV or WebM video (25 MB)' : 'PNG, JPEG, WebP, GIF, AVIF · up to 8 MB. For a video, use Background in the section edit (pen icon).'}</p>
            <input ref={input} type="file" multiple accept={videoOk ? MEDIA_TYPES.join(',') : 'image/png,image/jpeg,image/webp,image/gif,image/avif'} className="hidden" onChange={(event) => { upload(event.target.files); event.target.value = ''; }} />
            <div className="mt-2 flex items-center gap-1.5">
              <button type="button" disabled={busy} onClick={browseGoogle} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#CFC8B6] bg-white px-2 py-1 text-[11px] font-medium hover:bg-[#EFEBE1] disabled:opacity-60"><Globe className="h-3 w-3" aria-hidden="true" />Browse Google Images</button>
              <input type="text" inputMode="url" autoComplete="off" spellCheck={false} value={address} readOnly={busy || fetching} onChange={(event) => { setAddress(event.target.value); if (error) { setError(null); setCandidates([]); } }} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addAddress(address); } }} onPaste={(event) => { const text = (event.clipboardData?.getData('text/plain') || '').trim(); if (looksLikeAddress(text) && !parseYouTubeUrl(text).ok) setTimeout(() => addAddress(text), 0); }} placeholder="Paste a picture address" aria-label="Picture address" className={`min-w-0 flex-1 rounded-md border border-[#E2DCCF] bg-white px-2 py-1 text-xs ${ink} placeholder:text-[#A59E90] focus:border-[#5E7B5F] focus:outline-none focus:ring-1 focus:ring-[#5E7B5F]`} />
              {address.trim() && !fetching ? <button type="button" onClick={() => addAddress(address)} className="shrink-0 rounded-md border border-[#CFC8B6] bg-white px-2 py-1 text-[11px] font-medium hover:bg-[#EFEBE1]">Add</button> : null}
              {fetching ? <Spinner className="h-3.5 w-3.5 text-[#5E7B5F]" /> : null}
            </div>
            {fetching ? <p role="status" className={`mt-1.5 text-left text-[11px] ${muted}`}>Checking and importing the picture…</p> : null}
            {imported && !fetching && chosenId === imported.id ? (
              <div className="mt-2 flex items-center gap-2 rounded-md border border-[#CFC8B6] bg-[#F7F4EC] p-1.5 text-left">
                <div className="h-12 w-12 shrink-0 overflow-hidden rounded"><Thumb siteId={siteId} image={imported} /></div>
                <p className={`min-w-0 flex-1 text-[11px] ${ink}`}><span className="block truncate font-medium">{imported.name}</span>{imported.width ? `${imported.width} × ${imported.height}px · ` : ''}{imported.reused ? 'already in your library' : 'added to your library'}. Press “Use this image” to place it.</p>
              </div>
            ) : null}
          </div>
          {(background ? (Boolean(chosenId) && !chosenList.length) : chosenIsVideo) ? null : (
            <div className={`rounded-md border px-3 py-2 transition-colors ${enhance ? 'border-[#5E7B5F] bg-[#E8F0E8]' : `${line} bg-white`}`}>
              <div className="flex items-start gap-2.5">
              <Sparkles className={`mt-0.5 h-4 w-4 shrink-0 ${enhance ? 'text-[#33503A]' : muted}`} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className={`text-xs font-medium ${enhance ? 'text-[#33503A]' : ink}`}>Enhance with AI</p>
                <p className={`text-[11px] ${muted}`}>{applying && enhanceNote ? enhanceNote : enhance ? (chosenList.length ? 'The picture is sent to the AI image model and comes back enhanced. Your original is always kept; credits are used only when it succeeds.' : 'Choose a picture below (or upload one): it is sent to the AI as soon as you pick it.') : 'Improves lighting, colour and sharpness before the picture is used. Your original is always kept.'}</p>
              </div>
              <button type="button" role="switch" aria-checked={enhance} aria-label="Enhance with AI" disabled={busy} onClick={() => setEnhance((on) => !on)}
                className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:cursor-not-allowed disabled:opacity-60 ${enhance ? 'border-[#5E7B5F] bg-[#5E7B5F]' : 'border-[#CFC8B6] bg-[#D9D4C7]'}`}>
                <span className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white shadow transition-transform duration-200 ${enhance ? 'translate-x-[18px]' : 'translate-x-[2px]'}`}>{applying && enhance ? <Spinner className="h-2.5 w-2.5 text-[#5E7B5F]" /> : null}</span>
              </button>
              </div>
              {enhance ? chosenList.map((image) => <EnhanceStatus key={image.id} siteId={siteId} image={image} compare onRetry={() => retryEnhance(image)} rejected={rejected.includes(image.id)} busy={busy} onUse={apply} onReject={() => setRejected((list) => [...list, image.id])} onRestore={() => setRejected((list) => list.filter((id) => id !== image.id))} />) : null}
            </div>
          )}
          {background ? promptBar : null}
          <div>
            <p className={`mb-1 text-[11px] font-medium uppercase tracking-wide ${muted}`}>{many ? 'Or choose from your library (pick one or several)' : background ? 'Or choose from your library (pick one)' : 'Or choose from your library'}</p>
            {!imagesLoaded ? <Skeleton className="h-16 w-full" /> : library.length ? (<>
              <div className="mb-1.5 flex items-center gap-2"><input type="search" value={libraryQuery} onChange={(event) => setLibraryQuery(event.target.value)} placeholder="Search your pictures" aria-label="Search the library" className="min-w-0 flex-1 rounded-md border border-[#E2DCCF] bg-white px-2 py-1 text-xs focus:border-[#5E7B5F] focus:outline-none" /><label className={`flex shrink-0 items-center gap-1 text-[11px] ${muted}`}><input type="checkbox" checked={unusedOnly} onChange={(event) => setUnusedOnly(event.target.checked)} className="accent-[#5E7B5F]" />Not used yet</label></div>
              {!visible.length ? <p className={`text-xs ${muted}`}>No picture matches.</p> : null}
              <div className="grid max-h-56 grid-cols-4 gap-2 overflow-y-auto pr-1 sm:grid-cols-5">
                {visible.map((image) => (
                  <div key={image.id} className="group relative">
                    <button type="button" disabled={busy} onClick={() => choose(image.id)} aria-pressed={isChosen(image.id)} title={image.name}
                      className={`relative block aspect-square w-full overflow-hidden rounded border-2 ${isChosen(image.id) ? 'border-[#5E7B5F]' : 'border-transparent hover:border-[#B9B2A2]'}`}>
                      <Thumb siteId={siteId} image={image} />
                      {(image.usedOn || []).length ? <span className="absolute bottom-1 left-1 rounded bg-black/60 px-1 text-[9px] text-white" title="Used on this website">in use</span> : null}
                      {isChosen(image.id) ? <span className="absolute left-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#5E7B5F] text-white"><Check className="h-3 w-3" /></span> : null}
                    </button>
                    <button type="button" disabled={busy} aria-label={`Delete ${image.name} from the library`} title="Delete from the library" onClick={() => setDeleting(image)}
                      className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white shadow transition hover:bg-[#A4493A] focus:outline-none focus:ring-2 focus:ring-white disabled:opacity-50"><X className="h-3 w-3" strokeWidth={3} /></button>
                  </div>
                ))}
              </div>
            </>) : <p className={`text-xs ${muted}`}>No pictures yet. Upload one above.</p>}
          </div>
          <p className={`text-[11px] ${muted}`}>{background ? 'The files are saved to your site\'s storage and saved behind this section right away, in place of the background it has now. The AI is used only if "Enhance with AI" is on.' : chosenIsVideo ? (onVideo ? 'The video is saved to your site\'s storage. It is saved behind this section right away, in place of the background it has now. The picture itself stays as it is.' : 'The video is saved to your site\'s storage. It is saved behind this section right away, in place of the background it has now. The picture itself stays as it is.') : 'The new picture is saved to your site\'s storage and replaces this one everywhere it is used on the website.'}</p>
          {background && chosenId ? overlayPicker : null}
          {error ? <p role="alert" className="text-xs text-[#A4493A]">{error}</p> : null}
          {globalOffer && !busy ? <p className={`text-[11px] ${muted}`}>Only this one picture was tried. <button type="button" className="font-medium text-[#5E7B5F] underline underline-offset-2" onClick={() => { setGlobalOffer(false); apply({ everywhere: true }); }}>Replace it everywhere this picture is used</button> (every place that shows the same picture changes).</p> : null}
          {candidates.length ? (
            <div className="flex flex-wrap gap-2">
              {candidates.map((url) => (
                <button key={url} type="button" disabled={busy || fetching} onClick={() => addAddress(url)} title={url} className="h-16 w-16 overflow-hidden rounded border-2 border-transparent bg-white hover:border-[#5E7B5F] disabled:opacity-60">
                  <img src={url} alt="" referrerPolicy="no-referrer" loading="lazy" className="h-full w-full object-cover" onError={(event) => { event.currentTarget.parentElement.style.display = 'none'; }} />
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <GhostButton disabled={busy && !(applying && enhance)} onClick={onClose}>Cancel</GhostButton>
            <PrimaryButton disabled={(many ? !chosenIds.length : !chosenId) || busy || fetching} onClick={apply}>{applying ? <Spinner className="h-4 w-4" /> : null}{applying && enhance ? 'Enhancing…' : background ? 'Use as background' : multiple ? (chosenIds.length > 1 ? `Add ${chosenIds.length} to this section` : 'Add to this section') : chosenIsVideo ? 'Use as section background' : 'Use this image'}</PrimaryButton>
          </div>
          </>)}
        </div>
      </div>
      <ConfirmModal open={Boolean(sharedAsk)} zClass="z-[100]" title="Change it everywhere it is used?" confirmLabel="Change everywhere" message={`${sharedAsk || ''} Changing it changes every place that uses it.`} onClose={() => setSharedAsk(null)} onConfirm={() => { setSharedAsk(null); apply({ sharedOk: true }); }} />
      <ConfirmModal open={Boolean(deleting)} danger busy={deleteBusy} zClass="z-[100]" title={deleting?.kind === 'video' ? 'Delete this video?' : 'Delete this picture?'} confirmLabel="Delete"
        message={deleting ? <>“{deleting.name}” will be removed from your library. Pages that already show it keep it until you change them. This cannot be undone.</> : ''}
        onClose={() => { if (!deleteBusy) setDeleting(null); }}
        onConfirm={async () => {
          const target = deleting;
          setDeleteBusy(true);
          const ok = await removeLibraryImage(target.id);
          setDeleteBusy(false);
          if (ok) { setChosenIds((list) => list.filter((id) => id !== target.id)); setChosenId((id) => (id === target.id ? null : id)); setDeleting(null); }
        }} />
      <VideoSoundAsk ask={soundAsk} zClass="z-[100]" />
    </Modal>
  );
}
