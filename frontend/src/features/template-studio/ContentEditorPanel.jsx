import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ImagePlus, Sparkles, X, ChevronsLeft, ChevronsRight, ChevronLeft, ChevronRight, Pencil, Check, RotateCcw, LayoutList, ArrowRight, Type, Loader2, Trash2, Eye, EyeOff, Plus, FileText, Presentation, Image as ImageLucide, Globe, ScanLine } from 'lucide-react';
import { useTemplateStudioStore, MEDIA_TYPES, DOCUMENT_TYPES, SCAN_TYPES, CONTENT_MIN, CONTENT_MAX, readUi, writeUi } from '../../store/templateStudioStore';
import { FAILURE_TITLES } from '../../store/generationJobStore';
import JobTimeEstimate from '../../components/dashboard/JobTimeEstimate';
import { PanelHeader, EmptyState, IconButton, ConfirmModal, PrimaryButton, GhostButton, Spinner, Skeleton, inputClass, ink, muted, line } from './ui';
import ImageLibrary from './ImageLibrary';
import TemplateResearchStatus from './TemplateResearchStatus';
import VoiceInputButton from './VoiceInputButton';
import DocumentUpdateReview from './DocumentUpdateReview';
import DocumentPanel from './DocumentPanel';
import { sectionOutline } from './sectionOutline';
import { calmMessage, templateSiteService } from '../../services/templateSiteService';
import { parseYouTubeUrl, pagePhotos, numberPrefix, expandSectionNumbers, tickedNumbers, tickedIds, withContextWithin, resolveBusySections } from './panelLogic';
const SectionLibrary = lazy(() => import('./SectionLibrary'));

const STEP = { queued: 'Waiting to start', processing: 'Writing the page', validating: 'Building the site and testing every page', repairing: 'Fixing a problem the checks found', committing: 'Saving the new version', completed: 'Saved', failed: 'Failed', cancelled: 'Cancelled' };
const TERMINAL = ['completed', 'failed', 'cancelled'];
const MAX_TEXT = 4000;
// What the owner may type: the rest of the 4000 characters the server accepts is room for the section names put in front of it.
const TYPED_MAX = MAX_TEXT - 500;
const SECTIONS_SHOWN = 10;

function SectionTitle({ children, hint }) {
  return (
    <div className="mb-2 flex items-baseline justify-between">
      <h4 className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>{children}</h4>
      {hint ? <span className={`text-[11px] ${muted}`}>{hint}</span> : null}
    </div>
  );
}

/** One of the site's two site-wide components (Header or Footer), shown beside the numbered sections with the same controls: edit, show in the preview, hide. */
function ChromeRow({ item, hidden, running, onEdit, onShow, onToggle, onAdd }) {
  const label = item.name;
  if (item.missing) {
    return (
      <li className={`flex items-center justify-between gap-2 rounded-md border border-dashed ${line} bg-[#FBF9F4] px-2.5 py-2 text-xs`}>
        <span className={`min-w-0 truncate ${muted}`}>This site has no {label.toLowerCase()} yet.</span>
        <button type="button" disabled={running} onClick={onAdd} className="shrink-0 rounded-md border border-[#CFC9BA] bg-white px-2 py-1 text-[11px] font-medium text-[#2B2823] hover:bg-[#EFEBE1] disabled:opacity-50">Add a {label.toLowerCase()}</button>
      </li>
    );
  }
  return (
    <li id={`content-chrome-${item.kind}`}>
      <div className="relative flex w-full items-center gap-1 overflow-hidden rounded-md border border-[#CFC9BA] bg-[#F7F4EC] text-left text-xs">
        <button type="button" onClick={onShow} title={`Show the ${label.toLowerCase()} in the preview`} className="flex min-w-0 flex-1 items-center gap-2 p-2 text-left">
          <span className="flex h-4 min-w-[1.25rem] shrink-0 items-center justify-center rounded bg-[#2B2823] px-1 font-mono text-[10px] font-semibold text-white">{item.kind === 'header' ? 'H' : 'F'}</span>
          <span className={`truncate font-semibold ${ink}`}>{label}</span>
          <span className={`shrink-0 truncate text-[10px] ${muted}`}>{item.scope === 'shared' ? (item.usedBy === 'layout' ? 'All pages' : 'Shared component') : 'This page'}</span>
        </button>
        <div className="relative flex shrink-0 items-center">
          <button type="button" disabled={running} onClick={onEdit} title={`Edit the ${label.toLowerCase()}${item.scope === 'shared' ? ' (the change reaches every page that uses it)' : ''}`} aria-label={`Edit the ${label.toLowerCase()}`} className="rounded p-1 hover:bg-[#EFEBE1] disabled:opacity-50"><Pencil className="h-3.5 w-3.5" /></button>
          <button type="button" onClick={onToggle} title={hidden ? `Show the ${label.toLowerCase()} in the preview` : `Hide the ${label.toLowerCase()} in the preview`} aria-label={`${hidden ? 'Show' : 'Hide'} the ${label.toLowerCase()}`} aria-pressed={hidden} className="mr-1 rounded p-1 hover:bg-[#EFEBE1]">{hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}</button>
        </div>
      </div>
    </li>
  );
}

