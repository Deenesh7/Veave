import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGrid, List, Check, Loader2, Search, X } from 'lucide-react';
import { Modal } from './ui';
import { LIBRARY, TOKENS } from './sectionLibraryData';
import { IMAGE_LAYOUTS } from './imageLayouts';
import { TreePreview } from './TemplatePreview';
import { templateSiteService } from '../../services/templateSiteService';

const DESKTOP = 960; // the width an image layout is drawn at before it is scaled down to its card

/** The real composition of an image layout (the same classes the website gets), scaled to fit its card. */
function ImagePreview({ layoutId, height = 230 }) {
  const layout = IMAGE_LAYOUTS.find((entry) => entry.id === layoutId);
  const box = useRef(null);
  const inner = useRef(null);
  const [fit, setFit] = useState({ scale: 0.25 });
  useEffect(() => {
    const measure = () => {
      if (!box.current || !inner.current) return;
      const scale = box.current.clientWidth / DESKTOP;
      setFit({ scale });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (observer && box.current) observer.observe(box.current);
    return () => observer?.disconnect();
  }, [layoutId]);
  if (!layout) return null;
  const slots = layout.cycle ? Array.from({ length: 6 }, (_, i) => layout.slots[i % layout.slots.length]) : layout.slots;
  return (
    <div ref={box} className="relative w-full overflow-hidden" style={{ height }}>
      <div ref={inner} aria-hidden="true" className="pointer-events-none origin-top-left bg-white p-6" style={{ width: DESKTOP, transform: `scale(${fit.scale})` }}>
        <div className={layout.grid}>
          {slots.map((slot, i) => <figure key={i} className={`overflow-hidden rounded-lg ${slot}`}><img src={TOKENS.scene[i % TOKENS.scene.length]} alt="" className="h-full w-full object-cover" /></figure>)}
        </div>
      </div>
    </div>
  );
}

const PLURAL = { person: 'people' };
const CARD_WORD = { team: 'person', faqs: 'question', videos: 'video', testimonials: 'quote', products: 'product', portfolio: 'project', services: 'service', about: 'point', contact: 'office' };
const countOf = (n, word) => `${n} ${n === 1 ? word : (PLURAL[word] || `${word}s`)}`;
/** One line about the layout of a template: what it shows and how many. */
function infoOf(template) {
  if (template.engine === 'images') return template.cycle ? 'Any number of pictures' : countOf(template.pics, 'picture');
  const parts = [];
  if (template.items) parts.push(countOf(template.items, CARD_WORD[template.category] || 'card'));
  if (template.pics) parts.push(countOf(template.pics, 'picture'));
  if (template.videos) parts.push(countOf(template.videos, 'video'));
  return parts.length ? parts.join(' · ') : 'Text only';
}

/** The AI choice of a category: what it does, in words, and what it costs. */
function aiNote(category, credits) {
  const { pictures, text } = category.ai || {};
  if (pictures && text) return { label: 'Adapt with AI to suit this site (uses credits).', detail: `Writes the sample text for your business and makes pictures for the empty places (${credits.text} credit for the text, ${credits.picture} per picture). Your own photos, names and videos are never replaced.` };
  if (pictures) return { label: 'Make the pictures with AI to suit this site (uses credits).', detail: `Your unused library photos are placed first; ${credits.picture} credit for each picture made.` };
  if (text) return { label: 'Adapt the text to this site with AI (uses credits).', detail: `${credits.text} credit. Your own texts, contact details and video links are kept as they are.` };
  return null;
}

/**
 * "Add a section" for every category (mode "add") and "Change layout" for an image section (mode "change"). One structure for all
 * categories: category sidebar, filter chips, search, grid/list view and an optional AI choice. Clicking a card applies that template.
 * `onPick(gid, ai)` receives the template's id ("team/three-column") and whether the owner chose AI for it.
 */
export default function SectionLibrary({ open, mode = 'add', title, current = null, busyId = null, initialCategory = null, onPick, onClose }) {
  const change = mode === 'change';
  const categories = change ? LIBRARY.filter((entry) => entry.id === 'images') : LIBRARY;
  const [categoryId, setCategoryId] = useState(change ? 'images' : (initialCategory || 'intro'));
  const [filters, setFilters] = useState({});
  const [queries, setQueries] = useState({});
  const [view, setView] = useState('grid');
  const [aiChoice, setAiChoice] = useState({ images: true });
  const [credits, setCredits] = useState({ picture: 1, text: 1 });
  useEffect(() => {
    if (!open) return;
    templateSiteService.sectionLibraryInfo?.().then((res) => { if (res?.data?.data?.credits) setCredits(res.data.data.credits); }).catch(() => {});
  }, [open]);
  useEffect(() => { if (change) setCategoryId('images'); }, [change, open]);

  const category = categories.find((entry) => entry.id === categoryId) || categories[0];
  const query = (queries[category.id] || '').trim().toLowerCase();
  const matchesQuery = (template) => {
    if (!query) return true;
    const haystack = `${template.name} ${template.desc || ''} ${template.filters.join(' ')} ${template.id.replace(/-/g, ' ')} ${category.name} ${infoOf(template)}`.toLowerCase();
    return query.split(/\s+/).every((word) => haystack.includes(word));
  };
  const inQuery = useMemo(() => category.templates.filter(matchesQuery), [category, query]); // eslint-disable-line react-hooks/exhaustive-deps
  const chips = ['All', ...category.filters].filter((name) => name === 'All' || inQuery.some((template) => template.filters.includes(name)));
  const chosen = filters[category.id] || 'All';
  const active = chips.includes(chosen) ? chosen : 'All';
  const shown = inQuery.filter((template) => active === 'All' || template.filters.includes(active));
  const ai = aiNote(category, credits);
  const aiOn = Boolean(aiChoice[category.id]);
  const busy = Boolean(busyId);

  return (
    <Modal open={open} size="xl" onClose={busy ? () => {} : onClose} title={title || (change ? 'Change layout' : 'Add a section')}>
      <div className="flex max-h-[74vh] min-h-[440px] flex-col gap-4 bg-white md:flex-row">
        <nav aria-label="Section categories" className="flex shrink-0 gap-1 overflow-x-auto md:w-44 md:flex-col md:overflow-visible">
          {categories.map((entry) => {
            const on = entry.id === category.id;
            return (
              <button key={entry.id} type="button" aria-current={on ? 'page' : undefined} disabled={busy} onClick={() => setCategoryId(entry.id)}
                className={`whitespace-nowrap rounded-md px-3 py-2 text-left text-sm transition ${on ? 'bg-[#EFEBE1] font-semibold text-[#2B2823]' : 'text-[#5C574B] hover:bg-[#F7F4EC]'}`}>
                {entry.name}
              </button>
            );
          })}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto pb-1" role="tablist" aria-label={`${category.name} filters`}>
              {chips.map((name) => (
                <button key={name} type="button" role="tab" aria-selected={active === name} onClick={() => setFilters((f) => ({ ...f, [category.id]: name }))}
                  className={`shrink-0 rounded-full px-3 py-1 text-xs transition ${active === name ? 'bg-[#2B2823] text-white' : 'bg-[#F4F1E8] text-[#5C574B] hover:bg-[#EAE5D6]'}`}>{name}</button>
              ))}
            </div>
            <label className="relative">
              <span className="sr-only">Search {category.name} templates</span>
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8A8577]" aria-hidden="true" />
              <input type="search" value={queries[category.id] || ''} onChange={(e) => setQueries((q) => ({ ...q, [category.id]: e.target.value }))} placeholder={`Search ${category.name.toLowerCase()}`}
                className="w-40 rounded-md border border-[#E2DDCE] bg-white py-1.5 pl-7 pr-6 text-xs text-[#2B2823] placeholder:text-[#9A9486] focus:border-[#8A8577] focus:outline-none" />
              {queries[category.id] ? <button type="button" aria-label="Clear search" onClick={() => setQueries((q) => ({ ...q, [category.id]: '' }))} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#8A8577] hover:text-[#2B2823]"><X className="h-3.5 w-3.5" /></button> : null}
            </label>
            <div className="flex rounded-md border border-[#E2DDCE] p-0.5" role="group" aria-label="Template view">
              <button type="button" aria-pressed={view === 'grid'} onClick={() => setView('grid')} title="Grid view" className={`rounded p-1.5 ${view === 'grid' ? 'bg-[#EFEBE1]' : ''}`}><LayoutGrid className="h-4 w-4" /></button>
              <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')} title="List view" className={`rounded p-1.5 ${view === 'list' ? 'bg-[#EFEBE1]' : ''}`}><List className="h-4 w-4" /></button>
            </div>
          </div>
          {!change && ai ? (
            <label className="mb-3 flex cursor-pointer items-start gap-2 rounded-md bg-[#F4F1E8] px-3 py-2 text-xs text-[#4A463C]">
              <input type="checkbox" checked={aiOn} disabled={busy} onChange={(e) => setAiChoice((c) => ({ ...c, [category.id]: e.target.checked }))} className="mt-0.5 accent-[#5E7B5F]" />
              <span><strong className="font-semibold">{ai.label}</strong> {aiOn ? ai.detail : `Off: no credits are used. Sample text${category.ai.pictures ? ' and painted pictures' : ''} fill the section, and your own content is used wherever your site has it.`} {busy ? <strong className="text-[#3F6B43]">Working, this can take up to a minute…</strong> : null}</span>
            </label>
          ) : null}
          {change ? <p className="mb-3 text-xs text-[#6B665A]">Your pictures, their order and their settings are kept. Extra pictures stay in a row below; missing ones show a placeholder to fill.</p> : null}
          {shown.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center text-sm text-[#6B665A]">
              <p>No {category.name.toLowerCase()} template matches “{queries[category.id]}”.</p>
              <button type="button" onClick={() => setQueries((q) => ({ ...q, [category.id]: '' }))} className="rounded-full bg-[#F4F1E8] px-3 py-1 text-xs hover:bg-[#EAE5D6]">Clear the search</button>
            </div>
          ) : (
            <ul className={`grid flex-1 content-start gap-4 overflow-y-auto pr-1 ${view === 'grid' ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3' : 'grid-cols-1'}`}>
              {shown.map((template) => {
                const selected = change && current === template.id;
                const loading = busyId === template.gid;
                return (
                  <li key={template.gid}>
                    <button type="button" disabled={busy} onClick={() => onPick(template.gid, aiOn && !change)} aria-label={`${template.name}. ${infoOf(template)}${selected ? '. Current layout' : ''}`}
                      className={`group relative block w-full rounded-xl border bg-white p-2 text-left transition duration-200 hover:-translate-y-0.5 hover:shadow-lg disabled:opacity-60 ${selected ? 'border-[#5E7B5F] ring-2 ring-[#5E7B5F]/50' : 'border-transparent hover:border-[#D8D2C2]'} ${view === 'list' ? 'sm:flex sm:items-center sm:gap-4' : ''}`}>
                      <div className={`overflow-hidden rounded-lg bg-white ring-1 ring-[#EFEBE1] ${view === 'list' ? 'sm:w-1/2 sm:shrink-0' : ''}`}>
                        {template.engine === 'images' ? <ImagePreview layoutId={template.id} /> : <TreePreview template={template} />}
                      </div>
                      <div className="min-w-0 flex-1 px-1 pb-1 pt-2">
                        <div className="flex items-center justify-between gap-2">
                          <p className="truncate text-sm font-medium text-[#2B2823]">{template.name}</p>
                          {loading ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#5E7B5F]" /> : selected ? <span className="flex shrink-0 items-center gap-1 text-xs text-[#3F6B43]"><Check className="h-3.5 w-3.5" />Current</span> : null}
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-xs text-[#6B665A]">{template.desc}</p>
                        <p className="mt-1 text-[11px] text-[#8A8577]">{infoOf(template)}{view === 'list' ? ` · ${template.filters.join(', ')}` : ''}</p>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
}
