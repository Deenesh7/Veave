import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, ChevronDown, ChevronRight, Check, FileText, Presentation, Globe, AlertTriangle, Sparkles, RotateCcw, Trash2, ListChecks, Loader2, Type as TypeIcon, ImageIcon, Table2, Link2 } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { templateSiteService, apiMessage } from '../../services/templateSiteService';
import { ConfirmModal, GhostButton, PrimaryButton, Spinner, ink, muted, line } from './ui';
import { formatBytes } from './imageUtils';
import Dropdown from './Dropdown';
import { STEPS, unitWord, unitLetter, useDocAsset, releaseAssets, DataTable, ItemBody, Row, PagePreview, isRelevant } from './documentParts';

/** A problem while drawing the panel must never take the Content column down with it. */
class Guard extends React.Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous) { if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false }); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="status" className={`rounded-md border ${line} bg-[#FBF9F4] p-3 text-xs ${ink}`}>
        <p>This document could not be shown here. Nothing was changed.</p>
        <div className="mt-2 flex gap-2"><GhostButton className="!px-2 !py-1 text-xs" onClick={() => this.setState({ failed: false })}>Try again</GhostButton><GhostButton className="!px-2 !py-1 text-xs" onClick={this.props.onClose}>Close</GhostButton></div>
      </div>
    );
  }
}

// The kinds of content, each shown in a column of its own: text, pictures, tables (and charts), links.
const COLUMNS = [
  { id: 'text', label: 'Text', icon: TypeIcon, match: (item) => ['heading', 'paragraph', 'list', 'caption', 'quote', 'stat', 'note', 'equation', 'metadata'].includes(item.type) },
  { id: 'images', label: 'Images', icon: ImageIcon, match: (item) => Boolean(item.imageId) || item.type === 'diagram' },
  { id: 'tables', label: 'Tables and charts', icon: Table2, match: (item) => (item.type === 'table' || item.type === 'chart') && !item.imageId },
  { id: 'links', label: 'Links', icon: Link2, match: (item) => item.type === 'link' }
];

function ImageCard({ item, page, siteId, docId, selected, onToggle }) {
  const review = (item.flags || []).includes('needs-review');
  return (
    <li className={`relative overflow-hidden rounded-md border ${selected ? 'border-[#5E7B5F] ring-1 ring-[#5E7B5F]' : line} bg-white`}>
      <label className="block cursor-pointer">
        <input type="checkbox" checked={selected} onChange={onToggle} aria-label={`Select the picture on ${page.kind} ${page.number}`} className="absolute left-1.5 top-1.5 z-10 h-4 w-4 accent-[#5E7B5F]" />
        <span className="flex h-24 items-center justify-center bg-[#F3EFE5]"><ImageThumb siteId={siteId} docId={docId} imageId={item.imageId} alt={item.alt} /></span>
        <span className="block px-1.5 py-1">
          <span className="block font-mono text-[10px] font-semibold text-[#5E7B5F]">{unitLetter(page.kind)}{page.number}{item.repeatedOn ? ` · on ${item.repeatedOn} pages` : ''}{review ? ' · check' : ''}</span>
          <span className={`line-clamp-2 text-[11px] ${ink}`}>{item.caption || item.alt || item.description || 'Picture'}</span>
        </span>
      </label>
    </li>
  );
}

function ImageThumb({ siteId, docId, imageId, alt }) {
  const { src, failed } = useDocAsset(siteId, docId, imageId);
  if (failed) return <span className={`text-[10px] ${muted}`}>Unavailable</span>;
  return src ? <img src={src} alt={alt || ''} className="max-h-24 max-w-full object-contain" draggable={false} /> : <Spinner className="h-4 w-4 text-[#5E7B5F]" />;
}

