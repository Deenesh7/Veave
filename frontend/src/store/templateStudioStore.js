import { noteRename, rekey } from '../features/template-studio/identityAliases';
import { useJobNoticeStore, JOB_LABELS } from './jobNoticeStore';
import { collaborationService } from '../services/collaborationService';
import { create } from 'zustand';
import { API_URL } from '../config';
import { templateSiteService, apiMessage, calmMessage, serverReason } from '../services/templateSiteService';
import { validatePhotoFile, isVideoFile, isNetworkFailure, normalizeSections } from '../features/template-studio/panelLogic';
import { EMPTY_REGISTRY, indexRegistry } from '../features/visual-editor/componentRegistry';
import { useBillingStore } from './billingStore';

/** A job refused because another one is running is told in a pop-up (returns true when it was). */
const blockedNotice = (error) => {
  if (error?.response?.data?.code !== 'JOB_ALREADY_RUNNING') return false;
  useJobNoticeStore.getState().showBlocked(error.response.data.error || 'A job is already running.');
  return true;
};

// Template work spends the same credits as every other AI task: the balance shown in the app is re-read whenever it may have changed.
const refreshCredits = () => { try { useBillingStore.getState().refreshOverview(); } catch { /* best effort */ } };

const STORAGE_KEY = 'veave_template_studio';
const TERMINAL = ['completed', 'failed', 'cancelled'];

const remember = (state) => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ siteId: state.activeSiteId, pageId: state.activePageId })); } catch { /* storage may be unavailable */ }
};
// What was typed (page instructions and the notes on chosen pictures) survives a refresh; kept per site.
const WORK_KEY = (siteId) => `veave_studio_work_${siteId}`;
const loadWork = (siteId) => { try { const saved = JSON.parse(localStorage.getItem(WORK_KEY(siteId)) || '{}') || {}; return { drafts: saved.drafts || {}, selection: saved.selection || {} }; } catch { return { drafts: {}, selection: {} }; } };
const remembered = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch { return {}; } };

let pollRun = 0; // every poll loop has a number; starting a new one (or stopping) retires the old one, so two never run together
let toastTimer = null;

const WIDTH_KEY = 'veave_template_studio_content_width';
export const CONTENT_MIN = 300;
export const CONTENT_MAX = 640;
const initialContentWidth = () => {
  try { const saved = Number(localStorage.getItem(WIDTH_KEY)); if (saved >= CONTENT_MIN && saved <= CONTENT_MAX) return saved; } catch { /* ignore */ }
  return 360;
};

export const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];
// What the page panel, the library and the section pop-up accept: pictures, and MP4 / WebM videos that play behind a section.
export const MEDIA_TYPES = [...PHOTO_TYPES, 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', '.mov', '.m4v'];
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACH = 8;
export const PLACEMENTS = [['', 'Let the page decide'], ['hero', 'Hero image'], ['about', 'About section'], ['gallery', 'Gallery'], ['project', 'Project cover'], ['background', 'Background image'], ['section', 'A section I name below']];
// The same choices for dropdowns: a label and a short explanation of what each one does.
export const PLACEMENT_OPTIONS = [
  { value: '', label: 'Let the page decide', hint: 'The AI picks the best spot for this photo' },
  { value: 'hero', label: 'Hero image', hint: 'The large picture at the top of the page' },
  { value: 'about', label: 'About section', hint: 'Next to the introduction or story' },
  { value: 'gallery', label: 'Gallery', hint: 'Shown with other photos in a grid' },
  { value: 'project', label: 'Project cover', hint: 'The cover image of a project or work card' },
  { value: 'background', label: 'Background image', hint: 'Behind a section, under the text' },
  { value: 'section', label: 'A section I name', hint: 'Describe the section in the instruction box' }
];

// What a file is, so the same file picked twice (or retried) is recognised before it is sent.
const DOC_KEY = (siteId) => `veave_doc_review_${siteId}`;
const savedDocumentOf = (siteId) => { try { return localStorage.getItem(DOC_KEY(siteId)) || ''; } catch { return ''; } };
const DOC_EXT = /\.(pdf|pptx?|docx?|xlsx?|html?)$/i;
const DOC_MIME = /^(application\/(pdf|msword|vnd\.ms-powerpoint|vnd\.ms-excel|vnd\.openxmlformats-officedocument\.(presentationml\.presentation|wordprocessingml\.document|spreadsheetml\.sheet))|text\/html)$/;
const SCAN_EXT = /\.(png|jpe?g|webp)$/i;
export const isDocumentFile = (file) => Boolean(file) && (DOC_EXT.test(file.name || '') || DOC_MIME.test(file.type || ''));
export const DOCUMENT_TYPES = ['.pdf', '.ppt', '.pptx', '.doc', '.docx', '.xls', '.xlsx', '.html', '.htm', 'application/pdf', 'application/vnd.ms-powerpoint', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/html'];
export const SCAN_TYPES = ['.png', '.jpg', '.jpeg', '.webp', 'image/png', 'image/jpeg', 'image/webp'];
export const MAX_DOCUMENT_BYTES = 60 * 1024 * 1024;
const validateDocumentFile = (file, { scan = false } = {}) => {
  if (!isDocumentFile(file) && !(scan && (SCAN_EXT.test(file?.name || '') || /^image\/(png|jpe?g|webp)$/.test(file?.type || '')))) return 'Add a PDF, a Word, Excel or PowerPoint file, an HTML file, or a picture of a document (PNG, JPG, WEBP).';
  if (!file.size) return 'That file is empty.';
  if (file.size > MAX_DOCUMENT_BYTES) return `The document is larger than ${Math.round(MAX_DOCUMENT_BYTES / 1048576)} MB.`;
  return '';
};
const fileKey = (file) => `${file.name}:${file.size}:${file.lastModified}`;
let uploadRun = null;
let uploadAbort = null; // aborts the upload that is running (when its row is dismissed or the site changes)
const sectionRequests = new Map(); // `${siteId}:${pageId}` -> the request in flight
const sectionTickets = new Map();  // the newest request number per page; older answers are ignored
let sectionTicket = 0;
let watching = false;

// How the owner arranged the workspace (folded columns, preview device, ticked sections, scroll): kept across a page refresh.
const UI_KEY = 'veave_template_studio_ui';
export const readUi = () => { try { return JSON.parse(localStorage.getItem(UI_KEY) || '{}') || {}; } catch { return {}; } };
export const writeUi = (patch) => { try { localStorage.setItem(UI_KEY, JSON.stringify({ ...readUi(), ...patch })); } catch { /* storage may be unavailable */ } };

const COLLAPSE_KEY = 'veave_template_studio_sites_collapsed';
const initialCollapsed = () => {
  try { const saved = localStorage.getItem(COLLAPSE_KEY); if (saved !== null) return saved === '1'; } catch { /* ignore */ }
  // On smaller screens the website gets the room by default.
  return typeof window !== 'undefined' && window.innerWidth < 1500;
};

const textKeyOf = (siteId, pageId, id) => `${siteId || ''}:${pageId || ''}:${id || ''}`;
const isConflictError = (error) => (
  error?.response?.status === 409 && error?.response?.data?.error?.code !== 'AMBIGUOUS_TEXT'
);

let sectionRefreshTimer = null;
let textSaveTimer = null;
let textSaving = null;
let textSaveAgain = false;
const pendingTextSaves = new Map();
const savedBaselineById = new Map();
const flushedOnUnload = new Set();

const findNextQueuedTextSave = (onlyKey = null) => {
  for (const entry of pendingTextSaves.values()) {
    if (onlyKey && entry.key !== onlyKey) continue;
    if (entry.status === 'unsaved' && entry.newText !== undefined && entry.newText !== entry.oldText) return entry;
  }
  return null;
};

// Refreshing or closing the tab while a typed text is still waiting to be saved: it is sent on its way out once per edit, so nothing is lost and duplicate concurrent requests are avoided.
if (typeof window !== 'undefined') {
  const flushText = () => {
    try {
      if (typeof fetch !== 'function') return;
      const { selectedText: current, activeSiteId, activePageId } = useTemplateStudioStore.getState();
      const toFlush = [];
      const seenKeys = new Set();
      if (current && activeSiteId && activePageId) {
        const next = norm(current.text);
        const saved = norm(current.saved);
        const key = textKeyOf(activeSiteId, activePageId, current.id);
        if (next && next !== saved && current.status !== 'error' && current.status !== 'conflict') {
          seenKeys.add(key);
          toFlush.push({ key, siteId: activeSiteId, pageId: activePageId, oldText: saved, newText: next, source: current.source || null });
        }
      }
      for (const entry of pendingTextSaves.values()) {
        if (seenKeys.has(entry.key)) continue;
        if ((entry.status === 'unsaved' || entry.status === 'saving') && entry.newText && entry.newText !== entry.oldText) {
          toFlush.push(entry);
        }
      }
      if (!toFlush.length) return;
      const token = localStorage.getItem('veave_token');
      for (const item of toFlush) {
        const sig = `${item.key}|${item.oldText}|${item.newText}`;
        if (flushedOnUnload.has(sig)) continue;
        flushedOnUnload.add(sig);
        fetch(`${API_URL}/template-sites/${item.siteId}/pages/${item.pageId}/text`, {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ oldText: item.oldText, newText: item.newText, ...(item.source ? { source: item.source } : {}) })
        });
      }
    } catch { /* leaving the page: nothing more can be done */ }
  };
  const resetUnloadFlush = () => { flushedOnUnload.clear(); };
  window.addEventListener('pagehide', flushText);
  window.addEventListener('beforeunload', flushText);
  window.addEventListener('pageshow', resetUnloadFlush);
}

// What the owner typed, as opposed to what is sent: the studio adds "In section 02 ("Name"): " in front and the page / section context
// behind the typed text. Both sides are reduced to the typed words (spacing ignored) before they are compared.
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const CONTEXT_MARK = /\n\n(?:PAGE CONTEXT|SECTION(?: \d+)? CONTENT|\(The owner|This applies to the text)/;
const SENT_LEAD = /^In section \d+ \("[^"]*"\)(?:(?:, | and )section \d+ \("[^"]*"\))*: /;
const DRAFT_LEAD = /^Sections? \d{2,3}(?:, \d{2,3})*: /;
export const typedPartOf = (sent) => { const text = String(sent || ''); const at = text.search(CONTEXT_MARK); return norm((at >= 0 ? text.slice(0, at) : text).replace(SENT_LEAD, '')); };
export const typedOfDraft = (draft) => norm(String(draft || '').replace(DRAFT_LEAD, ''));

