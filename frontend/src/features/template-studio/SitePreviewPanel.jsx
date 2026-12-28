import React, { useCallback, useEffect, useRef, useState } from 'react';
import SectionEditModal from './SectionEditModal';
import { penScript, blocksScript } from './sectionEditScripts';
import api from '../../services/api';
import { Monitor, Tablet, Smartphone, RefreshCw, Maximize2, Minimize2, History, RotateCcw, X, Palette } from 'lucide-react';
import { useTemplateStudioStore, readUi, writeUi } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { ASSET_BASE_PLACEHOLDER } from '../../services/previewService';
import { audioStartScript, keepAudioChoice, savedAudioChoice, withAudioChoice } from '../../utils/previewAudio';
import ThemePanel from './ThemePanel';
import { guardWindowMessages } from '../../utils/frameSecurity';
import { SITE_PREVIEW_MESSAGES, SITE_PREVIEW_MAX_BYTES } from './frameMessages';
import { THEME_LISTENER, TEXT_EDIT_SCRIPT, FOCUS_SCRIPT, IMAGE_BUTTONS_ALWAYS_SCRIPT, YOUTUBE_LIVE_SCRIPT } from './previewScripts';
import ImageChangeModal, { pathInCode } from './ImageChangeModal';
import { cleanSource, resolveBusySections } from './panelLogic';
import { ConfirmModal, PanelHeader, EmptyState, ErrorNote, IconButton, Spinner, Skeleton, GhostButton, PrimaryButton, ink, muted, line } from './ui';


// The assistant a generated website can call: window.VEAVE_AI.ask(question, { topic }) -> Promise<string>. In the preview of a draft the
// frame never calls the server itself (it is untrusted code with no account): it asks the studio, which calls the account-checked
// preview endpoint and posts the answer back. Published websites call the public endpoint, which answers published content only.
const SITE_AI_FRAME_RUNTIME = `<script>(function(){var n=0,wait={};window.addEventListener('message',function(e){var d=e.data;if(e.source!==window.parent||!d||d.type!=='veave-ai-answer'||!wait[d.id])return;var w=wait[d.id];delete wait[d.id];if(d.ok)w.resolve(String(d.answer||''));else w.reject(new Error(String(d.error||'The assistant is unavailable right now.')));});window.VEAVE_AI={ask:function(q,o){o=o||{};var id='a'+(++n)+'-'+Date.now();return new Promise(function(resolve,reject){wait[id]={resolve:resolve,reject:reject};setTimeout(function(){if(wait[id]){delete wait[id];reject(new Error('The assistant did not answer in time. Please try again.'));}},45000);window.parent.postMessage({type:'veave-ai-ask',id:id,question:String(q||'').slice(0,600),topic:String(o.topic||'').slice(0,200)},'*');});}};})();</script>`;
const siteAiRuntime = () => SITE_AI_FRAME_RUNTIME;

const DEVICES = [
  { id: 'desktop', label: 'Desktop', icon: Monitor, width: '100%', hint: 'Full width' },
  { id: 'tablet', label: 'Tablet', icon: Tablet, width: '768px', hint: '768 px' },
  { id: 'mobile', label: 'Mobile', icon: Smartphone, width: '390px', hint: '390 px' }
];

/**
 * The generated website itself, compiled on the server and shown in a sandboxed iframe: the page cannot reach the studio (no
 * same-origin access) and talks to it only through messages. Nothing here is a mock-up of the site.
 */
