import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Info, Trash2, History, MessageSquare, SlidersHorizontal, Sparkles, ImagePlus, ImageOff, Film, Layers, ArrowUp, Undo2, Type, LayoutTemplate } from 'lucide-react';
import { useTemplateStudioStore, MEDIA_TYPES } from '../../store/templateStudioStore';
import { templateSiteService, serverReason, apiMessage } from '../../services/templateSiteService';
import { PrimaryButton, GhostButton, Spinner, ConfirmModal, ink, muted, line } from './ui';
import { useVisualEditorStore } from '../visual-editor/visualEditorStore';
import SectionInspector, { ElementActions } from './SectionInspector';
import VoiceInputButton from './VoiceInputButton';
import { buildSectionDocument } from './sectionDocument';
import { describeSectionChanges, withTypedTexts } from './sectionChanges';
import VersionChanges from './VersionChanges';
import { sectionOutline, sectionItems } from './sectionOutline';
import TextToolbar, { ImageToolbar } from './TextToolbar';
import { GridGuide, GridMenu, DEFAULT_GRID, snapOf } from './SectionGuides';

const isTextElement = (element) => Boolean(element.leafText) || ['p', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'button', 'label', 'li'].includes(element.tagName);
import { noteRename, rekey, sequenceSources } from './identityAliases';
import { foldDraft, appendChange, createTracker } from './draftOps';
import { imageFilesOf, pagePhotos, matchSection, parseYouTubeUrl, cleanSource, pageAnchorLine, PENDING_FILE, applyPendingOp, movePending, codePathOfImage, YOUTUBE_OVERLAYS } from './panelLogic';
import { useImageSrc } from './imageUtils';
import { openFrameChannel } from '../../utils/frameSecurity';
import { SECTION_EDITOR_MESSAGES } from './frameMessages';
import ImageChangeModal, { pathInCode } from './ImageChangeModal';
import VideoSoundAsk from './VideoSoundAsk';
import SectionLayoutModal from './SectionLayoutModal';
import Dropdown from './Dropdown';
import { desktopFit, DESKTOP_WIDTH, MAX_SECTION_HEIGHT } from './sectionFit';
import { useProjectHistoryStore, describeConflicts } from '../../store/projectHistoryStore';

const MAX_TEXT = 4000;
// What the owner may type: the rest of the 4000 characters is room for the section's name and the notes put around it.
const TYPED_MAX = MAX_TEXT - 500;
const esc = (value) => String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const pad = (n) => String(n).padStart(2, '0');

/**
 * The popup for ONE section: it shows only that section, its text can be typed over, and under it is the AI instruction bar.
 * "Save" first saves the typed text (each text is replaced exactly where it is written in the source), then, if there is an
 * instruction, sends it to the AI limited to this section (every other section is kept exactly as it is).
 */
/** A small picture chip: the photo that will be used in this section, with a button to take it out again. */
function PhotoChip({ siteId, image, disabled, onRemove }) {
  const { src, failed } = useImageSrc(siteId, image, { version: 'original', skip: image.kind === 'video' || image.kind === 'youtube' });
  return (
    <span className={`relative inline-flex h-12 w-12 shrink-0 overflow-hidden rounded-md border ${line} bg-[#EFEBE1]`} title={image.name}>
      {image.kind === 'youtube' ? <img src={`https://i.ytimg.com/vi/${image.youtubeId}/default.jpg`} alt="YouTube video" draggable={false} className="h-full w-full object-cover" /> : image.kind === 'video' ? <span className="flex h-full w-full items-center justify-center bg-[#2B2823] text-white"><Film className="h-4 w-4" aria-hidden="true" /></span> : src ? <img src={src} alt={image.alt || image.name} draggable={false} className="h-full w-full object-cover" /> : <span className={`flex h-full w-full items-center justify-center ${muted}`}>{failed || !image.id ? <ImageOff className="h-4 w-4" /> : <Spinner className="h-3 w-3" />}</span>}
      <button type="button" disabled={disabled} onClick={onRemove} aria-label={`Remove photo ${image.name}`} className="absolute right-0.5 top-0.5 rounded-full bg-black/60 p-0.5 text-white hover:bg-black/80 disabled:opacity-50"><X className="h-2.5 w-2.5" /></button>
    </span>
  );
}

// The preview frame's messages are refused above 200000 characters (frameSecurity MAX_STRING), so the picture shown in the window
// for a swap must stay under it or the swap is never confirmed. Only this on-screen copy is reduced; the saved file is untouched.
const PREVIEW_DATA_LIMIT = 150000;
async function shrinkForPreview(blob, full) {
  const bitmap = await createImageBitmap(blob);
  let scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const out = canvas.toDataURL('image/jpeg', 0.8);
    if (out.length <= PREVIEW_DATA_LIMIT) { bitmap.close?.(); return out; }
    scale *= 0.7;
  }
  bitmap.close?.();
  return full;
}