export const useTemplateStudioStore = create((set, get) => ({
  // Set when a group's "New project" sent the user here: the site created next is shared with that group ({ groupId, groupName, permission, name }).
  groupLink: null,
  setGroupLink: (groupLink) => set({ groupLink }),
  sitesCollapsed: initialCollapsed(),
  setSitesCollapsed: (value) => { try { localStorage.setItem(COLLAPSE_KEY, value ? '1' : '0'); } catch { /* ignore */ } set({ sitesCollapsed: value }); },
  pagesCollapsed: readUi().pagesCollapsed === true,
  setPagesCollapsed: (value) => { writeUi({ pagesCollapsed: Boolean(value) }); set({ pagesCollapsed: value }); },
  contentCollapsed: readUi().contentCollapsed === true,
  setContentCollapsed: (value) => { writeUi({ contentCollapsed: Boolean(value) }); set({ contentCollapsed: value }); },
  // A text clicked in the preview: { id, text (as shown now), saved (as last confirmed saved on the server), tag, status: 'idle' | 'unsaved' | 'saving' | 'saved' | 'error' | 'conflict', error }.
  // Component identity of the live preview: its pages, sections and components with their source files (see componentRegistry.js).
  componentRegistry: EMPTY_REGISTRY,
  setComponentRegistry: (raw) => set({ componentRegistry: indexRegistry(raw) }),
  selectedText: null,
  textSaveFailure: null,
  setSelectedText: (item) => {
    const state = get();
    const prev = state.selectedText;
    const { activeSiteId, activePageId } = state;
    // Snapshot any unsaved edit before switching or clearing so the save queue never loses or drops it on blur/close.
    if (prev && (!item || item.id !== prev.id) && activeSiteId && activePageId) {
      const prevNext = norm(prev.text);
      const prevSaved = norm(prev.saved);
      const prevKey = textKeyOf(activeSiteId, activePageId, prev.id);
      if (prevNext !== prevSaved && prev.status !== 'error' && prev.status !== 'conflict' && prev.status !== 'saving') {
        const snapshot = {
          key: prevKey,
          id: prev.id,
          siteId: activeSiteId,
          pageId: activePageId,
          oldText: prevSaved,
          newText: prevNext,
          source: prev.source || null,
          tag: prev.tag || '',
          href: prev.href || '',
          isLink: Boolean(prev.isLink || prev.tag === 'a' || prev.href),
          status: 'unsaved',
          error: null,
          candidates: null
        };
        pendingTextSaves.set(prevKey, snapshot);
        get().saveSelectedText();
      } else if (prev.status === 'error' || prev.status === 'conflict') {
        const failed = pendingTextSaves.get(prevKey) || {
          key: prevKey,
          id: prev.id,
          siteId: activeSiteId,
          pageId: activePageId,
          oldText: prevSaved,
          newText: prevNext,
          source: prev.source || null,
          tag: prev.tag || '',
          href: prev.href || '',
          isLink: Boolean(prev.isLink || prev.tag === 'a' || prev.href),
          status: prev.status,
          error: prev.error || 'The text could not be saved.',
          candidates: prev.candidates || null
        };
        pendingTextSaves.set(prevKey, failed);
        set({ textSaveFailure: failed });
      }
    }
    clearTimeout(textSaveTimer);
    if (!item) {
      set({ selectedText: null });
      return;
    }
    if (prev && item.id === prev.id) {
      set({
        selectedText: {
          ...prev,
          tag: item.tag || prev.tag,
          href: item.href !== undefined ? item.href : prev.href,
          isLink: item.isLink !== undefined ? item.isLink : prev.isLink,
          source: item.source || prev.source
        }
      });
      return;
    }
    const nextKey = textKeyOf(activeSiteId, activePageId, item.id);
    const pending = activeSiteId && activePageId ? pendingTextSaves.get(nextKey) : null;
    if (pending) {
      set({
        selectedText: {
          ...item,
          text: item.text !== undefined ? item.text : pending.newText,
          saved: pending.oldText,
          status: pending.status,
          error: pending.error || null,
          candidates: pending.candidates || null
        },
        ...(state.textSaveFailure?.key === nextKey ? { textSaveFailure: null } : {})
      });
      return;
    }
    const baseline = activeSiteId && activePageId ? savedBaselineById.get(nextKey) : null;
    if (baseline && baseline.previewKey === state.previewKey) {
      const normalizedItem = norm(item.text);
      const normalizedSaved = norm(baseline.saved);
      set({
        selectedText: {
          ...item,
          saved: normalizedSaved,
          status: normalizedItem === normalizedSaved ? 'saved' : 'unsaved',
          error: null,
          candidates: null
        }
      });
      return;
    }
    set({ selectedText: { ...item, saved: norm(item.text), status: 'idle', error: null, candidates: null } });
  },
  // Typing in the Content column: the preview changes at once, and the code is saved shortly after typing stops.
  // Typing straight in the preview (echo: false): the page already shows the text, so it is not sent back (that would move the caret).
  editSelectedText: (text, { echo = true } = {}) => {
    const { selectedText: current, activeSiteId, activePageId, textSaveFailure } = get();
    if (!current) return;
    flushedOnUnload.clear();
    const next = norm(text);
    const saved = norm(current.saved);
    const changed = next !== saved;
    const status = changed ? 'unsaved' : 'idle';
    const key = textKeyOf(activeSiteId, activePageId, current.id);
    if (activeSiteId && activePageId) {
      if (changed) {
        pendingTextSaves.set(key, {
          key,
          id: current.id,
          siteId: activeSiteId,
          pageId: activePageId,
          oldText: saved,
          newText: next,
          source: current.source || null,
          tag: current.tag || '',
          href: current.href || '',
          isLink: Boolean(current.isLink || current.tag === 'a' || current.href),
          status,
          error: null,
          candidates: null
        });
      } else {
        pendingTextSaves.delete(key);
      }
    }
    set({
      selectedText: { ...current, text, status, error: null, candidates: null },
      ...(textSaveFailure?.key === key ? { textSaveFailure: null } : {})
    });
    if (echo && typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio-text-set', { detail: { id: current.id, text } }));
    }
    clearTimeout(textSaveTimer);
    if (changed && next) {
      textSaveTimer = setTimeout(() => get().saveSelectedText(), 900);
    }
  },
  // Deletes the selected text or link element from the page without AI.
  deleteSelectedText: async () => {
    clearTimeout(textSaveTimer);
    const { selectedText: current, activeSiteId, activePageId } = get();
    if (!current || !activeSiteId || !activePageId) return false;
    if (textSaving) await textSaving.catch(() => {});
    const now = get().selectedText;
    if (!now || now.id !== current.id) return false;
    const saved = norm(now.saved);
    if (!saved) return false;
    const key = textKeyOf(activeSiteId, activePageId, now.id);
    pendingTextSaves.set(key, {
      key,
      id: now.id,
      siteId: activeSiteId,
      pageId: activePageId,
      oldText: saved,
      newText: '',
      source: now.source || null,
      tag: now.tag || '',
      href: now.href || '',
      isLink: Boolean(now.isLink || now.tag === 'a' || now.href),
      status: 'unsaved',
      error: null,
      candidates: null
    });
    set({ selectedText: { ...now, text: '', status: 'unsaved', error: null, candidates: null } });
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio-text-set', { detail: { id: now.id, text: '' } }));
    }
    await get().saveSelectedText();
    return !get().selectedText;
  },
  // Saves go one after another using queued snapshots so edits during an in-flight request never disappear and failed saves never wedge subsequent edits.
  saveSelectedText: async () => {
    clearTimeout(textSaveTimer);
    const { selectedText: current, activeSiteId, activePageId } = get();
    if (current && activeSiteId && activePageId) {
      const next = norm(current.text);
      const saved = norm(current.saved);
      const key = textKeyOf(activeSiteId, activePageId, current.id);
      if (next !== saved && current.status !== 'error' && current.status !== 'conflict' && current.status !== 'saving') {
        pendingTextSaves.set(key, {
          key, id: current.id, siteId: activeSiteId, pageId: activePageId,
          oldText: saved, newText: next, source: current.source || null,
          tag: current.tag || '', href: current.href || '',
          isLink: Boolean(current.isLink || current.tag === 'a' || current.href),
          status: 'unsaved', error: null, candidates: null
        });
      }
    }
    if (textSaving) {
      if (findNextQueuedTextSave()) textSaveAgain = true;
      return textSaving;
    }
    if (!findNextQueuedTextSave()) return null;
    textSaving = (async () => {
      for (let pass = 0; pass < 50; pass += 1) {
        textSaveAgain = false;
        const entry = findNextQueuedTextSave();
        if (!entry) break;
        const snapshot = {
          key: entry.key,
          id: entry.id,
          siteId: entry.siteId,
          pageId: entry.pageId,
          oldText: entry.oldText,
          newText: entry.newText,
          isLink: Boolean(entry.isLink || entry.tag === 'a' || entry.href),
          source: entry.source || null
        };
        pendingTextSaves.set(snapshot.key, { ...entry, status: 'saving', error: null, candidates: null });
        const selBefore = get().selectedText;
        if (selBefore && textKeyOf(snapshot.siteId, snapshot.pageId, selBefore.id) === snapshot.key) {
          set({ selectedText: { ...selBefore, status: 'saving', error: null, candidates: null } });
        }
        try {
          // The clicked element's place in the code tells the server which one it is when the same text appears more than once.
          const res = await templateSiteService.editText(snapshot.siteId, snapshot.pageId, {
            oldText: snapshot.oldText,
            newText: snapshot.newText,
            ...(snapshot.source ? { source: rekey(snapshot.source) } : {})
          });
          if (!res?.data?.success || res.data.changed === false) {
            throw new Error('The server did not confirm that this text change was saved.');
          }
          flushedOnUnload.delete(`${snapshot.key}|${snapshot.oldText}|${snapshot.newText}`);
          if (!snapshot.newText) {
            savedBaselineById.delete(snapshot.key);
            pendingTextSaves.delete(snapshot.key);
            const nowSel = get().selectedText;
            const matchesActive = Boolean(nowSel && textKeyOf(snapshot.siteId, snapshot.pageId, nowSel.id) === snapshot.key);
            if (matchesActive && typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
              window.dispatchEvent(new CustomEvent('studio-text-clear'));
            }
            set((state) => ({
              previewKey: state.previewKey + 1,
              ...(matchesActive ? { selectedText: null } : {}),
              ...(state.textSaveFailure?.key === snapshot.key ? { textSaveFailure: null } : {})
            }));
            get().loadRevisions?.(snapshot.pageId);
            get().flash?.('success', snapshot.isLink ? 'The link was deleted.' : 'The text was deleted.');
          } else {
            savedBaselineById.set(snapshot.key, { saved: snapshot.newText, previewKey: get().previewKey });
            // The saved text may have been the item's key: its identity moves to the new value (the item is the same item).
            noteRename(snapshot.oldText, snapshot.newText);
            for (const [pendingKey, pending] of pendingTextSaves) if (pending.source) pendingTextSaves.set(pendingKey, { ...pending, source: rekey(pending.source) });
            // A section's name comes from its heading in the code: after a text change the list is read again so a renamed title shows.
            clearTimeout(sectionRefreshTimer);
            sectionRefreshTimer = setTimeout(() => { if (get().activePageId === snapshot.pageId) get().loadSections(snapshot.pageId); }, 600);
            const latest = pendingTextSaves.get(snapshot.key);
            if (latest && latest.newText === snapshot.newText && latest.oldText === snapshot.oldText) {
              pendingTextSaves.delete(snapshot.key);
            } else if (latest) {
              const hasMore = latest.newText !== snapshot.newText;
              pendingTextSaves.set(snapshot.key, {
                ...latest,
                oldText: snapshot.newText,
                status: hasMore ? 'unsaved' : 'idle',
                error: null
              });
            }
            const nowSel = get().selectedText;
            if (nowSel && textKeyOf(snapshot.siteId, snapshot.pageId, nowSel.id) === snapshot.key) {
              const matchesSaved = norm(nowSel.text) === snapshot.newText;
              set({
                selectedText: {
                  ...nowSel,
                  source: rekey(nowSel.source),
                  saved: snapshot.newText,
                  status: matchesSaved ? 'saved' : 'unsaved',
                  error: null,
                  candidates: null
                },
                ...(get().textSaveFailure?.key === snapshot.key ? { textSaveFailure: null } : {})
              });
            } else if (get().textSaveFailure?.key === snapshot.key) {
              set({ textSaveFailure: null });
            }
          }
        } catch (error) {
          const conflict = isConflictError(error);
          const places = error?.response?.data?.error?.details?.candidates;
          const hasPlaces = Array.isArray(places) && places.length > 0;
          const message = conflict
            ? serverReason(error, 'This page was changed elsewhere. Reload the preview before saving again.')
            : serverReason(error, 'The text could not be saved.');
          const candidates = hasPlaces ? { items: places, kind: 'edit' } : null;
          const failStatus = conflict ? 'conflict' : 'error';
          const latest = pendingTextSaves.get(snapshot.key);
          if (!latest || latest.newText === snapshot.newText) {
            const failedEntry = {
              ...(latest || entry),
              status: failStatus,
              error: message,
              candidates
            };
            pendingTextSaves.set(snapshot.key, failedEntry);
            const nowSel = get().selectedText;
            if (nowSel && textKeyOf(snapshot.siteId, snapshot.pageId, nowSel.id) === snapshot.key) {
              set({
                selectedText: { ...nowSel, status: failStatus, error: message, candidates },
                ...(get().textSaveFailure?.key === snapshot.key ? { textSaveFailure: null } : {})
              });
            } else {
              set({ textSaveFailure: failedEntry });
            }
          }
        }
        if (!textSaveAgain && !findNextQueuedTextSave()) break;
      }
    })().finally(() => {
      textSaving = null;
      textSaveAgain = false;
      if (findNextQueuedTextSave()) {
        queueMicrotask(() => { get().saveSelectedText(); });
      }
    });
    return textSaving;
  },
  flushPendingTextSaves: async () => {
    await get().saveSelectedText();
  },
  retryTextSave: async (targetKey = null) => {
    const state = get();
    const cur = state.selectedText;
    const key = targetKey
      || (cur && (cur.status === 'error' || cur.status === 'conflict') ? textKeyOf(state.activeSiteId, state.activePageId, cur.id) : null)
      || state.textSaveFailure?.key;
    if (!key) return;
    const entry = pendingTextSaves.get(key) || (state.textSaveFailure?.key === key ? state.textSaveFailure : null);
    if (entry && entry.newText !== undefined && entry.newText !== entry.oldText) {
      pendingTextSaves.set(key, { ...entry, status: 'unsaved', error: null, candidates: null });
    }
    if (cur && textKeyOf(state.activeSiteId, state.activePageId, cur.id) === key) {
      set({
        selectedText: { ...cur, status: 'unsaved', error: null, candidates: null },
        ...(state.textSaveFailure?.key === key ? { textSaveFailure: null } : {})
      });
    } else if (state.textSaveFailure?.key === key) {
      set({ textSaveFailure: null });
    }
    await get().saveSelectedText();
  },
  revertSelectedText: (targetKey = null) => {
    clearTimeout(textSaveTimer);
    const state = get();
    const cur = state.selectedText;
    const activeKey = cur && state.activeSiteId && state.activePageId
      ? textKeyOf(state.activeSiteId, state.activePageId, cur.id)
      : null;
    const key = targetKey || activeKey || state.textSaveFailure?.key;
    if (!key) return;
    const entry = pendingTextSaves.get(key) || (state.textSaveFailure?.key === key ? state.textSaveFailure : null);
    const revertId = entry?.id || cur?.id;
    const revertText = entry ? entry.oldText : norm(cur?.saved);
    pendingTextSaves.delete(key);
    if (entry?.siteId && entry?.pageId && revertId) {
      savedBaselineById.set(key, { saved: revertText, previewKey: state.previewKey });
    }
    if (revertId && typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio-text-set', { detail: { id: revertId, text: revertText } }));
    }
    if (cur && activeKey === key) {
      set({
        selectedText: { ...cur, text: revertText, saved: revertText, status: 'idle', error: null, candidates: null },
        ...(state.textSaveFailure?.key === key ? { textSaveFailure: null } : {})
      });
    } else if (state.textSaveFailure?.key === key) {
      set({ textSaveFailure: null });
    }
  },
  reloadAfterTextConflict: (targetKey = null) => {
    clearTimeout(textSaveTimer);
    const state = get();
    const key = targetKey
      || (state.selectedText && state.activeSiteId && state.activePageId ? textKeyOf(state.activeSiteId, state.activePageId, state.selectedText.id) : null)
      || state.textSaveFailure?.key;
    if (key) pendingTextSaves.delete(key);
    for (const [k] of savedBaselineById.entries()) {
      if (state.activeSiteId && state.activePageId && k.startsWith(`${state.activeSiteId}:${state.activePageId}:`)) {
        savedBaselineById.delete(k);
      }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio-text-clear'));
    }
    set((prev) => ({ selectedText: null, textSaveFailure: null, previewKey: prev.previewKey + 1 }));
  },
  clearSavedTextBaselines: () => {
    savedBaselineById.clear();
  },
  // The same text is written in several places: the owner picked the one meant, so the change (or link) is tried again for exactly that place.
  chooseTextPlace: async (place) => {
    const { selectedText: current, activeSiteId, activePageId } = get();
    if (!current?.candidates) return;
    const { kind, url } = current.candidates;
    const source = { file: place.file, line: place.line };
    const key = textKeyOf(activeSiteId, activePageId, current.id);
    const existing = pendingTextSaves.get(key);
    if (existing) {
      pendingTextSaves.set(key, { ...existing, source, candidates: null, status: 'unsaved', error: null });
    }
    set({ selectedText: { ...current, source, candidates: null, status: kind === 'link' ? 'idle' : 'unsaved', error: null } });
    if (kind === 'link') await get().saveTextLink(url);
    else await get().saveSelectedText();
  },
  // The words highlighted inside the selected text, so a link can go on just those.
  setSelectedPart: (part) => { const current = get().selectedText; if (current && current.part !== part) set({ selectedText: { ...current, part } }); },
  // Makes the selected text (or the highlighted part of it) a link; an empty url removes the link.
  saveTextLink: async (url) => {
    const { selectedText: current, activeSiteId, activePageId } = get();
    if (!current || !activeSiteId || !activePageId) return false;
    if (!norm(current.text)) {
      get().flash('error', url ? 'Enter or restore the text before adding a link.' : 'Restore the text first to remove only the link, or click Delete to remove it from the page.');
      return false;
    }
    // A pending text change is saved first so the server finds the text it expects.
    await get().saveSelectedText();
    const now = get().selectedText;
    if (!now) return false;
    // A failed or conflicted text change stays marked as an error; only a text that still differs from the saved one stops the link.
    if ((now.status === 'error' || now.status === 'conflict') && norm(now.text) !== norm(now.saved)) { get().flash('error', 'The change to the text could not be saved, so the link was not added. Put the text back as it was, or fix the problem shown above, and press Apply again.'); return false; }
    try {
      await templateSiteService.setTextLink(activeSiteId, activePageId, { text: now.saved, part: now.part || '', url, ...(now.source ? { source: now.source } : {}) });
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      get().loadRevisions(activePageId);
      get().flash('success', url ? `Link saved: “${String(now.part || now.saved).slice(0, 40)}” now goes to ${url}.` : 'The link was removed.');
      return true;
    } catch (error) {
      const places = error?.response?.data?.error?.details?.candidates;
      if (Array.isArray(places) && places.length) set({ selectedText: { ...now, status: 'error', error: serverReason(error, 'The link could not be saved.'), candidates: { items: places, kind: 'link', url } } });
      else get().flash('error', serverReason(error, 'The link could not be saved.'));
      return false;
    }
  },
  appSidebarHidden: readUi().appSidebarHidden === true, // remembered across a refresh
  setAppSidebarHidden: (value) => { writeUi({ appSidebarHidden: Boolean(value) }); set({ appSidebarHidden: value }); },
  sites: [],
  sitesLoaded: false,
  sitesError: null,
  activeSiteId: null,
  site: null,
  pages: [],
  activePageId: null,
  siteLoading: false,
  siteError: null,
  job: null,            // the job being followed (running or just finished)
  jobPageId: null,
  revisions: [],
  revisionsLoading: false,
  revisionPreview: null,   // { number, status: 'loading' | 'ready' | 'error', html, token, route, error } while an older revision is being looked at
  contentWidth: initialContentWidth(),
  setContentWidth: (value) => { const width = Math.min(CONTENT_MAX, Math.max(CONTENT_MIN, Math.round(value))); try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* ignore */ } set({ contentWidth: width }); },
  pageChrome: {},          // { [pageId]: { header, footer } } the site's Header and Footer for each page (see backend findChrome); kept apart from the numbered sections
  pageSections: {},        // { [pageId]: [{ id, name, order }] } what each page shows now (null = could not be read)
  sectionsError: {},       // { [pageId]: message }
  sectionsLoading: false,
  lastRequest: null,       // the last regeneration that was sent, so a failed one can be retried
  progressOpen: false,     // the progress dialog of a page rewrite (closing it never stops the job)
  versionsOpen: false,
  versionHistory: { entries: [], versions: [], dirty: false, loaded: false, loading: false, error: null, filter: 'all' },
  branches: [],
  compareState: null,      // { status: 'loading' | 'ready' | 'error', comparison, error, mode: 'site' | 'page' }
  createStep: '',          // what the creation dialog is doing right now (for example "Uploading photos (2/3)")
  drafts: {},              // { [pageId]: instruction text } so what was typed survives moving between pages
  setDraft: (pageId, text) => set((state) => ({ drafts: { ...state.drafts, [pageId]: text } })),
  images: [],              // the site's picture library
  imagesLoaded: false,
  imagesError: null,
  uploads: [],             // [{ key, name, size, preview, status: 'queued' | 'uploading' | 'done' | 'error', progress, error, imageId, reused }]
  selection: {},           // { [pageId]: { [imageId]: { placement, note } } } pictures chosen for the next regeneration of that page
  previewKey: 0,        // bumped whenever the saved site changed, so the preview reloads
  toast: null,          // { type: 'success' | 'error' | 'info', message }
  busy: {},             // { [action]: true } while a request runs
  editedPageIds: {},  // { [pageId]: true } pages that have been individually edited/regenerated; once any page is edited, "Generate Entire Website" is hidden

  flash: (type, message) => {
    clearTimeout(toastTimer);
    set({ toast: { type, message: type === 'error' ? calmMessage(message) : message } });
    toastTimer = setTimeout(() => set({ toast: null }), type === 'error' ? 7000 : 3500);
  },
  dismissToast: () => { clearTimeout(toastTimer); set({ toast: null }); },
  setBusy: (key, value) => set((state) => ({ busy: { ...state.busy, [key]: value } })),

  /* ------------------------------------------------ sites ------------------------------------------------ */

  init: async () => {
    await get().loadSites();
    const { siteId } = remembered();
    const { sites } = get();
    const target = sites.find((item) => item.id === siteId) || sites[0];
    if (target) await get().selectSite(target.id, { restore: true });
  },

  loadSites: async () => {
    try {
      const res = await templateSiteService.listSites();
      set({ sites: res.data.sites, sitesLoaded: true, sitesError: null });
    } catch (error) {
      set({ sitesLoaded: true, sitesError: apiMessage(error, 'Your sites could not be loaded.') });
    }
  },

  selectSite: async (siteId, { restore = false } = {}) => {
    if (!siteId) return;
    get().stopPolling();
    clearTimeout(textSaveTimer);
    pendingTextSaves.clear();
    savedBaselineById.clear();
    flushedOnUnload.clear();
    set({ selectedText: null, textSaveFailure: null, documentReview: null, versionsOpen: false, compareState: null, branches: [], versionHistory: { entries: [], versions: [], dirty: false, loaded: false, loading: false, error: null, filter: 'all' }, activeSiteId: siteId, siteLoading: true, siteError: null, job: null, jobPageId: null, revisions: [], revisionPreview: null, images: [], imagesLoaded: false, imagesError: null, uploads: [], pageSections: {}, sectionsError: {}, sectionsLoading: false, editedPageIds: {}, componentRegistry: EMPTY_REGISTRY, ...loadWork(siteId) });
    uploadAbort?.abort();
    uploadRun = null;
    try {
      const res = await templateSiteService.getSite(siteId);
      if (get().activeSiteId !== siteId) return;
      const { site, pages, activeJob } = res.data;
      const saved = restore ? remembered() : {};
      const pick = pages.find((page) => page.id === saved.pageId) || pages.find((page) => page.id === site.lastPageId) || pages[0] || null;
      let storedEdited = {};
      try { storedEdited = JSON.parse(localStorage.getItem(`veave_edited_pages_${siteId}`) || '{}') || {}; } catch {}
      const initialEdited = { ...storedEdited };
      for (const p of pages) {
        if (p.currentRevision > 1 || Boolean(p.lastInstruction) || p.generation?.state === 'completed') {
          initialEdited[p.id] = true;
        }
      }
      set({ site, pages, activePageId: pick?.id || null, siteLoading: false, job: activeJob || null, jobPageId: activeJob?.pageId || null, previewKey: get().previewKey + 1, editedPageIds: initialEdited });
      remember(get());
      if (pick) { get().loadRevisions(pick.id); get().loadSections(pick.id); }
      get().loadImages();
      // The document the owner was reading is still open after a refresh (with what was ticked in it).
      if (!get().documentReview) { const savedDoc = savedDocumentOf(siteId); if (savedDoc) set({ documentReview: { docId: savedDoc, uploading: false, progress: 1, name: '', error: null } }); }
      if (activeJob && !TERMINAL.includes(activeJob.status)) {
        if (activeJob.sourceDocument) set({ documentUpdate: { jobId: activeJob.id, pageId: activeJob.pageId, documentName: activeJob.sourceDocument.name || '', baseVersionId: activeJob.baseVersionId, status: 'running' } });
        get().followJob(activeJob.id);
      }
    } catch (error) {
      if (get().activeSiteId !== siteId) return;
      const gone = [403, 404].includes(error?.response?.status);
      if (gone) { try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ } }
      set({ siteLoading: false, siteError: gone ? 'This site no longer exists or is not yours.' : apiMessage(error, 'The site could not be opened.'), site: null, pages: [], activePageId: null, ...(gone ? { activeSiteId: null } : {}) });
      if (gone) get().loadSites();
    }
  },

  createSite: async ({ templateId, templateVersion, name, description, brief, theme, photos = [] }) => {
    get().setBusy('createSite', true);
    set({ createStep: '' });
    try {
      const res = await templateSiteService.createSite({ templateId, templateVersion, name, description, theme: theme || undefined, idempotencyKey: `site-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
      await get().loadSites();
      await get().selectSite(res.data.site.id);
      const link = get().groupLink;
      if (link) {
        try {
          await collaborationService.shareProject(res.data.site.projectId, { groupId: link.groupId, permission: link.permission });
          get().flash('success', `${res.data.site.name} was created and shared with ${link.groupName}.`);
        } catch (error) {
          get().flash('error', `${res.data.site.name} was created, but it could not be shared with ${link.groupName}: ${apiMessage(error, 'try sharing it from the group page')}`);
        }
        set({ groupLink: null });
      } else get().flash('success', `${res.data.site.name} was created from the template.`);
      // Photos added in the creation dialog are uploaded to the new site first; the website generation then places them on their pages.
      const used = photos.length ? await get().uploadCreationPhotos(res.data.site.id, photos) : [];
      if (brief && brief.trim()) await get().generateSite(brief.trim(), used);
      return res.data.site;
    } catch (error) {
      get().flash('error', apiMessage(error, 'The site could not be created.'));
      return null;
    } finally { set({ createStep: '' }); get().setBusy('createSite', false); }
  },

  /** Uploads the photos chosen while creating a site, one after another (they share the site's files). Returns [{ path, placement, note }] for those that arrived. */
  uploadCreationPhotos: async (siteId, photos) => {
    const used = [];
    let failed = 0;
    for (let index = 0; index < photos.length; index += 1) {
      set({ createStep: `Uploading photos (${index + 1}/${photos.length})` });
      try {
        const res = await templateSiteService.uploadPhoto(siteId, photos[index].file);
        used.push({ path: res.data.photo.path, placement: photos[index].placement || '', note: photos[index].note || '' });
      } catch { failed += 1; }
    }
    if (failed) get().flash('error', failed === photos.length ? 'The photos could not be uploaded. You can add them later in the Content panel.' : `${failed} photo${failed === 1 ? '' : 's'} could not be uploaded.`);
    get().loadImages();
    return used;
  },

  renameSite: async (siteId, name) => {
    try {
      await templateSiteService.renameSite(siteId, { name });
      await get().loadSites();
      if (get().activeSiteId === siteId) set((state) => ({ site: state.site ? { ...state.site, name } : state.site }));
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The site could not be renamed.')); return false; }
  },

  themeBusy: false,
  applyTheme: async (theme) => {
    const siteId = get().activeSiteId;
    if (!siteId || get().themeBusy) return false;
    set({ themeBusy: true });
    try {
      const res = await templateSiteService.updateTheme(siteId, theme);
      set((state) => ({ site: state.site ? { ...state.site, theme: res.data.site.theme, typography: res.data.site.typography } : state.site, previewKey: state.previewKey + 1 }));
      get().flash('success', res.data.adjusted?.length ? 'Theme applied. Some text colours were adjusted so they stay readable.' : 'Theme applied.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The theme could not be applied.')); return false; }
    finally { set({ themeBusy: false }); }
  },

  deleteSite: async (siteId) => {
    try {
      await templateSiteService.deleteSite(siteId);
      if (get().activeSiteId === siteId) {
        get().stopPolling();
        clearTimeout(textSaveTimer);
        pendingTextSaves.clear();
        savedBaselineById.clear();
        set({ activeSiteId: null, site: null, pages: [], activePageId: null, job: null, revisions: [], selectedText: null, textSaveFailure: null });
        try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      }
      await get().loadSites();
      const next = get().sites[0];
      if (next && !get().activeSiteId) await get().selectSite(next.id);
      get().flash('success', 'The site was deleted.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The site could not be deleted.')); return false; }
  },

  /* ------------------------------------------------ pages ------------------------------------------------ */

  refreshPages: async () => {
    const siteId = get().activeSiteId;
    if (!siteId) return;
    const res = await templateSiteService.getSite(siteId);
    if (get().activeSiteId !== siteId) return;
    set((state) => ({ site: res.data.site, pages: res.data.pages, activePageId: res.data.pages.some((page) => page.id === state.activePageId) ? state.activePageId : (res.data.pages[0]?.id || null) }));
    remember(get());
  },

  selectPage: (pageId) => {
    if (get().activePageId === pageId) return;
    get().setSelectedText(null);
    set({ activePageId: pageId, revisions: [], revisionPreview: null, selectedText: null, textSaveFailure: null });
    remember(get());
    const siteId = get().activeSiteId;
    if (siteId) get().loadSections(pageId); // also lets the server remember the last page
    get().loadRevisions(pageId);
  },

  addPage: async ({ name, description }) => {
    const siteId = get().activeSiteId;
    get().setBusy('addPage', true);
    try {
      const res = await templateSiteService.addPage(siteId, { name, description });
      await get().refreshPages();
      get().selectPage(res.data.page.id);
      set((state) => ({ previewKey: state.previewKey + 1 }));
      get().flash('success', `${res.data.page.name} was added at ${res.data.page.route}.`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The page could not be added.')); return false; }
    finally { get().setBusy('addPage', false); }
  },

  renamePage: async (pageId, { name, route }) => {
    const siteId = get().activeSiteId;
    try {
      await templateSiteService.updatePage(siteId, pageId, { name, ...(route ? { route } : {}) });
      await get().refreshPages();
      set((state) => ({ previewKey: state.previewKey + 1 }));
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The page could not be renamed.')); return false; }
  },

  deletePage: async (pageId) => {
    const siteId = get().activeSiteId;
    try {
      await templateSiteService.deletePage(siteId, pageId);
      const wasActive = get().activePageId === pageId;
      await get().refreshPages();
      if (wasActive) { const first = get().pages[0]; set({ activePageId: first?.id || null, revisions: [] }); remember(get()); if (first) get().loadRevisions(first.id); }
      set((state) => ({ previewKey: state.previewKey + 1 }));
      get().flash('success', 'The page was deleted and its links were removed.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The page could not be deleted.')); return false; }
  },

  reorderPages: async (orderedIds) => {
    const siteId = get().activeSiteId;
    const before = get().pages;
    const byId = new Map(before.map((page) => [page.id, page]));
    set({ pages: orderedIds.map((id, index) => ({ ...byId.get(id), order: index })) });  // optimistic
    try {
      const res = await templateSiteService.reorderPages(siteId, orderedIds);
      set({ pages: res.data.pages, previewKey: get().previewKey + 1 });
    } catch (error) {
      set({ pages: before });
      get().flash('error', apiMessage(error, 'The pages could not be reordered.'));
    }
  },

  /* ------------------------------------------------ generation ------------------------------------------------ */

  // `typed` is what the owner wrote in the box. `instruction` is what is sent (the typed text plus the page and section context the studio
  // adds), so the two differ; the box is cleared by comparing with `typed`.
  // `focusSource`: where the section the owner opened is written (component identity), so the server places it by code, not by name.
  regenerate: async (instruction, attachments = [], focusSection = '', typed = null, focusSource = null, focusSections = null) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId) return false;
    // A second click while the first request is on its way would start a second job (each request has its own key).
    if (get().busy?.regenerate) return false;
    get().setBusy('regenerate', true);
    try {
      const res = await templateSiteService.regeneratePage(siteId, pageId, { instruction, attachments, ...(focusSection ? { focusSection } : {}), ...(focusSource ? { focusSource } : {}), idempotencyKey: `regen-${pageId}-${Date.now()}` });
      set((state) => ({ lastRequest: { pageId, instruction, attachments, focusSection, focusSource, ...(Array.isArray(focusSections) && focusSections.length ? { focusSections } : {}), typed: typed === null ? null : String(typed) }, job: res.data.job, jobPageId: pageId, pages: state.pages.map((page) => (page.id === pageId ? { ...page, status: 'generating', lastError: null } : page)) }));
      get().followJob(res.data.job.id);
      set({ progressOpen: true }); // the progress dialog follows this job (the same job state the editor shows)
      return true;
    } catch (error) { if (!blockedNotice(error)) get().flash('error', apiMessage(error, 'The page could not be regenerated.')); return false; }
    finally { get().setBusy('regenerate', false); }
  },

  generateSite: async (brief, photos = []) => {
    const siteId = get().activeSiteId;
    if (get().busy?.generateSite) return false;
    get().setBusy('generateSite', true);
    try {
      const res = await templateSiteService.generateSite(siteId, { brief, photos, idempotencyKey: `gen-${siteId}-${Date.now()}` });
      set((state) => ({ job: res.data.job, jobPageId: null, site: state.site ? { ...state.site, brief: brief || state.site.brief } : state.site }));
      await get().refreshPages().catch(() => {});
      get().followJob(res.data.job.id);
      useJobNoticeStore.getState().showStarted(JOB_LABELS['site-customize'], res.data.job.estimate);
      return true;
    } catch (error) { if (!blockedNotice(error)) get().flash('error', apiMessage(error, 'The website could not be generated.')); return false; }
    finally { get().setBusy('generateSite', false); }
  },

  /** Writes one page again from the website description and the page's purpose (used for a failed page or one that needs review). */
  retryPage: async (pageId) => {
    const siteId = get().activeSiteId;
    get().setBusy(`retry:${pageId}`, true);
    try {
      const res = await templateSiteService.retryPage(siteId, pageId);
      set({ job: res.data.job, jobPageId: pageId });
      await get().refreshPages().catch(() => {});
      get().followJob(res.data.job.id);
      set({ progressOpen: true }); // the progress dialog follows this job (the same job state the editor shows)
      return true;
    } catch (error) { if (!blockedNotice(error)) get().flash('error', apiMessage(error, 'The page could not be generated again.')); return false; }
    finally { get().setBusy(`retry:${pageId}`, false); }
  },

  // The Cancel buttons open a confirmation (rendered by the studio); the job is only stopped when it is confirmed.
  cancelPrompt: false,
  openProgress: () => set({ progressOpen: true }),
  closeProgress: () => set({ progressOpen: false }),

  cancelJob: () => { if (get().job && !get().busy?.cancel) set({ cancelPrompt: true }); },
  dismissCancelPrompt: () => { if (!get().busy?.cancel) set({ cancelPrompt: false }); },
  confirmCancelJob: async () => {
    const job = get().job;
    if (!job || get().busy?.cancel) { set({ cancelPrompt: false }); return; }
    get().setBusy('cancel', true);
    try {
      const res = await templateSiteService.cancelJob(job.id);
      get().stopPolling();
      set({ job: res.data.job, cancelPrompt: false });
      await get().refreshPages().catch(() => {});
      get().loadImages?.();
      get().flash('info', 'Stopped. Your website was not changed.');
    } catch (error) {
      set({ cancelPrompt: false });
      get().flash('error', apiMessage(error, 'We couldn\'t stop it just now. If it is almost done it may finish on its own. Please check again in a moment.'));
    } finally { get().setBusy('cancel', false); }
  },

  // Image Research Preview of the running website generation. The decision is saved on the job; the poll shows the result.
  imageReviewError: null,
  decideImages: async (body) => {
    const job = get().job;
    if (!job) return { ok: false };
    set({ imageReviewError: null });
    try {
      await templateSiteService.decideImages(job.id, body);
      const res = await templateSiteService.getJob(job.id);
      if (res.data?.job) set({ job: res.data.job });
      return { ok: true };
    } catch (error) { set({ imageReviewError: apiMessage(error, 'That could not be done. Try again.') }); return { ok: false }; }
  },
  uploadReviewImage: async (file, section) => {
    const job = get().job;
    if (!job || !file) return { ok: false };
    set({ imageReviewError: null });
    try {
      await templateSiteService.uploadReviewImage(job.id, file, section);
      const res = await templateSiteService.getJob(job.id);
      if (res.data?.job) set({ job: res.data.job });
      return { ok: true };
    } catch (error) { set({ imageReviewError: apiMessage(error, 'The picture could not be uploaded.') }); return { ok: false }; }
  },

  stopPolling: () => { pollRun += 1; },

  /** Follows a job until it ends. Survives short network errors; stops for good when the job is gone or no longer yours. */
  followJob: async (firstJobId) => {
    let jobId = firstJobId;
    pollRun += 1;
    const run = pollRun;
    let failures = 0;
    let permanent = 0;
    let lastSignature = null;
    for (;;) {
      if (run !== pollRun) return;
      try {
        const res = await templateSiteService.getJob(jobId);
        if (run !== pollRun) return;
        failures = 0; permanent = 0;
        let job = res.data?.job;
        if (!job) throw new Error('The server answered without a job.');
        // An answer identical to the last one (same job, status and write time) is not stored again: the editor and the preview read the
        // whole store, and re-rendering them every poll for nothing made typing in the editor stutter during a long job.
        const held = get().job;
        if (held && held.id === job.id && held.status === job.status && held.updatedAt && held.updatedAt === job.updatedAt && held.stepName === job.stepName) job = held;
        else set({ job });
        // Whole-website generation: when another page is saved (or fails), show it: new statuses, and the preview reloads with that page.
        const signature = (job.plan || []).map((entry) => entry.state).join(',');
        if (job.type === 'site-customize' && signature !== lastSignature) {
          const savedBefore = (lastSignature || '').split(',').filter((value) => value === 'completed').length;
          lastSignature = signature;
          await get().refreshPages().catch(() => {});
          refreshCredits(); // pages are charged as they are saved
          if ((job.plan || []).filter((entry) => entry.state === 'completed').length > savedBefore) {
            set((state) => ({ previewKey: state.previewKey + 1 }));
            const pageId = get().activePageId;
            if (pageId) { get().loadRevisions(pageId); get().loadSections(pageId); }
          }
        }
        if (TERMINAL.includes(job.status)) {
          // Content added from a document is written in parts: when a part is saved, the next one is followed (the page shows each part as it lands).
          if (job.status === 'completed' && job.queue && job.queue.index + 1 < job.queue.total) {
            let current = job;
            for (let wait = 0; wait < 20 && !current.queue.nextJobId && !current.queue.error && current.queue.index + 1 < current.queue.total; wait += 1) {
              await new Promise((resolve) => setTimeout(resolve, 1000));
              if (run !== pollRun) return;
              current = (await templateSiteService.getJob(jobId)).data?.job || current;
            }
            if (current.queue.nextJobId) {
              await get().refreshPages().catch(() => {});
              set((state) => ({ previewKey: state.previewKey + 1, documentUpdate: state.documentUpdate ? { ...state.documentUpdate, jobId: current.queue.nextJobId } : state.documentUpdate }));
              const pageId = get().activePageId;
              if (pageId) { get().loadRevisions(pageId); get().loadSections(pageId); }
              jobId = current.queue.nextJobId;
              continue;
            }
            if (current.queue.error) get().flash('error', current.queue.error);
            job = current;
            set({ job: current });
          }
          await get().jobFinished(job);
          return;
        }
        set((state) => (job.pageId ? { pages: state.pages.map((page) => (page.id === job.pageId && page.status !== 'generating' ? { ...page, status: 'generating' } : page)) } : {}));
      } catch (error) {
        if (run !== pollRun) return;
        failures += 1;
        if ([401, 403, 404].includes(error?.response?.status)) permanent += 1;
        if (permanent >= 2) { get().flash('error', 'This generation can no longer be followed (it no longer exists or is not yours).'); set({ job: null }); await get().refreshPages().catch(() => {}); return; }
        if (failures >= 12) { get().flash('error', 'Lost contact with the server. Refresh the page to see how the generation ended.'); return; }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 1500 * (failures + 1))));
    }
  },

  jobFinished: async (job) => {
    refreshCredits();
    await get().refreshPages().catch(() => {});
    if (job.status === 'completed') {
      // The instruction is cleared only now, after the backend confirmed the page was saved, and only for the page the job belonged to:
      // the text must still be exactly what was submitted (a different or edited text on that page is the user's new work).
      if (job.type === 'page-regenerate' && job.pageId) {
        // A saved single-page edit: from now on "Generate Entire Website" is hidden for this site.
        const edited = { ...get().editedPageIds, [job.pageId]: true };
        try { localStorage.setItem(`veave_edited_pages_${get().activeSiteId}`, JSON.stringify(edited)); } catch {}
        set({ editedPageIds: edited });
        // What was typed is recognised from the job itself (not from memory), so it also works after a reload or when the job was
        // already running when the page was opened.
        set((state) => {
          const draft = typedOfDraft(state.drafts[job.pageId]);
          const remembered = state.lastRequest?.pageId === job.pageId && state.lastRequest?.typed ? typedOfDraft(state.lastRequest.typed) : null;
          return draft && (draft === typedPartOf(job.instruction) || draft === remembered) ? { drafts: { ...state.drafts, [job.pageId]: '' } } : {};
        });
      }
      set((state) => ({ previewKey: state.previewKey + 1 }));
      // Other pages this change left with a broken link or picture are marked "Needs review" by the server: the page list is read again.
      if (job.result?.flaggedPages?.length) { const names = job.result.flaggedPages.map((item) => item.name).join(', '); get().refreshPages().catch(() => {}); setTimeout(() => get().flash('info', `This change left a broken link or picture on: ${names}. They are marked "Needs review" in the page list; edit them later.`), 600); }
      const pageId = job.pageId || get().activePageId;
      if (pageId && pageId === get().activePageId) { get().loadRevisions(pageId); get().loadSections(pageId); }
      get().loadImages();
      // Saved is not the same as done: when the final check found a requirement unmet, the owner is told exactly that (never "saved" alone).
      if (job.pageId && job.outcome && job.outcome.state && job.outcome.state !== 'COMPLETED') get().flash('info', String(job.outcome.summary || 'The page was saved, but not everything you asked for was done.').slice(0, 600));
      else if (job.pageId) { const part = String(get().lastRequest?.pageId === job.pageId ? get().lastRequest.focusSection || '' : '').trim(); const unverified = job.result?.validation?.functional?.status === 'unverified'; if (unverified) get().flash('info', 'Saved, but the new behaviour could not be tested automatically. Please try it in the preview.'); else get().flash('success', part ? `The section “${part}” was updated and saved.` : 'The page was regenerated and saved.'); }
      else if (job.result?.needsAttention) get().flash('info', `Website generated: ${job.result.completed} of ${job.result.total} pages are ready. ${job.result.needsAttention} need${job.result.needsAttention === 1 ? 's' : ''} attention${job.result.images && (job.result.images.failed || job.result.images.skipped) ? ` (${job.result.images.failed + job.result.images.skipped} picture${job.result.images.failed + job.result.images.skipped === 1 ? '' : 's'} could not be made)` : ''}.`);
      else get().flash('success', `Your website is ready: all ${job.result?.total || ''} pages were generated.`.replace('all  pages', 'all pages'));
    } else if (job.status === 'failed') {
      get().flash('error', job.error || 'The generation failed. The page was not changed.');
    }
  },

  /* ------------------------------------------------ revisions ------------------------------------------------ */

  loadRevisions: async (pageId) => {
    const siteId = get().activeSiteId;
    if (!siteId || !pageId) return;
    set({ revisionsLoading: true });
    try {
      const res = await templateSiteService.listRevisions(siteId, pageId);
      if (get().activePageId === pageId) set({ revisions: res.data.revisions, revisionsLoading: false });
    } catch { if (get().activePageId === pageId) set({ revisionsLoading: false }); }
  },

  // Reads the sections of ONE page. Safe to call often: a second call for the same page while one is running shares it, a slow answer
  // for a page the user already left cannot overwrite a newer one, and a failure is kept (with a retry) instead of being hidden.
  loadSections: (pageId) => {
    const siteId = get().activeSiteId;
    if (!siteId || !pageId) return Promise.resolve();
    const key = `${siteId}:${pageId}`;
    if (sectionRequests.has(key)) return sectionRequests.get(key);
    const ticket = ++sectionTicket;
    sectionTickets.set(key, ticket);
    set((state) => ({ sectionsLoading: true, sectionsError: { ...state.sectionsError, [pageId]: null } }));
    const request = (async () => {
      try {
        const res = await templateSiteService.getPage(siteId, pageId);
        if (get().activeSiteId !== siteId || sectionTickets.get(key) !== ticket) return;
        const sections = normalizeSections(res.data.page?.sectionList || res.data.page?.sections || []);
        const chrome = res.data.page?.chrome && typeof res.data.page.chrome === 'object' ? res.data.page.chrome : null;
        set((state) => ({ pageSections: { ...state.pageSections, [pageId]: sections }, pageChrome: { ...state.pageChrome, [pageId]: chrome } }));
      } catch (error) {
        if (get().activeSiteId !== siteId || sectionTickets.get(key) !== ticket) return;
        set((state) => ({ sectionsError: { ...state.sectionsError, [pageId]: apiMessage(error, 'The sections could not be read.') }, pageSections: { ...state.pageSections, [pageId]: state.pageSections[pageId] ?? null } }));
      } finally {
        sectionRequests.delete(key);
        if (get().activeSiteId === siteId) set({ sectionsLoading: sectionRequests.size > 0 });
      }
    })();
    sectionRequests.set(key, request);
    return request;
  },

  /** Takes one section out of the page's code straight away (no AI, no credits). */
  removeSection: async (sectionId) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId || get().busy[`section:${sectionId}`]) return false;
    get().setBusy(`section:${sectionId}`, true);
    try {
      const res = await templateSiteService.removeSection(siteId, pageId, sectionId);
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      await get().loadSections(pageId);
      get().loadRevisions(pageId);
      get().flash('success', res.data.name ? `The section “${res.data.name}” was removed.` : 'The section was removed.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The section could not be removed.')); return false; }
    finally { get().setBusy(`section:${sectionId}`, false); }
  },

  /** Adds a prebuilt image section after `afterSectionId` (the end of the page when null) straight away (no AI, no credits). */
  addImageSection: async (layoutId, afterSectionId = null, ai = true) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !layoutId) return false;
    try {
      const res = await templateSiteService.addImageSection(siteId, pageId, layoutId, afterSectionId, ai);
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      await get().loadSections(pageId);
      get().loadRevisions(pageId);
      const { generated = 0, fromLibrary = 0, failed = 0, reason = '' } = res.data || {};
      get().loadImages?.();
      get().flash(failed ? 'info' : 'success', `The image section was added${generated ? ` with ${generated} AI picture${generated === 1 ? '' : 's'}` : ''}${fromLibrary ? `${generated ? ' and' : ' with'} ${fromLibrary} from your library` : ''}.${failed ? ` ${failed} place${failed === 1 ? '' : 's'} show a placeholder scene${reason ? ` (${reason})` : ''}.` : ''} Click any picture in the preview to replace it.`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The image section could not be added.')); return false; }
  },

  /** Adds a library template (any category) after `afterSectionId` (the end of the page when null). AI only when `ai` is true. */
  addLibrarySection: async (templateId, afterSectionId = null, ai = false) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !templateId) return false;
    try {
      const res = await templateSiteService.addLibrarySection(siteId, pageId, templateId, afterSectionId, ai);
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      await get().loadSections(pageId);
      get().loadRevisions(pageId);
      get().loadImages?.();
      const { name = 'The section', generated = 0, fromLibrary = 0, failed = 0, reason = '', textReason = '', textAdapted = false, fromSite = 0, sample = false, textFailed = false } = res.data || {};
      const used = [fromSite ? 'your own content' : '', fromLibrary ? `${fromLibrary} photo${fromLibrary === 1 ? '' : 's'} from your library` : '', generated ? `${generated} AI picture${generated === 1 ? '' : 's'}` : '', textAdapted ? 'text adapted by AI' : ''].filter(Boolean);
      const notes = [failed ? `${failed} picture${failed === 1 ? '' : 's'} could not be made${reason ? ` (${reason})` : ''} and show a painted picture` : '', textFailed ? `the text could not be adapted${textReason ? ` (${textReason})` : ''}` : ''].filter(Boolean);
      get().flash(failed || textFailed ? 'info' : 'success', `${name} was added${used.length ? ` using ${used.join(', ')}` : ''}.${notes.length ? ` ${notes.join('; ')}.` : ''}${sample ? ' It shows sample text: click any text to write your own, and any picture to replace it.' : ''}`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The section could not be added.')); return false; }
  },

  /** Moves an image section to another layout, keeping its pictures. */
  changeImageLayout: async (sectionId, layoutId, convert = false) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId || !layoutId) return false;
    try {
      const res = await templateSiteService.changeImageLayout(siteId, pageId, sectionId, layoutId, convert);
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      await get().loadSections(pageId);
      get().loadRevisions(pageId);
      const { placeholders = 0, extra = 0, droppedWords = 0 } = res.data || {};
      const note = [placeholders ? `${placeholders} place${placeholders === 1 ? '' : 's'} need a picture` : '', extra ? `${extra} extra picture${extra === 1 ? ' is' : 's are'} kept in a row below` : ''].filter(Boolean).join('; ');
      get().flash('success', `The layout was changed. All your pictures were kept${note ? `: ${note}.` : '.'}${droppedWords ? ` ${droppedWords} words of other text were not part of the gallery; use Version history to get them back.` : ''}`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The layout could not be changed.')); return false; }
  },

  /** What a section holds and which layouts suit it, for the layout picker: { supported, reason?, family, families, records, current, shared, ... }. */
  inspectSectionLayout: async (sectionId, family = null) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId) return { supported: false, reason: 'Choose a section first.' };
    try { const res = await templateSiteService.inspectSectionLayout(siteId, pageId, sectionId, family); return res.data; }
    catch (error) { return { supported: false, reason: apiMessage(error, 'The section could not be read.'), failed: true }; }
  },

  /** Moves any existing section to another layout template with its own pictures and texts (no AI). Returns { ok, shared?, error? }. */
  applySectionLayout: async (sectionId, layoutId, acceptShared = false) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId || !layoutId) return { ok: false, error: 'Choose a section and a layout.' };
    try {
      const res = await templateSiteService.applySectionLayout(siteId, pageId, sectionId, layoutId, acceptShared);
      set((state) => ({ previewKey: state.previewKey + 1, selectedText: null }));
      await get().loadSections(pageId);
      get().loadRevisions(pageId);
      const kept = res.data?.kept;
      get().flash('success', `The layout was changed.${kept ? ` All ${kept} ${kept === 1 ? 'item was' : 'items were'} kept with their pictures and texts.` : ''} Click any picture in the preview to replace it.`);
      return { ok: true };
    } catch (error) {
      const body = error?.response?.data?.error || error?.response?.data || {};
      if (error?.response?.status === 409 && body.code === 'SHARED_COMPONENT') return { ok: false, shared: body.details?.files || [], error: apiMessage(error, 'This section is shared.') };
      return { ok: false, error: apiMessage(error, 'The layout could not be changed.') };
    }
  },

  /** The pictures, videos and YouTube videos that are behind one section now: [{ kind, path | youtubeId, overlay }]. */
  getSectionBackground: async (sectionId) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId) return [];
    try { const res = await templateSiteService.getSectionBackground(siteId, pageId, sectionId); return res.data?.items || []; } catch { return []; }
  },

  /** Puts a picture, video or YouTube video (or a list of them, shown one after the other) behind one section straight away (no AI, no credits); null or [] takes them away. Returns { ok, error }. */
  setSectionBackground: async (sectionId, media) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId || !sectionId) return { ok: false, error: 'Choose the section first.' };
    try {
      const one = (item) => (item.kind === 'youtube' ? { kind: 'youtube', youtubeId: item.youtubeId, overlay: item.overlay } : { kind: item.kind === 'video' ? 'video' : 'image', path: item.path, overlay: item.overlay || 'none' });
      const payload = !media ? null : Array.isArray(media) ? media.map(one) : one(media);
      await templateSiteService.setSectionBackground(siteId, pageId, sectionId, payload);
      set((state) => ({ previewKey: state.previewKey + 1 }));
      get().loadRevisions(pageId);
      return { ok: true };
    } catch (error) { return { ok: false, error: apiMessage(error, 'The background could not be applied.') }; }
  },

  /** Opens a section in the editor with this background shown behind it as a preview. Nothing is saved: that is the Save of the editor. */
  backgroundDraft: null, // { sectionId, media, at }: waiting for the editor of that section to open
  previewSectionBackground: (section, media) => {
    const list = get().pageSections[get().activePageId];
    const index = Array.isArray(list) ? list.findIndex((item) => item.id === section.id) : -1;
    set({ backgroundDraft: { sectionId: section.id, media, at: Date.now() } });
    window.dispatchEvent(new CustomEvent('studio-section-action', { detail: { type: 'studio-section-open', domId: section.domId || '', name: section.name || '', index, total: Array.isArray(list) ? list.length : 0 } }));
  },
  /** The background waiting for this section, once (a request the editor never answered is dropped after half a minute). */
  takeBackgroundDraft: (sectionId) => {
    const draft = get().backgroundDraft;
    if (!draft) return null;
    set({ backgroundDraft: null });
    return draft.sectionId === sectionId && Date.now() - draft.at < 30000 ? draft.media : null;
  },

  /** Shows an older revision in the preview (read-only; nothing is saved). */
  previewRevision: async (number) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    if (!siteId || !pageId) return;
    set({ revisionPreview: { number, status: 'loading', html: '', token: null, route: '/', error: null } });
    try {
      const res = await templateSiteService.previewRevision(siteId, pageId, number);
      if (get().activePageId !== pageId || get().revisionPreview?.number !== number) return;
      const { html, token, route } = res.data.preview;
      set({ revisionPreview: { number, status: 'ready', html, token, route, error: null } });
    } catch (error) {
      if (get().revisionPreview?.number !== number) return;
      set({ revisionPreview: { number, status: 'error', html: '', token: null, route: '/', error: apiMessage(error, 'This revision could not be previewed.') } });
    }
  },
  closeRevisionPreview: () => set({ revisionPreview: null }),

  restoreRevision: async (number) => {
    const { activeSiteId: siteId, activePageId: pageId } = get();
    get().setBusy('restore', true);
    try {
      const res = await templateSiteService.restoreRevision(siteId, pageId, number);
      await get().refreshPages();
      await get().loadRevisions(pageId);
      set((state) => ({ previewKey: state.previewKey + 1, revisionPreview: null }));
      get().flash('success', res.data.unchanged ? `Revision ${number} is already what the page shows.` : `Revision ${number} was restored.`);
    } catch (error) { get().flash('error', apiMessage(error, 'The revision could not be restored.')); }
    finally { get().setBusy('restore', false); }
  },
  /* ------------------------------------------------ website versions, branches, comparison ------------------------------------------------ */

  openVersions: () => { set({ versionsOpen: true }); get().loadVersionHistory(get().versionHistory.filter); get().loadBranches(); },
  closeVersions: () => set({ versionsOpen: false, compareState: null }),

  loadVersionHistory: async (filter = 'all') => {
    const siteId = get().activeSiteId;
    if (!siteId) return;
    set((state) => ({ versionHistory: { ...state.versionHistory, filter, loading: true, error: null } }));
    try {
      const [history, list] = await Promise.all([templateSiteService.history(siteId, filter), templateSiteService.listVersions(siteId, 'all')]);
      if (get().activeSiteId !== siteId) return;
      set({ versionHistory: { entries: history.data.entries, versions: list.data.versions, dirty: list.data.dirty, loaded: true, loading: false, error: null, filter } });
    } catch (error) {
      if (get().activeSiteId === siteId) set((state) => ({ versionHistory: { ...state.versionHistory, loading: false, loaded: true, error: apiMessage(error, 'The version history could not be loaded.') } }));
    }
  },

  loadBranches: async () => {
    const siteId = get().activeSiteId;
    if (!siteId || get().site?.branchOf) { set({ branches: [] }); return; }
    try { const res = await templateSiteService.listBranches(siteId); if (get().activeSiteId === siteId) set({ branches: res.data.branches }); } catch { /* the list is optional */ }
  },

  /** Saves the website as it is now as a named version (always a new one, so it is a deliberate checkpoint). */
  saveVersion: async ({ name, description, protected: protect }) => {
    const siteId = get().activeSiteId;
    get().setBusy('saveVersion', true);
    try {
      await templateSiteService.saveVersion(siteId, { name, description, protected: protect });
      await get().loadVersionHistory(get().versionHistory.filter);
      get().flash('success', 'The version was saved.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The version could not be saved.')); return false; }
    finally { get().setBusy('saveVersion', false); }
  },

  updateVersion: async (versionId, patch) => {
    try { await templateSiteService.updateVersion(get().activeSiteId, versionId, patch); await get().loadVersionHistory(get().versionHistory.filter); return true; }
    catch (error) { get().flash('error', apiMessage(error, 'The version could not be updated.')); return false; }
  },

  deleteVersion: async (versionId) => {
    get().setBusy(`version:${versionId}`, true);
    try { await templateSiteService.deleteVersion(get().activeSiteId, versionId); await get().loadVersionHistory(get().versionHistory.filter); get().flash('success', 'The version was deleted.'); return true; }
    catch (error) { get().flash('error', apiMessage(error, 'The version could not be deleted.')); return false; }
    finally { get().setBusy(`version:${versionId}`, false); }
  },

  verifyVersion: async (versionId) => {
    try { return (await templateSiteService.verifyVersion(get().activeSiteId, versionId)).data; }
    catch (error) { get().flash('error', apiMessage(error, 'The version could not be checked.')); return null; }
  },

  /** Brings an earlier website version back. Nothing is deleted: the restore is saved as a new version. */
  restoreVersion: async (versionId) => {
    const siteId = get().activeSiteId;
    get().setBusy(`version:${versionId}`, true);
    try {
      const res = await templateSiteService.restoreVersion(siteId, versionId);
      set({ revisionPreview: null });
      await get().refreshPages();
      const pageId = get().activePageId;
      if (pageId) { get().loadRevisions(pageId); get().loadSections(pageId); }
      get().loadImages();
      set((state) => ({ previewKey: state.previewKey + 1 }));
      await get().loadVersionHistory(get().versionHistory.filter);
      get().flash(res.data.unchanged ? 'info' : 'success', res.data.unchanged ? 'The website already is exactly that version.' : `Version ${res.data.restoredFrom.number} was restored. Your newer versions are kept.`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The version could not be restored. Your website was not changed.')); return false; }
    finally { get().setBusy(`version:${versionId}`, false); }
  },

  /** Shows a saved version in the preview (read-only; nothing is changed). */
  previewVersion: async (versionId, label = '') => {
    const siteId = get().activeSiteId;
    set({ revisionPreview: { kind: 'version', versionId, number: label || 'version', label, status: 'loading', html: '', token: null, route: '/', error: null } });
    try {
      const res = await templateSiteService.previewVersion(siteId, versionId);
      if (get().revisionPreview?.versionId !== versionId) return;
      const { html, token, route, number, name } = res.data.preview;
      set({ revisionPreview: { kind: 'version', versionId, number, label: name, status: 'ready', html, token, route, error: null } });
    } catch (error) {
      if (get().revisionPreview?.versionId !== versionId) return;
      set({ revisionPreview: { kind: 'version', versionId, number: label, label, status: 'error', html: '', token: null, route: '/', error: apiMessage(error, 'This version could not be previewed.') } });
    }
  },

  /** a and b: { siteId, id } where id is a version id or 'current'. */
  compareVersions: async (a, b) => {
    set({ compareState: { status: 'loading', comparison: null, error: null, mode: 'site' } });
    try {
      const res = await templateSiteService.compareVersions(a.siteId, { a: a.id, b: b.id, aSite: a.siteId, bSite: b.siteId });
      set({ compareState: { status: 'ready', comparison: res.data.comparison, error: null, mode: 'site' } });
    } catch (error) { set({ compareState: { status: 'error', comparison: null, error: apiMessage(error, 'The versions could not be compared.'), mode: 'site' } }); }
  },

  comparePage: async (pageId, number) => {
    set({ compareState: { status: 'loading', comparison: null, error: null, mode: 'page' } });
    try {
      const res = await templateSiteService.comparePageRevision(get().activeSiteId, pageId, number);
      set({ compareState: { status: 'ready', comparison: res.data.comparison, error: null, mode: 'page' } });
    } catch (error) { set({ compareState: { status: 'error', comparison: null, error: apiMessage(error, 'The revision could not be compared.'), mode: 'page' } }); }
  },
  closeCompare: () => set({ compareState: null }),

  /** Restores one page to an earlier revision of that page (the page-level history). */
  restorePageRevision: async (pageId, number) => {
    const siteId = get().activeSiteId;
    get().setBusy('restore', true);
    try {
      const res = await templateSiteService.restoreRevision(siteId, pageId, number);
      await get().refreshPages();
      if (get().activePageId === pageId) get().loadRevisions(pageId);
      set((state) => ({ previewKey: state.previewKey + 1 }));
      await get().loadVersionHistory(get().versionHistory.filter);
      get().flash('success', res.data.unchanged ? `Revision ${number} is already what the page shows.` : `Revision ${number} was restored.`);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The revision could not be restored.')); return false; }
    finally { get().setBusy('restore', false); }
  },

  createBranch: async (versionId, name) => {
    const siteId = get().activeSiteId;
    get().setBusy('branch', true);
    try {
      const res = await templateSiteService.createBranch(siteId, versionId, name);
      await get().loadSites();
      await get().loadBranches();
      get().flash('success', `The branch "${name}" was created. Main stays unchanged while you edit it.`);
      return res.data.site;
    } catch (error) { get().flash('error', apiMessage(error, 'The branch could not be created.')); return null; }
    finally { get().setBusy('branch', false); }
  },

  promoteBranch: async (branchSiteId) => {
    get().setBusy('promote', true);
    try {
      const res = await templateSiteService.promoteBranch(branchSiteId);
      await get().loadSites();
      get().flash(res.data.unchanged ? 'info' : 'success', res.data.unchanged ? 'Main already matches this branch.' : 'The branch was promoted. Main has a new version; its older versions are kept.');
      return res.data.mainSiteId;
    } catch (error) { get().flash('error', apiMessage(error, 'The branch could not be promoted.')); return null; }
    finally { get().setBusy('promote', false); }
  },

  /* ------------------------------------------------ pictures ------------------------------------------------ */

  loadImages: async () => {
    const siteId = get().activeSiteId;
    if (!siteId) return;
    try {
      const res = await templateSiteService.listImages(siteId);
      if (get().activeSiteId !== siteId) return;
      set((state) => {
        // A picture removed in the meantime cannot stay selected.
        const ids = new Set(res.data.images.map((image) => image.id));
        const selection = Object.fromEntries(Object.entries(state.selection).map(([pageId, chosen]) => [pageId, Object.fromEntries(Object.entries(chosen).filter(([id]) => ids.has(id)))]));
        return { images: res.data.images, imagesLoaded: true, imagesError: null, selection };
      });
    } catch (error) {
      if (get().activeSiteId === siteId) set({ imagesError: apiMessage(error, 'The pictures could not be loaded.'), imagesLoaded: true });
    }
  },

  /** Checks the chosen files, queues them and uploads them one after another (several at once would race on the site's files). */
  // PDF and PowerPoint files do not go to the photo library: they open the document review (a document is read first, nothing is
  // added to the website until the owner has chosen what to use).
  uploadFiles: (fileList, { autoPlace = false } = {}) => {
    const siteId = get().activeSiteId;
    const all = Array.from(fileList || []);
    const documents = all.filter(isDocumentFile);
    if (documents.length) { get().openDocumentFromFile(documents[0]); if (documents.length > 1) get().flash('info', 'Documents are added one at a time. The first one was opened.'); }
    const files = all.filter((file) => !isDocumentFile(file));
    if (!siteId || !files.length) return;
    const known = new Set(get().uploads.filter((item) => item.status === 'queued' || item.status === 'uploading').map((item) => item.key));
    const added = [];
    let skipped = 0;
    for (const file of files) {
      const key = fileKey(file);
      if (known.has(key)) { skipped += 1; continue; }      // the same file picked twice
      known.add(key);
      const problem = validatePhotoFile(file, { allowVideo: true });
      // The page is fixed when the file is chosen: a photo uploaded while the user moves to another page still belongs to the first one.
      added.push({ key, id: `${key}:${Date.now()}`, file, name: file.name, size: file.size, preview: problem || isVideoFile(file) ? '' : URL.createObjectURL(file), video: isVideoFile(file), status: problem ? 'error' : 'queued', progress: 0, error: problem, invalid: Boolean(problem), pageId: get().activePageId, imageId: null, reused: false, autoPlace });
    }
    if (skipped) get().flash('info', skipped === 1 ? 'That picture is already being uploaded.' : `${skipped} pictures were already being uploaded.`);
    if (!added.length) return;
    set((state) => ({ uploads: [...state.uploads.filter((item) => !added.some((entry) => entry.key === item.key)), ...added] }));
    get().runUploads(siteId);
  },

  // A picture added from the web is placed by the AI (the section it suits, a size for its shape, and the words that go with it).
  autoPlace: true,
  setAutoPlace: (value) => set({ autoPlace: Boolean(value) }),
  placePhotoWithAI: async (imageId, pageId = null) => {
    const target = pageId || get().activePageId;
    const image = get().images.find((item) => item.id === imageId);
    if (!target || !image || image.kind === 'video') return false;
    if (get().busy?.regenerate) { get().flash('info', 'Picture saved. Ask the AI to place it when the current update is finished.'); return false; }
    if (get().activePageId !== target) return false;
    const instruction = '[AUTO-PLACE PHOTO] Add the attached photo to this page. Choose the section it suits best (or add a new section for it), choose a picture size that suits its shape, and write the heading and text that go with it. Use the photo exactly as attached; do not generate or replace any picture.';
    get().flash('info', 'Picture saved. The AI is choosing where it fits and writing the content.');
    return get().regenerate(instruction, [{ path: image.path, placement: '', note: '' }], '');
  },

  /** A picture from a web address (copied from Google Images, for example): stored on the server and attached to the open page. */
  addPhotoFromUrl: async (url, { place = true } = {}) => {
    const siteId = get().activeSiteId;
    const pageId = get().activePageId;
    if (!siteId) return false;
    try {
      const res = await templateSiteService.uploadPhotoFromUrl(siteId, String(url).trim(), { pageId });
      const photo = res.data.photo;
      set((state) => ({ images: state.images.some((image) => image.id === photo.id) ? state.images.map((image) => (image.id === photo.id ? { ...image, ...photo } : image)) : [photo, ...state.images] }));
      if (pageId) get().toggleImage(photo.id, true, pageId);
      if (photo.reused) get().flash('info', 'That picture is already in the library.');
      else if (place && get().autoPlace && pageId) await get().placePhotoWithAI(photo.id);
      else get().flash('info', 'Picture saved and added to this page.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'That picture could not be added.')); return false; }
  },

  /* ---- documents (PDF, PowerPoint) ---- */
  // The open document review: { docId, uploading, progress, name, error } or null.
  documentReview: null,
  closeDocumentReview: () => set({ documentReview: null }),
  openDocument: (docId) => set({ documentReview: { docId, uploading: false, progress: 1, name: '', error: null } }),
  // `scan`: the file is a picture of a document (its text is read), not a photo for the website.
  openDocumentFromFile: async (file, { scan = false } = {}) => {
    const siteId = get().activeSiteId;
    if (!siteId) return;
    const problem = validateDocumentFile(file, { scan });
    if (problem) { get().flash('error', problem); return; }
    set({ documentReview: { docId: null, uploading: true, progress: 0, name: file.name, error: null } });
    try {
      const res = await templateSiteService.uploadDocument(siteId, file, { onProgress: (progress) => set((state) => (state.documentReview?.uploading ? { documentReview: { ...state.documentReview, progress } } : {})) });
      if (!get().documentReview) return; // closed while uploading
      set({ documentReview: { docId: res.data.document.id, uploading: false, progress: 1, name: file.name, error: null } });
    } catch (error) {
      if (get().documentReview?.uploading) set({ documentReview: { docId: null, uploading: false, progress: 0, name: file.name, error: apiMessage(error, 'The document could not be uploaded.'), file, scan } });
    }
  },
  // A web address: a page or a whole site (several pages), or a link to a document. Read in the background like an uploaded file.
  openDocumentFromUrl: async (url, options = {}) => {
    const siteId = get().activeSiteId;
    if (!siteId) return false;
    set({ documentReview: { docId: null, uploading: true, progress: 0, name: url, error: null, fetching: true } });
    try {
      const res = await templateSiteService.createDocumentFromUrl(siteId, { url, ...options });
      if (!get().documentReview) return true;
      set({ documentReview: { docId: res.data.document.id, uploading: false, progress: 1, name: url, error: null } });
      return true;
    } catch (error) {
      if (get().documentReview) set({ documentReview: { docId: null, uploading: false, progress: 0, name: url, error: apiMessage(error, 'That address could not be read.'), retryUrl: { url, options } } });
      return false;
    }
  },
  // Documents (PDF, Word, PowerPoint, Excel, Google Docs) behind Google Drive links in the instruction: public links need no Google sign-in.
  openDocumentsFromDrive: async (text, fileIds = null, { quiet = false } = {}) => {
    const siteId = get().activeSiteId;
    if (!siteId) return null;
    if (!quiet) set({ documentReview: { docId: null, uploading: true, progress: 0, name: 'Google Drive', error: null, fetching: true } });
    try {
      const res = await templateSiteService.importDriveDocuments(siteId, text, fileIds);
      const { imported = [], problems = [] } = res.data;
      if (!imported.length) { set({ documentReview: null }); get().flash('error', problems[0]?.message || 'No document could be imported from that link.'); return res.data; }
      if (!quiet) set({ documentReview: { docId: imported[0].id, uploading: false, progress: 1, name: imported[0].name, error: null } });
      get().flash(problems.length ? 'info' : 'success', `${imported.length} document${imported.length === 1 ? '' : 's'} from Google Drive added to your documents${imported.length > 1 ? ' (the first one is open)' : ''}.${problems.length ? ` ${problems.length} could not be imported: ${problems[0].message}` : ''}`);
      return res.data;
    } catch (error) {
      set({ documentReview: null });
      get().flash('error', apiMessage(error, 'The documents could not be imported from Google Drive.'));
      return null;
    }
  },
  // The owner's selection from a document goes to the page writer; the website is saved by that job, and can be undone from the review banner.
  documentUpdate: null, // { jobId, pageId, documentName, baseVersionId, status: 'running' | 'review' | 'kept' | 'undone' }
  integrateDocument: async (docId, { itemIds, pageId, note = '', sectionNumber = null, sectionName = '', sectionMode = '', mode = 'auto' }) => {
    const siteId = get().activeSiteId;
    if (!siteId || !pageId) return false;
    if (get().busy?.regenerate) return false;
    get().setBusy('regenerate', true);
    try {
      const res = await templateSiteService.integrateDocument(siteId, docId, { itemIds, pageId, note, ...(sectionNumber ? { sectionNumber, sectionName } : {}), ...(sectionMode ? { sectionMode } : {}), ...(mode && mode !== 'auto' ? { mode } : {}), idempotencyKey: `doc-${docId}-${pageId}-${Date.now()}` });
      const job = res.data.job;
      if (res.data.droppedDuplicates) get().flash('info', `${res.data.droppedDuplicates} repeated picture${res.data.droppedDuplicates === 1 ? ' was' : 's were'} left out: each picture is used once.`);
      else if (res.data.mode === 'replace') get().flash('info', 'Rewriting the page from the selected content.');
      set((state) => ({ activePageId: pageId, job, jobPageId: pageId, lastRequest: { pageId, instruction: job.instruction, attachments: [], focusSection: '', focusSource: null, typed: null }, documentUpdate: { jobId: job.id, pageId, documentName: job.sourceDocument?.name || '', baseVersionId: job.baseVersionId, status: 'running' }, pages: state.pages.map((page) => (page.id === pageId ? { ...page, status: 'generating', lastError: null } : page)) }));
      get().loadImages?.();
      get().followJob(job.id);
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The selected content could not be added.')); return false; }
    finally { get().setBusy('regenerate', false); }
  },
  keepDocumentUpdate: () => set((state) => (state.documentUpdate ? { documentUpdate: { ...state.documentUpdate, status: 'kept' } } : {})),
  undoDocumentUpdate: async () => {
    const update = get().documentUpdate;
    if (!update?.baseVersionId) return false;
    const done = await get().restoreVersion(update.baseVersionId);
    if (done) set({ documentUpdate: { ...update, status: 'undone' } });
    return done;
  },

  runUploads: async (siteId) => {
    if (uploadRun) return;
    uploadRun = siteId;
    const patch = (id, change) => set((state) => ({ uploads: state.uploads.map((item) => (item.id === id ? { ...item, ...change } : item)) }));
    const send = (next) => {
      uploadAbort = new AbortController();
      return templateSiteService.uploadPhoto(siteId, next.file, { pageId: next.pageId, signal: uploadAbort.signal, onProgress: (value) => patch(next.id, { progress: value }) });
    };
    try {
      for (;;) {
        if (get().activeSiteId !== siteId) break;
        const next = get().uploads.find((item) => item.status === 'queued');
        if (!next) break;
        patch(next.id, { status: 'uploading', progress: 0, error: null });
        try {
          let res;
          try { res = await send(next); }
          catch (error) {
            if (!isNetworkFailure(error)) throw error;
            // A dropped connection is retried once on its own before the user is asked to do anything.
            patch(next.id, { progress: 0 });
            await new Promise((resolve) => setTimeout(resolve, 1500));
            res = await send(next);
          }
          if (get().activeSiteId !== siteId) break;
          const photo = res.data.photo;
          set((state) => ({ images: state.images.some((image) => image.id === photo.id) ? state.images.map((image) => (image.id === photo.id ? { ...image, ...photo } : image)) : [photo, ...state.images] }));
          // A picture that is already in the library is not an error: nothing new was stored, and it is attached to the page it was added from.
          patch(next.id, { status: 'done', progress: 1, imageId: photo.id, reused: Boolean(photo.reused || res.data.reused) });
          if (next.pageId) get().toggleImage(photo.id, true, next.pageId);
          if (next.autoPlace && get().autoPlace && !photo.reused && !res.data.reused && next.pageId) get().placePhotoWithAI(photo.id, next.pageId);
        } catch (error) {
          if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError') { patch(next.id, { status: 'error', error: 'The upload was cancelled.', progress: 0 }); continue; }
          patch(next.id, { status: 'error', progress: 0, error: error?.response?.status === 429 ? 'Too many uploads at once. Wait a moment and try again.' : apiMessage(error, 'The upload failed. Check your connection and try again.'), invalid: error?.response?.status === 400 || error?.response?.status === 413 });
        }
      }
    } finally { uploadRun = null; uploadAbort = null; }
    // Anything still waiting (for example after the site changed) is started again instead of being left "queued" for ever.
    if (get().activeSiteId === siteId && get().uploads.some((item) => item.status === 'queued')) { get().runUploads(siteId); return; }
    get().loadImages();
    // Descriptions are written a few seconds after the upload; pick them up.
    get().watchCaptions();
  },

  retryUpload: (id) => { set((state) => ({ uploads: state.uploads.map((item) => (item.id === id && item.file ? { ...item, status: 'queued', error: null, progress: 0 } : item)) })); const siteId = get().activeSiteId; if (siteId) get().runUploads(siteId); },
  dismissUpload: (id) => set((state) => { const gone = state.uploads.find((item) => item.id === id); if (gone?.status === 'uploading') uploadAbort?.abort(); if (gone?.preview) URL.revokeObjectURL(gone.preview); return { uploads: state.uploads.filter((item) => item.id !== id) }; }),
  clearFinishedUploads: () => set((state) => { state.uploads.filter((item) => item.status === 'done').forEach((item) => item.preview && URL.revokeObjectURL(item.preview)); return { uploads: state.uploads.filter((item) => item.status !== 'done') }; }),

  // Descriptions and AI enhancements finish a little after the upload; follow them without blocking anything else.
  watchCaptions: async () => {
    if (watching) return;
    watching = true;
    try {
      for (let round = 0; round < 300; round += 1) {
        // While an enhancement runs the result is looked for every second, so it shows up as soon as it is ready.
        await new Promise((resolve) => setTimeout(resolve, get().images.some((image) => image.enhancement?.active) ? 1000 : 2500));
        await get().loadImages();
        const working = get().images.some((image) => image.captionStatus === 'pending' || image.enhancement?.active);
        const uploading = get().uploads.some((item) => item.status === 'queued' || item.status === 'uploading');
        if (!working && !uploading) { refreshCredits(); return; }
      }
    } finally { watching = false; }
  },

  enhanceImage: async (imageId) => {
    const siteId = get().activeSiteId;
    get().setBusy(`enhance:${imageId}`, true);
    try {
      const res = await templateSiteService.enhanceImage(siteId, imageId);
      set((state) => ({ images: state.images.map((image) => (image.id === imageId ? { ...image, ...res.data.image } : image)) }));
      get().watchCaptions();
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The enhancement could not be started.')); get().loadImages(); return false; }
    finally { get().setBusy(`enhance:${imageId}`, false); }
  },

  /** Use the enhanced photo or keep the original. Pages that show the photo are switched (saved as a revision); nothing is regenerated. */
  chooseEnhancement: async (imageId, choice) => {
    const siteId = get().activeSiteId;
    get().setBusy(`choose:${imageId}`, true);
    try {
      const res = await templateSiteService.chooseEnhancement(siteId, imageId, choice);
      set((state) => ({ images: state.images.map((image) => (image.id === imageId ? { ...image, ...res.data.photo } : image)) }));
      await get().loadImages();
      if (res.data.pages?.length) {
        await get().refreshPages().catch(() => {});
        const pageId = get().activePageId;
        if (pageId) get().loadRevisions(pageId);
        set((state) => ({ previewKey: state.previewKey + 1 }));
      }
      get().flash('success', choice === 'enhanced'
        ? (res.data.pages?.length ? 'The enhanced photo is now on your page. The original is kept.' : 'The enhanced photo will be used on your pages. The original is kept.')
        : (res.data.pages?.length ? 'Your original photo is back on the page.' : 'Keeping your original photo.'));
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'That choice could not be saved.')); return false; }
    finally { get().setBusy(`choose:${imageId}`, false); }
  },

  toggleImage: (imageId, on, forPageId = null) => {
    const pageId = forPageId || get().activePageId;
    if (!pageId) return;
    set((state) => {
      const chosen = { ...(state.selection[pageId] || {}) };
      const image = state.images.find((item) => item.id === imageId);
      if (on === false || (on === undefined && chosen[imageId])) delete chosen[imageId];
      else if (Object.keys(chosen).length >= MAX_ATTACH && !chosen[imageId]) { setTimeout(() => get().flash('error', `You can use up to ${MAX_ATTACH} photos in one regeneration.`), 0); return {}; }
      else chosen[imageId] = chosen[imageId] || { placement: /^(page-background|section)/.test(image?.placement || '') ? '' : (image?.placement || ''), note: image?.note || '' };
      return { selection: { ...state.selection, [pageId]: chosen } };
    });
  },
  setImageChoice: (imageId, change) => {
    const pageId = get().activePageId;
    if (!pageId) return;
    set((state) => ({ selection: { ...state.selection, [pageId]: { ...(state.selection[pageId] || {}), [imageId]: { ...(state.selection[pageId]?.[imageId] || { placement: '', note: '' }), ...change } } } }));
  },
  clearSelection: () => { const pageId = get().activePageId; if (pageId) set((state) => ({ selection: { ...state.selection, [pageId]: {} } })); },

  updateImage: async (imageId, data) => {
    const siteId = get().activeSiteId;
    try {
      const res = await templateSiteService.updateImage(siteId, imageId, data);
      set((state) => ({ images: state.images.map((image) => (image.id === imageId ? res.data.image : image)) }));
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The picture could not be saved.')); return false; }
  },

  // The caller has already asked the user (the viewer's confirmation names the pages that show the picture), so the server is told to go ahead.
  removeImage: async (imageId, { force = true } = {}) => {
    const siteId = get().activeSiteId;
    get().setBusy(`image:${imageId}`, true);
    try {
      const res = await templateSiteService.deleteImage(siteId, imageId, { force });
      set((state) => ({ images: state.images.filter((image) => image.id !== imageId), selection: Object.fromEntries(Object.entries(state.selection).map(([pageId, chosen]) => [pageId, Object.fromEntries(Object.entries(chosen).filter(([id]) => id !== imageId))])) }));
      get().flash('success', res.data.stillShownOn?.length || res.data.stillShownElsewhere ? 'Removed from the library. Pages that already show it keep it until you change them.' : 'The picture was removed from the library.');
      return true;
    } catch (error) { get().flash('error', apiMessage(error, 'The picture could not be removed.')); return false; }
    finally { get().setBusy(`image:${imageId}`, false); }
  },

  replaceImage: async (imageId, file, onProgress) => {
    const siteId = get().activeSiteId;
    const problem = validatePhotoFile(file);
    if (problem) { get().flash('error', problem); return null; }
    get().setBusy(`image:${imageId}`, true);
    try {
      const res = await templateSiteService.replaceImage(siteId, imageId, file, { onProgress });
      await get().loadImages();
      await get().refreshPages().catch(() => {});
      const pageId = get().activePageId;
      if (pageId) get().loadRevisions(pageId);
      set((state) => {
        const selection = { ...state.selection };
        for (const [page, chosen] of Object.entries(selection)) if (chosen[imageId]) { const { [imageId]: old, ...rest } = chosen; selection[page] = { ...rest, [res.data.photo.id]: old }; }
        return { selection, previewKey: res.data.replaced ? state.previewKey + 1 : state.previewKey };
      });
      get().flash('success', res.data.replaced ? (res.data.pages.length ? 'The picture was replaced on the pages that showed it. Each change is saved as a revision.' : 'The picture was replaced in the library.') : 'That is the same picture, so nothing changed.');
      return res.data.photo;
    } catch (error) { get().flash('error', apiMessage(error, 'The picture could not be replaced.')); return null; }
    finally { get().setBusy(`image:${imageId}`, false); }
  }
}));

// Save the typed work whenever it changes (empty drafts are dropped so the entry does not grow).
useTemplateStudioStore.subscribe((state, previous) => {
  if (!state.activeSiteId || (state.drafts === previous.drafts && state.selection === previous.selection && state.activeSiteId === previous.activeSiteId)) return;
  if (state.activeSiteId !== previous.activeSiteId && state.siteLoading) return; // the site's saved work is still being loaded
  try {
    const drafts = Object.fromEntries(Object.entries(state.drafts).filter(([, text]) => String(text || '').trim()));
    const selection = Object.fromEntries(Object.entries(state.selection).filter(([, chosen]) => Object.keys(chosen || {}).length));
    localStorage.setItem(WORK_KEY(state.activeSiteId), JSON.stringify({ drafts, selection }));
  } catch { /* storage may be unavailable */ }
});

// The open document is remembered per website, so a refresh brings it back; closing or removing it forgets it.
useTemplateStudioStore.subscribe((state, previous) => {
  try {
    const now = state.documentReview?.docId || '';
    const before = previous.documentReview?.docId || '';
    if (now && now !== before && state.activeSiteId) localStorage.setItem(DOC_KEY(state.activeSiteId), now);
    else if (!now && before && state.activeSiteId && state.activeSiteId === previous.activeSiteId) localStorage.removeItem(DOC_KEY(state.activeSiteId));
  } catch { /* storage may be unavailable */ }
});