export default function SitePreviewPanel({ className = '' }) {
  const { site, pages, activePageId, pageSections, previewKey, selectPage, job, lastRequest, revisionPreview, closeRevisionPreview, restoreRevision, previewRevision, busy } = useTemplateStudioStore();
  const iframeRef = useRef(null);
  const [full, setFull] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [textMode, setTextModeState] = useState(false); // starts in preview mode: the pen of a section (one click) switches editing on
  const setTextMode = (next) => setTextModeState((value) => { const resolved = typeof next === 'function' ? next(value) : next; writeUi({ textMode: resolved }); return resolved; }); // click text in the page to edit it in the Content column (off: links work as in the real site)
  const textModeRef = useRef(false);
  const [previewBox, setPreviewBox] = useState(null); // the preview area: the change-picture window opens inside it
  const [imageEdit, setImageEdit] = useState(null); // the picture opened with its image button: { src, alt, width, height }
  const [imageRemove, setImageRemove] = useState(null); // the picture whose delete button was pressed: { src, alt }
  const [removeBusy, setRemoveBusy] = useState(false);
  const [sectionEdit, setSectionEdit] = useState(null); // the section opened with its pen: { name, domId, html, head, ... }
  const sectionEditRef = useRef(null);
  sectionEditRef.current = sectionEdit;
  const scrollRef = useRef(0); // where the visitor was in the page, kept across reloads (a saved change reloads the preview)
  const openedAt = useRef(0); // when the last link to another website was opened (they are limited to a few a second)
  const focusRef = useRef([]);
  const busyRef = useRef([]); // the section the AI is writing right now (blurred in the page)
  const startRouteRef = useRef({ key: null, route: '/' });
  const frameRouteRef = useRef(null); // the route the website itself last reported
  // Sections are only dimmed while the website really shows the selected page; otherwise the ticks would blur another page.
  const sendFocus = useCallback(() => {
    try {
      const { activePageId: activeId } = useTemplateStudioStore.getState();
      const shown = frameRouteRef.current;
      const same = shown === null || pageForRouteRef.current?.(shown)?.id === activeId;
      iframeRef.current?.contentWindow?.postMessage({ type: 'studio-focus-sections', sections: same ? focusRef.current : [] }, '*');
    } catch { /* the frame may be reloading */ }
  }, []);
  const pageForRouteRef = useRef(null);
  useEffect(() => {
    const onGet = (event) => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-section-get', ...event.detail }, '*'); } catch { /* the frame may be reloading */ } };
    window.addEventListener('studio-get-section', onGet);
    return () => window.removeEventListener('studio-get-section', onGet);
  }, []);
  useEffect(() => {
    const onAct = (event) => { try { iframeRef.current?.contentWindow?.postMessage({ type: event.detail?.type, ...event.detail }, '*'); } catch { /* the frame may be reloading */ } };
    window.addEventListener('studio-section-action', onAct);
    return () => window.removeEventListener('studio-section-action', onAct);
  }, []);
  useEffect(() => {
    const onFocus = (event) => { focusRef.current = event.detail?.sections || []; sendFocus(); };
    window.addEventListener('studio-focus-sections', onFocus);
    return () => window.removeEventListener('studio-focus-sections', onFocus);
  }, [sendFocus]);
  const sendTextMode = useCallback(() => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-text-mode', enabled: textModeRef.current }, '*'); } catch { /* the frame may be reloading */ } }, []);
  useEffect(() => {
    textModeRef.current = textMode;
    sendTextMode();
    if (!textMode) useTemplateStudioStore.getState().setSelectedText(null);
  }, [textMode, sendTextMode]);
  // The Content column sends typed text into the page, and clears the highlight when the selection is closed.
  useEffect(() => {
    const onSet = (event) => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-text-set', id: event.detail.id, text: event.detail.text }, '*'); } catch { /* ignore */ } };
    const onClear = () => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-text-clear' }, '*'); } catch { /* ignore */ } };
    window.addEventListener('studio-text-set', onSet);
    window.addEventListener('studio-text-clear', onClear);
    return () => { window.removeEventListener('studio-text-set', onSet); window.removeEventListener('studio-text-clear', onClear); };
  }, []);
  // The Content column lists every text of the page (header, menu, footer too); picking one selects it in the page for editing.
  useEffect(() => {
    const post = (message) => { try { iframeRef.current?.contentWindow?.postMessage(message, '*'); } catch { /* the frame may be reloading */ } };
    const onList = () => post({ type: 'studio-list-texts' });
    const onPick = (event) => { setTextMode(true); setTimeout(() => post({ type: 'studio-pick-text', id: event.detail?.id }), 60); };
    window.addEventListener('studio-request-texts', onList);
    window.addEventListener('studio-pick-text', onPick);
    return () => { window.removeEventListener('studio-request-texts', onList); window.removeEventListener('studio-pick-text', onPick); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // While the theme panel is open, the app sidebar and the Pages / Content columns fold away so the preview gets the room; they come back as they were.
  useEffect(() => {
    if (!themeOpen) return undefined;
    const before = useTemplateStudioStore.getState();
    const saved = { sidebar: before.appSidebarHidden, pages: before.pagesCollapsed, content: before.contentCollapsed };
    before.setAppSidebarHidden(true);
    before.setPagesCollapsed(true);
    before.setContentCollapsed(true);
    return () => {
      const now = useTemplateStudioStore.getState();
      now.setAppSidebarHidden(saved.sidebar);
      now.setPagesCollapsed(saved.pages);
      now.setContentCollapsed(saved.content);
    };
  }, [themeOpen]);
  const cssRef = useRef('');
  const pushCss = useCallback((css) => {
    cssRef.current = css;
    try { iframeRef.current?.contentWindow?.postMessage({ type: 'veave-theme', css }, '*'); } catch { /* the frame may be reloading */ }
  }, []);
  const closeTheme = useCallback((saved) => {
    setThemeOpen(false);
    if (!saved) pushCss(''); // unsaved changes are dropped; a saved one reloads the preview from the site itself
    cssRef.current = '';
  }, [pushCss]);
  const page = pages.find((item) => item.id === activePageId) || null;
  const [device, setDeviceState] = useState(() => (DEVICES.some((item) => item.id === readUi().device) ? readUi().device : 'desktop'));
  const setDevice = (id) => { writeUi({ device: id }); setDeviceState(id); };
  const [manualKey, setManualKey] = useState(0);
  useEffect(() => {
    if (!full) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') setFull(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);
  const [state, setState] = useState({ status: 'idle', html: '', hash: '', error: null });
  const hashRef = useRef('');
  const routeRef = useRef('/');
  const pagesRef = useRef(pages);
  const liveRouteRef = useRef('');
  pagesRef.current = pages;
  // A detail page is one sample of a dynamic route (/listings/k-1001 for /listings/:id): another record of the same route belongs to it too.
  const pageForRoute = useCallback((route) => {
    const list = pagesRef.current;
    const exact = list.find((item) => item.route === route);
    if (exact) return exact;
    const parts = route.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return list.find((item) => {
      const own = String(item.route || '').split('/').filter(Boolean);
      return own.length === parts.length && own.slice(0, -1).every((part, i) => part === parts[i]) && own[own.length - 1] !== parts[parts.length - 1];
    }) || null;
  }, []);
  // The page's own route changed (its sample record was rewritten away and the page now opens another one): the record the website was
  // left on is that old, missing record, so it is forgotten and the page's route is shown.
  const pageRouteRef = useRef({ id: null, route: null });
  if (page && pageRouteRef.current.id === page.id && pageRouteRef.current.route !== page.route) liveRouteRef.current = '';
  if (page) pageRouteRef.current = { id: page.id, route: page.route };
  // Keep showing the record the visitor opened, as long as it belongs to the selected page.
  routeRef.current = liveRouteRef.current && page && pageForRoute(liveRouteRef.current)?.id === page.id ? liveRouteRef.current : (page?.route || '/');
  const siteId = site?.id || null;

  const load = useCallback(async (force) => {
    if (!siteId) return;
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const res = await templateSiteService.getPreview(siteId, { hash: force ? '' : hashRef.current });
      const preview = res.data.preview;
      if (preview.status !== 'ready') {
        setState({ status: 'error', html: '', hash: '', error: preview.error || (preview.status === 'skipped' ? 'The site is too large to preview.' : 'The preview could not be built.') });
        return;
      }
      if (preview.unchanged && !force) { setState((current) => ({ ...current, status: 'ready' })); return; }
      useTemplateStudioStore.getState().clearSavedTextBaselines?.();
      const base = `${window.location.origin}/api/preview-assets/${preview.token}`;
      hashRef.current = preview.sourceHash;
      setState({ status: 'ready', html: preview.html.split(ASSET_BASE_PLACEHOLDER).join(base), hash: preview.sourceHash, error: null });
    } catch (error) {
      setState((current) => ({ ...current, status: 'error', error: apiMessage(error, 'The preview could not be loaded.') }));
    }
  }, [siteId]);

  // A different site starts from nothing; a saved change or the refresh button reloads (and is compared by hash, so nothing flickers when unchanged).
  useEffect(() => { hashRef.current = ''; setState({ status: siteId ? 'loading' : 'idle', html: '', hash: '', error: null }); }, [siteId]);
  useEffect(() => { load(manualKey > 0); }, [load, previewKey, manualKey]); // eslint-disable-line react-hooks/exhaustive-deps

  pageForRouteRef.current = pageForRoute;
  const settleRef = useRef(0); // until this time, a route the website reports on its own (its start page) is not a visitor's choice
  const showRoute = useCallback((route) => {
    const send = () => {
      try {
        const frame = iframeRef.current?.contentWindow;
        // The generated page is browsed, not inspected: links must navigate instead of selecting elements.
        frame?.postMessage({ type: 'toggle-inspect-mode', enabled: false }, '*');
        frame?.postMessage({ type: 'preview-restore-route', route }, '*');
      } catch { /* the frame may be reloading */ }
    };
    send();
    // The website may not be listening yet right after a refresh, so the selected page is asked for again a few times.
    [250, 800, 1800].forEach((ms) => setTimeout(() => { if (routeRef.current === route) send(); }, ms));
  }, []);

  // Choosing a page in the list shows that page in the website.
  useEffect(() => { if (state.status === 'ready') showRoute(routeRef.current); }, [page?.route, state.status, state.hash, showRoute]);

  // Clicking a section in the Content column scrolls the website to that part of the page.
  useEffect(() => {
    const onScroll = (event) => {
      try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-scroll-to', section: { name: event.detail?.name ?? event.detail, domId: event.detail?.domId || null, index: event.detail?.index ?? -1, total: event.detail?.total ?? 0, chrome: event.detail?.chrome || '', file: event.detail?.file || '' } }, '*'); } catch { /* the frame may be reloading */ }
    };
    window.addEventListener('studio-scroll-section', onScroll);
    return () => window.removeEventListener('studio-scroll-section', onScroll);
  }, []);

  // The website tells the studio when the visitor navigates inside it, so the page list follows.
  useEffect(() => {
    const onMessage = (event) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      // A link to another website: the frame may not open windows itself (no popup permission), so it asks, and only an ordinary web
      // address is opened, in a new tab that has no access to the studio, at most a few times a second.
      if (event.data?.type === 'studio-open-external') {
        const now = Date.now();
        if (now - (openedAt.current || 0) < 400) return;
        try {
          const url = new URL(String(event.data.url || ''));
          if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 2048) { openedAt.current = now; window.open(url.href, '_blank', 'noopener,noreferrer'); }
        } catch { /* not an address */ }
        return;
      }
      if (event.data?.type === 'studio-yt-layers') {
        const items = (Array.isArray(event.data.items) ? event.data.items : []).filter((item) => /^[A-Za-z0-9_-]{11}$/.test(String(item?.id))).map((item) => ({ id: String(item.id), x: Number(item.x) || 0, y: Number(item.y) || 0, w: Math.max(0, Number(item.w) || 0), h: Math.max(0, Number(item.h) || 0) }));
        setYtLayers({ items, bg: String(event.data.bg || '#fff').slice(0, 60) });
      }
      // The visitor's audio choice, tried in the preview: kept here for this website (the sandboxed page cannot keep it), and the YouTube video
      // that is heard now, which the studio plays behind the frame.
      if (event.data?.type === 'studio-audio') {
        keepAudioChoice(useTemplateStudioStore.getState().site?.projectId, event.data.preference);
        setYtHeard(/^[A-Za-z0-9_-]{11}$/.test(event.data.youtube || '') ? event.data.youtube : '');
      }
      if (event.data?.type === 'veave-ai-ask') {
        const projectId = useTemplateStudioStore.getState().site?.projectId;
        const reply = (body) => { try { event.source.postMessage({ type: 'veave-ai-answer', id: event.data.id, ...body }, '*'); } catch { /* the frame was replaced */ } };
        if (!projectId) { reply({ ok: false, error: 'The assistant is unavailable right now.' }); return; }
        api.post(`/projects/${projectId}/assistant-preview`, { question: event.data.question, topic: event.data.topic || '' })
          .then((res) => reply({ ok: true, answer: String(res.data?.answer || '') }))
          .catch((error) => reply({ ok: false, error: error.response?.data?.error?.message || 'The assistant could not answer right now. Please try again.' }));
        return;
      }
      if (event.data?.type === 'preview-rendered') { showRoute(routeRef.current); sendTextMode(); setTimeout(() => window.dispatchEvent(new CustomEvent('studio-request-texts')), 400); }
      if (event.data?.type === 'studio-edit-texts') window.dispatchEvent(new CustomEvent('studio-edit-texts', { detail: { name: String(event.data.name || 'This section'), items: (Array.isArray(event.data.items) ? event.data.items : []).slice(0, 120) } }));
      if (event.data?.type === 'studio-text-list') window.dispatchEvent(new CustomEvent('studio-text-list', { detail: { items: Array.isArray(event.data.items) ? event.data.items : [] } }));
      if (event.data?.type === 'studio-scroll') {
        scrollRef.current = Number(event.data.y) || 0;
        const siteKey = useTemplateStudioStore.getState().activeSiteId;
        if (siteKey) writeUi({ scroll: { ...(readUi().scroll || {}), [`${siteKey}:${routeRef.current}`]: scrollRef.current } });
      }
      if (event.data?.type === 'studio-section-html') window.dispatchEvent(new CustomEvent('studio-section-html', { detail: { key: event.data.key, html: String(event.data.html || ''), head: String(event.data.head || ''), htmlClass: String(event.data.htmlClass || ''), bodyClass: String(event.data.bodyClass || ''), dynamic: Boolean(event.data.dynamic) } }));
      if (event.data?.type === 'studio-lift-state') window.dispatchEvent(new CustomEvent('studio-lift-state', { detail: { lifted: Boolean(event.data.lifted), domId: String(event.data.domId || ''), name: String(event.data.name || '') } }));
      if (event.data?.type === 'studio-nav-section') window.dispatchEvent(new CustomEvent('studio-nav-section', { detail: { domId: String(event.data.domId || ''), name: String(event.data.name || ''), index: Number.isInteger(event.data.index) ? event.data.index : -1, count: Number(event.data.count) || 0 } }));
      if (event.data?.type === 'studio-image-edit' && revisionPreview?.status !== 'ready') setImageEdit({ placeholder: Boolean(event.data.placeholder), src: String(event.data.src || ''), alt: String(event.data.alt || ''), width: Number(event.data.width) || 0, height: Number(event.data.height) || 0, section: event.data.section && event.data.section.name ? event.data.section : null, ref: event.data.ref && typeof event.data.ref === 'object' ? event.data.ref : null, kind: event.data.kind === 'background' ? 'background' : 'img' });
      if (event.data?.type === 'studio-image-remove' && revisionPreview?.status !== 'ready') setImageRemove({ src: String(event.data.src || ''), alt: String(event.data.alt || '') });
      if (event.data?.type === 'studio-text-typed' && revisionPreview?.status !== 'ready') {
        const picked = useTemplateStudioStore.getState().selectedText;
        if (picked && picked.id === event.data.id) useTemplateStudioStore.getState().editSelectedText(String(event.data.text || ''), { echo: false });
      }
      if (event.data?.type === 'studio-text-part') {
        const picked = useTemplateStudioStore.getState().selectedText;
        if (picked && picked.id === event.data.id) useTemplateStudioStore.getState().setSelectedPart(String(event.data.part || ''));
      }
      if (event.data?.type === 'studio-text-deselected') useTemplateStudioStore.getState().setSelectedText(null);
      if (event.data?.type === 'studio-section-missing') useTemplateStudioStore.getState().flash('error', `The section${event.data.name ? ` “${String(event.data.name).slice(0, 60)}”` : ''} could not be found in the preview. Press refresh in the preview and try again.`);
      if (event.data?.type === 'studio-chrome-missing') useTemplateStudioStore.getState().flash('error', `The ${event.data.chrome === 'footer' ? 'footer' : 'header'} is not on screen in the preview. Open the page it belongs to, or add one.`);
      if (event.data?.type === 'studio-section-edit' && window.__sectionEditDirty && sectionEditRef.current && window.__sectionEditFlush) {
        // Another section's pen was clicked while this one has unsaved changes: they are saved, then the other section opens.
        const data = event.data;
        window.__sectionEditFlush().then((saved) => {
          if (!saved) return;
          setSectionEdit({ name: String(data.name || ''), domId: String(data.domId || ''), index: data.index, total: Number(data.total) || 0, html: String(data.html || ''), head: String(data.head || ''), htmlClass: String(data.htmlClass || ''), bodyClass: String(data.bodyClass || ''), source: cleanSource(data.source), chrome: String(data.chrome || '') });
        });
        return;
      }
      if (event.data?.type === 'studio-section-edit' && revisionPreview?.status !== 'ready') setSectionEdit({ name: String(event.data.name || ''), domId: String(event.data.domId || ''), index: event.data.index, total: Number(event.data.total) || 0, html: String(event.data.html || ''), head: String(event.data.head || ''), htmlClass: String(event.data.htmlClass || ''), bodyClass: String(event.data.bodyClass || ''), source: cleanSource(event.data.source), chrome: String(event.data.chrome || '') });
      if (event.data?.type === 'studio-text-selected' && revisionPreview?.status !== 'ready') useTemplateStudioStore.getState().setSelectedText({ id: event.data.id, text: String(event.data.text || ''), tag: String(event.data.tag || ''), href: String(event.data.href || ''), isLink: Boolean(event.data.isLink), source: cleanSource(event.data.source) });
      if (event.data?.type === 'veave-component-registry' && !revisionPreview) useTemplateStudioStore.getState().setComponentRegistry(event.data.registry);
      if (event.data?.type === 'preview-route-changed') {
        const route = String(event.data.route || '/').split(/[?#]/)[0].replace(/\/+$/, '') || '/';
        frameRouteRef.current = route;
        setTimeout(sendFocus, 0);
        if (Date.now() < settleRef.current && route !== (routeRef.current.split(/[?#]/)[0].replace(/\/+$/, '') || '/')) return;
        liveRouteRef.current = route;
        const target = pageForRoute(route);
        if (target) selectPage(target.id);
      }
    };
    // The site is untrusted code: only these messages, of this shape, from this frame, at a bounded rate.
    // A section the studio cannot take (far too large) is said out loud: the pen used to do nothing at all.
    const onRefused = (type) => {
      if (type === 'studio-section-edit') useTemplateStudioStore.getState().flash('error', 'This section is too large to open in the editor. Edit its texts in the preview, or ask the AI to change it.');
    };
    return guardWindowMessages(() => [iframeRef.current], onMessage, { schemas: SITE_PREVIEW_MESSAGES, maxBytes: SITE_PREVIEW_MAX_BYTES, onRefused });
  }, [selectPage, showRoute, sendTextMode, revisionPreview, pageForRoute]);

  // YouTube backgrounds are played here, behind the (see-through) preview frame; the frame tells where each one is.
  const [ytLayers, setYtLayers] = useState({ items: [], bg: '#fff' });
  const [ytHeard, setYtHeard] = useState('');
  const ytBox = useRef(null);
  useEffect(() => {
    ytBox.current?.querySelectorAll('iframe[data-yt]').forEach((frame) => frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: frame.dataset.yt === ytHeard ? 'unMute' : 'mute', args: [] }), '*'));
  }, [ytHeard]);
  const width = DEVICES.find((item) => item.id === device)?.width || '100%';
  const regenerating = job && !['completed', 'failed', 'cancelled'].includes(job.status);
  const hasSamePageReq = Boolean(job && job.pageId && lastRequest && lastRequest.pageId === job.pageId);
  const sectionName = String((hasSamePageReq ? lastRequest.focusSection : '') || job?.focusSection || '').trim();
  const pageSecs = activePageId && Array.isArray(pageSections?.[activePageId]) ? pageSections[activePageId] : [];
  const busySections = regenerating && job?.pageId === activePageId
    ? resolveBusySections({
        focusSection: sectionName,
        focusSections: hasSamePageReq ? lastRequest.focusSections : null,
        instruction: String((hasSamePageReq ? lastRequest.instruction : '') || job?.instruction || ''),
        sections: pageSecs
      })
    : [];
  // While the AI writes specific section(s), only those sections are blurred in the page; while it writes a whole page (or the website), the whole preview is.
  const blurSection = busySections.length > 0;
  // While the AI writes, the page is blurred, for content added from a document too. A job that has not moved for a long time (its server
  // stopped) never keeps the page blurred: the blur follows a job that is really working.
  const fromDocument = Boolean(job?.sourceDocument);
  const stuck = Boolean(job?.updatedAt && Date.now() - new Date(job.updatedAt).getTime() > 10 * 60 * 1000);
  const preparing = Boolean(busy?.regenerate && !regenerating); // the pictures and text of a request are being made ready
  const blurPage = Boolean(preparing || (regenerating && !stuck && !blurSection && (!job?.pageId || job.pageId === activePageId)));
  busyRef.current = busySections;
  const busyKey = JSON.stringify(busySections);
  // When the AI has finished, the whole website is shown clear again: no blurred or dimmed section is left behind.
  const wasRegenerating = useRef(false);
  useEffect(() => {
    if (wasRegenerating.current && !regenerating) {
      focusRef.current = [];
      const clear = () => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-clear-effects' }, '*'); } catch { /* the frame may be reloading */ } };
      clear();
      [600, 1500, 3000].forEach((ms) => setTimeout(clear, ms));
    }
    wasRegenerating.current = Boolean(regenerating);
  }, [regenerating]);
  useEffect(() => {
    try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-busy-sections', sections: busySections }, '*'); } catch { /* the frame may be reloading */ }
  }, [busyKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // An older revision, when one is being looked at, replaces the live site until it is closed.
  const old = revisionPreview?.status === 'ready' ? revisionPreview : null;
  const oldHtml = old ? old.html.split(ASSET_BASE_PLACEHOLDER).join(`${window.location.origin}/api/preview-assets/${old.token}`) : '';
  const raw = old ? oldHtml : state.html;
  const injected = THEME_LISTENER + `<script>(${blocksScript.toString()})();</script>` + TEXT_EDIT_SCRIPT + FOCUS_SCRIPT + `<script>(${penScript.toString()})();</script>` + '<script>window.__studioImgNeedsMode=true;</script>' + IMAGE_BUTTONS_ALWAYS_SCRIPT + YOUTUBE_LIVE_SCRIPT;
  const frameKey = old ? `rev-${old.number}` : `${state.hash}:${manualKey}`;
  useEffect(() => { setYtLayers({ items: [], bg: '#fff' }); setYtHeard(''); }, [frameKey]);
  // A rebuilt website (after a finished job, a refresh) starts ON the page being edited instead of Home. The route is fixed per frame, so
  // moving between pages never reloads the frame.
  if (startRouteRef.current.key !== frameKey) startRouteRef.current = { key: frameKey, route: routeRef.current || '/', audio: savedAudioChoice(site?.projectId) };
  const startScript = `<script>window.__veaveInitialRoute=${JSON.stringify(startRouteRef.current.route).replace(/</g, '\\u003c')};</script>${audioStartScript(startRouteRef.current.audio)}`;
  const withRuntime = raw && !old ? (raw.includes('<head>') ? raw.replace('<head>', () => `<head>${startScript}${siteAiRuntime(site?.projectId)}`) : `${startScript}${siteAiRuntime(site?.projectId)}${raw}`) : raw;
  const html = raw && !old ? (withRuntime.includes('</body>') ? withRuntime.replace('</body>', () => `${injected}</body>`) : withRuntime + injected) : withAudioChoice(raw, site?.projectId);
  const loading = revisionPreview?.status === 'loading' || (!old && site && state.status === 'loading' && !state.html);
  const frameError = revisionPreview?.status === 'error' ? revisionPreview.error : (!old && site && state.status === 'error' ? state.error : null);

  return (
    <section aria-label="Live website preview" className={`${className} min-w-0 flex-1 flex-col bg-[#EFEBE1] ${full ? 'fixed inset-0 z-50 !flex' : ''}`}>
      <PanelHeader
        title={full && site ? `${site.name} · Preview` : 'Preview'}
        action={site ? (
          <div className="flex items-center gap-1">
            <span className={`mr-2 hidden max-w-[10rem] truncate font-mono text-[11px] sm:inline ${muted}`}>{routeRef.current || page?.route || '/'}</span>
            <div role="group" aria-label="Device" className={`flex items-center rounded-md border ${line} bg-[#F7F4EE] p-0.5`}>
              {DEVICES.map(({ id, label, icon: Icon, hint }) => (
                <button key={id} type="button" onClick={() => setDevice(id)} aria-pressed={device === id} aria-label={`${label} preview`} title={`${label} (${hint})`}
                  className={`flex items-center gap-1 rounded px-2 py-1 text-xs transition ${device === id ? 'bg-white text-[#2B2823] shadow-sm' : `${muted} hover:text-[#2B2823]`}`}>
                  <Icon className="h-3.5 w-3.5" />{device === id ? <span className="hidden xl:inline">{label}</span> : null}
                </button>
              ))}
            </div>
            <span className="mx-1 h-4 w-px bg-[#D8D2C3]" aria-hidden="true" />
            <IconButton label="Change theme" onClick={() => (themeOpen ? closeTheme(false) : setThemeOpen(true))} disabled={Boolean(revisionPreview)} className={themeOpen ? 'bg-white shadow-sm' : ''}><Palette className="h-4 w-4" /></IconButton>
            <IconButton label="Refresh preview" onClick={async () => { await useTemplateStudioStore.getState().flushPendingTextSaves?.(); setManualKey((value) => value + 1); }} disabled={Boolean(old)}><RefreshCw className={`h-4 w-4 ${state.status === 'loading' ? 'animate-spin' : ''}`} /></IconButton>
            <IconButton label={full ? 'Exit full screen (Esc)' : 'Full screen'} onClick={() => setFull((value) => !value)}>{full ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}</IconButton>
          </div>
        ) : null}
      />
      {revisionPreview ? (
        <div role="status" className={`flex flex-wrap items-center gap-2 border-b ${line} bg-[#F3EFE5] px-4 py-2 text-xs ${ink}`}>
          <History className="h-3.5 w-3.5 text-[#5E7B5F]" />
          <span className="font-medium">{revisionPreview.kind === 'version' ? (revisionPreview.status === 'loading' ? 'Opening that version…' : `Viewing version ${revisionPreview.number}${revisionPreview.label ? ` · ${revisionPreview.label}` : ''}`) : (revisionPreview.status === 'loading' ? `Opening revision ${revisionPreview.number}…` : `Viewing revision ${revisionPreview.number}`)}</span>
          <span className={muted}>Read-only. Nothing has changed yet.</span>
          <span className="ml-auto flex gap-1.5">
            <GhostButton className="!px-2 !py-1 text-xs" onClick={closeRevisionPreview}><X className="h-3 w-3" />Back to current</GhostButton>
            {old ? <PrimaryButton className="!px-2.5 !py-1 text-xs" disabled={busy.restore || regenerating} onClick={() => (old.kind === 'version' ? useTemplateStudioStore.getState().restoreVersion(old.versionId) : restoreRevision(old.number))}><RotateCcw className="h-3 w-3" />Restore this</PrimaryButton> : null}
          </span>
        </div>
      ) : null}
      <div ref={setPreviewBox} className="relative min-h-0 flex-1 overflow-hidden p-0" style={{ paddingRight: themeOpen ? 340 : 0 }}>
        {!site ? <EmptyState title="No website to show">Create a site from a template and it appears here as a real, working website.</EmptyState> : null}
        {loading ? (
          <div className="mx-auto flex h-full flex-col gap-3 bg-white p-4 transition-[width] duration-200" style={{ width, maxWidth: '100%' }} aria-busy="true" aria-label="Building the preview">
            <Skeleton className="h-8 w-full" /><Skeleton className="h-48 w-full" /><Skeleton className="h-6 w-2/3" /><Skeleton className="h-6 w-1/2" />
            <div className="grid grid-cols-3 gap-3"><Skeleton className="h-24" /><Skeleton className="h-24" /><Skeleton className="h-24" /></div>
            <p className={`mt-auto flex items-center justify-center gap-2 text-xs ${muted}`}><Spinner className="h-3.5 w-3.5" />{revisionPreview?.status === 'loading' ? 'Building that revision…' : 'Building the preview…'}</p>
          </div>
        ) : null}
        {frameError ? (
          <ErrorNote onRetry={revisionPreview ? () => (revisionPreview.kind === 'version' ? useTemplateStudioStore.getState().previewVersion(revisionPreview.versionId, revisionPreview.label) : previewRevision(revisionPreview.number)) : () => setManualKey((value) => value + 1)}>{frameError}</ErrorNote>
        ) : null}
        {site && html && !frameError ? (
          <div ref={ytBox} className={`relative mx-auto h-full overflow-hidden bg-white transition-[width] duration-200 ${width === '100%' ? '' : `border-x ${line} shadow-sm`}`} style={{ width, maxWidth: '100%', ...(ytLayers.items.length ? { backgroundColor: ytLayers.bg } : {}) }} data-viewport={device}>
            {ytLayers.items.map((item, index) => (
              <div key={`${item.id}:${index}`} aria-hidden="true" className="pointer-events-none absolute overflow-hidden" style={{ left: item.x, top: item.y, width: item.w, height: item.h, containerType: 'size' }}>
                <iframe title="" data-yt={item.id} tabIndex={-1} allow="autoplay; encrypted-media" referrerPolicy="strict-origin-when-cross-origin"
                  src={`https://www.youtube-nocookie.com/embed/${item.id}?autoplay=1&mute=1&enablejsapi=1&loop=1&playlist=${item.id}&controls=0&playsinline=1&modestbranding=1&rel=0&iv_load_policy=3&disablekb=1&fs=0`}
                  style={{ position: 'absolute', top: '50%', left: '50%', width: 'max(100cqw, 177.78cqh)', height: 'max(100cqh, 56.25cqw)', maxWidth: 'none', transform: 'translate(-50%, -50%)', border: 0 }} />
              </div>
            ))}
            <iframe
              key={frameKey} ref={iframeRef} title={`${site.name} website preview`} srcDoc={html}
              allow="autoplay; encrypted-media" sandbox="allow-scripts allow-forms"
              onLoad={() => { [300, 1200, 3000].forEach((ms) => setTimeout(() => window.dispatchEvent(new CustomEvent('studio-request-texts')), ms)); settleRef.current = Date.now() + 2500; frameRouteRef.current = null; showRoute(routeRef.current); sendTextMode(); setTimeout(sendFocus, 400); setTimeout(() => { try { iframeRef.current?.contentWindow?.postMessage({ type: 'studio-busy-sections', sections: busyRef.current }, '*'); } catch { /* the frame may be reloading */ } }, 450); try { const savedY = scrollRef.current || Number(readUi().scroll?.[`${useTemplateStudioStore.getState().activeSiteId}:${routeRef.current}`]) || 0; if (savedY > 0) iframeRef.current?.contentWindow?.postMessage({ type: 'studio-restore-scroll', y: savedY }, '*'); } catch { /* the frame may be reloading */ } useTemplateStudioStore.getState().setSelectedText(null); if (cssRef.current) pushCss(cssRef.current); }} className={`relative z-[1] h-full w-full border-0 bg-transparent transition-[filter,opacity] duration-300 ${blurPage ? 'pointer-events-none select-none opacity-60 blur-[6px]' : ''}`}
            />
          </div>
        ) : null}
        {themeOpen && site ? <ThemePanel key={site.id} onCss={pushCss} onClose={closeTheme} /> : null}
        {preparing ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-3" role="status">
            <span className={`flex items-center gap-2 rounded-full border ${line} bg-[#FBF9F4]/95 px-3 py-1.5 text-xs shadow ${ink}`}><Spinner className="h-3 w-3 text-[#5E7B5F]" />Preparing the selected content…</span>
          </div>
        ) : null}
        {regenerating ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-3" role="status">
            <span className={`flex items-center gap-2 rounded-full border ${line} bg-[#FBF9F4]/95 px-3 py-1.5 text-xs shadow ${ink}`}><Spinner className="h-3 w-3 text-[#5E7B5F]" />{fromDocument ? `Adding content from “${job.sourceDocument.name || 'the document'}”${job.queue && job.queue.total > 1 ? `, part ${job.queue.index + 1} of ${job.queue.total}` : ''}${job.stepName ? `: ${job.stepName}` : ''}. The website below is the saved version.` : job.pageId ? (blurSection ? `Updating ${busySections.length > 1 ? `sections “${sectionName}”` : `the section “${sectionName}”`}. The rest of the page stays as it is.` : 'Regenerating a page. This is the current saved version.') : 'Writing the pages. This is the current saved version.'}</span>
          </div>
        ) : null}
      </div>
      {imageEdit ? <ImageChangeModal key={`${imageEdit.src}|${imageEdit.alt}|${imageEdit.section?.name || ''}`} target={imageEdit} container={previewBox} onRemove={() => { setImageRemove({ src: imageEdit.src, alt: imageEdit.alt }); setImageEdit(null); }} onClose={() => setImageEdit(null)} /> : null}
      <ConfirmModal open={Boolean(imageRemove)} danger busy={removeBusy} title="Delete this image?" confirmLabel="Delete"
        message="The image is removed from this page's code and deleted from your library. No AI is used. You can undo it from the page history."
        onClose={() => { if (!removeBusy) setImageRemove(null); }}
        onConfirm={async () => {
          const store = useTemplateStudioStore.getState();
          setRemoveBusy(true);
          try {
            await templateSiteService.removePicture(store.activeSiteId, pathInCode(imageRemove.src));
            useTemplateStudioStore.setState((state) => ({ previewKey: state.previewKey + 1 }));
            store.loadImages();
            store.flash('success', 'The image was deleted from the page and the library.');
            setImageRemove(null);
          } catch (failure) {
            store.flash('error', apiMessage(failure, 'The image could not be deleted.'));
          } finally { setRemoveBusy(false); }
        }} />
      {sectionEdit ? <SectionEditModal key={`${sectionEdit.domId}:${sectionEdit.index}:${sectionEdit.name}`} payload={sectionEdit} onClose={() => setSectionEdit(null)} onSwitch={setSectionEdit} /> : null}
    </section>
  );
}