function Steps({ doc, review }) {
  const uploading = !review.docId && review.uploading;
  const isUrl = Boolean(review.fetching || doc?.source?.type === 'url');
  const steps = STEPS.filter(([id]) => (id !== 'fetching' || isUrl) && (id !== 'uploading' || !isUrl));
  const current = uploading ? 0 : Math.max(1, steps.findIndex(([id]) => id === doc?.status));
  return (
    <ol className="mt-2 space-y-1">
      {steps.map(([id, label], index) => (
        <li key={id} className={`flex items-center gap-2 text-[11px] ${index < current ? ink : index === current ? `${ink} font-medium` : muted}`}>
          {index < current ? <Check className="h-3 w-3 text-[#5E7B5F]" /> : index === current ? <Loader2 className="h-3 w-3 animate-spin text-[#5E7B5F]" /> : <span className="h-3 w-3 rounded-full border border-[#D8D2C3]" />}{label}
        </li>
      ))}
    </ol>
  );
}

function Column({ column, groups, selected, setMany, toggle, siteId, docId, open, setOpen }) {
  const Icon = column.icon;
  const ids = groups.flatMap((group) => group.items.map((item) => item.id));
  if (!ids.length) return null;
  const count = ids.filter((id) => selected.has(id)).length;
  return (
    <section aria-label={column.label} className={`rounded-md border ${line} bg-white`}>
      <div className="flex items-center gap-2 px-2 py-1.5">
        <input type="checkbox" checked={count === ids.length} ref={(node) => { if (node) node.indeterminate = count > 0 && count < ids.length; }} onChange={(event) => setMany(ids, event.target.checked)} aria-label={`Select all in ${column.label}`} className="h-3.5 w-3.5 shrink-0 accent-[#5E7B5F]" />
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          {open ? <ChevronDown className={`h-3.5 w-3.5 shrink-0 ${muted}`} /> : <ChevronRight className={`h-3.5 w-3.5 shrink-0 ${muted}`} />}
          <Icon className="h-3.5 w-3.5 shrink-0 text-[#5E7B5F]" aria-hidden="true" />
          <span className={`truncate text-xs font-semibold ${ink}`}>{column.label}</span>
        </button>
        <span className={`shrink-0 text-[11px] ${count ? 'font-medium text-[#3F5E41]' : muted}`}>{count ? `${count} of ${ids.length}` : ids.length}</span>
      </div>
      {open ? (
        <div className="space-y-2 px-2 pb-2">
          {groups.map((group) => (
            <div key={group.page.number}>
              <p className={`mb-1 truncate text-[10px] font-semibold uppercase tracking-wider ${muted}`}>{unitWord(group.page.kind)} {group.page.number}{group.page.title ? ` · ${group.page.title}` : ''}</p>
              {column.id === 'images' ? (
                <ul className="grid grid-cols-2 gap-1.5">{group.items.map((item) => <ImageCard key={item.id} item={item} page={group.page} siteId={siteId} docId={docId} selected={selected.has(item.id)} onToggle={() => toggle(item.id)} />)}</ul>
              ) : (
                <ul className="space-y-1.5">{group.items.map((item) => <Row key={item.id} item={item} page={group.page} selected={selected.has(item.id)} onToggle={() => toggle(item.id)} siteId={siteId} docId={docId} />)}</ul>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function Ready({ siteId, doc, onClose }) {
  const { pages: sitePages, activePageId, busy, job, pageSections, loadSections } = useTemplateStudioStore();
  const running = Boolean(job && !['completed', 'failed', 'cancelled'].includes(job.status));
  const pages = Array.isArray(doc.pages) ? doc.pages : [];
  const memory = `veave_doc_sel_${doc.id}`;
  const remembered = (() => { try { return JSON.parse(localStorage.getItem(memory) || '{}') || {}; } catch { return {}; } })();
  const known = new Set((Array.isArray(doc.pages) ? doc.pages : []).flatMap((entry) => (entry.items || []).map((item) => item.id)));
  const [selected, setSelected] = useState(() => new Set((remembered.selected || []).filter((id) => known.has(id))));
  const [scope, setScope] = useState('all'); // 'all', a page number, or "h:<heading id>"
  const [open, setOpen] = useState({ text: true, images: true, tables: true, links: false });
  const [target, setTarget] = useState(activePageId || sitePages[0]?.id || '');
  const [note, setNote] = useState(typeof remembered.note === 'string' ? remembered.note : '');
  const [sending, setSending] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [showPage, setShowPage] = useState(false);
  const [how, setHow] = useState('auto'); // 'auto' (the AI reads your request), 'append' (add to the page), 'replace' (rewrite the whole page)
  const [where, setWhere] = useState('any'); // 'any' (the AI decides), 'new' (a new section), or the number of a section of the page
  // The headings of the document: a section of the source can be taken on its own.
  const headings = useMemo(() => pages.flatMap((page) => (page.items || []).filter((item) => item.type === 'heading' && item.text).map((item) => ({ id: item.id, text: item.text, page: page.number }))).slice(0, 80), [pages]);
  const sectionScope = String(scope).startsWith('h:') ? String(scope).slice(2) : null;
  const inScope = (item) => !sectionScope || item.id === sectionScope || item.under === sectionScope;
  const shownPages = scope === 'all' || sectionScope ? pages : pages.filter((page) => page.number === Number(scope));
  const everything = useMemo(() => pages.flatMap((page) => (page.items || []).map((item) => ({ item, page }))), [pages]);
  useEffect(() => { try { localStorage.setItem(memory, JSON.stringify({ selected: [...selected], note })); } catch { /* storage may be unavailable */ } }, [selected, note, memory]);
  const targetSections = Array.isArray(pageSections?.[target]) ? pageSections[target] : [];
  useEffect(() => { if (target) { setWhere('any'); loadSections?.(target); } }, [target]); // eslint-disable-line react-hooks/exhaustive-deps
  const selectedItems = everything.filter(({ item }) => selected.has(item.id));
  const selectedImages = new Set(selectedItems.filter(({ item }) => item.imageId).map(({ item }) => item.imageId)).size;
  const unsure = selectedItems.filter(({ item }) => (item.flags || []).includes('needs-review')).length;
  const unit = doc.unit || 'pages';
  const toggle = (id) => setSelected((set) => { const next = new Set(set); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const setMany = (ids, on) => setSelected((set) => { const next = new Set(set); ids.forEach((id) => (on ? next.add(id) : next.delete(id))); return next; });
  const send = async () => {
    if (!selected.size || !target || sending || running) return;
    setSending(true);
    const chosen = /^\d+$/.test(where) ? targetSections[Number(where) - 1] : null;
    const started = await useTemplateStudioStore.getState().integrateDocument(doc.id, { itemIds: [...selected], pageId: target, note, ...(chosen ? { sectionNumber: Number(where), sectionName: chosen.name } : {}), ...(where === 'new' ? { sectionMode: 'new' } : {}), ...(where === 'any' ? { mode: how } : {}) });
    setSending(false);
    if (started) onClose();
  };
  const groupsFor = (column) => shownPages.map((page) => ({ page, items: (page.items || []).filter((item) => column.match(item) && inScope(item)) })).filter((group) => group.items.length);
  const preview = pages.find((page) => page.number === Number(scope)) || pages[0];

  return (
    <div className="space-y-2">
      {doc.overview?.summary ? <p className={`text-[11px] leading-relaxed ${muted}`}>{doc.overview.summary}</p> : null}
      {(doc.warnings || []).slice(0, 4).map((text, i) => <p key={i} className="flex items-start gap-1 text-[11px] text-[#8A5A12]"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{text}</p>)}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" onClick={() => setMany(everything.filter(({ item, page }) => isRelevant(item) && inScope(item) && (scope === 'all' || sectionScope || page.number === Number(scope))).map(({ item }) => item.id), true)} className={`inline-flex items-center gap-1 rounded-md border ${line} bg-white px-2 py-1 text-[11px] font-medium ${ink} hover:bg-[#EFEBE1]`}><ListChecks className="h-3 w-3" />{scope === 'all' ? 'Select all relevant' : sectionScope ? 'Select this section' : `Select this ${unitWord(pages[0]?.kind).toLowerCase()}`}</button>
        <button type="button" onClick={() => setSelected(new Set())} disabled={!selected.size} className={`text-[11px] underline ${muted} disabled:opacity-40`}>Deselect all</button>
        {pages.length > 1 || headings.length > 1 ? (
          <div className="ml-auto w-44 max-w-[50%]"><Dropdown compact value={scope} onChange={setScope} label="Take the whole document, one page or one section" options={[
            { value: 'all', label: 'Whole document' },
            ...(pages.length > 1 ? pages.map((page) => ({ value: String(page.number), label: `${unitWord(page.kind)} ${page.number}`, group: `${unitWord(pages[0]?.kind)}s` })) : []),
            ...(headings.length > 1 ? headings.map((heading) => ({ value: `h:${heading.id}`, label: `${heading.text.slice(0, 40)}${pages.length > 1 ? ` (${heading.page})` : ''}`, group: 'Sections' })) : [])
          ]} /></div>
        ) : null}
      </div>
      <button type="button" onClick={() => setShowPage((value) => !value)} aria-expanded={showPage} className={`text-[11px] underline ${muted}`}>{showPage ? 'Hide' : 'Show'} the original {unitWord(preview?.kind).toLowerCase()}{pages.length > 1 && scope === 'all' ? ' 1' : ''}</button>
      {showPage && preview ? <div className={`max-h-72 overflow-y-auto rounded-md border ${line} bg-[#EFEBE1] p-1.5`}><PagePreview siteId={siteId} docId={doc.id} page={preview} /></div> : null}
      {COLUMNS.map((column) => <Column key={column.id} column={column} groups={groupsFor(column)} selected={selected} setMany={setMany} toggle={toggle} siteId={siteId} docId={doc.id} open={open[column.id]} setOpen={(value) => setOpen((state) => ({ ...state, [column.id]: value }))} />)}
      {!everything.length ? <p className={`rounded-md border border-dashed ${line} p-3 text-center text-xs ${muted}`}>Nothing could be read from this document.</p> : null}

      <p className={`text-[11px] ${selected.size ? 'font-medium text-[#3F5E41]' : muted}`} aria-live="polite">
        {selected.size ? `${selected.size} item${selected.size === 1 ? '' : 's'} selected${selectedImages ? ` · ${selectedImages} picture${selectedImages === 1 ? '' : 's'}` : ''}${unsure ? ` · ${unsure} to check` : ''}` : 'Nothing is selected. Only ticked items are added to the website.'}
      </p>
      <div className={`flex items-center gap-1.5 text-[11px] ${ink}`}><span className="shrink-0">Add to page</span>
        <div className="min-w-0 flex-1"><Dropdown compact value={target} onChange={setTarget} label="Page to add the content to" options={sitePages.map((page) => ({ value: page.id, label: page.name }))} /></div>
      </div>
      {where === 'any' ? (
        <div className={`flex items-center gap-1.5 text-[11px] ${ink}`}><span className="shrink-0">What to do</span>
          <div className="min-w-0 flex-1"><Dropdown compact value={how} onChange={setHow} label="Add to the page or rewrite the page" options={[
            { value: 'auto', label: 'Let the AI decide from my request' },
            { value: 'append', label: 'Add it to the page' },
            { value: 'replace', label: 'Rewrite the whole page from it' }
          ]} /></div>
        </div>
      ) : null}
      <div className={`flex items-center gap-1.5 text-[11px] ${ink}`}><span className="shrink-0">Where on that page</span>
        <div className="min-w-0 flex-1"><Dropdown compact value={where} onChange={setWhere} label="Where on the page the content goes" options={[
          { value: 'any', label: 'Where it fits best (the AI decides)' },
          { value: 'new', label: 'A new section at the end' },
          ...targetSections.map((section, index) => ({ value: String(index + 1), label: `Only in section ${String(index + 1).padStart(2, '0')}: ${String(section.name).slice(0, 40)}` }))
        ]} /></div>
      </div>
      <input value={note} onChange={(event) => setNote(event.target.value)} maxLength={1500} placeholder="Your request for the AI, e.g. show these as a gallery with the text under each picture" aria-label="Note for the AI" className={`w-full rounded-md border ${line} bg-white px-2 py-1.5 text-xs ${ink} placeholder:text-[#A59E90]`} />
      <div className="flex gap-2">
        <PrimaryButton onClick={send} disabled={!selected.size || !target || sending || running || busy.regenerate} className="min-w-0 flex-1 !py-2 text-xs" title={running ? 'The AI is busy with another change' : undefined}>
          {sending ? <Spinner /> : <Sparkles className="h-3.5 w-3.5" />}{sending ? 'Preparing selected content…' : 'Add Selected Content to Website'}
        </PrimaryButton>
        <GhostButton onClick={() => setRemoving(true)} className="!px-2.5" aria-label="Remove this document"><Trash2 className="h-3.5 w-3.5" /></GhostButton>
      </div>
      {running ? <p className={`text-[11px] ${muted}`}>The AI is working on another change. Wait for it to finish.</p> : null}
      <ConfirmModal open={removing} danger title="Remove this document?" confirmLabel="Remove" message="The uploaded file and what was read from it are deleted. Pictures already added to the website stay in your library." onClose={() => setRemoving(false)}
        onConfirm={async () => { try { await templateSiteService.deleteDocument(siteId, doc.id); releaseAssets(doc.id); try { localStorage.removeItem(memory); } catch { /* ignore */ } setRemoving(false); onClose(); } catch (error) { useTemplateStudioStore.getState().flash('error', apiMessage(error, 'The document could not be removed.')); } }} />
    </div>
  );
}

function PanelBody() {
  const review = useTemplateStudioStore((state) => state.documentReview);
  const siteId = useTemplateStudioStore((state) => state.activeSiteId);
  const close = useTemplateStudioStore((state) => state.closeDocumentReview);
  const [doc, setDoc] = useState(null);
  const [nonce, setNonce] = useState(0);
  const box = useRef(null);
  const docId = review?.docId || null;
  // When a document is opened, the column scrolls to it.
  useEffect(() => { if (review) box.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [Boolean(review), docId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setDoc(null); }, [docId]);
  useEffect(() => {
    if (!docId || !siteId) return undefined;
    let stop = false; let timer = null;
    const tick = async () => {
      try {
        const res = await templateSiteService.getDocument(siteId, docId, { summary: true });
        let next = res.data.document;
        if (next.status === 'ready') next = (await templateSiteService.getDocument(siteId, docId)).data.document;
        if (stop) return;
        setDoc(next);
        if (!next.done) timer = setTimeout(tick, 1000);
      } catch (error) {
        if (stop) return;
        if (error?.response?.status === 404) { close(); return; }
        setDoc((old) => old || { id: docId, status: 'failed', done: true, error: apiMessage(error, 'The document could not be loaded.'), name: review?.name || '' });
      }
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [docId, siteId, nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (docId) releaseAssets(docId); }, [docId]);

  if (!review || !siteId) return null;
  const ready = doc?.status === 'ready' && Array.isArray(doc.pages);
  const uploading = !docId && review.uploading;
  const failed = Boolean(review.error) || doc?.status === 'failed' || doc?.status === 'cancelled';
  const Icon = doc?.format === 'web' ? Globe : doc?.format === 'pptx' || doc?.format === 'ppt' ? Presentation : FileText;
  const percent = uploading ? Math.round((review.progress || 0) * 8) : doc?.progress || 2;
  const act = async (fn) => { try { const res = await fn(); setDoc(res.data.document); } catch (error) { useTemplateStudioStore.getState().flash('error', apiMessage(error, 'That did not work.')); } };

  return (
    <section ref={box} aria-label="Document content" className={`rounded-lg border ${line} bg-[#FBF9F4] p-3`}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#5E7B5F] text-white"><Icon className="h-3.5 w-3.5" /></span>
        <div className="min-w-0 flex-1">
          <h4 className={`truncate text-xs font-semibold ${ink}`}>{doc?.name || review.name || 'Document'}</h4>
          <p className={`text-[11px] ${muted}`}>
            {ready ? `${doc.pageCount} ${doc.unit || 'pages'}${doc.size ? ` · ${formatBytes(doc.size)}` : ''} · ${doc.itemCount} items, ${doc.imageCount} pictures · read with ${doc.extraction?.engine || 'built-in engine'}` : failed ? (doc?.status === 'cancelled' ? 'Reading was cancelled' : 'The document could not be read') : 'Reading the document'}
          </p>
        </div>
        <button type="button" onClick={close} aria-label="Close the document" className={`rounded p-1 ${muted} hover:bg-[#EAE5D9]`}><X className="h-3.5 w-3.5" /></button>
      </div>

      <div className="mt-2">
        {ready ? <Ready key={doc.id} siteId={siteId} doc={doc} onClose={close} /> : failed ? (
          <div role="alert" className={`rounded-md border ${line} bg-white p-2.5 text-xs ${ink}`}>
            <p>{review.error || doc?.error || 'The reading was stopped.'}</p>
            {review.error || (doc?.errorCode !== 'DOCUMENT_ENCRYPTED' && doc?.errorCode !== 'LEGACY_UNSUPPORTED' && doc?.errorCode !== 'BLOCKED_ADDRESS') ? (
              <PrimaryButton className="mt-2 !px-2.5 !py-1 text-xs" onClick={() => (review.error ? (review.retryUrl ? useTemplateStudioStore.getState().openDocumentFromUrl(review.retryUrl.url, review.retryUrl.options) : review.file && useTemplateStudioStore.getState().openDocumentFromFile(review.file, { scan: review.scan })) : act(async () => { const res = await templateSiteService.retryDocument(siteId, docId); setNonce((value) => value + 1); return res; }))}><RotateCcw className="h-3 w-3" />Try again</PrimaryButton>
            ) : null}
          </div>
        ) : (
          <div>
            <div className="h-1.5 overflow-hidden rounded bg-[#E9E4D7]" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-[#5E7B5F] transition-all duration-500" style={{ width: `${Math.max(3, percent)}%` }} /></div>
            <p className={`mt-1.5 text-[11px] ${ink}`} aria-live="polite">{uploading ? (review.fetching ? 'Checking the address' : `Uploading document (${Math.round((review.progress || 0) * 100)}%)`) : doc?.stage || 'Waiting to start'}</p>
            <Steps doc={doc} review={review} />
            {!uploading && docId ? <GhostButton className="mt-2 !px-2.5 !py-1 text-xs" onClick={() => act(() => templateSiteService.cancelDocument(siteId, docId))}>Cancel reading</GhostButton> : null}
          </div>
        )}
      </div>
    </section>
  );
}

/** Shown in the Content column, above "Regenerate Page": the document being read (with its progress), then its text, pictures, tables and links in columns of their own. */
export default function DocumentPanel() {
  const review = useTemplateStudioStore((state) => state.documentReview);
  const close = useTemplateStudioStore((state) => state.closeDocumentReview);
  if (!review) return null;
  return <Guard resetKey={review.docId} onClose={close}><PanelBody /></Guard>;
}