export default function ContentEditorPanel({ className = '' }) {
  const store = useTemplateStudioStore();
  const { site, siteLoading, pages, activePageId, selectPage, job, regenerate, cancelJob, busy, drafts, setDraft, selection, images, uploads, lastRequest, renamePage, contentWidth, setContentWidth, clearSelection, pageSections, pageChrome, sectionsLoading, sectionsError, loadSections, editedPageIds } = store;
  const collapsed = useTemplateStudioStore((state) => state.contentCollapsed);
  const setCollapsed = useTemplateStudioStore((state) => state.setContentCollapsed);
  const page = pages.find((item) => item.id === activePageId) || null;
  const [renaming, setRenaming] = useState(null);   // the new name while editing
  const [resizing, setResizing] = useState(false);
  const [picked, setPicked] = useState({}); // the ticked sections (their ids), per page; they are shown as chips, never typed into the prompt
  // Ticks are not kept across a refresh (a stale tick blurred a preview that was no longer showing that page); a different site starts clean.
  const siteKey = site?.id || null;
  useEffect(() => {
    setPicked({});
    if (readUi().picked) writeUi({ picked: undefined });
  }, [siteKey]);
  const panel = useRef(null);

  const currentPageIndex = pages.findIndex((item) => item.id === activePageId);
  const nextPage = currentPageIndex >= 0 && currentPageIndex < pages.length - 1 ? pages[currentPageIndex + 1] : null;

  const isPageEdited = (p) => Boolean(
    (editedPageIds && editedPageIds[p?.id]) ||
    p?.currentRevision > 1 ||
    Boolean(p?.lastInstruction) ||
    p?.generation?.state === 'completed'
  );

  const instruction = (activePageId && drafts[activePageId]) || '';
  const running = job && !TERMINAL.includes(job.status);
  // The bar of one job only moves forward (a slower poll or a retry of the AI never makes it jump back).
  const barRef = useRef({ id: null, value: 0 });
  if (job && barRef.current.id !== job.id) barRef.current = { id: job.id, value: 0 };
  const barValue = job ? (barRef.current.value = Math.max(barRef.current.value, Number(job.progress) || 0)) : 0;
  const mine = job && (job.pageId === activePageId || !job.pageId);
  const hasSamePageReq = Boolean(job && job.pageId && lastRequest && lastRequest.pageId === job.pageId);
  const focusName = String((hasSamePageReq ? lastRequest.focusSection : '') || job?.focusSection || '').trim();
  const chosen = (activePageId && selection[activePageId]) || {};
  const chosenImages = pagePhotos(chosen, images).ids;
  const uploading = uploads.some((item) => item.status === 'queued' || item.status === 'uploading');
  const canSend = Boolean(instruction.trim()) && !running && !busy.regenerate && !uploading;

  useEffect(() => { setRenaming(null); }, [activePageId]);

  // Only the page being edited is read (reading a page also remembers it as the site's last page, so reading every page would
  // overwrite that). Other pages are read when they are opened.
  useEffect(() => {
    if (activePageId && pageSections[activePageId] === undefined) loadSections(activePageId);
  }, [activePageId, pageSections, loadSections]);

  // Whatever changed the page (AI, a section edit, an image, undo, a restored version) reloads the preview; the list of sections is read
  // again with it, so a new title shows without pressing refresh.
  const reloadKey = useTemplateStudioStore((state) => state.previewKey);
  useEffect(() => {
    if (!activePageId) return undefined;
    const timer = setTimeout(() => loadSections(activePageId), 500);
    return () => clearTimeout(timer);
  }, [reloadKey, activePageId, loadSections]);

  // The sections are exactly what the server found in this page's source: no invented names, no forced Navigation / Footer.
  const loaded = activePageId ? pageSections[activePageId] : undefined;
  const sections = Array.isArray(loaded) ? loaded : [];
  const [showAllSections, setShowAllSections] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  // A Google Drive link in the instruction: the server checks it before anything is generated (public links need no Google sign-in) and the
  // page shows each link as a card: checking, the file or folder name, public or not, and a way to remove, replace or use it.
  const [driveLinks, setDriveLinks] = useState(null);
  const DRIVE_URL = /https?:\/\/(?:drive|docs)\.google\.com\/[^\s<>"')\]]+/gi;
  const driveUrls = (instruction.match(DRIVE_URL) || []).map((url) => url.replace(/[.,;:!?]+$/, ''));
  const driveLinkKey = driveUrls.join(' ');
  // The Drive link stays in the saved prompt (the AI reads it there) but is not shown in the text box: it appears as the small "Google Drive connected" line instead.
  const hideDrive = (text) => text.replace(/\n?https?:\/\/(?:drive|docs)\.google\.com\/[^\s<>"')\]]+/gi, '');
  const typedInstruction = hideDrive(instruction);
  const typeInstruction = (value) => {
    const links = [...new Set([...driveUrls, ...(value.match(DRIVE_URL) || []).map((url) => url.replace(/[.,;:!?]+$/, ''))])];
    const clean = hideDrive(value);
    setDraft(page.id, links.length ? `${clean}${clean ? '\n' : ''}${links.join('\n')}` : clean);
  };
  useEffect(() => {
    if (!driveLinkKey) { setDriveLinks(null); return undefined; }
    let alive = true;
    setDriveLinks(null);
    const timer = setTimeout(() => {
      templateSiteService.driveCheckLinks(driveLinkKey).then((response) => { if (alive) setDriveLinks(response.data?.links || []); }).catch(() => { if (alive) setDriveLinks([]); }); // a failed check says nothing
    }, 700);
    return () => { alive = false; clearTimeout(timer); };
  }, [driveLinkKey]);
  const removeDriveUrl = (url) => { if (url) setDraft(page.id, instruction.replace(url, '').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()); };
  const driveUrlOf = (link) => link.link || driveUrls.find((url) => link.id && url.includes(link.id)) || '';
  const driveAsk = driveUrls.length > 0;
  const [linkForm, setLinkForm] = useState(null); // the address form of the + menu: { url, depth, documents }
  const [earlierDocs, setEarlierDocs] = useState(null); // documents added to this site before: null while loading
  const plusRef = useRef(null);
  useEffect(() => {
    if (!plusOpen) return undefined;
    let stop = false;
    setEarlierDocs(null);
    if (store.activeSiteId) templateSiteService.listDocuments(store.activeSiteId).then((res) => { if (!stop) setEarlierDocs(res.data.documents || []); }).catch(() => { if (!stop) setEarlierDocs([]); });
    const close = (event) => { if (plusRef.current && !plusRef.current.contains(event.target)) setPlusOpen(false); };
    const onKey = (event) => { if (event.key === 'Escape') setPlusOpen(false); };
    document.addEventListener('mousedown', close); window.addEventListener('keydown', onKey);
    return () => { stop = true; document.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey); };
  }, [plusOpen, store.activeSiteId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setShowAllSections(false); }, [activePageId]);
  // Remembered by id, read as the numbers the panel shows: a tick never moves to another section when one is added or removed.
  const checkedNumbers = tickedNumbers(activePageId ? picked[activePageId] : [], sections);

  // The ticked sections are told to the preview, which dims every other section so the chosen ones are easy to see.
  const focusKey = checkedNumbers.map((n) => sections[n - 1]?.id).filter(Boolean).join('|');
  useEffect(() => {
    const chosenSections = checkedNumbers.map((n) => sections[n - 1]).filter(Boolean).map((item) => ({ name: item.name, domId: item.domId || null, index: sections.indexOf(item), total: sections.length }));
    window.dispatchEvent(new CustomEvent('studio-focus-sections', { detail: { sections: chosenSections } }));
  }, [focusKey, activePageId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { window.dispatchEvent(new CustomEvent('studio-focus-sections', { detail: { sections: [] } })); }, []);
  const selectedIndex = Math.max(-1, ...checkedNumbers.map((n) => n - 1));
  const expanded = showAllSections || selectedIndex >= SECTIONS_SHOWN;
  const visibleSections = expanded ? sections : sections.slice(0, SECTIONS_SHOWN);
  const hiddenCount = sections.length - visibleSections.length;
  const sectionsFailed = Boolean(activePageId && sectionsError?.[activePageId]);
  const isLoadingSections = Boolean(activePageId && (loaded === undefined || (sectionsLoading && !sections.length)) && !sectionsFailed);
  // Sections are picked with check boxes and shown as chips above the prompt; the AI is sent their names.
  const setChecked = (numbers) => setPicked((state) => ({ ...state, [activePageId]: tickedIds([...new Set(numbers)].sort((a, b) => a - b), sections) }));
  const toggleSection = (section, idx) => {
    if (!activePageId || running) return;
    const number = idx + 1;
    const on = !checkedNumbers.includes(number);
    setChecked(on ? [...checkedNumbers, number] : checkedNumbers.filter((n) => n !== number));
    if (on) {
      requestAnimationFrame(() => { const box = document.getElementById('page-instruction'); if (box) box.focus({ preventScroll: true }); });
      window.dispatchEvent(new CustomEvent('studio-scroll-section', { detail: { id: section.id, name: section.name, domId: section.domId || null, order: section.order, index: idx, total: sections.length } }));
    }
  };

  const [removing, setRemoving] = useState(null); // the section waiting for the owner's OK
  const [layoutPicker, setLayoutPicker] = useState(null); // { mode: 'add' | 'change', section? } while the layout library is open
  const [layoutBusy, setLayoutBusy] = useState(null);
  const pickLayout = async (gid, ai = false) => {
    if (!layoutPicker || layoutBusy) return;
    setLayoutBusy(gid);
    const ok = layoutPicker.mode === 'change' ? await store.changeImageLayout(layoutPicker.section.id, gid.replace(/^images\//, '')) : await store.addLibrarySection(gid, layoutPicker.afterId || null, ai);
    setLayoutBusy(null);
    if (ok) setLayoutPicker(null);
  };
  // Sections hidden from the preview with the eye button (a view-only switch; the page itself is not changed).
  const [hiddenIds, setHiddenIds] = useState([]);
  const resetKey = useTemplateStudioStore((state) => state.previewKey);
  useEffect(() => { setHiddenIds([]); }, [activePageId, resetKey]);
  const sectionAction = (type, sec, extra = {}) => window.dispatchEvent(new CustomEvent('studio-section-action', { detail: { type, domId: sec.domId || '', name: sec.name || '', ...extra } }));
  const toggleHidden = (sec) => { const hide = !hiddenIds.includes(sec.id); setHiddenIds((list) => (hide ? [...list, sec.id] : list.filter((id) => id !== sec.id))); sectionAction('studio-section-hide', sec, { hidden: hide }); };
  // The site's Header and Footer (kept apart from the numbered sections): the same controls, aimed at the real rendered component.
  const chromeOf = activePageId ? pageChrome?.[activePageId] : null;
  const chromeAction = (type, item, extra = {}) => sectionAction(type, item, { chrome: item.kind, file: item.file || '', ...extra });
  const editChrome = (item) => { chromeAction('studio-section-open', item); window.dispatchEvent(new CustomEvent('studio-scroll-section', { detail: { name: item.name, chrome: item.kind, file: item.file || '' } })); };
  const showChrome = (item) => window.dispatchEvent(new CustomEvent('studio-scroll-section', { detail: { name: item.name, chrome: item.kind, file: item.file || '' } }));
  const toggleChrome = (item) => { const key = `chrome:${item.kind}`; const hide = !hiddenIds.includes(key); setHiddenIds((list) => (hide ? [...list, key] : list.filter((id) => id !== key))); chromeAction('studio-section-hide', item, { hidden: hide }); };
  const addChrome = (item) => {
    const kind = item.kind === 'footer' ? 'footer' : 'header';
    store.regenerate(kind === 'header'
      ? 'Add a site header as ONE shared component (for example src/components/Header.jsx) with the site logo or name and the main navigation to every page, render it once in the shared layout so every page shows it, and match the existing design. Do not change any page section.'
      : 'Add a site footer as ONE shared component (for example src/components/Footer.jsx) with the site name, the main links and a copyright line, render it once in the shared layout so every page shows it, and match the existing design. Do not change any page section.');
  };
  // The pen of a row makes that section's texts editable in the preview (the section is lifted); pressed again, it puts the page back.
  const [liftedSec, setLiftedSec] = useState(null);
  useEffect(() => {
    const onLift = (event) => setLiftedSec(event.detail?.lifted ? { domId: event.detail.domId, name: event.detail.name } : null);
    window.addEventListener('studio-lift-state', onLift);
    return () => window.removeEventListener('studio-lift-state', onLift);
  }, []);
  useEffect(() => { setLiftedSec(null); }, [activePageId, resetKey]);
  const isLifted = (sec) => Boolean(liftedSec && ((liftedSec.domId && sec.domId === liftedSec.domId) || (liftedSec.name && String(sec.name || '').replace(/\s+/g, ' ').trim().toLowerCase() === liftedSec.name.toLowerCase())));
  const editSectionTexts = (sec, idx) => {
    sectionAction('studio-section-open', sec, { index: idx, total: sections.length });
    if (!isLifted(sec)) window.dispatchEvent(new CustomEvent('studio-scroll-section', { detail: { id: sec.id, name: sec.name, domId: sec.domId || null, order: sec.order, index: idx, total: sections.length } }));
  };
  const deleteSection = (section) => { if (!running && activePageId) setRemoving(section); };
  const confirmRemove = async () => {
    const section = removing;
    setRemoving(null);
    if (section) await store.removeSection(section.id);
  };

  // Clicking a nav link (#section) in the preview marks the matching section here and brings it into view.
  const [navActiveId, setNavActiveId] = useState(null);
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  useEffect(() => { setNavActiveId(null); }, [activePageId]);
  useEffect(() => {
    const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const onNav = (event) => {
      const { domId = '', name = '', index: position = -1, count = 0 } = event.detail || {};
      const list = sectionsRef.current;
      const wanted = normName(domId.replace(/[-_]/g, ' '));
      const label = normName(name);
      // The page's sections and this list are the same sections in the same order: the position decides. A section with no name of its own
      // ("Section 2") cannot be found by its headline, so the position is what keeps the right row lit.
      const match = (count > 0 && count === list.length && position >= 0 ? list[position] : null)
        || list.find((s) => s.domId && s.domId === domId)
        || list.find((s) => normName(s.name) === wanted || normName(s.name) === label)
        || list.find((s) => { const n = normName(s.name); return n && wanted && (n.includes(wanted) || wanted.includes(n)); });
      if (!match) return;
      setNavActiveId(match.id);
      const index = list.indexOf(match);
      if (index >= SECTIONS_SHOWN) setShowAllSections(true);
      requestAnimationFrame(() => document.getElementById(`content-section-${match.id}`)?.scrollIntoView({ block: 'nearest', behavior: 'auto' }));
    };
    window.addEventListener('studio-nav-section', onNav);
    return () => window.removeEventListener('studio-nav-section', onNav);
  }, []);

  // Touching anything in the Content column folds the app's menu sidebar and the Pages column (Content / Preview then share 30 / 70), so the work area gets the room.
  const foldMenu = () => { const store = useTemplateStudioStore.getState(); if (!store.appSidebarHidden) store.setAppSidebarHidden(true); };

  const selectedText = useTemplateStudioStore((state) => state.selectedText);
  const textSaveFailure = useTemplateStudioStore((state) => state.textSaveFailure);
  const editSelectedText = useTemplateStudioStore((state) => state.editSelectedText);
  const deleteSelectedText = useTemplateStudioStore((state) => state.deleteSelectedText);
  const saveSelectedText = useTemplateStudioStore((state) => state.saveSelectedText);
  const setSelectedText = useTemplateStudioStore((state) => state.setSelectedText);
  const chooseTextPlace = useTemplateStudioStore((state) => state.chooseTextPlace);
  const saveTextLink = useTemplateStudioStore((state) => state.saveTextLink);
  const retryTextSave = useTemplateStudioStore((state) => state.retryTextSave);
  const revertSelectedText = useTemplateStudioStore((state) => state.revertSelectedText);
  const reloadAfterTextConflict = useTemplateStudioStore((state) => state.reloadAfterTextConflict);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  useEffect(() => { setLinkUrl(selectedText?.href || ''); }, [selectedText?.id, selectedText?.href]);
  const applyLink = async (url) => { setLinkBusy(true); try { await saveTextLink(url); } finally { setLinkBusy(false); } };
  // The texts of the section (or header, menu, footer) whose pen was clicked in the preview, listed under the editor so each can be picked and edited.
  const [barTexts, setBarTexts] = useState(null);
  const previewKey = useTemplateStudioStore((state) => state.previewKey);
  useEffect(() => {
    const onTexts = (event) => { setBarTexts(event.detail || null); requestAnimationFrame(() => document.getElementById('bar-texts')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })); };
    window.addEventListener('studio-edit-texts', onTexts);
    return () => window.removeEventListener('studio-edit-texts', onTexts);
  }, []);
  useEffect(() => { setBarTexts(null); }, [previewKey, activePageId]);
  const closeSelectedText = () => { if (selectedText) { window.dispatchEvent(new CustomEvent('studio-text-clear')); setSelectedText(null); } };
  const TAG_LABEL = { h1: 'Heading', h2: 'Heading', h3: 'Heading', h4: 'Heading', h5: 'Heading', h6: 'Heading', p: 'Paragraph', a: 'Link', button: 'Button', li: 'List item', label: 'Label', blockquote: 'Quote', figcaption: 'Caption' };

  const attachmentsNow = () => chosenImages.map((id) => ({ path: images.find((image) => image.id === id).path, placement: chosen[id].placement, note: chosen[id].note }));

  const submit = async (event) => {
    event.preventDefault();
    if (!canSend) return;
    // A YouTube link in the instruction is a background video for the ticked section(s): it is put straight into the page, without the AI.
    let text = instruction.trim();
    const link = /(?:https?:\/\/)?(?:[\w-]+\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\/\S+/i.exec(text);
    const video = link ? parseYouTubeUrl(link[0]) : null;
    if (video?.ok) {
      if (!checkedNumbers.length) { store.flash('error', 'Tick the section that should get the video background first, then send the link again.'); return; }
      if (checkedNumbers.length === 1) {
        // One section: shown first. It opens with the video behind it, and Save there writes it. The rest of the instruction stays in the box.
        setDraft(activePageId, text.replace(link[0], '').replace(/\s{2,}/g, ' ').trim());
        store.previewSectionBackground(sections[checkedNumbers[0] - 1], { kind: 'youtube', youtubeId: video.id, overlay: 'dark' });
        return;
      }
      for (const n of checkedNumbers) {
        const done = await store.setSectionBackground(sections[n - 1].id, { kind: 'youtube', youtubeId: video.id, overlay: 'dark' });
        if (!done.ok) { store.flash('error', done.error); return; }
      }
      store.flash('success', 'The YouTube video now plays behind the sections.');
      const rest = text.replace(link[0], '').replace(/\s{2,}/g, ' ').trim();
      setDraft(activePageId, rest);
      setChecked([]);
      store.loadSections(activePageId);
      if (!rest) return;
      text = rest;
    }
    // The text stays in place until the page is saved, so a failed run can be sent again with one click.
    const sent = expandSectionNumbers(`${numberPrefix(video?.ok ? [] : checkedNumbers)}${text}`, sections);
    // "Add a page ..." makes a new page first, then the AI fills it with what was asked for.
    if (/^\s*(?:please\s+)?(?:add|create|make|build)\s+(?:me\s+)?(?:a|an|one|another|the)?\s*(?:new\s+)?(?:\w+\s+)?page\b/i.test(text)) {
      const named = text.match(/\b(?:called|named|titled)\s+["“']?([^"”',.\n]{2,40}?)["”']?(?:\s+(?:with|and|that|which|for|page)\b|[,.\n]|$)/i)
        || text.match(/\b(?:add|create|make|build)\s+(?:me\s+)?(?:a|an|one|another)?\s*(?:new\s+)?([a-z][\w &-]{1,30}?)\s+page\b/i);
      let pageName = (named?.[1] || '').trim();
      if (!pageName || /^(new|a|an|one|another|the|more)$/i.test(pageName)) pageName = 'New Page';
      pageName = pageName.replace(/\b\w/g, (c) => c.toUpperCase());
      const fromPage = activePageId;
      if (await store.addPage({ name: pageName, description: text.slice(0, 500) })) {
        if (fromPage) setDraft(fromPage, '');
        // The new page has none of this page's sections: the ticked numbers are not sent with it.
        if (await regenerate(`Build this new page. ${text}`.slice(0, MAX_TEXT), attachmentsNow(), '')) { clearSelection(); setChecked([]); }
      }
      return;
    }
    // Text picked in the preview: the instruction (for example "make this a link to the Contact page") applies to exactly that text.
    const picked = useTemplateStudioStore.getState().selectedText;
    const instructionText = picked ? `${sent.instruction}\n\nThis applies to the text "${picked.saved || picked.text}" (${picked.tag || 'text'} element) on this page. If asked to link it, wrap exactly that text in an <a>/router link to the route of the page named in the instruction (use the site's existing page routes, or the given URL), keeping its look.` : sent.instruction;
    // The same context the section pop-up gives: the page, its sections, and what the chosen sections show right now (read from the preview).
    const withContext = await addPageContext(instructionText);
    // The picked text's place in the code (file, line, component chain) goes with it, so "this", "that" and "the one above" are read
    // against exactly that element.
    const focusTargets = checkedNumbers.map((n) => sections[n - 1]).filter(Boolean).map((item) => ({ id: item.id, name: item.name, domId: item.domId || null, index: sections.indexOf(item), total: sections.length }));
    if (await regenerate(withContext, attachmentsNow(), sent.focus, text, picked?.source || null, focusTargets)) { clearSelection(); setChecked([]); }
  };

  const readSectionHtml = (section, { whole = false } = {}) => new Promise((resolve) => {
    const key = `${Date.now()}-${Math.random()}`;
    const done = (html) => { window.removeEventListener('studio-section-html', on); clearTimeout(timer); resolve(html); };
    const on = (event) => { if (event.detail?.key === key) done(event.detail.html || ''); };
    const timer = setTimeout(() => done(''), 1500);
    window.addEventListener('studio-section-html', on);
    window.dispatchEvent(new CustomEvent('studio-get-section', { detail: { key, domId: section?.domId || '', name: section?.name || '', whole } }));
  });

  const addPageContext = async (base) => {
    try {
      const list = sections.slice(0, 24).map((item, index) => `${String(index + 1).padStart(2, '0')} ${String(item.name).replace(/"/g, "'").slice(0, 70)}`).join('; ');
      // The owner's words come first and are never cut for the context: the context gets what room is left.
      let context = `\n\nPAGE CONTEXT: this is the "${page?.name || 'page'}" page (route ${page?.route || '/'}).${list ? ` Its sections, in order: ${list}.` : ''}`;
      for (const n of checkedNumbers.slice(0, 3)) {
        const section = sections[n - 1];
        if (!section) continue;
        const html = await readSectionHtml(section);
        const room = MAX_TEXT - base.length - context.length - 120;
        if (!html || room < 300) continue;
        const outline = sectionOutline(html, [], Math.min(1500, room));
        if (outline) context += `\n\nSECTION ${String(n).padStart(2, '0')} CONTENT (what the visitor sees in "${String(section.name).replace(/"/g, "'").slice(0, 70)}" right now; for reference, change only what the instruction asks):\n${outline}`;
      }
      // No section ticked: the instruction is about the whole page, so the AI is told what the visitor sees on it now (the records the
      // page shows, the text that comes from data files), not only its code.
      if (!checkedNumbers.length) {
        const html = await readSectionHtml(null, { whole: true });
        const room = MAX_TEXT - base.length - context.length - 120;
        const outline = html && room >= 300 ? sectionOutline(html, [], Math.min(2200, room)) : '';
        if (outline) context += `\n\nPAGE CONTENT (what the visitor sees on this page right now; for reference, change only what the instruction asks):\n${outline}`;
      }
      return withContextWithin(base, context, MAX_TEXT);
    } catch { return String(base).slice(0, MAX_TEXT); }
  };

  const saveName = async () => {
    const name = (renaming || '').trim();
    if (!name || name === page.name) { setRenaming(null); return; }
    if (await renamePage(page.id, { name })) setRenaming(null);
  };

  // Dragging the panel's right edge changes its width; the width is remembered.
  // Content and Preview share the room 20 / 80 by default, whether or not the Pages column is open (until the owner drags the edge; double-click the edge to return to 20 / 80).
  const [manualSize, setManualSize] = useState(false);
  const focusLayout = !collapsed && !manualSize;

  const startResize = (event) => {
    event.preventDefault();
    setManualSize(true);
    const left = panel.current.getBoundingClientRect().left;
    setResizing(true);
    const move = (moveEvent) => setContentWidth(moveEvent.clientX - left);
    const stop = () => { setResizing(false); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  return (
    <>
    {collapsed ? (
      <aside aria-label="Content editor (collapsed)" className="hidden w-12 shrink-0 flex-col items-center gap-3 border-r border-[#E2DCCF] bg-[#FBF9F4] py-3 lg:flex">
        <IconButton label="Show Content" onClick={() => setCollapsed(false)}><ChevronsRight className="h-4 w-4" /></IconButton>
      </aside>
    ) : null}
    <section ref={panel} aria-label="Content editor" onPointerDownCapture={foldMenu} onFocusCapture={foldMenu} style={{ '--content-width': focusLayout ? 'max(300px, calc((100% - 3rem) * 0.2))' : `${contentWidth}px` }}
      className={`${className} ${collapsed ? 'lg:!hidden' : ''} relative w-full shrink-0 flex-col border-r ${line} bg-[#FBF9F4] lg:w-[var(--content-width)] ${resizing ? '' : 'lg:transition-[width] lg:duration-200'}`}>
      <PanelHeader title={<>Content{site && page ? <span className={`ml-2 font-sans text-sm ${muted}`} title={page.route || undefined}>· {page.name}</span> : null}</>} action={<IconButton label="Hide Content" className="hidden lg:block" onClick={() => setCollapsed(true)}><ChevronsLeft className="h-4 w-4" /></IconButton>} />

      {siteLoading && !site ? <div className="space-y-3 p-5"><Skeleton className="h-6 w-2/3" /><Skeleton className="h-4 w-1/3" /><Skeleton className="h-28" /></div> : null}
      {!siteLoading && !site ? <EmptyState title="Nothing to edit yet">Create or pick a site, then choose a page.</EmptyState> : null}
      {site && !page ? <EmptyState title="Choose a page">Pick a page in the list to describe the changes you want.</EmptyState> : null}

      {site && page ? (
        <div className="min-h-0 flex-1 divide-y divide-[#E2DCCF] overflow-y-auto">
          {/* A. Text clicked in the preview: edit it here and the page changes as you type */}
          <section aria-label="Selected text" className={`px-5 py-4 ${!selectedText && !textSaveFailure ? 'hidden' : ''}`}>
            <div className="mb-2 flex items-baseline justify-between">
              <SectionTitle><Type className="mr-1 inline h-3 w-3 align-[-2px]" />Text in the page</SectionTitle>
              {selectedText ? <button type="button" onClick={closeSelectedText} aria-label="Done editing this text" className="rounded p-0.5 hover:bg-[#EFEBE1]"><X className="h-3 w-3" /></button> : null}
            </div>
            {textSaveFailure && (!selectedText || textSaveFailure.id !== selectedText.id) ? (
              <div role="alert" className="mb-2 rounded-md border border-[#E6B8AF] bg-[#FDF4F2] p-2.5 text-[11px] text-[#7D3529]">
                <p className="font-semibold">{textSaveFailure.status === 'conflict' ? 'Conflict — reload required' : 'Save failed'}</p>
                {textSaveFailure.newText ? <p className="mt-0.5 truncate text-[#5C564B]">“{textSaveFailure.newText}”</p> : <p className="mt-0.5 truncate text-[#5C564B]">Delete “{textSaveFailure.oldText}”</p>}
                <p className="mt-0.5">{textSaveFailure.error}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {textSaveFailure.status === 'conflict' ? (
                    <button type="button" onClick={() => reloadAfterTextConflict(textSaveFailure.key)} className="rounded border border-[#D49B90] bg-white px-2 py-0.5 font-medium text-[#7D3529] hover:bg-[#FAF0EE]">Reload preview</button>
                  ) : null}
                  {textSaveFailure.newText !== textSaveFailure.oldText ? (
                    <button type="button" disabled={running} onClick={() => retryTextSave(textSaveFailure.key)} className="rounded border border-[#D49B90] bg-white px-2 py-0.5 font-medium text-[#7D3529] hover:bg-[#FAF0EE] disabled:opacity-50">Retry</button>
                  ) : null}
                  <button type="button" onClick={() => revertSelectedText(textSaveFailure.key)} className="rounded border border-[#E2DCCF] bg-white px-2 py-0.5 font-medium text-[#2B2823] hover:bg-[#EFEBE1]">Revert preview</button>
                </div>
              </div>
            ) : null}
            {selectedText ? (() => {
              const isLink = Boolean(selectedText.href || selectedText.isLink || selectedText.tag === 'a');
              const normalizedText = selectedText.text.replace(/\s+/g, ' ').trim();
              const emptyEdit = !normalizedText;
              const canRemoveLink = Boolean((selectedText.href || selectedText.isLink || selectedText.tag === 'a') && !selectedText.part);
              const clearingExistingLink = Boolean(selectedText.href && !selectedText.part && !linkUrl.trim());
              return (
              <div>
                <div className={`mb-1.5 flex items-center justify-between gap-2 text-[11px] ${muted}`}>
                  <span className="rounded-full bg-[#E8F0E8] px-2 py-0.5 font-medium text-[#3F5E41]" title={selectedText.source ? `${selectedText.source.component ? `${selectedText.source.component} · ` : ''}${selectedText.source.file}:${selectedText.source.line}` : undefined}>{isLink ? 'Link' : (TAG_LABEL[selectedText.tag] || 'Text')}{selectedText.source?.component ? ` · ${selectedText.source.component}` : ''}</span>
                  <div className="flex items-center gap-2">
                    <span role="status" aria-live="polite" className="flex items-center gap-1">
                      {selectedText.status === 'saving' ? (
                        <><Loader2 className="h-3 w-3 animate-spin" />Saving…</>
                      ) : selectedText.status === 'saved' ? (
                        <><Check className="h-3 w-3 text-[#5E7B5F]" />Saved</>
                      ) : selectedText.status === 'conflict' ? (
                        <span className="font-medium text-[#A4493A]">Conflict</span>
                      ) : selectedText.status === 'error' ? (
                        <span className="font-medium text-[#A4493A]">Save failed</span>
                      ) : selectedText.status === 'unsaved' || normalizedText !== selectedText.saved ? (
                        <span className="font-medium text-[#8C6A2E]">Unsaved</span>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      disabled={running || linkBusy || selectedText.status === 'saving'}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => deleteSelectedText()}
                      title={isLink ? 'Delete this link from the page' : 'Delete this text from the page'}
                      aria-label={isLink ? 'Delete link from page' : 'Delete text from page'}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[#A4493A] transition hover:bg-[#F6E6E2] disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>{isLink ? 'Delete link' : 'Delete'}</span>
                    </button>
                  </div>
                </div>
                <textarea
                  aria-label="Text of the selected element" value={selectedText.text} disabled={running} rows={Math.min(8, Math.max(2, Math.ceil(selectedText.text.length / 38)))}
                  onChange={(event) => editSelectedText(event.target.value)}
                  onBlur={() => { if (normalizedText && (selectedText.status === 'unsaved' || (selectedText.status === 'idle' && normalizedText !== selectedText.saved))) saveSelectedText(); }}
                  maxLength={2000}
                  className={`${inputClass} resize-y px-3 py-2 text-sm leading-relaxed`}
                />
                {selectedText.status === 'error' && selectedText.candidates ? (
                  <div role="alert" className="mt-1.5 rounded-md border border-[#E2DCCF] bg-[#FBF9F4] p-2 text-[11px] text-[#5C564B]">
                    <p className="mb-1.5 font-medium">{selectedText.error}</p>
                    <ul className="space-y-1">
                      {selectedText.candidates.items.map((place, index) => (
                        <li key={`${place.file}:${place.line}`}>
                          <button type="button" disabled={running} onClick={() => chooseTextPlace(place)} className="w-full rounded-md border border-[#E2DCCF] bg-white px-2 py-1.5 text-left transition hover:border-[#5E7B5F]/60 disabled:opacity-50">
                            <span className="block font-medium text-[#2B2823]">{place.label || `Place ${index + 1}`}</span>
                            {place.preview ? <span className="block text-[11px] leading-snug">“{place.preview}”</span> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-2 flex gap-1.5">
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => revertSelectedText()} className="rounded border border-[#E2DCCF] bg-white px-2 py-0.5 font-medium text-[#2B2823] hover:bg-[#EFEBE1]">Revert preview</button>
                    </div>
                  </div>
                ) : (selectedText.status === 'conflict' || selectedText.status === 'error') && selectedText.error ? (
                  <div role="alert" className="mt-1.5 rounded-md border border-[#E6B8AF] bg-[#FDF4F2] p-2 text-[11px] text-[#7D3529]">
                    <p>{selectedText.error}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {selectedText.status === 'conflict' ? (
                        <button type="button" onClick={() => reloadAfterTextConflict()} className="rounded border border-[#D49B90] bg-white px-2 py-0.5 font-medium text-[#7D3529] hover:bg-[#FAF0EE]">Reload preview</button>
                      ) : null}
                      {normalizedText !== selectedText.saved ? (
                        <button type="button" disabled={running} onClick={() => retryTextSave()} className="rounded border border-[#D49B90] bg-white px-2 py-0.5 font-medium text-[#7D3529] hover:bg-[#FAF0EE] disabled:opacity-50">Retry</button>
                      ) : null}
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => revertSelectedText()} className="rounded border border-[#E2DCCF] bg-white px-2 py-0.5 font-medium text-[#2B2823] hover:bg-[#EFEBE1]">Revert preview</button>
                    </div>
                  </div>
                ) : emptyEdit ? (
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8C6A2E]">
                    <span>Text cleared — delete it from the page or revert.</span>
                    <span className="flex items-center gap-2">
                      <button type="button" disabled={running || linkBusy} onMouseDown={(event) => event.preventDefault()} onClick={() => deleteSelectedText()} className="font-medium text-[#A4493A] underline underline-offset-2 hover:text-[#7D3529] disabled:opacity-50">{isLink ? 'Delete link' : 'Delete from page'}</button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => revertSelectedText()} className="underline underline-offset-2 hover:text-[#2B2823]">Revert</button>
                    </span>
                  </div>
                ) : selectedText.status === 'unsaved' ? (
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#8C6A2E]">
                    <span>Unsaved preview edit — waiting to save…</span>
                    <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => revertSelectedText()} className="underline underline-offset-2 hover:text-[#2B2823]">Revert</button>
                  </div>
                ) : <p className={`mt-1.5 text-[11px] ${muted}`}>The page changes as you type and the change is saved to the site.</p>}
                <div className="mt-3">
                  <label htmlFor="text-link-url" className={`mb-1 block text-[11px] font-medium ${muted}`}>
                    Link {selectedText.part ? <span className="rounded bg-[#E8F0E8] px-1.5 py-0.5 text-[#3F5E41]">only “{selectedText.part.length > 30 ? `${selectedText.part.slice(0, 30)}…` : selectedText.part}”</span> : <span>(whole text; highlight words in the preview to link only those)</span>}
                  </label>
                  {selectedText.href ? <p role="status" className="mb-1.5 rounded-md border border-[#B8CBB9] bg-[#E8F0E8] px-2.5 py-1.5 text-[11px] text-[#33503A]">{selectedText.part ? 'This text is already linked to a page. Select all of it to change the link.' : <>Already linked to a page: <code className="break-all font-medium">{selectedText.href}</code>. Change or clear the address below and press Apply.</>}</p> : null}
                  <div className="flex gap-1.5">
                    <div className="relative min-w-0 flex-1">
                      <input id="text-link-url" type="text" value={linkUrl} disabled={running || linkBusy} onChange={(event) => setLinkUrl(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (linkUrl.trim() || clearingExistingLink)) { event.preventDefault(); applyLink(linkUrl.trim() ? linkUrl : ''); } }} onPaste={(event) => { const pasted = (event.clipboardData?.getData('text') || '').trim(); if (/^(https?:\/\/|www\.)\S+$/i.test(pasted)) { event.preventDefault(); setLinkUrl(pasted); applyLink(pasted); } }} placeholder="Paste a link here (https://…)" className={`${inputClass} w-full py-1.5 pl-2.5 pr-7 text-xs`} />
                      {linkUrl ? (
                        <button type="button" disabled={running || linkBusy} onClick={() => setLinkUrl('')} aria-label="Clear URL" title="Clear URL" className={`absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 ${muted} hover:bg-[#EFEBE1] hover:text-[#2B2823] disabled:opacity-50`}><X className="h-3 w-3" /></button>
                      ) : null}
                    </div>
                    <button type="button" disabled={running || linkBusy || (!linkUrl.trim() && !clearingExistingLink)} onClick={() => applyLink(linkUrl.trim() ? linkUrl : '')} className="shrink-0 rounded-md bg-[#5E7B5F] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[#4F6A50] disabled:opacity-50">{linkBusy ? 'Saving…' : clearingExistingLink ? 'Remove' : 'Apply'}</button>
                  </div>
                  {canRemoveLink ? <button type="button" disabled={running || linkBusy} onClick={() => applyLink('')} className="mt-1.5 text-[11px] font-medium text-[#A4493A] underline underline-offset-2 disabled:opacity-50">Remove link</button> : null}
                </div>
              </div>
              );
            })() : null}
          </section>

          {barTexts ? (
            <section id="bar-texts" aria-label={`Texts of ${barTexts.name}`} className={`border-b ${line} px-5 py-4`}>
              <div className="mb-2 flex items-baseline justify-between">
                <SectionTitle hint={`${barTexts.items.length} ${barTexts.items.length === 1 ? 'text' : 'texts'}`}><Pencil className="mr-1 inline h-3 w-3 align-[-2px]" />{barTexts.name}</SectionTitle>
                <button type="button" onClick={() => setBarTexts(null)} aria-label="Close this list" className="rounded p-0.5 hover:bg-[#EFEBE1]"><X className="h-3 w-3" /></button>
              </div>
              <p className={`mb-2 text-[11px] ${muted}`}>Pick a text to change it or give it a hyperlink (the box above).</p>
              <ul className="max-h-80 space-y-1 overflow-y-auto pr-1">
                {barTexts.items.map((item) => (
                  <li key={item.id}>
                    <button type="button" disabled={running} onClick={() => window.dispatchEvent(new CustomEvent('studio-pick-text', { detail: { id: item.id } }))} className={`flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition disabled:opacity-50 ${selectedText?.id === item.id ? 'border-[#5E7B5F] bg-[#F1F6F1]' : `${line} bg-white hover:border-[#5E7B5F]/60`}`}>
                      <Pencil className="h-3 w-3 shrink-0 text-[#5E7B5F]" />
                      <span className="min-w-0 flex-1"><span className="block truncate">{selectedText?.id === item.id ? selectedText.text : item.text}</span>{item.href ? <span className={`block truncate text-[10px] ${muted}`}>→ {item.href}</span> : null}</span>
                      {item.hidden ? <span className={`shrink-0 text-[10px] ${muted}`}>In menu</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {/* B. Page sections – prominent list of all detected sections */}
          <section aria-label="Page sections" className="px-5 py-5">
            <div className="mb-2.5 flex items-baseline justify-between">
              <SectionTitle hint={sections.length ? `${sections.length} ${sections.length === 1 ? 'section' : 'sections'}` : null}>
                <LayoutList className="mr-1 inline h-3 w-3 align-[-2px]" />
                Sections on this page
              </SectionTitle>
              {activePageId ? (
                <IconButton label="Refresh sections" onClick={() => loadSections(activePageId)} disabled={sectionsLoading} className="!p-0.5">
                  <RotateCcw className={`h-3 w-3 ${sectionsLoading ? 'animate-spin text-[#5E7B5F]' : ''}`} />
                </IconButton>
              ) : null}
            </div>

            {chromeOf?.header ? (
              <ol className="mb-1.5 space-y-1.5" aria-label="Header of this page"><ChromeRow item={chromeOf.header} hidden={hiddenIds.includes('chrome:header')} running={running} onEdit={() => editChrome(chromeOf.header)} onShow={() => showChrome(chromeOf.header)} onToggle={() => toggleChrome(chromeOf.header)} onAdd={() => addChrome(chromeOf.header)} /></ol>
            ) : null}

            {isLoadingSections ? (
              <div className="space-y-2" role="status" aria-label="Reading the sections of this page">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : sectionsFailed ? (
              <div role="alert" className="rounded-md border border-[#E2DCCF] bg-[#FBF9F4] p-3 text-xs text-[#5C564B]">
                <p>{sectionsError[activePageId]}</p>
                <button type="button" onClick={() => loadSections(activePageId)} className="mt-1.5 font-medium underline underline-offset-2">Try again</button>
              </div>
            ) : sections.length > 0 ? (
              <ol className="space-y-1.5" aria-label="Sections on this page">
                {(() => {
                  const busySections = running && mine
                    ? resolveBusySections({
                        focusSection: focusName,
                        focusSections: hasSamePageReq ? lastRequest.focusSections : null,
                        instruction: String((hasSamePageReq ? lastRequest.instruction : '') || job?.instruction || ''),
                        sections
                      })
                    : [];
                  return visibleSections.map((sec, idx) => {
                  const selected = checkedNumbers.includes(idx + 1);
                  const loading = Boolean(job && mine && running && (busySections.length ? busySections.some((target) => (target.id ? sec.id === target.id : sec.name === target.name)) : true));
                  return (
                    <li key={sec.id} id={`content-section-${sec.id}`}>
                      <div aria-busy={loading || undefined} className={`relative flex w-full items-center gap-1 overflow-hidden rounded-md border bg-white text-left text-xs transition focus-within:ring-2 focus-within:ring-[#5E7B5F] ${navActiveId === sec.id ? 'border-[#3F6B43] bg-[#CFE5D1] shadow-md ring-2 ring-[#5E7B5F]' : loading ? 'border-[#5E7B5F]/40 bg-white' : selected ? 'border-[#5E7B5F] bg-[#F1F6F1]' : `${line} hover:border-[#5E7B5F]/60 hover:bg-[#FDFCF9]`} ${running && !loading ? 'opacity-60' : ''}`}>
                        {loading ? <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 bg-[#9DBB9F] transition-all duration-700 ease-out" style={{ width: `${Math.max(6, barValue)}%` }} /> : null}
                        {navActiveId === sec.id ? <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-1.5 bg-[#3F6B43]" /> : null}
                        <label title={`Select section ${idx + 1} (${sec.name}) and show it in the preview`} className={`relative flex min-w-0 flex-1 items-center gap-2 p-2 ${running ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                          <input type="checkbox" checked={selected} disabled={running} onChange={() => toggleSection(sec, idx)} aria-label={`Section ${idx + 1}: ${sec.name}`} className="h-3.5 w-3.5 shrink-0 accent-[#5E7B5F]" />
                          <span className={`flex h-4 w-5 shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold ${navActiveId === sec.id ? 'bg-[#2F4A31] text-white' : selected ? 'bg-[#5E7B5F] text-white' : 'bg-[#EFEBE1] text-[#5E7B5F]'}`}>
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <span className={`truncate ${navActiveId === sec.id ? 'font-semibold text-[#2F4A31]' : 'font-medium'} ${ink}`}>{sec.name}</span>
                        </label>
                        <div className="relative flex shrink-0 items-center">
                          <button type="button" disabled={running} onClick={() => editSectionTexts(sec, idx)} title="Edit this section with AI" aria-label={`Edit section ${idx + 1} with AI: ${sec.name}`} className={`rounded p-1 hover:bg-[#EFEBE1] disabled:opacity-50 ${isLifted(sec) ? 'bg-[#E8F0E8] text-[#3F5E41]' : 'text-[#8A8374] hover:text-[#2B2823]'}`}>
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button type="button" onClick={() => toggleHidden(sec)} title={hiddenIds.includes(sec.id) ? 'Show this section in the preview' : 'Hide this section in the preview'} aria-label={`${hiddenIds.includes(sec.id) ? 'Show' : 'Hide'} section ${idx + 1}: ${sec.name}`} aria-pressed={hiddenIds.includes(sec.id)} className="rounded p-1 text-[#8A8374] hover:bg-[#EFEBE1] hover:text-[#2B2823]">
                            {hiddenIds.includes(sec.id) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                        {sec.kind === 'section' || sec.kind === 'component' ? (
                          <button type="button" disabled={running || Boolean(busy[`section:${sec.id}`])} onClick={() => deleteSection(sec)} title={`Remove section ${idx + 1} (${sec.name}) from the page`} aria-label={`Delete section ${idx + 1}: ${sec.name}`} className="relative mr-1.5 shrink-0 rounded p-1 text-[#8A8374] hover:bg-[#F6E6E2] hover:text-[#A4493A] disabled:opacity-50">
                            {busy[`section:${sec.id}`] || loading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3F5E41]" /> : <Trash2 className="h-3.5 w-3.5" />}
                          </button>
                        ) : null}
                        
                      </div>
                    </li>
                  );
                });
                })()}
              </ol>
            ) : null}
            {sections.length > SECTIONS_SHOWN && !isLoadingSections && !sectionsFailed ? (
              <button type="button" onClick={() => setShowAllSections((value) => !value)} aria-expanded={expanded} className={`mt-2 w-full rounded-md border border-dashed ${line} px-3 py-2 text-xs font-medium ${ink} hover:border-[#5E7B5F]/60 hover:bg-[#FDFCF9] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5E7B5F]`}>
                {expanded ? 'Show fewer sections' : `Show ${hiddenCount} more ${hiddenCount === 1 ? 'section' : 'sections'}`}
              </button>
            ) : null}
            {!isLoadingSections && !sectionsFailed && sections.length > 0 ? (
              <button type="button" disabled={running} onClick={() => setLayoutPicker({ mode: 'add', afterId: sections.some((sec) => sec.id === navActiveId) ? navActiveId : null })} className={`mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed ${line} px-3 py-2 text-xs font-medium ${ink} hover:border-[#5E7B5F]/60 hover:bg-[#FDFCF9] disabled:opacity-50`}><Plus className="h-3.5 w-3.5" />{sections.some((sec) => sec.id === navActiveId) ? `Add a section below ${String(sections.findIndex((sec) => sec.id === navActiveId) + 1).padStart(2, '0')}` : 'Add a section'}</button>
            ) : null}
            {isLoadingSections || sectionsFailed || sections.length > 0 ? null : (
              <p className={`rounded-md border border-dashed ${line} p-3 text-center text-xs ${muted}`}>
                No separate sections were found on this page. It renders as one layout, and the AI instruction below still applies to the whole page.
              </p>
            )}
            {chromeOf?.footer ? (
              <ol className="mt-1.5 space-y-1.5" aria-label="Footer of this page"><ChromeRow item={chromeOf.footer} hidden={hiddenIds.includes('chrome:footer')} running={running} onEdit={() => editChrome(chromeOf.footer)} onShow={() => showChrome(chromeOf.footer)} onToggle={() => toggleChrome(chromeOf.footer)} onAdd={() => addChrome(chromeOf.footer)} /></ol>
            ) : null}
          </section>

          {/* C. AI page instructions */}
          <form onSubmit={submit} aria-label="AI page instructions" className="space-y-5 px-5 py-5">
            <div>
              <SectionTitle hint={<span className={instruction.length > TYPED_MAX - 200 ? 'text-[#A4493A]' : ''}>{instruction.length}/{TYPED_MAX}</span>}>AI instructions</SectionTitle>
              <div className={`rounded-md border ${line} bg-white focus-within:border-[#5E7B5F] focus-within:ring-1 focus-within:ring-[#5E7B5F]`}>
                {checkedNumbers.length ? (
                  <div className={`flex flex-wrap items-center gap-1.5 border-b ${line} px-2.5 py-2`} aria-label="Selected sections">
                    <span className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>{checkedNumbers.length === 1 ? 'Section' : 'Sections'}</span>
                    {checkedNumbers.map((n) => (
                      <span key={n} className="inline-flex max-w-full items-center gap-1 rounded-full bg-[#E8F0E8] py-0.5 pl-1 pr-1.5 text-[11px] font-medium text-[#3F5E41]">
                        <span className="flex h-4 min-w-[1.25rem] items-center justify-center rounded-full bg-[#5E7B5F] px-1 font-mono text-[10px] font-semibold text-white">{String(n).padStart(2, '0')}</span>
                        <span className="max-w-[9rem] truncate">{sections[n - 1]?.name}</span>
                        <button type="button" disabled={running} onClick={() => setChecked(checkedNumbers.filter((x) => x !== n))} aria-label={`Untick section ${n}`} className="rounded-full p-0.5 hover:bg-[#5E7B5F]/15 disabled:opacity-50"><X className="h-3 w-3" /></button>
                      </span>
                    ))}
                    {checkedNumbers.length > 1 ? <button type="button" disabled={running} onClick={() => setChecked([])} className={`ml-auto text-[11px] font-medium underline underline-offset-2 ${muted}`}>Clear</button> : null}
                  </div>
                ) : null}
                <textarea id="page-instruction" aria-label="Instruction for this page" value={typedInstruction} onChange={(event) => typeInstruction(event.target.value)} maxLength={TYPED_MAX} rows={4} disabled={running}
                  className={`block min-h-[6rem] w-full resize-none rounded-md border-0 bg-transparent px-3 py-2 text-sm leading-relaxed ${ink} placeholder:text-xs placeholder:text-[#A59E90] focus:outline-none focus:ring-0`} />
                {driveAsk ? (
                  <div className="mx-2 mb-2 space-y-1.5">
                    {driveLinks === null ? (
                      <div role="status" className={`flex items-center gap-2 rounded-md border ${line} bg-[#F7F3E8] px-2.5 py-2 text-[11px] ${muted}`}><Spinner className="h-3 w-3" />Checking the Google Drive link{driveUrls.length === 1 ? '' : 's'}…</div>
                    ) : driveLinks.map((link) => {
                      const url = driveUrlOf(link);
                      return (
                        <div key={`${link.id}-${url}`} role="status" className={`rounded-md border ${link.ok ? line : 'border-[#E6D3A8]'} ${link.ok ? 'bg-[#F7F3E8]' : 'bg-[#FBF1DC]'} px-2.5 py-2 text-[11px] ${ink}`}>
                          <div className="flex items-start gap-2">
                            <div className="min-w-0 flex-1">
                              {link.ok ? (
                                <p className="truncate font-medium text-[#3F6B43]">Google Drive connected{link.name ? <span className={`font-normal ${muted}`}> · {link.name}</span> : null}{link.role === 'unsupported' ? <span className="font-normal text-[#7A5A1E]"> · this kind of file cannot be used</span> : null}</p>
                              ) : <p className="text-[#7A5A1E]">{link.message}</p>}
                            </div>
                            <button type="button" onClick={() => removeDriveUrl(url)} disabled={running} aria-label="Remove this Google Drive link" title="Remove this link" className={`shrink-0 rounded p-0.5 ${muted} hover:bg-[#EFEBE1]`}><X className="h-3 w-3" /></button>
                          </div>
                          {!link.ok ? <div className="mt-1.5 flex flex-wrap gap-2">
                            {!link.ok && (link.code === 'NEEDS_ACCESS' || link.code === 'LINK_FORBIDDEN') ? <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('studio-drive-connect'))} className="rounded bg-[#5E7B5F] px-2 py-1 font-medium text-white hover:bg-[#4E6A50]">Connect Google Drive</button> : null}
                          </div> : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-2 px-2 pb-2">
                  <input id="page-instruction-files" type="file" multiple accept={[...MEDIA_TYPES, ...DOCUMENT_TYPES].join(',')} className="hidden" aria-label="Choose photos, videos, PDFs or presentations" onChange={(event) => { store.uploadFiles(event.target.files); event.target.value = ''; setPlusOpen(false); }} />
                  <input id="page-instruction-docs" type="file" accept={DOCUMENT_TYPES.join(',')} className="hidden" aria-label="Choose a PDF, Word, Excel, PowerPoint or HTML file" onChange={(event) => { store.uploadFiles(event.target.files); event.target.value = ''; setPlusOpen(false); }} />
                  <input id="page-instruction-scan" type="file" accept={SCAN_TYPES.join(',')} className="hidden" aria-label="Choose a picture of a document" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; setPlusOpen(false); if (file) store.openDocumentFromFile(file, { scan: true }); }} />
                  <span ref={plusRef} className="relative">
                    <button type="button" disabled={running} onClick={() => setPlusOpen((value) => !value)} aria-haspopup="menu" aria-expanded={plusOpen} aria-label="Add photos, videos or documents" title="Add photos, videos or documents" className={`inline-flex h-8 w-8 items-center justify-center rounded-full border ${line} bg-white ${muted} hover:bg-[#EFEBE1] disabled:opacity-50`}><Plus className="h-4 w-4" /></button>
                    {plusOpen ? (
                      <div role="menu" className={`absolute bottom-full left-0 z-30 mb-1.5 w-64 rounded-lg border ${line} bg-white p-1 shadow-lg`}>
                        <button type="button" role="menuitem" onClick={() => document.getElementById('page-instruction-files')?.click()} className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs ${ink} hover:bg-[#EFEBE1]`}><ImageLucide className="h-4 w-4 text-[#5E7B5F]" />Photos or videos</button>
                        <button type="button" role="menuitem" onClick={() => document.getElementById('page-instruction-docs')?.click()} className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs ${ink} hover:bg-[#EFEBE1]`}><FileText className="h-4 w-4 text-[#5E7B5F]" /><span>Document<span className={`block text-[10px] ${muted}`}>PDF, Word, Excel, PowerPoint, HTML. Read it, then choose what to use</span></span></button>
                        <button type="button" role="menuitem" onClick={() => document.getElementById('page-instruction-scan')?.click()} className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs ${ink} hover:bg-[#EFEBE1]`}><ScanLine className="h-4 w-4 text-[#5E7B5F]" /><span>Picture of a document<span className={`block text-[10px] ${muted}`}>A scan or screenshot: its text is read</span></span></button>
                        <button type="button" role="menuitem" onClick={() => setLinkForm((value) => (value ? null : { url: '', depth: 0, documents: false, section: '' }))} aria-expanded={Boolean(linkForm)} className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs ${ink} hover:bg-[#EFEBE1]`}><Globe className="h-4 w-4 text-[#5E7B5F]" /><span>Website or document link<span className={`block text-[10px] ${muted}`}>A page, a whole site, or a link to a file</span></span></button>
                        {linkForm ? (
                          <form className={`mx-1 mb-1 space-y-1.5 rounded-md border ${line} bg-[#FBF9F4] p-2`} onSubmit={(event) => { event.preventDefault(); if (!linkForm.url.trim()) return; setPlusOpen(false); const depth = Number(linkForm.depth); store.openDocumentFromUrl(linkForm.url.trim(), { depth, maxPages: depth ? 15 : 1, sameDomain: true, includeDocuments: linkForm.documents, ...(linkForm.section.trim() ? { section: linkForm.section.trim() } : {}) }); setLinkForm(null); }}>
                            <input autoFocus value={linkForm.url} onChange={(event) => setLinkForm({ ...linkForm, url: event.target.value })} placeholder="https://example.org/page" aria-label="Web address" className={`w-full rounded border ${line} bg-white px-2 py-1 text-xs`} />
                            <label className={`flex items-center justify-between gap-2 text-[11px] ${ink}`}>Also read linked pages of this site
                              <select value={linkForm.depth} onChange={(event) => setLinkForm({ ...linkForm, depth: Number(event.target.value) })} className={`rounded border ${line} bg-white px-1 py-0.5 text-[11px]`} aria-label="How far to follow links"><option value={0}>No</option><option value={1}>1 level</option><option value={2}>2 levels</option></select>
                            </label>
                            <input value={linkForm.section} onChange={(event) => setLinkForm({ ...linkForm, section: event.target.value })} placeholder="Only this part of the page (optional): #facilities" aria-label="Only read this part of the page" className={`w-full rounded border ${line} bg-white px-2 py-1 text-[11px]`} />
                            <label className={`flex items-center gap-1.5 text-[11px] ${ink}`}><input type="checkbox" checked={linkForm.documents} onChange={(event) => setLinkForm({ ...linkForm, documents: event.target.checked })} className="accent-[#5E7B5F]" />Also read linked PDF and Office files</label>
                            <PrimaryButton type="submit" className="w-full !py-1 text-xs" disabled={!linkForm.url.trim()}>Read it</PrimaryButton>
                          </form>
                        ) : null}
                        <div className={`mt-1 border-t ${line} px-2.5 pb-1 pt-2`}>
                          <p className={`text-[10px] font-semibold uppercase tracking-wider ${muted}`}>Earlier documents</p>
                          {earlierDocs === null ? <p className={`py-1.5 text-[11px] ${muted}`}>Loading…</p> : !earlierDocs.length ? <p className={`py-1.5 text-[11px] ${muted}`}>None yet.</p> : (
                            <ul className="mt-1 max-h-44 space-y-0.5 overflow-y-auto">
                              {earlierDocs.map((entry) => (
                                <li key={entry.id}><button type="button" role="menuitem" onClick={() => { useTemplateStudioStore.getState().openDocument(entry.id); setPlusOpen(false); }} className={`flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-xs ${ink} hover:bg-[#EFEBE1]`}>
                                  {entry.format === 'web' ? <Globe className="h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" /> : entry.format === 'pptx' || entry.format === 'ppt' ? <Presentation className="h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" /> : <FileText className="h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" />}
                                  <span className="min-w-0 flex-1"><span className="block truncate">{entry.name}</span><span className={`block text-[10px] ${muted}`}>{entry.status === 'ready' ? `${entry.pageCount} ${entry.unit || 'pages'}` : entry.status === 'failed' ? 'Could not be read' : entry.status === 'cancelled' ? 'Cancelled' : `Reading… ${entry.progress}%`}</span></span>
                                </button></li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </span>
                  <span className="flex items-center gap-2">
                    <VoiceInputButton disabled={running} onText={(text) => setDraft(page.id, `${instruction}${instruction && !/\s$/.test(instruction) ? ' ' : ''}${text}`.slice(0, TYPED_MAX))} />
                    <button type="submit" disabled={!canSend} aria-label="Send to the AI" title="Send to the AI" className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#5E7B5F] text-white hover:bg-[#4E694F] disabled:cursor-not-allowed disabled:opacity-40">{busy.regenerate || running ? <Spinner className="h-3.5 w-3.5" /> : <ArrowRight className="h-4 w-4" />}</button>
                  </span>
                </div>
              </div>
            </div>

            {/* C. Photos */}
            <div>
              <SectionTitle>Photos and videos</SectionTitle>
              <ImageLibrary disabled={running} />
            </div>

            <DocumentPanel />

            <div className="space-y-2">
              <DocumentUpdateReview />
              <PrimaryButton type="submit" className="w-full !py-2.5" disabled={!canSend}>
                {busy.regenerate || running ? <Spinner /> : <Sparkles className="h-4 w-4" />}{running && mine ? (focusName ? 'Updating section…' : 'Regenerating…') : 'Regenerate Page'}
              </PrimaryButton>
              {job && mine && running && job.type === 'page-regenerate' ? <GhostButton onClick={() => useTemplateStudioStore.getState().openProgress()} className="w-full !py-2"><Eye className="h-3 w-3" />View progress</GhostButton> : null}
              {job && mine && running && job.status !== 'committing' ? <GhostButton onClick={cancelJob} className="w-full !py-2"><X className="h-3 w-3" />Cancel</GhostButton> : null}
              {job && mine ? <TemplateResearchStatus job={job} className="mt-2" /> : null}
              <p className={`text-[11px] leading-relaxed ${muted}`}>
                {chosenImages.length ? <><ImagePlus className="mr-1 inline h-3 w-3" />{chosenImages.length} photo{chosenImages.length === 1 ? '' : 's'} will be placed on this page exactly as uploaded. </> : null}
                Normally only this page changes. If your prompt is about the whole site (menu, footer, logo, site name, or something like &ldquo;remove the rental tabs&rdquo;), the shared parts change too. The current version is kept if the new one does not pass the checks.
              </p>
            </div>
          </form>

          {job && mine && !running ? (() => {
            const partial = job.status === 'completed' && Boolean(job.outcome) && job.outcome.state !== 'COMPLETED';
            return (
            <div className="px-5 py-4" role="status" aria-live="polite">
              <div className={`rounded-md border p-3 ${job.status === 'failed' ? 'border-[#E2DCCF] bg-[#FBF9F4]' : job.status === 'completed' && partial ? 'border-[#E5D3A8] bg-[#FBF5E6]' : job.status === 'completed' ? 'border-[#B8CBB9] bg-[#E8F0E8]' : `${line} bg-white`}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className={`text-sm font-medium ${ink}`}>{running ? (job.type === 'site-customize' ? (job.stepName || STEP[job.status]) : focusName && job.status === 'processing' ? `Updating the section “${focusName}”` : STEP[job.status] || job.stepName) : job.status === 'completed' && partial ? (job.outcome.state === 'NEEDS_USER_INPUT' ? 'Saved, but it needs something from you' : 'Saved, but only partly done') : job.status === 'completed' ? (job.type === 'site-customize' ? 'The website was generated' : focusName ? 'The section was updated and saved' : 'The page was regenerated and saved') : job.status === 'cancelled' ? 'Cancelled. Nothing was changed.' : (FAILURE_TITLES[job.errorCode] || 'The page was not changed')}</p>
                  {running && job.status !== 'committing' ? <GhostButton onClick={cancelJob} className="!px-2 !py-1"><X className="h-3 w-3" />Cancel</GhostButton> : null}
                </div>
                {running ? (
                  <>
                    <div className="mt-2 h-1.5 overflow-hidden rounded bg-[#E9E4D7]"><div className="h-full bg-[#5E7B5F] transition-all" style={{ width: `${Math.max(5, barValue)}%` }} /></div>
                    <p className={`mt-1.5 text-[11px] ${muted}`}>{job.stepName && job.stepName !== STEP[job.status] ? job.stepName : 'You can keep browsing the preview.'}</p>
                    <JobTimeEstimate estimate={job.estimate} startedAt={job.createdAt} className="mt-0.5" />
                  </>
                ) : null}
                {job.status === 'completed' && job.outcome?.requirements?.length ? (
                  <div className="mt-2 text-xs" aria-label="What was checked">
                    <ul className="space-y-0.5">
                      {job.outcome.requirements.map((item) => (
                        <li key={item.id} className={`flex gap-1.5 ${item.status === 'failed' ? 'text-[#A4493A]' : ink}`}>
                          <span aria-hidden="true" className="w-3 shrink-0 text-center">{item.status === 'passed' ? '✓' : item.status === 'failed' ? '✗' : '?'}</span>
                          <span className="break-words">{item.description}{item.status === 'failed' && item.expected != null ? ` (${item.actual ?? 0} of ${item.expected})` : ''}{item.status === 'unverified' ? ' (could not be checked)' : ''}</span>
                        </li>
                      ))}
                    </ul>
                    {partial ? job.outcome.failures.map((failure) => (
                      <div key={`${failure.requirement}-${failure.stage}`} className={`mt-2 rounded border border-[#E5D3A8] bg-white p-2 ${ink}`}>
                        <p className="break-words">{failure.reason}</p>
                        {failure.suggestedAction ? <p className={`mt-1 ${muted}`}>{failure.suggestedAction}</p> : null}
                        <p className={`mt-1 text-[11px] ${muted}`}>{failure.attempts ? `Tried ${failure.attempts} time${failure.attempts === 1 ? '' : 's'}. ` : ''}Stage: {String(failure.stage || '').replace(/_/g, ' ')}.</p>
                      </div>
                    )) : null}
                    {partial ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        {lastRequest && lastRequest.pageId === page.id ? <PrimaryButton className="!px-3 !py-1.5 text-xs" disabled={busy.regenerate} onClick={() => regenerate(lastRequest.instruction, lastRequest.attachments, lastRequest.focusSection, lastRequest.typed, lastRequest.focusSource || null, lastRequest.focusSections || null)}><RotateCcw className="h-3 w-3" />Try again</PrimaryButton> : null}
                        <GhostButton className="!px-3 !py-1.5 text-xs" onClick={() => document.getElementById('page-instruction')?.focus()}>Add what is missing</GhostButton>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {job.status === 'failed' ? (
                  <div className="mt-2 text-xs">
                    <p className={`break-words ${ink}`}>{job.errorCode === 'NEEDS_CLARIFICATION' ? String(job.error || '').trim() || 'Which part of the page do you mean?' : calmMessage(job.error, 'This change could not be finished this time.')}</p>
                    <p className={`mt-1.5 ${muted}`}>The previous version of the page is still in place, and your photos are safe in the library.</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {lastRequest && lastRequest.pageId === page.id ? <PrimaryButton className="!px-3 !py-1.5 text-xs" disabled={busy.regenerate} onClick={() => regenerate(lastRequest.instruction, lastRequest.attachments, lastRequest.focusSection, lastRequest.typed, lastRequest.focusSource || null, lastRequest.focusSections || null)}><RotateCcw className="h-3 w-3" />Try again</PrimaryButton> : null}
                      <GhostButton className="!px-3 !py-1.5 text-xs" onClick={() => document.getElementById('page-instruction')?.focus()}>Edit the instruction</GhostButton>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
            );
          })() : null}

        </div>
      ) : null}

      {/* Drag the right edge to resize (desktop) */}
      <div role="separator" aria-orientation="vertical" aria-label="Resize the content panel" aria-valuemin={CONTENT_MIN} aria-valuemax={CONTENT_MAX} aria-valuenow={contentWidth} tabIndex={0}
        onPointerDown={startResize} onDoubleClick={() => { setContentWidth(360); setManualSize(false); }}
        onKeyDown={(event) => { if (event.key === 'ArrowLeft') setContentWidth(contentWidth - 20); if (event.key === 'ArrowRight') setContentWidth(contentWidth + 20); }}
        className={`absolute inset-y-0 -right-1 z-10 hidden w-2 cursor-col-resize lg:block ${resizing ? 'bg-[#5E7B5F]/40' : 'hover:bg-[#5E7B5F]/30 focus:bg-[#5E7B5F]/30'}`} />
    </section>
    {layoutPicker ? <Suspense fallback={null}><SectionLibrary open mode={layoutPicker.mode} current={layoutPicker.section?.imageLayout || null} busyId={layoutBusy} onPick={pickLayout} onClose={() => setLayoutPicker(null)} /></Suspense> : null}
    <ConfirmModal open={Boolean(removing)} danger title="Remove this section?" confirmLabel="Remove section" onClose={() => setRemoving(null)} onConfirm={confirmRemove}
      message={<><span className="block rounded-md border border-[#E2DCCF] bg-white px-3 py-2 font-medium">{removing?.name}</span><span className={`mt-3 block ${muted}`}>It disappears from this page right away. Nothing else on the page changes, and no AI or credits are used.</span></>} />
    </>
  );
}