export default function SectionEditModal({ payload, onClose, onSwitch }) {
  const store = useTemplateStudioStore();
  useEffect(() => { flashRef.current = store.flash; });
  const { activeSiteId, activePageId, pageSections, job, regenerate, cancelJob, busy, flash, previewKey, images, selection, uploads, uploadFiles, toggleImage, clearSelection } = store;
  const running = job && !['completed', 'failed', 'cancelled'].includes(job.status);
  const sections = Array.isArray(pageSections[activePageId]) ? pageSections[activePageId] : [];
  // Where this section is in the page's own file (from the preview's component identity): it is matched by that line first.
  const pagePath = (store.pages || []).find((item) => item.id === activePageId)?.componentPath || '';
  const anchorLine = pageAnchorLine(payload.source, pagePath);
  const [edits, setEdits] = useState([]);
  const [linkSel, setLinkSel] = useState(null);
  const linkOpen = useRef(false);
  const [prompt, setPrompt] = useState('');
  const [aiTargets, setAiTargets] = useState([]);
  const [showPanel, setShowPanel] = useState(false);
  const [panelClosing, setPanelClosing] = useState(false);   // the drawer is sliding back in behind the editor
  const closeTimer = useRef(null);
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const closePanel = () => {
    if (!showPanel || panelClosing) return;
    setPanelClosing(true);
    closeTimer.current = setTimeout(() => { setShowPanel(false); setPanelClosing(false); }, 600);
  };
  const togglePanel = () => { if (panelClosing) return; if (showPanel) closePanel(); else setShowPanel(true); };
  // The grid guide and snapping: editor-only settings, remembered between sessions. The guide is drawn by GridGuide over the preview.
  const GUIDES_KEY = 'veave_section_guides_v8';
  const [grid, setGridState] = useState(() => { try { return { ...DEFAULT_GRID, ...JSON.parse(localStorage.getItem(GUIDES_KEY) || '{}') }; } catch { return { ...DEFAULT_GRID }; } });
  const setGrid = (patch) => setGridState((value) => { const next = { ...value, ...patch }; try { localStorage.setItem(GUIDES_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ } return next; });
  const [aiTab, setAiTab] = useState('chat');
  const [guideBox, setGuideBox] = useState(null);
  const [dragging, setDragging] = useState(false);   // something is being dragged or resized in the frame: the grid shows only then   // the section's content area in the frame's coordinates (from the frame)
  const gridRef = useRef(grid);
  useEffect(() => { gridRef.current = grid; toFrame({ type: 'sec-snap', snap: snapOf(grid) }); }, [grid]);
  const [saving, setSaving] = useState(false);
  const [problems, setProblems] = useState([]);
  const [height, setHeight] = useState(160);
  const viewport = useRef(null);
  const outerBox = useRef(null);
  const [avail, setAvail] = useState(0);
  const [cw, setCw] = useState(0);
  useEffect(() => {
    const node = viewport.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => { setAvail(node.clientHeight); setCw(outerBox.current ? outerBox.current.clientWidth : 0); };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (outerBox.current) observer.observe(outerBox.current);
    measure();
    return () => observer.disconnect();
  }, []);
  const [groupCount, setGroupCount] = useState(0);
  const [ready, setReady] = useState(false);
  const frame = useRef(null);
  const channel = useRef(null);        // the private MessageChannel to the section frame (see utils/frameSecurity.js)
  const frameMessage = useRef(null);   // what is done with a message the frame sent through it
  // Towards the frame: only through the channel (never window.postMessage with '*').
  const toFrame = (message) => channel.current?.send(message);
  const flashRef = useRef(null);
  const fileInput = useRef(null);
  const chosenPhotos = pagePhotos((activePageId && selection[activePageId]) || {}, images).ids.map((id) => images.find((image) => image.id === id));
  const pageUploads = uploads.filter((item) => item.pageId === activePageId && (item.status === 'queued' || item.status === 'uploading' || item.status === 'error'));
  const uploading = pageUploads.some((item) => item.status === 'queued' || item.status === 'uploading');
  const [swapPicker, setSwapPicker] = useState(false); // the library opened by Replace on a selected picture
  const [imageEdit, setImageEdit] = useState(null);   // a picture of this section opened with its image button
  const [bgPicker, setBgPicker] = useState(false);     // choosing a picture or video to play behind this section
  const [bgSaved, setBgSaved] = useState([]);           // the backgrounds this section has in the website now
  const [bgPending, setBgPending] = useState(null);     // a just chosen list, drawn over the open section until the section is read again from the website (null: none)
  const bgItems = bgPending ?? bgSaved;
  const [soundAsk, setSoundAsk] = useState(null);       // a YouTube link typed in the bar: with sound or without, asked first                 // the backgrounds shown (several play one after the other)
  const [elementLinks, setElementLinks] = useState([]);   // links put on whole elements (picture, icon, button, card…), waiting for Save: [{ elementId, ref, url, newTab }]
  const [links, setLinks] = useState([]);               // links added or removed on the canvas, waiting for Save: [{ id, part, url, remove, old, source }]
  const [bgBusy, setBgBusy] = useState(false);
  const [bgVideo, setBgVideo] = useState('');           // the chosen video's own file: played behind the (see-through) frame until then
  const bgExpected = useRef(null);                      // the backgrounds just saved: the section is read again once the website shows them
  const bgTurn = useRef(0);                             // only the newest preview counts (a video can take a while to load)
  useEffect(() => () => { if (bgVideo) URL.revokeObjectURL(bgVideo); }, [bgVideo]);
  const [reloading, setReloading] = useState(0);       // bumped after a picture was swapped: the section is read again from the rebuilt website
  const [applying, setApplying] = useState(false); // the AI is changing this section; the popup stays open on it until that is done
  const pressRef = useRef(null);                      // pressing a button of the section: set below, called by the frame's messages
  const [fresh, setFresh] = useState(null);         // the section as it is after the AI changed it: { html, head, htmlClass, bodyClass }
  const [updated, setUpdated] = useState(false);
  const beforeAi = useRef(null);                    // the section as it was when the AI started: { html, byHand }
  const [refreshing, setRefreshing] = useState(false); // the section is being read again after a copy, move, delete or picture change
  const [log, setLog] = useState({ items: [], at: 0, savedAt: 0 });  // style and attribute changes made in this window: undo/redo position and how many of them are already in the source
  const [history, setHistory] = useState({ past: [], future: [] }); // changes saved from this window: the project revision each save produced, for undo and redo through the project history
  const [moves, setMoves] = useState({ past: [], future: [] });       // reorders already saved (each is { parentSig, from, to }), for undo and redo
  const [queuedMoves, setQueuedMoves] = useState([]);                 // drag moves shown on the canvas, waiting for Save: [{ op, ref, anchor, container, placement }]
  const [dragEnd, setDragEnd] = useState(null);                       // a drag was released: it waits for Save with every other change
  const [device, setDevice] = useState('desktop');
  const [tab, setTab] = useState('content');
  const [layoutSwitching, setLayoutSwitching] = useState(false);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [heightChosen, setHeightChosen] = useState(false);
  const [editScope, setEditScope] = useState('instance');   // 'instance' (default: only the selected element) | 'all' (every instance, confirmed)
  const [scopeAsk, setScopeAsk] = useState(null);
  const isGlobal = editScope === 'all';
  const [groupState, setGroupState] = useState(null);   // what the headings, text, buttons and pictures of the section look like (Design tab)
  const [sectionRoot, setSectionRoot] = useState(null);   // the section's own outermost element: what the section-level controls change
  const [insertPicker, setInsertPicker] = useState(false);
  const deviceRef = useRef('desktop');
  deviceRef.current = device;
  const keyActions = useRef({});
  const pendingInsert = useRef(null);
  const revisionRef = useRef(null);
  const pendingMove = useRef(null);
  const [caps, setCaps] = useState(null);                 // what the selected element allows: copy, move, delete, shared files
  const [capsLoading, setCapsLoading] = useState(false);
  const [working, setWorking] = useState(false);          // a copy, move, delete or save of element changes is running
  const [sharedAsk, setSharedAsk] = useState(null);       // { files, retry }: the change reaches shared code and needs a yes
  const [deleteAsk, setDeleteAsk] = useState(null);
  const pendCount = useRef(0);
  const [inserts, setInserts] = useState([]);                // texts and pictures added on the canvas, waiting for Save: [{ ref, kind, src, alt, text, placement }]
  const [deletes, setDeletes] = useState([]);                // elements deleted on the canvas, waiting for Save: [{ ref, elementId }]
  const selected = useVisualEditorStore((state) => state.selectedElement);
  const swapPaths = useRef(new Map());                     // a picture chosen with Replace: the address shown in the preview -> the address written to the code
  const refs = useRef(new Map());                          // elementId -> where the element is written in the code
  const startKey = useRef(previewKey);
  const current = useMemo(() => (fresh ? { ...payload, ...fresh } : payload), [payload, fresh]);

  // Which section of the Content column this is (its number is what the AI is told, and what keeps every other section locked).
  // Once known it is kept: after the AI renames the section's heading the new name may not be found in the list right away.
  const known = useRef(null);
  const match = useMemo(() => {
    const key = `${payload.domId || ''}|${payload.name || ''}|${payload.index ?? ''}`;
    if (known.current?.key !== key) known.current = null; // another section was opened
    const found = payload.chrome ? -1 : matchSection(sections, { domId: payload.domId || '', name: payload.name || '', index: Number.isInteger(payload.index) ? payload.index : -1, html: payload.html || '', anchorLine });
    // The preview and the server name a section differently: when both count the same number of blocks, the position tells which it is.
    const byPosition = found < 0 && Number.isInteger(payload.index) && payload.index >= 0 && payload.total > 0 && payload.total === sections.length ? payload.index : -1;
    const at = found >= 0 ? found : byPosition;
    if (at >= 0) known.current = { key, number: at + 1, item: sections[at] };
    return known.current;
  }, [payload, sections, anchorLine]);
  const title = match?.item?.name || payload.name || 'This section';

  // The sandboxed section frame cannot start YouTube, so the pop-up plays it itself, behind the (see-through) frame.
  const bgShown = bgPending?.[0] || null;
  const youtubeId = (bgPending ? (bgShown?.kind === 'youtube' ? bgShown : null) : bgItems.find((item) => item.kind === 'youtube'))?.youtubeId || '';
  const shadeOf = (item) => YOUTUBE_OVERLAYS.find((entry) => entry.value === (item?.overlay || 'dark'))?.color || '';
  // The page itself is only rebuilt for a background that is already saved; a just chosen one is drawn into the open page (see drawBackground).
  const savedYoutubeId = bgSaved.find((item) => item.kind === 'youtube')?.youtubeId || '';
  const doc = useMemo(() => buildSectionDocument(current, { youtube: Boolean(savedYoutubeId) }), [current, savedYoutubeId]);

  useEffect(() => {
    const onMessage = (data) => {
      if (data.type === 'sec-edit-change') setEdits(Array.isArray(data.edits) ? data.edits.map((item) => ({ id: Number.isInteger(item.id) ? item.id : undefined, old: String(item.old || ''), next: String(item.next || ''), source: rekey(cleanSource(item.source)) })) : []);
      if (data.type === 'sec-selection') {
        if (data.none) { setLinkSel(null); if (linkOpen.current) flashRef.current?.('error', 'Select some text first, then add the link.'); }
        else if (data.part || data.inLink || data.forced) setLinkSel({ id: data.id, part: String(data.part || '').slice(0, 500), partIndex: Number(data.partIndex) || 0, href: String(data.href || ''), newTab: Boolean(data.newTab), inLink: Boolean(data.inLink), old: String(data.old || ''), source: cleanSource(data.source) });
        else if (!linkOpen.current) setLinkSel(null);
      }
      if (data.type === 'sec-guides' && data.box) setGuideBox(data.box);
      if (data.type === 'sec-dragging') setDragging(Boolean(data.on));
      if (data.type === 'studio-pending-text' && data.pendId) setInserts((list) => list.map((item) => (item.id === data.pendId ? { ...item, text: String(data.text || '').trim() ? data.text : 'New text' } : item)));
      if (data.type === 'studio-insert-moved' && data.pendId && data.ref) setInserts((list) => movePending(list, data.pendId, data.ref, data.placement));
      if (data.type === 'sec-edit-height') setHeight(Math.max(120, Math.min(Number(data.height) || 160, MAX_SECTION_HEIGHT)));
      if (data.type === 'sec-edit-ready') { setReady(true); toFrame({ type: 'sec-snap', snap: snapOf(gridRef.current) }); setTimeout(() => toFrame({ type: 'describe-section-root' }), 60); }
      if (data.type === 'section-root' && data.element) { refs.current.set(data.element.elementId, rekey(data.element.ref)); setSectionRoot(data.element); toFrame({ type: 'design-group-read' }); }
      if (data.type === 'design-group-state' && data.state) setGroupState(data.state);
      if (data.type === 'visual-element-selected' && data.element) { refs.current.set(data.element.elementId, rekey(data.element.ref)); useVisualEditorStore.setState({ selectedElement: { ...data.element, ref: rekey(data.element.ref) } }); keyActions.current.afterSelect?.(data.element); }
      if (data.type === 'clear-inspect-selection') useVisualEditorStore.setState({ selectedElement: null });
      if (data.type === 'visual-element-rect-updated') {
        useVisualEditorStore.setState((state) => (state.selectedElement && state.selectedElement.elementId === data.elementId
          ? { selectedElement: { ...state.selectedElement, rect: data.rect, size: data.size, computedStyles: { ...state.selectedElement.computedStyles, ...data.computedStyles }, position: data.position || state.selectedElement.position, layoutInfo: data.layoutInfo || state.selectedElement.layoutInfo } } : {}));
      }
      if (data.type === 'sec-drag-end') setDragEnd({ n: Date.now(), reorder: data.reorder || null, history: data.history || null });
      if (data.type === 'sec-group') { setGroupCount(Number(data.count) || 0); if (Array.isArray(data.items) && data.items.length) setAiTargets(data.items); }
      if (data.type === 'sec-layout-problem' && data.text) flashRef.current?.('error', String(data.text).slice(0, 200));
      if (data.type === 'sec-key') keyActions.current[data.key]?.();
      if (data.type === 'sec-press') pressRef.current?.(Number(data.index));
      if (data.type === 'sec-op' && data.ref?.file === PENDING_FILE) {
        // The preview still reported it: a picture swapped on a not-yet-saved new picture must count as applied, or it is called a failure.
        ackFrame();
        seenOps.current.add(`${data.elementId}|${data.attr || data.property}|${data.next}`);
        // A text or picture added in this window and not saved yet: its size, place, picture and alt text are kept with it and written when it is.
        setInserts((list) => applyPendingOp(list, data, { desktop: deviceRef.current === 'desktop', toCode: (value) => swapPaths.current.get(value) || pathInCode(value) }));
        return;
      }
      if (data.type === 'sec-op') {
        ackFrame();
        seenOps.current.add(`${data.elementId}|${data.attr || data.property}|${data.next}`);
        // A group change names each element's place in the code itself: those elements were never selected one by one.
        if (data.ref) refs.current.set(data.elementId, rekey(data.ref));
        // At tablet or mobile size a drag or resize belongs to that screen size only: the frame moves it from the inline style to a media rule.
        const bp = data.kind === 'style' ? (data.bp || (deviceRef.current !== 'desktop' ? deviceRef.current : null)) : null;
        if (bp && !data.bp) toFrame({ type: 'move-to-bp', elementId: data.elementId, property: data.property, prev: data.prev, next: data.next, bp });
        setLog((current) => appendChange(current, data, { bp }));
      }
      // A typing that changed a text: one step of the undo list (replayed by 'sec-text-set'; saved from the frame's text report, not as an op).
      if (data.type === 'sec-text-op' && Number.isInteger(data.id)) setLog((current) => appendChange(current, { kind: 'text', elementId: `text:${data.id}`, property: 'text', prev: String(data.prev ?? ''), next: String(data.next ?? '') }));
      if (data.type === 'studio-image-edit') setImageEdit({ placeholder: Boolean(data.placeholder), src: String(data.src || ''), alt: String(data.alt || ''), width: Number(data.width) || 0, height: Number(data.height) || 0 });
    };
    frameMessage.current = onMessage;
    return () => { frameMessage.current = null; channel.current?.close(); channel.current = null; };
  }, []);

  // While the popup is open, the same section is the only one that stays clear in the page behind it.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('studio-focus-sections', { detail: { sections: [{ name: title, domId: payload.domId || null }] } }));
    return () => window.dispatchEvent(new CustomEvent('studio-focus-sections', { detail: { sections: [] } }));
  }, [title, payload.domId]);

  // Once the AI has finished, the page behind is shown fully clear.
  useEffect(() => {
    if (updated && !applying) window.dispatchEvent(new CustomEvent('studio-focus-sections', { detail: { sections: [] } }));
  }, [updated, applying]);

  // When the job ends: on success, wait for the preview to reload and read this same section again, so the popup shows the new result.
  useEffect(() => {
    if (!applying || !job) return undefined;
    if (job.status === 'failed' || job.status === 'cancelled') { setApplying(false); setProblems([{ text: title, reason: job.status === 'cancelled' ? 'Cancelled. Nothing was changed.' : (job.error || 'The section was not changed.') }]); return undefined; }
    if (job.status !== 'completed' || previewKey === startKey.current) return undefined;
    let stop = false;
    const read = () => new Promise((resolve) => {
      const key = `${Date.now()}-${Math.random()}`;
      const on = (event) => { if (event.detail?.key === key) { window.removeEventListener('studio-section-html', on); clearTimeout(timer); resolve(event.detail.html ? event.detail : null); } };
      const timer = setTimeout(() => { window.removeEventListener('studio-section-html', on); resolve(null); }, 1200);
      window.addEventListener('studio-section-html', on);
      window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: payload.domId || '', name: payload.name || '' } }));
    });
    (async () => {
      // The preview reloads after a save: an answer that is still the old section (same markup as before) comes from the old page, so keep asking.
      const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const before = squash(current.html);
      let found = null;
      for (let attempt = 0; attempt < 16 && !stop; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 900 : 700));
        const got = await read();
        // With texts typed by hand the page is saved twice: the first answer can be the page with only those in it.
        if (got) { found = got; if (squash(got.html) !== before && (!beforeAi.current || describeSectionChanges(beforeAi.current.html, got.html).length)) break; }
      }
      if (stop) return;
      if (found) { setFresh({ html: found.html, head: found.head || payload.head, htmlClass: found.htmlClass ?? payload.htmlClass, bodyClass: found.bodyClass ?? payload.bodyClass }); if (found.html !== current.html || (found.head && found.head !== current.head)) setReady(false); /* the same page is not loaded again, so it stays ready */ setEdits([]); setPrompt(''); setUpdated(true); }
      const from = beforeAi.current;
      beforeAi.current = null;
      if (found && from && job.result?.revision) {
        // The change is kept as it is. What is different is written down with its version, for the Version history.
        const outcome = job.outcome?.state && job.outcome.state !== 'COMPLETED' ? [job.outcome.summary] : [];
        const notes = [...new Set([...outcome, ...(job.result.notices || []), ...(from.byHand ? ['Changes made by hand just before are included in this list.'] : [])].map((note) => String(note || '').trim()).filter(Boolean))];
        templateSiteService.describeRevision(activeSiteId, activePageId, job.result.revision, { changes: describeSectionChanges(from.html, found.html), notes })
          .then(() => useTemplateStudioStore.getState().loadRevisions?.(activePageId)).catch(() => { /* the version itself is saved; only its list is missing */ });
      } else if (!found) setProblems([{ text: title, reason: 'The change is saved, but the section could not be read again to show it. Close this window and open the section again.' }]);
      setApplying(false);
    })();
    return () => { stop = true; };
  }, [applying, job?.status, previewKey]);

  // A swapped picture: once the website has rebuilt, the section is read again so the popup shows the new picture.
  useEffect(() => {
    if (!reloading) return undefined;
    let stop = false;
    const read = () => new Promise((resolve) => {
      const key = `${Date.now()}-${Math.random()}`;
      const on = (event) => { if (event.detail?.key === key) { window.removeEventListener('studio-section-html', on); clearTimeout(timer); resolve(event.detail.html ? event.detail : null); } };
      const timer = setTimeout(() => { window.removeEventListener('studio-section-html', on); resolve(null); }, 1200);
      window.addEventListener('studio-section-html', on);
      window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: payload.domId || '', name: payload.name || '' } }));
    });
    (async () => {
      const squash = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const before = squash(current.html);
      for (let attempt = 0; attempt < 40 && !stop; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 900 : 700));
        const got = await read();
        // After a new background: the page that shows it (texts saved just before make the page rebuild twice); after a while any newer one.
        const awaited = bgExpected.current && attempt < 14 && !bgExpected.current.every((item) => got?.html.includes(encodeURIComponent(String(item.path || item.youtubeId).replace(/^\/+/, ''))));
        if (got && !awaited && squash(got.html) !== before) { setFresh({ html: got.html, head: got.head || payload.head, htmlClass: got.htmlClass ?? payload.htmlClass, bodyClass: got.bodyClass ?? payload.bodyClass }); setReady(false); setEdits([]); break; }
      }
      if (!stop) { bgExpected.current = null; setRefreshing(false); }
    })();
    return () => { stop = true; };
  }, [reloading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Closing with changes that were not saved asks first, so nothing typed or styled is lost by accident.
  const [discardAsk, setDiscardAsk] = useState(false);
  const dirty = edits.some((item) => item.next !== item.old) || log.at !== log.savedAt || deletes.length > 0 || inserts.length > 0 || queuedMoves.length > 0 || links.length > 0 || elementLinks.length > 0;
  // Opens another section of the page in this same window (the page behind is covered, so it cannot be clicked).
  const [switching, setSwitching] = useState(false);
  const switchTo = (at) => {
    const target = sections[at];
    if (!target || !onSwitch || switching) return;
    setSwitching(true);
    const key = `${Date.now()}-${Math.random()}`;
    const done = (detail) => {
      window.removeEventListener('studio-section-html', on); clearTimeout(timer);
      setSwitching(false);
      if (detail?.html) onSwitch({ name: target.name, domId: target.domId || '', index: at, total: sections.length, html: detail.html, head: detail.head || payload.head, htmlClass: detail.htmlClass ?? payload.htmlClass, bodyClass: detail.bodyClass ?? payload.bodyClass, source: null });
      else flash('error', 'That section could not be opened. Close this window and click its pen icon.');
    };
    const on = (event) => { if (event.detail?.key === key) done(event.detail); };
    const timer = setTimeout(() => done(null), 2500);
    window.addEventListener('studio-section-html', on);
    window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: target.domId || '', name: target.name } }));
  };
  // A button of the section (a year tab, a toggle) clicked in this window works as a button: what is open is saved first (as when another
  // section is opened), the button is pressed in the real page, and the section is read again, so this window shows what the button shows.
  const refreshingRef = useRef(false);
  refreshingRef.current = refreshing;
  const pressing = useRef(false);
  pressRef.current = async (index) => {
    if (busyAny || pressing.current || !Number.isInteger(index)) return;
    pressing.current = true;
    try {
      // Asked first, without changing or saving anything: only a button that drives the page (has a click handler there) is pressed.
      const probe = await new Promise((resolve) => {
        const key = `${Date.now()}-${Math.random()}`;
        const on = (event) => { if (event.detail?.key === key) { window.removeEventListener('studio-section-html', on); clearTimeout(timer); resolve(Boolean(event.detail.dynamic)); } };
        const timer = setTimeout(() => { window.removeEventListener('studio-section-html', on); resolve(false); }, 2500);
        window.addEventListener('studio-section-html', on);
        window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: payload.domId || '', name: payload.name || '', press: index, probe: true } }));
      });
      if (!probe) return;
      if (dirty) {
        const saved = await flushRef.current();
        if (!saved) return;
        const began = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 1200));
        while (refreshingRef.current && Date.now() - began < 12000) await new Promise((resolve) => setTimeout(resolve, 300));
      }
      setRefreshing(true);
      const got = await new Promise((resolve) => {
        const key = `${Date.now()}-${Math.random()}`;
        const on = (event) => { if (event.detail?.key === key) { window.removeEventListener('studio-section-html', on); clearTimeout(timer); resolve(event.detail.html ? event.detail : null); } };
        const timer = setTimeout(() => { window.removeEventListener('studio-section-html', on); resolve(null); }, 3500);
        window.addEventListener('studio-section-html', on);
        window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: payload.domId || '', name: payload.name || '', press: index } }));
      });
      if (got) { setFresh({ html: got.html, head: got.head || payload.head, htmlClass: got.htmlClass ?? payload.htmlClass, bodyClass: got.bodyClass ?? payload.bodyClass }); setReady(false); setEdits([]); }
      else flash('error', 'That button could not be pressed in the page. Nothing was changed.');
    } finally {
      setRefreshing(false);
      pressing.current = false;
    }
  };
  // The page behind stays clickable; it asks this flag before it opens another section, so unsaved changes are never dropped.
  useEffect(() => { window.__sectionEditDirty = dirty; return () => { window.__sectionEditDirty = false; }; }, [dirty]);
  // Opening another section from the page behind saves what is open here first. When that is not possible (a shared file needs a yes, the
  // server refused), the owner is asked whether to discard; the answer decides if the other section opens.
  const switchAsk = useRef(null);
  const flushRef = useRef(null);
  flushRef.current = async () => {
    if (busyAny) return false;
    setWorking(true);
    let saved = false;
    try { const done = await persistManual(); saved = !done.failed.length && !done.shared; } catch { saved = false; } finally { setWorking(false); }
    if (saved) return true;
    return new Promise((resolve) => { switchAsk.current = resolve; setDiscardAsk(true); });
  };
  useEffect(() => {
    const flush = () => flushRef.current();
    window.__sectionEditFlush = flush;
    return () => { if (window.__sectionEditFlush === flush) window.__sectionEditFlush = null; };
  }, []);
  const requestClose = () => { if (dirty) setDiscardAsk(true); else onClose(); };
  useEffect(() => {
    const onKey = (event) => {
      // Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y with the focus outside the section (a panel, a button): the section's own undo and redo.
      // A text field being typed in keeps the browser's undo of its text; inside the section the frame sends these keys itself.
      const key = String(event.key || '').toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && (key === 'z' || key === 'y')) {
        const active = document.activeElement;
        const tag = String(active?.tagName || '').toLowerCase();
        if (['input', 'textarea', 'select', 'iframe'].includes(tag) || active?.isContentEditable) return;
        if (imageEdit || swapPicker || insertPicker || bgPicker || discardAsk) return;
        event.preventDefault();
        keyActions.current[key === 'y' || event.shiftKey ? 'redo' : 'undo']?.();
        return;
      }
      if (event.key === 'Escape' && !saving && !applying && !imageEdit && !swapPicker && !insertPicker && !bgPicker && !discardAsk) requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving, applying, imageEdit, swapPicker, insertPicker, bgPicker, discardAsk, dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  // A YouTube link typed or pasted into the instruction bar becomes the section's background (shown as a chip) instead of staying as text.
  const youtubeIn = (text) => {
    const match = /(?:https?:\/\/)?(?:[\w-]+\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\/\S+/i.exec(text || '');
    const parsed = match ? parseYouTubeUrl(match[0]) : null;
    return parsed?.ok ? { id: parsed.id, raw: match[0] } : null;
  };
  // The section the backgrounds belong to. When the list of sections was not matched yet it is loaded and matched again here.
  const findItem = async () => {
    if (match?.item) return match.item;
    if (located) return located;
    const state = useTemplateStudioStore.getState();
    let list = Array.isArray(state.pageSections[state.activePageId]) ? state.pageSections[state.activePageId] : [];
    if (!list.length) { await state.loadSections?.(state.activePageId); const next = useTemplateStudioStore.getState(); list = Array.isArray(next.pageSections[next.activePageId]) ? next.pageSections[next.activePageId] : []; }
    const found = payload.chrome ? -1 : matchSection(list, { domId: payload.domId || '', name: payload.name || '', index: Number.isInteger(payload.index) ? payload.index : -1, html: payload.html || '', anchorLine });
    const at = found >= 0 ? found : (Number.isInteger(payload.index) && payload.index >= 0 && payload.total > 0 && payload.total === list.length ? payload.index : -1);
    if (at >= 0) return list[at];
    // The names in the preview and in the code do not agree: the section is found by the texts it shows.
    try {
      const doc = new DOMParser().parseFromString(`<div>${payload.html || ''}</div>`, 'text/html');
      const texts = [...doc.querySelectorAll('h1,h2,h3,h4,p,a,button,li,span')].filter((node) => !node.querySelector('h1,h2,h3,h4,p,a,button,li,span')).map((node) => node.textContent.replace(/\s+/g, ' ').trim()).filter((text) => text.length >= 4).sort((x, y) => y.length - x.length);
      const res = await templateSiteService.locateSection(state.activeSiteId, state.activePageId, texts.slice(0, 12));
      const found = res.data?.section;
      return found ? (list.find((item) => item.id === found.id) || { id: found.id, name: found.name }) : null;
    } catch { return null; }
  };
  useEffect(() => { setReady(false); }, [savedYoutubeId]); // the page is rebuilt for it, so what is drawn over it is drawn again
  useEffect(() => { setBgPending(null); setBgVideo(''); }, [fresh]); // the section as the website has it now shows its own background
  useEffect(() => { if (ready && bgPending !== null) drawBackground(bgPending); }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
  const [located, setLocated] = useState(null);
  useEffect(() => { if (match?.item) return undefined; let stop = false; findItem().then((item) => { if (!stop) setLocated(item); }); return () => { stop = true; }; }, [match?.item, payload.html]); // eslint-disable-line react-hooks/exhaustive-deps
  const sectionId = match?.item?.id || located?.id;
  useEffect(() => {
    if (!sectionId) return undefined;
    let stop = false;
    useTemplateStudioStore.getState().getSectionBackground(sectionId).then((items) => {
      if (stop) return;
      setBgSaved(items);
    });
    return () => { stop = true; };
  }, [sectionId, reloading]);

  // A background of the section as a library entry (for its small picture); a file that is no longer in the library gets a plain placeholder.
  const backgroundChip = (item) => {
    if (item.kind === 'youtube') return { ...item, id: `youtube:${item.youtubeId}`, name: 'YouTube video' };
    const entry = images.find((image) => image.path === item.path || `/${image.path}` === item.path || image.path === `/${item.path}`);
    return entry ? { ...entry, kind: item.kind === 'video' ? 'video' : entry.kind } : { ...item, id: null, name: String(item.path || '').split('/').pop() };
  };
  const toItem = (media) => (media.kind === 'youtube' ? { kind: 'youtube', youtubeId: media.youtubeId, overlay: media.overlay || 'dark', sound: media.sound === true } : { kind: media.kind === 'video' ? 'video' : 'image', ...(media.kind === 'video' ? { sound: media.sound === true } : {}), path: media.path, overlay: media.overlay || 'dark', name: media.name, id: media.id, version: media.version });
  // The list of backgrounds is shown at once and saved into the website straight away (no AI). An empty list takes the background away.
  // It changes the code around the section, so changes waiting in this window are saved with it (as for a copy or a move).
  const applyBackgrounds = async (list, done, acceptShared = false) => {
    if (busyAny || bgBusy) return;
    setBgBusy(true);
    setWorking(true);
    setProblems([]);
    setBgPending(list);
    viewport.current?.scrollTo?.({ top: 0, behavior: 'smooth' });
    const drawn = drawBackground(list);
    const fail = (items) => { dropBackground(); setProblems(items); };
    try {
      const item = await findItem();
      if (!item) { fail([{ text: 'Background', reason: 'This section could not be found in the page, so the background was not saved. Close this window and open the section again.' }]); return; }
      const waiting = await persistManual({ acceptShared });
      if (waiting.shared) { dropBackground(); setSharedAsk({ files: waiting.shared, retry: () => applyBackgrounds(list, done, retryFlag(waiting.shared)) }); return; }
      if (waiting.failed.length) { fail([...waiting.failed, { text: 'Background', reason: 'It was not saved, because the change above could not be saved first.' }]); return; }
      const result = await useTemplateStudioStore.getState().setSectionBackground(item.id, list.length ? list : null);
      if (!result.ok) { fail([{ text: 'Background', reason: result.error }]); return; }
      await drawn;
      if (result.changed === false && !waiting.opsSaved && !waiting.saved.length) { dropBackground(); flash('info', 'The section already has this background.'); return; }
      revisionRef.current = null; // the section's own wrapper changed the code: the next selection reads the new baseline
      bgExpected.current = list;
      setBgSaved(list);
      startKey.current = useTemplateStudioStore.getState().previewKey;
      setRefreshing(true);
      setReloading((n) => n + 1);
      setUpdated(true);
      flash('success', done);
    } catch (error) {
      fail([{ text: 'Background', ...reason(error, 'The background could not be saved.') }]);
    } finally {
      setBgBusy(false);
      setWorking(false);
    }
  };
  // A chosen background is drawn behind the open section, so it is seen before the website has rebuilt. If its file cannot be read here
  // nothing is drawn: the section shows it as soon as it is read again.
  const drawBackground = async (list) => {
    const turn = (bgTurn.current += 1);
    const item = list[0];
    setBgVideo('');
    if (!item || item.kind === 'youtube') { post({ type: 'studio-bg-preview', hideSaved: true, through: Boolean(item) }); return; }
    const known = images.find((image) => image.id === item.id || image.path === item.path || `/${image.path}` === item.path);
    const entry = known ? { ...known, version: item.version || known.version } : item;
    let shown = '';
    if (entry.id && item.kind === 'video') {
      try { shown = URL.createObjectURL((await templateSiteService.getImageFile(activeSiteId, entry.id)).data); } catch { /* shown once the section is read again */ }
    } else if (entry.id) shown = await shownLibraryImage(entry, '');
    if (turn !== bgTurn.current) { if (item.kind === 'video' && shown) URL.revokeObjectURL(shown); return; }
    if (!shown) return;
    if (item.kind === 'video') setBgVideo(shown);
    post({ type: 'studio-bg-preview', hideSaved: true, through: item.kind === 'video', url: item.kind === 'video' ? '' : shown, shade: shadeOf(item) });
  };
  // It could not be saved: the section shows the background it has in the website again.
  const dropBackground = () => {
    bgTurn.current += 1;
    setBgPending(null);
    setBgVideo('');
    post({ type: 'studio-bg-preview', hideSaved: false });
  };
  // A chosen background (picture, uploaded video or YouTube link) takes the place of the one the section has. Several chosen together play
  // one after the other. It never goes through the instruction bar.
  const chooseBackground = async (media) => {
    if (!media) return;
    const picked = (Array.isArray(media) ? media : [media]).map(toItem).slice(0, 1); // a section has one background
    if (!picked.length) return;
    await applyBackgrounds(picked, bgItems.length ? 'The new background was saved in place of the old one.' : 'The background was saved.');
  };
  const removeBackground = (index) => applyBackgrounds(bgItems.filter((_, i) => i !== index), bgItems.length > 1 ? 'The background was removed.' : 'The background was removed from this section.');
  const changePrompt = (value) => {
    const found = youtubeIn(value);
    if (!found) { setPrompt(value); return; }
    setSoundAsk({ resolve: (sound) => { setSoundAsk(null); if (sound !== null) chooseBackground({ kind: 'youtube', id: `youtube:${found.id}`, youtubeId: found.id, url: found.raw, name: 'YouTube video', overlay: 'dark', sound }); } });
    setPrompt(value.replace(found.raw, '').replace(/\s{2,}/g, ' ').trimStart());
  };

  const changed = edits.filter((item) => item.next !== item.old);
  // The style and attribute changes made in this window, folded into what the website source needs: one entry per element.
  const elementOps = useMemo(() => foldDraft({ log, refs: refs.current, toCode: (value) => swapPaths.current.get(value) || pathInCode(value), elementLinks, queuedMoves, deletes, inserts }), [log, deletes, inserts, queuedMoves, elementLinks]);
  // What the save reads: always the newest of everything (the click handler's own copy can be one render behind a change that just arrived).
  const latest = useRef({});
  latest.current = { changed, links, elementOps, deletes, inserts, queuedMoves, elementLinks, log };
  const busyAny = saving || applying || running || working || refreshing;
  const canSave = !saving && !applying && !running && !working && !refreshing && !busy.regenerate && (changed.length > 0 || elementOps.length > 0 || links.length > 0 || prompt.trim().length > 0 || chosenPhotos.length > 0);

  const formatProblemError = (error) => {
    const errData = error?.response?.data?.error;
    const isConflict = error?.response?.status === 409 && errData?.code !== 'AMBIGUOUS_TEXT';
    const places = errData?.code === 'AMBIGUOUS_TEXT' ? errData?.details?.candidates : null;
    return {
      conflict: isConflict,
      plan: errData?.code === 'MOVE_SCOPE' ? errData?.details?.plan || null : null,
      candidates: Array.isArray(places) && places.length ? places : null,
      reason: isConflict
        ? serverReason(error, 'This page changed elsewhere. Reload the preview before trying again.')
        : serverReason(error, 'The text could not be saved.')
    };
  };

  const commitSavedEdits = (items) => {
    if (!items.length) return;
    // A saved title may be its list item's key: the elements being edited keep pointing at the same item under its new key.
    items.forEach((item) => noteRename(item.old, item.next));
    refs.current.forEach((ref, id) => refs.current.set(id, rekey(ref)));
    setEdits((list) => list.map((entry) => (entry.source ? { ...entry, source: rekey(entry.source) } : entry)));
    useVisualEditorStore.setState((state) => (state.selectedElement?.ref ? { selectedElement: { ...state.selectedElement, ref: rekey(state.selectedElement.ref) } } : {}));
    toFrame({ type: 'sec-edit-committed', saved: items.map((item) => ({ id: item.id, old: item.old, next: item.next })) });
    useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
    useTemplateStudioStore.getState().loadRevisions?.(activePageId);
  };

  const pickCandidate = async (problem, place) => {
    if (!place || saving) return;
    setSaving(true);
    try {
      const res = await templateSiteService.editText(activeSiteId, activePageId, {
        oldText: problem.text,
        newText: problem.next,
        source: { file: place.file, line: place.line }
      });
      if (!res?.data?.success || res.data.changed === false) throw new Error('The server did not confirm that this change was saved.');
      commitSavedEdits([{ id: problem.id, old: problem.text, next: problem.next }]);
      setEdits((list) => list.filter((item) => (problem.id !== undefined ? item.id !== problem.id : item.old !== problem.text)));
      const remaining = problems.filter((p) => (problem.id !== undefined ? p.id !== problem.id : p.text !== problem.text));
      setProblems(remaining);
      if (!remaining.length && !prompt.trim() && !chosenPhotos.length) {
        flash('success', 'The text was saved.');
        onClose();
      }
    } catch (error) {
      const updated = { ...problem, ...formatProblemError(error) };
      setProblems((list) => list.map((p) => (p === problem ? updated : p)));
    } finally {
      setSaving(false);
    }
  };

  const post = (message) => toFrame(message);
  // Operation tracking. A change is only part of the draft once the preview has reported it back (sec-op), and a picture takes a moment to
  // load before it is applied. Save waits for every one of these to finish, so it can never run ahead of a change the owner already made.
  const seenOps = useRef(new Set());   // the changes the preview has reported back: elementId|attribute|value
  const tracker = useRef(null);
  if (!tracker.current) tracker.current = createTracker({ extraBusy: () => useTemplateStudioStore.getState().uploads.some((item) => item.pageId === useTemplateStudioStore.getState().activePageId && (item.status === 'queued' || item.status === 'uploading')) });
  const applied = (message) => { tracker.current.expectFrame(); post(message); };   // posted to the preview; running until it reports the change back
  const ackFrame = () => tracker.current.ack();
  const trackAsync = (task) => tracker.current.trackAsync(task);
  const pendingOps = () => tracker.current.pending();
  const settle = () => tracker.current.settle();
  const onStyle = (property, value, bpOverride, elementId) => applied({ type: 'apply-visual-style', property, value, breakpoint: bpOverride || (device !== 'desktop' ? device : undefined), ...(elementId ? { elementId } : {}) });
  const onText = (text, elementId) => applied({ type: 'apply-visual-text', text, ...(elementId ? { elementId } : {}) });
  // `elementId` names the element the change is for: the preview applies it to THAT element, not to whatever is selected by the time it arrives.
  const onAttr = (attr, value, elementId) => { useVisualEditorStore.getState().updateElementAttribute(attr, value); applied({ type: 'apply-visual-attribute', attr, value, ...(elementId ? { elementId } : {}) }); };
  const onSelect = (message) => post(message);
  // Words highlighted in a text being typed can be turned into a link (the link is written into the page's code with Save).
  const linkAddress = (raw) => {
    const value = String(raw || '').trim().replace(/\s+/g, '');
    if (!value) return '';
    if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(value)) return `mailto:${value}`;
    if (/^\+?[\d()-]{7,}$/.test(value)) return `tel:${value}`;
    if (/^www\./i.test(value)) return `https://${value}`;
    return value;
  };
  // What a link may point to: a web address, a page of the site (/about, ./about, ../about, about), a place on the page, mail or phone.
  const validLinkAddress = (url) => /^(?:https?:\/\/[^\s/$.?#][^\s]*|mailto:[^\s]+|tel:\+?[\d()\-.;=a-z]+|[/#?][^\s]*|\.{1,2}\/[^\s]*|[\w-]+(?:\.[\w-]+)+(?:[/?#][^\s]*)?|[\w-]+(?:\/[^\s]*)?)$/i.test(url);
  // Opening or closing the address box: the preview keeps the highlighted words while the box has the focus.
  const onLinkOpen = (open) => {
    linkOpen.current = open;
    post({ type: open ? 'studio-link-capture' : 'studio-link-release' });
    if (!open) setLinkSel(null);
  };
  const applyTextLink = async (rawUrl, { newTab = false } = {}) => {
    const target = linkSel;
    const remove = !String(rawUrl || '').trim();
    if (!target || (remove && !target.inLink) || busyAny) return false;
    const url = linkAddress(rawUrl);
    if (/^(?:javascript|data|vbscript):/i.test(url)) { flash('error', 'That kind of link is not allowed.'); return false; }
    if (!remove && !validLinkAddress(url)) { flash('error', 'Enter a web address (https://…), a page of the site (/about), #section, mailto: or tel:.'); return false; }
    setLinks((list) => [...list, { id: target.id, part: target.part, partIndex: target.partIndex || 0, url, remove, newTab, old: target.old, source: target.source }]);
    post({ type: 'studio-apply-link', id: target.id, part: target.part, partIndex: target.partIndex || 0, url, remove, newTab });
    linkOpen.current = false;
    setLinkSel(null);
    flash('success', remove ? 'The link will be removed when you press Save.' : 'The link will be saved when you press Save.');
    return true;
  };
  // A link on a whole element (picture, icon, number, arrow, button, card, container). It shows in the preview at once and is written with Save.
  const onElementLink = async (rawUrl, { newTab = false } = {}) => {
    const target = useVisualEditorStore.getState().selectedElement;
    if (!target?.ref || busyAny) return false;
    const remove = !String(rawUrl || '').trim();
    const url = linkAddress(rawUrl);
    if (/^(?:javascript|data|vbscript):/i.test(url)) { flash('error', 'That kind of link is not allowed.'); return false; }
    if (!remove && !validLinkAddress(url)) { flash('error', 'Enter a web address (https://…), a page of the site (/about), #section, mailto: or tel:.'); return false; }
    setElementLinks((list) => [...list.filter((item) => item.elementId !== target.elementId), { elementId: target.elementId, ref: target.ref, url: remove ? '' : url, newTab }]);
    post({ type: 'studio-link-element', elementId: target.elementId, url: remove ? '' : url, newTab });
    useVisualEditorStore.setState((state) => (state.selectedElement && state.selectedElement.elementId === target.elementId ? { selectedElement: { ...state.selectedElement, attributes: { ...state.selectedElement.attributes, href: remove ? '' : url, linkNewTab: newTab } } } : {}));
    flash('success', remove ? 'The link will be removed when you press Save.' : 'The link will be saved when you press Save.');
    return true;
  };
  const reason = (error, fallback) => ({ ...formatProblemError(error), reason: serverReason(error, fallback) });

  // Undo / redo of a change saved from this window, through the project's unified history (the same history every other undo uses):
  // an undo takes back exactly that saved change (named by the revision its save produced) and keeps anything changed since in other
  // lines or files, or is refused when the same lines were changed again; nothing is written then. The section is then read again.
  const stepHistory = async (direction) => {
    const list = direction === 'undo' ? history.past : history.future;
    const changeRevision = list[list.length - 1];
    const projectId = useTemplateStudioStore.getState().site?.projectId;
    if (changeRevision === undefined || changeRevision === null || busyAny || !projectId) return;
    setWorking(true);
    setProblems([]);
    try {
      const historyStore = useProjectHistoryStore.getState();
      const status = await historyStore.refresh(projectId);
      const res = await historyStore.step(projectId, direction, { revision: status?.revision ?? null, ...(direction === 'undo' ? { changeRevision } : {}) });
      if (res.skipped) return;
      if (!res.ok) {
        const where = res.code === 'HISTORY_CONFLICT' ? describeConflicts(res.details) : '';
        setProblems([{ text: direction === 'undo' ? 'Undo' : 'Redo', reason: `${res.message}${where ? ` (${where})` : ''}` }]);
        return;
      }
      // The code changed: the next save is checked against the files the section is read from again.
      revisionRef.current = null;
      const produced = res.project?.revision ?? null;
      setHistory((now) => (direction === 'undo' ? { past: now.past.slice(0, -1), future: [...now.future, changeRevision] } : { past: [...now.past, produced], future: now.future.slice(0, -1) }));
      setLog({ items: [], at: 0, savedAt: 0 });
      useVisualEditorStore.setState({ selectedElement: null });
      startKey.current = useTemplateStudioStore.getState().previewKey;
      useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
      useTemplateStudioStore.getState().loadRevisions?.(activePageId);
      setRefreshing(true);
      setReloading((n) => n + 1);
      setUpdated(true);
    } finally {
      setWorking(false);
    }
  };
  // Undo and redo walk through the style and attribute changes made here; typed text has the browser's own undo while it is being typed.
  const replay = (item, value) => {
    if (item.kind === 'text') { post({ type: 'sec-text-set', id: Number(String(item.elementId).slice(5)), html: String(value ?? '') }); return; }
    post({ type: item.kind === 'style' ? 'apply-visual-style' : 'apply-visual-attribute', elementId: item.elementId, property: item.name, attr: item.name, value, silent: true, breakpoint: item.bp || undefined });
    setTimeout(() => post({ type: 'refresh-selection' }), 30);
  };
  const requestMove = (mode) => {
    const entry = mode === 'undo' ? moves.past[moves.past.length - 1] : moves.future[moves.future.length - 1];
    if (!entry) return;
    pendingMove.current = { mode, entry };
    post(mode === 'undo'
      ? { type: 'studio-move-index', fromSig: entry.toSig, fromIndex: entry.toIndex, toSig: entry.fromSig, toIndex: entry.fromIndex, history: mode }
      : { type: 'studio-move-index', fromSig: entry.fromSig, fromIndex: entry.fromIndex, toSig: entry.toSig, toIndex: entry.toIndex, history: mode });
  };
  // One drag writes several entries (margins, left and top): undo and redo step over the whole drag at once.
  const undo = () => {
    if (log.at > 0) {
      let to = log.at - 1;
      const group = log.items[to].group;
      while (group && to > 0 && log.items[to - 1].group === group) to -= 1;
      for (let k = log.at - 1; k >= to; k -= 1) replay(log.items[k], log.items[k].prev);
      setLog({ ...log, at: to });
      return;
    }
    if (moves.past.length) { requestMove('undo'); return; }
    stepHistory('undo');
  };
  const redo = () => {
    if (log.at < log.items.length) {
      let to = log.at + 1;
      const group = log.items[log.at].group;
      while (group && to < log.items.length && log.items[to].group === group) to += 1;
      for (let k = log.at; k < to; k += 1) replay(log.items[k], log.items[k].next);
      setLog({ ...log, at: to });
      return;
    }
    if (moves.future.length) { requestMove('redo'); return; }
    stepHistory('redo');
  };
  const canUndo = log.at > 0 || moves.past.length > 0 || history.past.length > 0;
  const canRedo = log.at < log.items.length || moves.future.length > 0 || history.future.length > 0;

  // What the selected element allows (copy, move, delete) and which shared files it touches, asked from the website's source.
  useEffect(() => {
    if (selected?.ref?.file === PENDING_FILE) { setCaps({ canDuplicate: false, canDelete: true, canMove: false, shared: null, reason: '' }); setCapsLoading(false); return undefined; }
    if (!selected?.ref || !activeSiteId || !activePageId) { setCaps(null); return undefined; }
    let stop = false;
    setCapsLoading(true);
    const timer = setTimeout(() => {
      templateSiteService.inspectElement(activeSiteId, activePageId, { ref: selected.ref })
        .then((res) => { if (!stop) { setCaps(res.data); if (revisionRef.current === null && res.data?.sourceRevision !== undefined) revisionRef.current = res.data.sourceRevision; } })
        .catch((error) => { if (!stop) setCaps({ canDuplicate: false, canDelete: false, canMove: false, reason: serverReason(error, 'This element is not linked to the code, so it can only be styled here.'), shared: null }); })
        .finally(() => { if (!stop) setCapsLoading(false); });
    }, 120);
    return () => { stop = true; clearTimeout(timer); };
  }, [selected?.elementId, activeSiteId, activePageId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setEditScope('instance'); }, [selected?.elementId]);

  // Another version of the section is shown (after a copy, move, delete, picture change or the AI): nothing selected, no pending changes.
  useEffect(() => {
    revisionRef.current = null;
    refs.current = new Map();
    setGroupCount(0);
    setLog({ items: [], at: 0, savedAt: 0 });
    setDeletes([]); setInserts([]); setQueuedMoves([]); setMoves({ past: [], future: [] }); setLinks([]); setElementLinks([]);
    useVisualEditorStore.setState({ selectedElement: null });
  }, [doc]);
  useEffect(() => {
    useVisualEditorStore.setState({ selectedElement: null, history: [], historyIndex: -1, isDirty: false, collapsedSections: { typography: false, colors: false, border: true, layout: false, autoLayout: true, spacing: true, elementSpecific: false } });
    return () => useVisualEditorStore.setState({ selectedElement: null, history: [], historyIndex: -1 });
  }, []);

  // A change that would reach every item of a repeated list (written once in the shared template) is only made on a yes: it is
  // then sent with scope "all-instances". Without that yes every change stays with the selected item.
  const sharedFilesOf = (error) => {
    const failure = error?.response?.data?.error;
    if (failure?.code === 'SHARED_COMPONENT') return failure.details?.files || [];
    if (failure?.code === 'SHARED_TEMPLATE' && failure.details?.canApplyToAll) return [{ allItems: true, message: failure.message }];
    return null;
  };
  const retryFlag = (files) => (files?.[0]?.allItems ? 'items' : true);

  // The one save of this window. Everything waiting (typed texts, style and attribute changes, moves, deletes, added elements, links) is
  // sent as ONE request: the server works it all out against the same files, checks it once, writes it once and records one version.
  // Nothing is cleared here until the server confirmed it; on any failure every change stays so the owner can fix the problem and retry.
  // `extra` is one more change (copy, move) that goes together with the batch.
  const persistManual = async ({ acceptShared = false, withOps = true, extra = [] } = {}) => {
    const failed = [];
    let saved = [];
    let shared = null;
    let opsSaved = 0;
    // 1. Everything the owner started has to be finished and in the draft first (pictures being applied, changes on their way, uploads).
    await settle();
    // 2. The whole draft as it is NOW (never the copy the click handler happened to hold).
    const draft = latest.current;
    const scope = isGlobal || acceptShared === 'items' ? 'all-instances' : 'single-instance';
    const shareOk = acceptShared === true || acceptShared === 'items' || isGlobal;
    const texts = sequenceSources(draft.changed.map((item) => ({ id: item.id, oldText: item.old, newText: item.next, ...(item.source ? { source: rekey(item.source) } : {}) })));
    const linkItems = draft.links.map((link) => ({ text: draft.changed.find((item) => item.id === link.id)?.next ?? link.old, part: link.part, partIndex: link.partIndex || 0, url: link.remove ? '' : link.url, newTab: Boolean(link.newTab), ...(link.source ? { source: link.source } : {}) }));
    const ops = withOps ? [...draft.elementOps, ...extra] : [];
    // A change that cannot be tied to its place in the code blocks the save and says so: it is never left out quietly.
    if (withOps && draft.elementOps.unplaced?.length) failed.push({ text: 'A change in the preview', reason: `${draft.elementOps.unplaced.length === 1 ? 'One change' : `${draft.elementOps.unplaced.length} changes`} (${draft.elementOps.unplaced.map((item) => item.what).filter(Boolean).slice(0, 3).join('; ') || 'style'}) could not be tied to its place in the website's code, so nothing was saved. Your changes are all still here. Undo that change, or reopen the section, then save again.` });
    if (failed.length) return { saved, failed, opsSaved, shared };
    if (texts.length || ops.length || linkItems.length) {
      try {
        const res = await templateSiteService.editElements(activeSiteId, activePageId, { texts, ops, links: linkItems, acceptShared: shareOk, scope, ...(revisionRef.current !== null ? { expectedSourceRevision: revisionRef.current } : {}) });
        if (!res?.data?.success || res.data.verified === false || (res.data.changed === false && (ops.length || linkItems.length))) throw new Error('The server did not confirm that this change was saved.');
        if (res.data.sourceRevision !== undefined) revisionRef.current = res.data.sourceRevision;
        // A saved change can be undone from this window: remembered by the project revision its save produced (a new save ends redo).
        if (res.data.changed !== false && Number.isInteger(res.data.projectRevision)) setHistory((now) => ({ past: [...now.past, res.data.projectRevision], future: [] }));
        saved = draft.changed;
        opsSaved = ops.length + linkItems.length;
        // Only what was in this request is marked saved. Whatever was changed while it was on its way stays in the draft.
        const upTo = draft.log.at;
        setLog((current) => ({ ...current, savedAt: Math.max(current.savedAt, Math.min(upTo, current.items.length)) }));
        const gone = (list, sent) => list.filter((item) => !sent.includes(item));
        setDeletes((list) => gone(list, draft.deletes)); setInserts((list) => list.filter((item) => !draft.inserts.some((sent) => sent.id === item.id))); setQueuedMoves((list) => gone(list, draft.queuedMoves));
        setLinks((list) => gone(list, draft.links)); setElementLinks((list) => gone(list, draft.elementLinks));
        setMoves({ past: [], future: [] });
        commitSavedEdits(saved);
        useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
        useTemplateStudioStore.getState().loadRevisions?.(activePageId);
        if ((res.data.results || []).some((item) => item.movePlan?.adjusted)) flash('success', 'It shows data of its list item, so it was kept inside that item.');
      } catch (error) {
        shared = sharedFilesOf(error);
        if (!shared) {
          const item = error?.response?.data?.error?.details?.item;
          if (item?.kind === 'text') failed.push({ id: item.id, text: item.text, next: item.next, ...formatProblemError(error) });
          else if (item?.kind === 'op') failed.push({ text: `Change ${item.index + 1} of ${ops.length} (${item.op}${item.tag ? ` on <${item.tag}>` : ''})`, ...formatProblemError(error), conflict: error?.response?.status === 409 && error?.response?.data?.error?.code === 'STALE_REVISION' });
          else failed.push({ text: item?.kind === 'link' ? 'Link' : 'Your changes', ...reason(error, 'The changes could not be saved. Nothing was changed; they are all still here, so you can try again.'), conflict: error?.response?.status === 409 && error?.response?.data?.error?.code === 'STALE_REVISION' });
        }
      }
    }
    return { saved, failed, opsSaved, shared };
  };

  // Copy, move and delete change the structure of the code, so they are saved at once (together with whatever was changed before) and
  // the section is then read again from the rebuilt website. Every element then has its true place in the code again.
  const runStructural = async (action, acceptShared = false) => {
    const ref = action.ref || selected?.ref;
    if (!ref || busyAny) return;
    setWorking(true);
    setProblems([]);
    try {
      // The copy / move goes in the same single request as everything waiting.
      const done = await persistManual({ acceptShared, extra: [{ op: action.op, ref, ...(action.direction ? { direction: action.direction } : {}), ...(action.op === 'reorder' || action.op === 'moveTo' ? { anchor: action.anchor, placement: action.placement } : {}), ...(action.op === 'moveTo' ? { container: action.container } : {}), ...(action.op === 'extract' ? { name: action.name } : {}), ...(action.op === 'insert' ? { kind: action.kind, text: action.text, src: action.src, alt: action.alt, placement: action.placement, compact: action.compact } : {}) }] });
      if (done.failed.length) { setProblems(done.failed); return; }
      if (done.shared) { setSharedAsk({ files: done.shared, retry: () => runStructural(action, retryFlag(done.shared)) }); return; }
      setLog({ items: [], at: 0, savedAt: 0 });
      setDeletes([]); setInserts([]); setQueuedMoves([]); setMoves({ past: [], future: [] }); setElementLinks([]);
      useVisualEditorStore.setState({ selectedElement: null });
      startKey.current = useTemplateStudioStore.getState().previewKey;
      useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
      useTemplateStudioStore.getState().loadRevisions?.(activePageId);
      setRefreshing(true);
      setReloading((n) => n + 1);
      setUpdated(true);
    } catch (error) {
      const files = sharedFilesOf(error);
      if (files) setSharedAsk({ files, retry: () => runStructural(action, retryFlag(files)) });
      else setProblems([{ text: { delete: 'Delete', move: 'Move', reorder: 'Move', moveTo: 'Move', extract: 'Make a component' }[action.op] || 'Change', ...reason(error, 'The change could not be saved.') }]);
    } finally {
      setWorking(false);
    }
  };
  // Releasing a reorder drag saves it with the style changes waiting; style-only drags (alignment,
  // absolute position, size) are saved on their own. Nothing in this path asks the AI anything.
  const autoSave = async (acceptShared = false) => {
    if (busyAny) return;
    setWorking(true);
    const done = await persistManual({ acceptShared });
    setWorking(false);
    if (done.failed.length) setProblems(done.failed);
    else if (done.shared) setSharedAsk({ files: done.shared, retry: () => autoSave(retryFlag(done.shared)) });
    return !done.failed.length && !done.shared;
  };
  useEffect(() => {
    if (!dragEnd) return;
    const drag = dragEnd;
    // A moved element stays where it was dropped on the canvas; the move is written into the code with Save, like every other change.
    if (drag.reorder) {
      const entry = pendingMove.current && drag.history ? pendingMove.current.entry : drag.reorder.entry;
      pendingMove.current = null;
      if (drag.history === 'undo') {
        setQueuedMoves((list) => list.slice(0, -1));
        setMoves((current) => ({ past: current.past.slice(0, -1), future: [...current.future, entry] }));
      } else {
        const item = { op: drag.reorder.kind === 'moveTo' ? 'moveTo' : 'reorder', ref: drag.reorder.ref, anchor: drag.reorder.anchor, container: drag.reorder.container, placement: drag.reorder.placement };
        setQueuedMoves((list) => [...list, item]);
        setMoves((current) => (drag.history === 'redo' ? { past: [...current.past, entry], future: current.future.slice(0, -1) } : { past: [...current.past, entry], future: [] }));
      }
    } else if (drag.history) {
      pendingMove.current = null;
      setProblems([{ text: 'Move', reason: 'The elements could not be found again to undo or redo the move.' }]);
    }
  }, [dragEnd]); // eslint-disable-line react-hooks/exhaustive-deps
  const askDelete = () => {
    if (!selected) return;
    if ((selected.childCount || 0) > 1 || (selected.text || '').length > 80) setDeleteAsk({ text: `This ${selected.tagName === 'section' ? 'block' : `<${selected.tagName}>`} holds ${selected.childCount || 0} elements and ${(selected.text || '').length} characters of text. Delete all of it?` });
    else queueDelete();
  };
  // The element disappears from the canvas at once; the delete is written into the code when Save is pressed.
  const queueDelete = () => {
    const target = useVisualEditorStore.getState().selectedElement;
    if (!target?.ref || busyAny) return;
    if (target.ref.file === PENDING_FILE) { setInserts((list) => list.filter((item) => item.id !== `n${target.ref.line}`)); post({ type: 'studio-hide-element', elementId: target.elementId }); useVisualEditorStore.setState({ selectedElement: null }); return; }
    setDeletes((list) => [...list, { ref: target.ref, elementId: target.elementId }]);
    post({ type: 'studio-hide-element', elementId: target.elementId });
    useVisualEditorStore.setState({ selectedElement: null });
  };
  const replaceImage = () => { if (!selected || busyAny) return; setSwapPicker(true); };
  // The picture shows in the section at once; it is written into the page when Save is pressed.
  // A picture chosen with Replace: the preview's snapshot of the site may not contain it yet (it answers 404), so the picture is shown
  // from the library file itself; what is saved in the code is still its normal address.
  // How a library picture is shown inside this window: its own file (the website's copy of it may not exist in the preview yet, and a
  // bare "/assets/..." address does not load here, which left only the alt text and a broken-picture icon).
  const shownLibraryImage = async (image, fallback) => {
    try {
      const res = await templateSiteService.getImageFile(activeSiteId, image.id, { version: image.version === 'enhanced' ? 'enhanced' : 'original' });
      const full = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(res.data); });
      return full.length <= PREVIEW_DATA_LIMIT ? full : await shrinkForPreview(res.data, full);
    } catch { return fallback; /* the library file could not be read: the website's own address is used */ }
  };
  // ONE way to replace any picture of the section: an <img> (and the <source> variants of a <picture>) gets a new src, an element drawn with
  // a CSS background gets a new background-image. Both go through the same draft, Save and history as every other change.
  const swapTo = async (image) => {
    // The element is fixed NOW. The picture then takes a moment to load; whatever is selected meanwhile, this picture goes to this element.
    const target = selected;
    if (!target?.elementId) return;
    const isBackground = target.tagName !== 'img' && Boolean(target.hasBackground);
    // Only a picture can be replaced: a shade layer, a link or a card around it would get a stray attribute and the real picture would not change.
    if (target.tagName !== 'img' && !isBackground) { flash('error', 'Select the picture itself (use "select inside" on the card), then replace it.'); return; }
    await trackAsync(async () => {
      const current = target.attributes?.src || '';
      const prefix = /^(.*\/api\/preview-assets\/[a-f0-9]+)\//i.exec(current)?.[1] || '';
      // A library picture's path already starts with a slash ("/assets/images/x.png"): exactly one slash goes in front, never "//".
      const path = codePathOfImage(image);
      const shown = await shownLibraryImage(image, `${prefix}${path}`);
      swapPaths.current.set(shown, path);
      if (isBackground) {
        onStyle('backgroundImage', `url("${shown}")`, undefined, target.elementId);
        const key = `${target.elementId}|backgroundImage|url("${shown}")`;
        const started = Date.now();
        while (!seenOps.current.has(key) && Date.now() - started < 3000) await new Promise((resolve) => setTimeout(resolve, 25));
        if (!seenOps.current.has(key)) flash('error', 'The background picture could not be put into the page. Nothing was changed: select it and try again.');
        return;
      }
      onAttr('src', shown, target.elementId);
      // The description follows only once the preview confirmed the picture: a description alone must never be saved without its picture.
      const key = `${target.elementId}|src|${shown}`;
      const started = Date.now();
      while (!seenOps.current.has(key) && Date.now() - started < 3000) await new Promise((resolve) => setTimeout(resolve, 25));
      if (!seenOps.current.has(key)) { flash('error', 'The picture could not be put into the page. Nothing was changed: select the picture and try again.'); return; }
      const alt = String(image.alt || image.name || '').trim();
      if (alt) onAttr('alt', alt, target.elementId);
    });
  };
  const actions = {
    onSelectParent: () => onSelect({ type: 'select-parent-element' }),
    onSelectChild: (index) => onSelect({ type: 'select-child-element', index }),
    onMove: (direction) => runStructural({ op: 'move', direction }),
    onDelete: askDelete,
    onDuplicate: () => runStructural({ op: 'duplicate' })
  };

  // The screen size being edited: what is still unsaved is saved first, so nothing from one size leaks into another.
  const changeDevice = async (key) => {
    if (key === device || busyAny) return;
    setDevice(key);
    setTimeout(() => post({ type: 'describe-section-root' }), 150);
  };

  const CONTAINER_TAGS = new Set(['div', 'section', 'main', 'article', 'aside', 'header', 'footer', 'nav', 'ul', 'ol', 'form', 'figure', 'li']);
  // Text and Image buttons: a new element is written into the source next to the selected one (or inside a selected container).
  const queueInsert = (target, kind, src, alt, shown = '') => {
    const placement = CONTAINER_TAGS.has(target.tagName) ? 'inside' : 'after';
    const text = kind === 'text' ? 'New text' : undefined;
    const compact = Boolean(payload.chrome); // the site's header or footer: a picture there is logo-sized
    const pendId = `n${(pendCount.current += 1)}`;
    setInserts((list) => [...list, { id: pendId, ref: target.ref, kind, src, alt, text, placement, compact }]);
    post({ type: 'studio-insert-element', pendId, elementId: target.elementId, kind, src: shown || src, alt, text, placement, compact });
  };
  // The new element shows in the section at once; it is written into the code when Save is pressed.
  // One or several new elements: next to the selected one in the order they were chosen, or inside the section when nothing is selected.
  const insertMany = (list) => {
    if (busyAny || !list.length) return;
    const target = useVisualEditorStore.getState().selectedElement;
    if (!target?.ref) { pendingInsert.current = list; post({ type: 'select-section-root' }); return; }
    // Each one is placed right after the selected element, so they are queued last-first to end up in the chosen order.
    (CONTAINER_TAGS.has(target.tagName) ? list : [...list].reverse()).forEach((item) => queueInsert(target, item.kind, item.src, item.alt, item.shown));
  };
  const insertNew = (kind, src = '', alt = '', shown = '') => insertMany([{ kind, src, alt, shown }]);
  const insertPending = (element) => {
    const wanted = pendingInsert.current;
    if (!wanted || !element?.ref) return;
    pendingInsert.current = null;
    wanted.forEach((item) => queueInsert({ ...element, tagName: 'div' }, item.kind, item.src, item.alt, item.shown || ''));
  };

  // Section-level controls change the section's own outermost element, nothing inside it.
  const rootPost = (message) => { if (sectionRoot?.elementId) { post({ ...message, elementId: sectionRoot.elementId }); setTimeout(() => post({ type: 'describe-section-root' }), 80); } };
  const onRootStyle = (property, value, bp) => rootPost({ type: 'apply-visual-style', property, value, breakpoint: bp || (device !== 'desktop' ? device : undefined) });
  const onGroupStyle = (group, property, value) => { toFrame({ type: 'design-group-style', group, property, value, breakpoint: device !== 'desktop' ? device : undefined }); setTimeout(() => toFrame({ type: 'design-group-read' }), 140); };
  const onRootManaged = (property, value) => rootPost({ type: 'apply-visual-style', property, value, breakpoint: 'base' });
  const camel = (name) => name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  const kebab = (name) => name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  // The overrides the selected element has at the screen size being edited: the ones in the source plus the ones made in this window.
  const overrides = useMemo(() => {
    if (device === 'desktop' || !selected) return {};
    const out = { ...(caps?.responsive?.[device] || {}) };
    log.items.slice(0, log.at).forEach((item) => {
      if (item.elementId !== selected.elementId || item.bp !== device) return;
      if (item.next === '') delete out[kebab(item.name)]; else out[kebab(item.name)] = item.next;
    });
    return out;
  }, [device, selected?.elementId, caps, log]); // eslint-disable-line react-hooks/exhaustive-deps
  const resetOverride = (property) => post({ type: 'apply-visual-style', elementId: selected?.elementId, property: camel(property), value: '', breakpoint: device, reset: true });
  const resetAllOverrides = () => Object.keys(overrides).forEach(resetOverride);

  keyActions.current = { delete: askDelete, duplicate: () => runStructural({ op: 'duplicate' }), undo: () => { if (canUndo && !busyAny) undo(); }, redo: () => { if (canRedo && !busyAny) redo(); }, afterSelect: insertPending };
  // The section is laid out wider (width / fit) and then scaled by "fit", so it fills the window's width and its height fits too.
  const [fit, setFit] = useState(1);
  const room = avail - 34 - 34;
  // Desktop is always laid out 1240px wide (so the desktop media queries apply whatever the window size) and scaled to fit; tablet and mobile
  // keep their own widths. The scale follows from the width and the height, never from the previous scale, so it cannot jitter.
  // The desktop page is laid out as wide as it must be for the whole section to fit the window's height at the window's full width: a tall
  // section is laid out wider (it reflows and gets shorter) instead of being shrunk into a narrow strip or scrolled. Changes smaller than
  // 24px are ignored so the layout settles instead of jittering.
  const [layoutW, setLayoutW] = useState(DESKTOP_WIDTH);
  useEffect(() => {
    if (avail <= 0 || height <= 0 || room <= 0) return;
    if (device !== 'desktop' || cw <= 0) { setFit(1); return; }
    // A section too tall to fit at a usable size is shown at its normal size and the canvas scrolls (see sectionFit.js).
    const next = desktopFit({ cw, room, height, layoutW });
    if (next.layoutW !== layoutW) setLayoutW(next.layoutW);
    setFit(next.fit);
  }, [height, avail, room, cw, device, doc, layoutW]);
  const fitScale = fit;
  // The white page fills the whole height of the window area; the section itself keeps its own height at the top.
  // The editing canvas normally stretches the section to fill the window. Once the owner picks a height in Design, the section is shown at exactly that height instead.
  const frameHeight = room > 0 && !heightChosen ? Math.max(height, Math.floor(room / fitScale)) : height;
  useEffect(() => { if (ready) toFrame({ type: 'sec-fill', height: frameHeight }); }, [ready, frameHeight, doc]);
  // The side panel opens only with its button: opening it on a click would narrow the canvas, the section would reflow under the
  // pointer, and the next drag would grab a different element than the one that was clicked.
  const saveState = saving || working || applying || refreshing ? 'saving' : problems.length ? 'failed' : (elementOps.length || changed.length || links.length || prompt.trim() || chosenPhotos.length ? 'unsaved' : 'saved');

  // What the owner changed by hand in this window, in words, for the AI: it must keep all of it (it is written just before the AI runs).
  const manualSummary = () => {
    const where = (ref) => `<${ref?.tag || 'element'}>${ref?.line ? ` at line ${ref.line}` : ''}`;
    const lines = [];
    const draft = latest.current;
    draft.elementOps.forEach((op) => {
      if (op.op === 'style') lines.push(`${where(op.ref)} style ${Object.entries(op.styles || {}).map(([name, value]) => `${name}: ${value === null ? '(removed)' : value}`).join('; ')}${op.breakpoint ? ` (${op.breakpoint})` : ''}`);
      else if (op.op === 'attr') lines.push(`${where(op.ref)} ${Object.entries(op.attrs || {}).map(([name, value]) => `${name}=${value === null ? '(removed)' : String(value).slice(0, 80)}`).join(', ')}`);
      else if (op.op === 'link') lines.push(`${where(op.ref)} ${op.url ? `linked to ${op.url}` : 'link removed'}`);
      else if (op.op === 'delete') lines.push(`${where(op.ref)} deleted`);
      else if (op.op === 'insert') lines.push(`a new ${op.kind || 'element'} added ${op.placement || 'after'} ${where(op.ref)}`);
      else if (['reorder', 'moveTo', 'move', 'duplicate'].includes(op.op)) lines.push(`${where(op.ref)} ${op.op === 'duplicate' ? 'copied' : 'moved'}`);
    });
    draft.links.forEach((link) => lines.push(`the words "${(link.part || link.old || '').slice(0, 40)}" ${link.remove ? 'unlinked' : `linked to ${link.url}`}`));
    return lines.length ? `${lines.slice(0, 14).map((line) => `- ${line}`).join('\n')}${lines.length > 14 ? `\n- …and ${lines.length - 14} more` : ''}` : '';
  };

  const save = async (acceptShared = false) => {
    // Pressing Save right after a change still saves it: the change may be a moment from reaching the draft, so Save waits for it.
    if (!canSave && !pendingOps()) return;
    setSaving(true);
    setProblems([]);
    await settle();
    const handMade = manualSummary();
    const { saved, failed, opsSaved, shared } = await persistManual({ acceptShared });
    if (shared) { setSaving(false); setSharedAsk({ files: shared, retry: () => save(retryFlag(shared)) }); return; }
    let started = true;
    const text = prompt.trim() || (chosenPhotos.length ? `Use the uploaded photo${chosenPhotos.length === 1 ? '' : 's'} in this section where ${chosenPhotos.length === 1 ? 'it fits' : 'they fit'} best, replacing the current picture if there is one.` : '');
    if (text) {
      const lead = payload.chrome ? `In the website's ${payload.chrome === 'footer' ? 'footer' : 'header'} (the site-wide component shown on the pages, not a page section): ` : match ? `In section ${pad(match.number)} ("${String(title).replace(/"/g, "'")}"): ` : `In the section "${String(title).replace(/"/g, "'")}": `;
      const notes = saved.length ? `\n\n(The owner already typed these changes into this section by hand. Keep them exactly as written (a deleted text stays deleted): ${saved.map((item) => (item.next ? `"${item.old}" became "${item.next}"` : `"${item.old}" was deleted`)).join('; ')}.)` : '';
      const handNotes = handMade ? `\n\n(The owner also changed these things by hand in this section; they are already in the code you are given. Keep every one of them exactly as it is unless the instruction is about that very thing, and change only what is asked:\n${handMade})` : '';
      const focus = aiTargets.length ? ` (about ${aiTargets.length === 1 ? 'this element' : 'these elements'} the owner selected in this section: ${aiTargets.map((item) => `<${item.tag}>${item.label ? ` "${item.label.replace(/"/g, "'")}"` : ''}`).join(', ')}; change only ${aiTargets.length === 1 ? 'it' : 'them'} unless told otherwise)` : '';
      const head = `${lead}${text}${focus}${notes}${handNotes}`.slice(0, MAX_TEXT - 300);
      // What the section shows NOW: after an earlier AI change in this pop-up that is the new markup, not the one it opened with.
      const outline = sectionOutline(current.html, saved, Math.max(0, Math.min(1800, MAX_TEXT - head.length - 200)));
      const context = outline ? `\n\nSECTION CONTENT (what the visitor sees in this section right now, with the typed changes applied; for reference, change only what the instruction asks):\n${outline}` : '';
      const instruction = `${head}${context}`.slice(0, MAX_TEXT);
      startKey.current = useTemplateStudioStore.getState().previewKey;
      beforeAi.current = { html: withTypedTexts(current.html, saved), byHand: opsSaved > 0 };
      // A video plays behind the section it is given to; a picture is placed in it.
      const photoEntries = chosenPhotos.map((image) => (image.kind === 'video'
        ? { path: image.path, placement: 'background', note: `Play this video as the background of the section "${String(title).replace(/"/g, "'")}" (only that section)` }
        : { path: image.path, placement: 'section', note: `For the section "${String(title).replace(/"/g, "'")}"` }));
      started = await regenerate(instruction, photoEntries, title, null, payload.source || null);
      if (started) { clearSelection?.(); setApplying(true); setUpdated(false); }
    }
    setSaving(false);
    if (failed.length) {
      setProblems(failed);
      if (saved.length || !started) {
        setEdits((list) => list.filter((item) => !saved.some((s) => (s.id !== undefined ? s.id === item.id : s.old === item.old))));
      }
      return;
    }
    if (started && !text) { if (saved.length || opsSaved) flash('success', opsSaved ? 'Your changes were saved.' : saved.length === 1 ? 'The text was saved.' : `${saved.length} texts were saved.`); onClose(); }
  };

  // The element clicked in the preview is shown in the instruction box and named in the instruction sent to the AI.
  useEffect(() => {
    if (!selected?.elementId) return;
    const tag = selected.tagName || 'element';
    const what = (selected.isImage ? selected.attributes?.alt || String(selected.attributes?.src || '').split('/').pop() : selected.text) || '';
    const entry = { id: selected.elementId, tag, label: String(what).replace(/\s+/g, ' ').trim().slice(0, 60) };
    setAiTargets((list) => (selected.additive ? [...list.filter((item) => item.id !== entry.id), entry].slice(-12) : [entry]));
  }, [selected?.elementId]);

  const items = useMemo(() => sectionItems(current.html, changed), [current.html, changed]);

  // The AI tab: optional instructions for bigger changes. Ordinary text, layout, alignment, moving and resizing never go through it.
  const promptBox = useRef(null);
  const fitPrompt = () => { const box = promptBox.current; if (!box) return; box.style.height = 'auto'; box.style.height = `${Math.min(Math.max(box.scrollHeight, 110), 240)}px`; };
  useEffect(() => { fitPrompt(); }, [prompt, aiTab]);
  const aiChat = (
    <div className="space-y-3 p-4">
      <div className="flex min-w-0 items-center gap-2">
        <span className={`shrink-0 text-[10px] font-semibold uppercase tracking-wider ${muted}`}>Section</span>
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[#E8F0E8] py-0.5 pl-0.5 pr-2.5 text-xs font-medium text-[#3F5E41]" title={title}>
          {match ? <span className="flex h-5 min-w-[1.5rem] shrink-0 items-center justify-center rounded-full bg-[#5E7B5F] px-1.5 font-mono text-[10px] font-semibold text-white">{pad(match.number)}</span> : null}
          <span className="truncate">{title}</span>
        </span>
      </div>
      <div className={`overflow-hidden rounded-xl border ${line} bg-white transition-colors focus-within:border-[#5E7B5F] focus-within:ring-1 focus-within:ring-[#5E7B5F]`}>
            {chosenPhotos.length || pageUploads.length ? (
              <div className={`flex flex-wrap items-center gap-2 border-b ${line} px-2.5 py-2`} aria-label="Photos for this section">
                {chosenPhotos.map((image) => <PhotoChip key={image.id} siteId={activeSiteId} image={image} disabled={saving || applying || running} onRemove={() => toggleImage(image.id, false, activePageId)} />)}
                {pageUploads.map((item) => (
                  <span key={item.id} className={`inline-flex max-w-[11rem] items-center gap-1.5 rounded-md border ${line} bg-[#FBF9F4] px-2 py-1 text-[11px] ${item.status === 'error' ? 'text-[#A4493A]' : muted}`} title={item.error || item.name}>
                    {item.status === 'error' ? <ImageOff className="h-3 w-3 shrink-0" /> : <Spinner className="h-3 w-3 shrink-0" />}
                    <span className="truncate">{item.status === 'error' ? item.error : `${item.name} ${Math.round((item.progress || 0) * 100)}%`}</span>
                    {item.status === 'error' ? <button type="button" onClick={() => useTemplateStudioStore.getState().dismissUpload(item.id)} aria-label="Dismiss" className="shrink-0"><X className="h-3 w-3" /></button> : null}
                  </span>
                ))}
              </div>
            ) : null}
            {aiTargets.length ? (
              <div className={`flex flex-wrap items-center gap-1.5 border-b ${line} px-2.5 py-2`} aria-label="Selected elements">
                {aiTargets.map((item) => (
                  <span key={item.id} className={`inline-flex max-w-full items-center gap-1.5 rounded-md border ${line} bg-[#FBF9F4] px-2 py-1 text-[11px] ${ink}`} title={item.label}>
                    <span className="font-semibold">&lt;{item.tag}&gt;</span>
                    {item.label ? <span className={`max-w-[10rem] truncate ${muted}`}>{item.label}</span> : null}
                    <button type="button" onClick={() => setAiTargets((list) => list.filter((x) => x.id !== item.id))} aria-label="Remove selected element" className="shrink-0"><X className="h-3 w-3" /></button>
                  </span>
                ))}
                <span className={`text-[11px] ${muted}`}>Shift-click adds more</span>
              </div>
            ) : null}
            <textarea ref={promptBox} value={prompt} onChange={(event) => changePrompt(event.target.value)} onPaste={(event) => {
              const files = imageFilesOf(event.clipboardData?.files, { video: true });
              if (files.length) { event.preventDefault(); uploadFiles(files); return; }
              const pasted = event.clipboardData?.getData('text') || '';
              const address = pasted.trim();
              if (/^(data:image\/|https?:\/\/\S+\.(png|jpe?g|webp|gif|avif)(\?\S*)?$|https?:\/\/(www\.)?google\.[a-z.]+\/imgres\?\S+$|https?:\/\/encrypted-tbn\d\.gstatic\.com\/\S+$)/i.test(address) && !/\s/.test(address)) { event.preventDefault(); store.addPhotoFromUrl(address, { place: false }); return; }
              if (youtubeIn(pasted)) { event.preventDefault(); changePrompt(`${prompt}${prompt && !/\s$/.test(prompt) ? ' ' : ''}${pasted}`); } }} maxLength={TYPED_MAX} rows={4} disabled={saving || applying || running} aria-label="AI instruction for this section" placeholder="Describe what you want to change in this section..."
              className={`block min-h-[110px] w-full resize-none overflow-y-auto border-0 bg-transparent px-3.5 py-3 text-sm leading-relaxed ${ink} placeholder:text-[#A59E90] focus:outline-none focus:ring-0`} />
            <div className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t ${line} bg-[#FBF9F4] px-2.5 py-2`}>
              <button type="button" disabled={saving || applying || running} onClick={() => setPrompt('Remove this section completely from the page, including anything that only it used and any link or button that points to it. Do not change any other section.')} className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium text-[#A4493A] transition-colors hover:bg-[#F6E6E2] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#A4493A] disabled:opacity-50"><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />Remove section</button>
              <span className="ml-auto flex items-center gap-1.5">
                <input ref={fileInput} type="file" multiple accept={MEDIA_TYPES.join(',')} className="hidden" aria-label="Choose photos or videos for this section" onChange={(event) => { uploadFiles(event.target.files); event.target.value = ''; }} />
                <button type="button" disabled={saving || applying || running} onClick={() => fileInput.current?.click()} aria-label="Add a photo" title="Add a photo to this section" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[#E2DCCF] bg-white text-[#5C564B] transition-colors hover:bg-[#EFEBE1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:opacity-50"><ImagePlus className="h-4 w-4" /></button>
                <VoiceInputButton disabled={saving || applying || running} onText={(text) => setPrompt((value) => `${value}${value && !/\s$/.test(value) ? ' ' : ''}${text}`.slice(0, TYPED_MAX))} />
                <button type="button" disabled={!canSave || !(prompt.trim() || chosenPhotos.length)} onClick={() => save()} aria-label="Send to the AI" title="Send to the AI" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#2B2823] text-white transition-colors hover:bg-black focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:bg-[#D9D4C7] disabled:text-white/80">{saving || applying ? <Spinner className="h-3.5 w-3.5" /> : <ArrowUp className="h-4 w-4" />}</button>
              </span>
            </div>
      </div>
      <p className={`flex items-start gap-1.5 text-[11px] leading-[1.45] ${muted}`}><Info className="mt-px h-3 w-3 shrink-0" aria-hidden="true" /><span>{applying ? 'Updating this section. This window stays open until it is done.' : running ? 'A page is being generated. Wait for it to finish.' : 'An AI instruction is applied after your manual changes and changes only this section. Press the send button to run it.'}</span></p>
    </div>
  );

  // The history of THIS section: the page's revisions whose instruction was written for this section.
  const pageRevisions = useTemplateStudioStore((state) => state.revisions);
  const revisionsLoading = useTemplateStudioStore((state) => state.revisionsLoading);
  useEffect(() => { if (activePageId) useTemplateStudioStore.getState().loadRevisions(activePageId); }, [activePageId]);
  const sameName = (name) => [title, payload.name].some((value) => value && String(value).trim().toLowerCase() === String(name || '').trim().toLowerCase());
  const versionEntries = (pageRevisions || []).filter((revision) => revision.section && (revision.section.name ? sameName(revision.section.name) : match && revision.section.number === match.number));
  const versionsLoaded = !revisionsLoading;
  const [restoringKey, setRestoringKey] = useState(null);
  const hasPending = changed.length > 0 || elementOps.length > 0 || links.length > 0;
  // Brings this ONE section back as it was at an earlier version; the rest of the page is not touched, and the restore is saved as a new version.
  const restoreSectionVersion = async (entry, which) => {
    if (restoringKey || !sectionId || !activeSiteId || !activePageId) return;
    const key = `${entry.number}:${which}`;
    setRestoringKey(key);
    setProblems([]);
    try {
      const res = await templateSiteService.restoreSectionRevision(activeSiteId, activePageId, entry.number, { which, sectionId, sectionName: title });
      if (res?.data?.unchanged) { flash('info', 'The section already looks like that version.'); return; }
      revisionRef.current = null;
      startKey.current = useTemplateStudioStore.getState().previewKey;
      useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
      useTemplateStudioStore.getState().loadRevisions?.(activePageId);
      setRefreshing(true);
      setReloading((n) => n + 1);
      setUpdated(true);
      flash('success', 'The section was brought back. Your newer versions are kept in the list.');
    } catch (error) {
      setProblems([{ text: 'Restore this version', ...reason(error, 'The section could not be brought back. Nothing was changed.') }]);
    } finally { setRestoringKey(null); }
  };
  const restoreButton = (entry, which, label) => (
    <button type="button" disabled={Boolean(restoringKey) || saving || applying || running || refreshing || hasPending} onClick={() => restoreSectionVersion(entry, which)} title={hasPending ? 'Save or discard your changes in this section first' : 'Bring this section back to this version'} className="mt-1.5 inline-flex h-7 items-center gap-1 rounded-md border border-[#CFC8B6] bg-white px-2 text-[11px] font-medium text-[#2B2823] transition-colors hover:bg-[#EFEBE1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F] disabled:opacity-50">
      {restoringKey === `${entry.number}:${which}` ? <Spinner className="h-3 w-3" /> : <Undo2 className="h-3 w-3" aria-hidden="true" />}{label}
    </button>
  );
  const bgRow = bgItems.length ? (
              <div className={`flex flex-wrap items-center gap-2 border-b ${line} bg-white px-3 py-2`} aria-label="Backgrounds of this section">
                <span className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>{bgItems.length > 1 ? 'Backgrounds' : 'Background'}</span>
                <button type="button" disabled={saving || applying || running || bgBusy} onClick={() => setBgPicker(true)} className="rounded-md border border-[#E2DCCF] px-2 py-0.5 text-[11px] font-medium text-[#3F5E41] hover:bg-[#EFEBE1] disabled:opacity-50">Change / enhance</button>
                {bgItems.map((item, index) => (
                  <PhotoChip key={`${item.path || item.youtubeId}-${index}`} siteId={activeSiteId} image={backgroundChip(item)} disabled={saving || applying || running || bgBusy} onRemove={() => removeBackground(index)} />
                ))}
                <span className={`max-w-[18rem] truncate text-[11px] ${muted}`}>{bgBusy ? 'Updating…' : bgItems.length > 1 ? 'They play one after the other behind this section' : bgItems[0].kind === 'youtube' ? 'YouTube video plays behind this section' : bgItems[0].kind === 'video' ? 'Video plays behind this section' : 'Picture behind this section'}</span>
                {bgItems.length > 1 ? <button type="button" disabled={saving || applying || running || bgBusy} onClick={() => applyBackgrounds([], 'The backgrounds were removed from this section.')} className="ml-auto text-[11px] font-medium text-[#A4493A] underline underline-offset-2 disabled:opacity-50">Remove all</button> : null}
              </div>
  ) : null;
  const aiPanel = (
    <div className="flex h-full min-h-0 flex-col">
      <div role="tablist" aria-label="AI" className="flex shrink-0 gap-5 border-b border-[#E2DCCF] px-4">
        {[['chat', 'Chat', MessageSquare, null], ['history', 'Version history', History, versionEntries.length]].map(([key, label, Icon, count]) => (
          <button key={key} type="button" role="tab" aria-selected={aiTab === key} onClick={() => setAiTab(key)} className={`-mb-px inline-flex items-center gap-1.5 border-b-2 py-2.5 text-sm font-medium transition-colors duration-150 focus:outline-none focus-visible:text-[#5E7B5F] ${aiTab === key ? `border-[#2B2823] ${ink}` : `border-transparent ${muted} hover:text-[#2B2823]`}`}>
            <Icon className="h-4 w-4" />{label}{count ? <span className="rounded-full bg-[#EFEBE1] px-1.5 text-[11px] text-[#5C564B]">{count}</span> : null}
          </button>
        ))}
      </div>
      <div key={aiTab} className="min-h-0 flex-1 animate-[fadeIn_.15s_ease-out] overflow-y-auto">
        {aiTab === 'chat' ? aiChat : (
          <ul>
            {!versionsLoaded ? <li className={`p-4 text-xs ${muted}`}>Loading…</li> : null}
            {versionsLoaded && !versionEntries.length ? <li className={`p-4 text-xs ${muted}`}>Nothing here yet. Changes made to this section with the AI appear in this list.</li> : null}
            {versionEntries.map((entry) => (
              <li key={entry.number} className={`border-b ${line} px-4 py-2.5`}>
                <span className="flex items-center gap-1.5"><span className={`line-clamp-2 text-xs font-medium ${ink}`}>{entry.instruction || `Change ${entry.number}`}</span>{entry.current ? <span className="shrink-0 rounded bg-[#5E7B5F] px-1.5 py-0.5 text-[9px] font-medium text-white">Current</span> : null}</span>
                <span className={`mt-0.5 block text-[11px] ${muted}`}>{entry.createdAt ? new Date(entry.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : ''}</span>
                <VersionChanges changes={entry.changes} notes={entry.changeNotes} />
                {entry.current ? null : restoreButton(entry, 'after', 'Go back to this version')}
              </li>
            ))}
            {versionEntries.length && versionEntries[versionEntries.length - 1].kind !== 'restore' ? (
              <li className={`border-b ${line} px-4 py-2.5`}>
                <span className={`text-xs font-medium ${ink}`}>Before the first change</span>
                <span className={`mt-0.5 block text-[11px] ${muted}`}>How this section looked before the AI changed it.</span>
                {restoreButton(versionEntries[versionEntries.length - 1], 'before', 'Go back to the original')}
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </div>
  );

  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-[80] flex items-center justify-center bg-black/20 p-3 sm:p-8" role="dialog" aria-label={`Edit section ${title}`}>
      <style>{'@keyframes studio-panel-in{from{opacity:0;transform:translateX(24px)}to{opacity:1;transform:none}}@keyframes studio-drawer-out{from{opacity:.7;transform:translateX(-320px)}to{opacity:1;transform:none}}.studio-drawer{animation:studio-panel-in 180ms ease-out}.studio-drawer-close{animation:studio-panel-away 300ms ease-in forwards}@keyframes studio-panel-away{from{opacity:1;transform:none}to{opacity:0;transform:translateX(24px)}}@keyframes studio-drawer-back{from{opacity:1;transform:none}to{opacity:.7;transform:translateX(-320px)}}@media(min-width:768px){.studio-drawer{animation:studio-drawer-out 700ms cubic-bezier(.25,.1,.25,1)}.studio-drawer-close{animation:studio-drawer-back 600ms cubic-bezier(.25,.1,.25,1) forwards}}'}</style>
      <div className={`pointer-events-none relative h-full max-h-[90vh] w-full transition-transform duration-700 ${showPanel && !panelClosing ? 'md:max-w-[min(940px,calc(100vw-420px))] md:-translate-x-[160px]' : 'max-w-[1200px]'}`}>
      <div className="pointer-events-auto relative z-10 flex h-full w-full flex-col overflow-hidden rounded-xl bg-[#FBF9F4] shadow-[0_28px_90px_rgba(0,0,0,0.38)] ring-1 ring-black/10">
        <div className={`flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b ${line} bg-white px-3 py-1.5 [&>*]:shrink-0`}>
          <div className="!shrink min-w-0 flex-1 basis-0">
            <h3 className={`truncate text-sm font-semibold ${ink}`}>{title}</h3>
            <p className={`truncate text-[11px] ${muted}`}>{applying ? 'The AI is changing this section. The rest of the page is not touched.' : groupCount > 1 ? `${groupCount} elements selected. Drag a box to resize them together, or drag one of them to move them all.` : null}</p>
          </div>
          {onSwitch && sections.length > 1 ? (
            <div className="flex items-center gap-1.5">
              <Dropdown compact label="Edit another section" className="w-[9.5rem]" menuWidth={300} menuZ={120}
                disabled={busyAny || switching || dirty} title={dirty ? 'Save or cancel your changes before opening another section' : 'Open another section of this page here'}
                value={match ? match.number - 1 : ''} placeholder="Choose…" onChange={(value) => switchTo(Number(value))}
                options={sections.map((item, index) => ({ value: index, label: `${pad(index + 1)} · ${item.name}` }))} />
              {switching ? <Spinner className="h-3 w-3" /> : null}
            </div>
          ) : null}
          <div role="group" aria-label="Preview width" className={`flex overflow-hidden rounded-md border ${line} text-[11px]`}>
            {[['desktop', 'Desktop'], ['tablet', 'Tablet'], ['mobile', 'Mobile']].map(([key, label]) => (
              <button key={key} type="button" onClick={() => changeDevice(key)} disabled={busyAny} aria-pressed={device === key} className={`px-2.5 py-1 ${device === key ? 'bg-[#5E7B5F] text-white' : `bg-white ${muted} hover:bg-[#EFEBE1]`}`}>{label}</button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <GridMenu grid={grid} onChange={setGrid} />
            {selected && selected.layoutInfo && selected.tagName ? (
              <div role="group" aria-label="Positioning mode of the selected element" title="Flow keeps the element in the page's layout. Free lets you drag it anywhere inside its parent." className={`flex overflow-hidden rounded-md border ${line} text-[11px]`}>
                {[['flow', 'Flow'], ['free', 'Free']].map(([mode, label]) => {
                  const free = selected.layoutInfo.mode === 'absolute';
                  const active = (mode === 'free') === free;
                  return <button key={mode} type="button" aria-pressed={active} disabled={busyAny || active || (mode === 'flow' && free && !selected.layoutInfo.free)} onClick={() => post({ type: 'sec-layout', action: mode === 'free' ? 'free-on' : 'free-off' })} className={`px-2 py-1 ${active ? 'bg-[#5E7B5F] text-white' : `bg-white ${muted} hover:bg-[#EFEBE1]`} disabled:cursor-default`}>{label}</button>;
                })}
              </div>
            ) : null}
          </div>
          {match?.item?.id && (match.item.kind === 'section' || match.item.kind === 'component') ? (
            <button type="button" disabled={busyAny || layoutSwitching} title="Change this section's layout using its own pictures and texts"
              onClick={() => { if (hasPending) { store.flash('error', 'Save or discard your other edits first, then change the layout.'); return; } setLayoutOpen(true); }}
              className={`inline-flex items-center gap-1 rounded-md border ${line} bg-white px-2 py-1.5 text-xs font-medium ${ink} hover:bg-[#EFEBE1] disabled:opacity-40`}><LayoutTemplate className="h-3.5 w-3.5" aria-hidden="true" />Layout</button>
          ) : null}
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => insertNew('text')} disabled={busyAny} title="Add a text below the selected element, or inside the selected container" className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium ${ink} hover:bg-[#EAE5D9] disabled:opacity-40`}><Type className="h-4 w-4" />Text</button>
            <button type="button" onClick={() => setInsertPicker(true)} disabled={busyAny} title="Add a picture next to the selected element, or inside the selected container" className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium ${ink} hover:bg-[#EAE5D9] disabled:opacity-40`}><ImagePlus className="h-4 w-4" />Image</button>
            <button type="button" onClick={() => setBgPicker(true)} disabled={busyAny || bgBusy} title="Set, change or enhance the picture or video behind this section" className={`relative inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium ${ink} hover:bg-[#EAE5D9] disabled:opacity-40`}>{bgBusy ? <Spinner className="h-4 w-4" /> : <Layers className="h-4 w-4" />}Background{bgItems.length ? <span className="ml-0.5 rounded-full bg-[#5E7B5F] px-1.5 text-[9px] font-semibold text-white">{bgItems.length}</span> : null}</button>
          </div>
          {applying ? <GhostButton onClick={cancelJob} disabled={job?.status === 'committing'}>Stop</GhostButton> : <GhostButton onClick={requestClose} disabled={saving || working}>{updated && saveState === 'saved' ? 'Close' : 'Cancel'}</GhostButton>}
          <PrimaryButton onClick={() => (canSave || pendingOps() ? save() : onClose())} disabled={saving || applying || running || working || refreshing || busy.regenerate}>{saving ? <Spinner /> : null}Save</PrimaryButton>
          {/* Only while the side panel is closed: the open panel has its own close button. */}
          {showPanel && !panelClosing ? null : <button type="button" onClick={togglePanel} aria-label="Show the side panel" title="Show the side panel" className={`rounded-md border ${line} bg-white p-2 ${ink} hover:bg-[#EAE5D9]`}><SlidersHorizontal className="h-4 w-4" /></button>}
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col md:flex-row">
        <div ref={viewport} style={{ scrollbarGutter: 'stable' }} className={`min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-[#F4F4F2] px-4 py-4`}>
          <div ref={outerBox} style={{ height: fitScale < 1 ? Math.ceil(frameHeight * fitScale) : undefined, maxWidth: device === 'desktop' ? 1180 : undefined, margin: '0 auto' }}>
          <div className="mx-auto rounded-lg bg-white shadow-[0_8px_30px_rgba(0,0,0,0.10)] ring-1 ring-black/5 transition-[max-width]" style={{ maxWidth: device === 'tablet' ? 768 : device === 'mobile' ? 390 : undefined, width: device === 'desktop' ? layoutW : undefined, marginLeft: device === 'desktop' && cw > 0 ? Math.max(0, (cw - layoutW * fitScale) / 2) : undefined, transform: fitScale < 1 || device === 'desktop' ? `scale(${fitScale})` : undefined, transformOrigin: device === 'desktop' ? 'top left' : 'top center' }}>
            <div className="relative">
              {youtubeId ? (
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden bg-[#2B2823]" style={{ containerType: 'size' }}>
                  <iframe key={youtubeId} title="" tabIndex={-1} allow="autoplay; encrypted-media" referrerPolicy="strict-origin-when-cross-origin"
                    src={`https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&mute=1&loop=1&playlist=${youtubeId}&start=0&controls=0&playsinline=1&modestbranding=1&rel=0&iv_load_policy=3&disablekb=1&fs=0`}
                    style={{ position: 'absolute', top: '50%', left: '50%', width: 'max(100cqw, 177.78cqh)', height: 'max(100cqh, 56.25cqw)', maxWidth: 'none', transform: 'translate(-50%, -50%)', border: 0, pointerEvents: 'none' }} />
                  {bgPending && shadeOf(bgShown) ? <span className="absolute inset-0" style={{ background: shadeOf(bgShown) }} /> : null}
                </div>
              ) : null}
              {bgVideo ? (
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden bg-[#2B2823]">
                  <video key={bgVideo} src={bgVideo} autoPlay muted loop playsInline className="h-full w-full object-cover" onError={() => setBgVideo('')} />
                  {shadeOf(bgShown) ? <span className="absolute inset-0" style={{ background: shadeOf(bgShown) }} /> : null}
                </div>
              ) : null}
              <iframe ref={frame} title={`Section ${title}`} srcDoc={doc} allow="autoplay; encrypted-media" sandbox="allow-scripts" scrolling="no" onLoad={() => { channel.current?.close(); channel.current = openFrameChannel(frame.current, { schemas: SECTION_EDITOR_MESSAGES, onMessage: (message) => frameMessage.current?.(message) }); }} style={{ height: frameHeight }} className={`relative block w-full border-0 ${youtubeId || bgVideo ? 'bg-transparent' : 'bg-white'} transition-opacity ${applying || refreshing ? 'opacity-40 blur-[5px]' : ''}`} />
              <GridGuide box={guideBox} grid={grid} active={dragging} />
              {selected?.rect && !applying && !refreshing ? (
                isTextElement(selected) ? (
                  <div className="pointer-events-none absolute z-20" style={{ top: selected.rect.top >= 60 ? selected.rect.top - 56 : selected.rect.top + selected.rect.height + 14, left: Math.max(4, Math.min(selected.rect.left, 400)) }}>
                    <div className="pointer-events-auto"><TextToolbar element={selected} onStyle={onStyle} onDelete={actions.onDelete} canDelete={Boolean(caps?.canDelete) && !capsLoading} disabled={busyAny} linkPart={linkSel?.part || ''} linkHref={linkSel?.inLink ? linkSel.href : null} linkNewTab={Boolean(linkSel?.newTab)} linkReady={Boolean(linkSel)} onLinkOpen={onLinkOpen} onLink={applyTextLink} /></div>
                  </div>
                ) : (selected.tagName === 'img' || selected.hasBackground) ? (
                  <div className="pointer-events-none absolute z-20" style={{ top: selected.rect.top >= 60 ? selected.rect.top - 56 : selected.rect.top + 14, left: Math.max(4, selected.rect.left) }}>
                    <div className="pointer-events-auto"><ImageToolbar element={selected} onElementLink={onElementLink} onStyle={onStyle} onSwap={swapTo} onReplace={() => setSwapPicker(true)} onDelete={actions.onDelete} canDelete={Boolean(caps?.canDelete) && !capsLoading} disabled={busyAny} /></div>
                  </div>
                ) : (
                <div className="pointer-events-none absolute z-20" style={{ top: selected.rect.top >= 50 ? selected.rect.top - 46 : selected.rect.height <= 120 ? selected.rect.top + selected.rect.height + 14 : selected.rect.top + 14, left: Math.max(4, selected.rect.left + selected.rect.width - 196) }}>
                  <div className="pointer-events-auto rounded-md bg-white p-1 shadow-lg ring-1 ring-black/10"><ElementActions element={selected} caps={capsLoading ? null : caps} busy={busyAny} onElementLink={onElementLink} {...actions} /></div>
                </div>
                )
              ) : null}
              {refreshing || working ? (
                <div className="absolute inset-0 z-30 flex items-center justify-center" role="status" aria-live="polite"><span className={`flex items-center gap-2 rounded-full border ${line} bg-[#FBF9F4]/95 px-3 py-1.5 text-xs shadow ${ink}`}><Spinner className="h-3 w-3 text-[#5E7B5F]" />{refreshing ? 'Showing the saved section…' : 'Saving…'}</span></div>
              ) : null}
              {applying ? (
                <div className="absolute inset-0 flex items-center justify-center" role="status" aria-live="polite">
                  <span className={`flex items-center gap-2 rounded-full border ${line} bg-[#FBF9F4]/95 px-3 py-1.5 text-xs shadow ${ink}`}><Spinner className="h-3 w-3 text-[#5E7B5F]" />{job?.stepName || 'Updating this section…'}</span>
                </div>
              ) : null}
            </div>
          </div>
          </div>
          {updated && !applying ? <p role="status" className="mt-2 text-center text-xs font-medium text-[#3F5E41]">This section was updated and saved.</p> : null}
          <p className={`mt-3 text-center text-xs ${muted}`}>{!ready ? 'Loading the section…' : null}</p>
        </div>
        </div>

        <div className={`space-y-3 border-t ${line} bg-white px-4 py-3`}>
          {changed.length ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Your text changes">
              {changed.map((item, idx) => (
                <li key={item.id ?? `${item.old}-${idx}`} className="max-w-full truncate rounded-full bg-[#E8F0E8] px-2.5 py-0.5 text-[11px] font-medium text-[#3F5E41]" title={item.next ? `${item.old} → ${item.next}` : `Deleted: ${item.old}`}>{item.next ? <>Changed: “{item.old.slice(0, 28)}{item.old.length > 28 ? '…' : ''}” → “{item.next.slice(0, 28)}{item.next.length > 28 ? '…' : ''}”</> : <>Deleted: “{item.old.slice(0, 28)}{item.old.length > 28 ? '…' : ''}”</>}</li>
              ))}
            </ul>
          ) : null}
          {problems.length ? (
            <div role="alert" className="space-y-1.5 rounded-md border border-[#E2DCCF] bg-[#FBF9F4] p-2.5 text-xs text-[#5C564B]">
              {problems.map((item, idx) => (
                <div key={item.id ?? `${item.text}-${idx}`} className="space-y-1">
                  <p><b>{item.conflict ? 'Conflict — ' : ''}“{item.text.slice(0, 40)}”</b>: {item.reason}</p>
                  {item.candidates?.length ? (
                    <ul className="space-y-1 pl-1">
                      {item.candidates.map((place, index) => (
                        <li key={`${place.file}:${place.line}`}>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => pickCandidate(item, place)}
                            className="w-full rounded-md border border-[#E2DCCF] bg-white px-2 py-1.5 text-left transition hover:border-[#5E7B5F]/60 disabled:opacity-50"
                          >
                            <span className="block font-medium text-[#2B2823]">{place.label || `Place ${index + 1}`}</span>
                            {place.preview ? <span className="block text-[11px] leading-snug">“{place.preview}”</span> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {problems.some((item) => item.id !== undefined) ? (
                  <button type="button" onClick={() => { toFrame({ type: 'sec-edit-revert', ids: problems.map((item) => item.id).filter((id) => id !== undefined) }); setProblems([]); }} className="rounded border border-[#E2DCCF] bg-white px-2 py-0.5 text-[11px] font-medium text-[#2B2823] hover:bg-[#EFEBE1]">Revert failed text</button>
                ) : null}
                <span className="text-[11px]">Or describe those changes in the instruction below for AI.</span>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {showPanel ? <aside aria-label="Element properties"  className={`${panelClosing ? 'studio-drawer-close' : 'studio-drawer'} pointer-events-auto absolute bottom-3 right-3 top-3 z-20 w-[min(348px,calc(100%-24px))] md:z-0 md:bottom-auto md:left-full md:right-auto md:ml-0 md:top-9 md:h-[calc(100%-72px)] md:w-[320px] overflow-hidden rounded-xl border ${line} bg-white shadow-[0_12px_40px_rgba(0,0,0,0.18)]`}>
        <button type="button" onClick={closePanel} aria-label="Close the side panel" className={`absolute right-2.5 top-2.5 z-30 rounded-md p-1.5 ${muted} hover:bg-[#EAE5D9]`}><X className="h-4 w-4" /></button>
        <SectionInspector scope={editScope} onScope={(next) => { if (next === 'all') setScopeAsk({ pages: (caps?.instance?.shared?.pages || []).map((item) => item.name), component: caps?.instance?.shared?.component || '' }); else setEditScope('instance'); }} tab={tab} onTab={setTab} aiPanel={aiPanel} backgroundRow={bgRow} items={items} caps={caps} capsLoading={capsLoading} busy={busyAny} onStyle={onStyle} onText={onText} onAttr={onAttr} onSelect={onSelect}
          onMove={actions.onMove} onDelete={actions.onDelete} onDuplicate={actions.onDuplicate} onReplaceImage={replaceImage}
          design={{ root: sectionRoot, device, onRootStyle, groupState, onGroupStyle, onHeightChosen: setHeightChosen, imageLayout: match?.item?.imageLayout || null, pictureCount: match?.item?.pictureCount || 0, imageLayoutBusy: layoutSwitching,
            onOpenLayouts: match?.item?.id && (match.item.kind === 'section' || match.item.kind === 'component') ? () => { if (hasPending) { store.flash('error', 'Save or discard your other edits first, then change the layout.'); return; } setLayoutOpen(true); } : null,
            onChangeImageLayout: async (layoutId, convert = false) => {
              if (hasPending) { store.flash('error', 'Save or discard your other edits first, then change the layout.'); return; }
              if (!match?.item?.id) return;
              setLayoutSwitching(true);
              const ok = await store.changeImageLayout(match.item.id, layoutId, convert);
              setLayoutSwitching(false);
              if (ok) onClose();
            } }}
          alignment={{ onLayout: (message) => post({ type: 'sec-layout', ...message }), onDistribute: (axis) => post({ type: 'sec-distribute', axis }), grouped: groupCount, root: sectionRoot, device, overrides, onStyle, onRootStyle, onRootManaged, onReset: resetOverride, onResetAll: resetAllOverrides }} />
        </aside> : null}
      </div>
      <SectionLayoutModal zClass="z-[90]" open={layoutOpen && Boolean(match?.item)} section={match?.item || null} onClose={() => setLayoutOpen(false)} onApplied={() => onClose()} />
      <ConfirmModal open={Boolean(sharedAsk)} zClass="z-[90]" title={sharedAsk?.files?.[0]?.allItems ? 'This can only be done for all instances' : 'This changes the shared component'} confirmLabel={sharedAsk?.files?.[0]?.allItems ? 'Change all instances' : 'Change all instances'} danger
        message={sharedAsk ? (sharedAsk.files?.[0]?.allItems ? sharedAsk.files[0].message : `${(sharedAsk.files || []).map((item) => (item.usedBy?.length ? `${item.file} is also used by ${item.usedBy.join(', ')}` : `${item.file} is part of the site layout`)).join('. ')}. Changing it changes it in all of them, not only in this section.`) : ''}
        onConfirm={() => { const retry = sharedAsk?.retry; setSharedAsk(null); retry?.(); }} onClose={() => setSharedAsk(null)} />
      <ConfirmModal open={Boolean(scopeAsk)} zClass="z-[90]" title="Edit all instances?" confirmLabel="Edit all instances" danger
        message={scopeAsk ? (scopeAsk.pages.length ? `Every following edit of this element will change ${scopeAsk.component ? `the shared ${scopeAsk.component} component` : 'the shared component'} for all of these pages: ${scopeAsk.pages.join(', ')}.` : 'Every following edit of this element will apply to every copy of it, such as every item of the list.') : ''}
        onConfirm={() => { setScopeAsk(null); setEditScope('all'); }} onClose={() => setScopeAsk(null)} />
      <ConfirmModal open={discardAsk} zClass="z-[90]" title="Discard your changes?" confirmLabel="Discard" danger message="Some changes in this section could not be saved. If you continue they are lost." onConfirm={() => { setDiscardAsk(false); if (switchAsk.current) { switchAsk.current(true); switchAsk.current = null; } else onClose(); }} onClose={() => { setDiscardAsk(false); if (switchAsk.current) { switchAsk.current(false); switchAsk.current = null; } }} />
      <ConfirmModal open={Boolean(deleteAsk)} zClass="z-[90]" title="Delete this element?" confirmLabel="Delete" danger message={deleteAsk?.text || ''}
        onConfirm={() => { setDeleteAsk(null); queueDelete(); }} onClose={() => setDeleteAsk(null)} />
      {imageEdit ? <ImageChangeModal key={`${imageEdit.src}|${imageEdit.alt}`} target={imageEdit} zClass="z-[90]" onClose={() => setImageEdit(null)} onDone={() => setReloading((n) => n + 1)} onVideo={(media) => chooseBackground(media || null)} /> : null}
      {swapPicker ? <ImageChangeModal key="swap" target={{ src: selected?.attributes?.src || '', width: selected?.imageInfo?.width || 0, height: selected?.imageInfo?.height || 0 }} title="Replace this picture" zClass="z-[90]" onClose={() => setSwapPicker(false)} onChoose={(image) => swapTo(image)} onVideo={(media) => chooseBackground(media || null)} /> : null}
      {insertPicker ? <ImageChangeModal key="ins" target={{ src: '' }} multiple zClass="z-[90]" onVideo={(media) => chooseBackground(media || null)} onClose={() => setInsertPicker(false)} onChooseMany={async (images) => { insertMany(await Promise.all(images.map(async (image) => { const path = codePathOfImage(image); return { kind: 'image', src: path, alt: image.alt || image.name || '', shown: await shownLibraryImage(image, path) }; }))); }} /> : null}
      <VideoSoundAsk ask={soundAsk} zClass="z-[100]" />
      {bgPicker ? <ImageChangeModal key="bg" target={{ src: '' }} mode="background" zClass="z-[90]" onClose={() => setBgPicker(false)} onPick={(media) => chooseBackground(media || null)} /> : null}
    </div>,
    document.body
  );
}
