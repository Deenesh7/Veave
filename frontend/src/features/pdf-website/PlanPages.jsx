import React, { useState } from 'react';
import { ChevronDown, ChevronRight, ArrowUp, ArrowDown, Trash2, Plus, FileText } from 'lucide-react';
import ImageThumb from './ImageThumb';
import * as edit from './planEdit';

const TYPES = ['hero', 'intro', 'text', 'cards', 'list', 'table', 'stats', 'timeline', 'gallery', 'team', 'faq', 'features', 'split', 'banner', 'cta', 'contact', 'links', 'other'];
const field = 'h-9 w-full rounded-lg border border-[#D5D9DE] bg-white px-2.5 text-sm outline-none focus:border-zinc-900 disabled:bg-zinc-50 disabled:text-zinc-700';

function ItemRow({ item, onRemove, editing }) {
  if (!item) return null;
  const tag = item.type === 'table' ? 'Table' : item.listItems ? 'List' : item.type === 'heading' ? 'Heading' : item.type;
  return (
    <li className="flex gap-2 rounded-md bg-zinc-50 px-2.5 py-1.5 text-xs">
      <span className="mt-0.5 shrink-0 rounded bg-white px-1.5 py-0.5 text-[10px] font-medium uppercase text-zinc-500 ring-1 ring-[#E2E5E8]">{tag} · {item.unit === 'slide' ? 'slide' : 'p.'}{item.unit === 'slide' ? ' ' : ''}{item.page}</span>
      <div className="min-w-0 flex-1 text-zinc-700">
        {item.rows ? <div className="overflow-x-auto"><table className="text-[11px]"><tbody>{item.rows.slice(0, 5).map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} className={`border border-[#E2E5E8] px-1.5 py-0.5 ${r === 0 ? 'font-semibold' : ''}`}>{cell}</td>)}</tr>)}</tbody></table>{item.rows.length > 5 && <p className="mt-0.5 text-[10px] text-zinc-400">+{item.rows.length - 5} more rows</p>}</div>
          : item.listItems ? <ul className="list-disc pl-4">{item.listItems.slice(0, 4).map((entry, i) => <li key={i}>{entry}</li>)}{item.listItems.length > 4 && <li className="list-none text-zinc-400">+{item.listItems.length - 4} more</li>}</ul>
            : <p className={item.type === 'heading' ? 'font-semibold text-zinc-900' : ''}>{item.text.length > 260 ? `${item.text.slice(0, 260)}…` : item.text}</p>}
        {item.unverified && <p className="mt-0.5 text-[10px] text-amber-700">Hard to read in the file: please check it.</p>}
      </div>
      {editing && <button type="button" onClick={onRemove} aria-label="Remove this content from the section" className="shrink-0 self-start rounded p-1 text-zinc-400 hover:bg-white hover:text-red-600"><Trash2 className="h-3.5 w-3.5" /></button>}
    </li>
  );
}

function Section({ projectId, content, page, section, index, count, editing, onPlan, plan }) {
  const [open, setOpen] = useState(false);
  const set = (fields) => onPlan(edit.updateSection(plan, page.id, section.id, fields));
  const images = section.imageIds.map((id) => content?.images[id]).filter(Boolean);
  return (
    <li className="rounded-xl border border-[#E2E5E8] bg-white">
      <div className="flex items-center gap-2 p-3">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${section.heading || 'section'}`} className="text-zinc-500">{open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}</button>
        <div className="min-w-0 flex-1">
          {editing ? <input aria-label="Section heading" value={section.heading} onChange={(event) => set({ heading: event.target.value })} className={field} /> : <p className="truncate text-sm font-medium text-zinc-900">{section.heading || 'Untitled section'}</p>}
          <p className="mt-0.5 text-[11px] text-zinc-500">{section.type} · {section.sourceItemIds.length} piece(s) of content · {section.imageIds.length} picture(s)</p>
        </div>
        {editing && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button type="button" disabled={index === 0} onClick={() => onPlan(edit.moveSection(plan, page.id, section.id, -1))} aria-label="Move section up" className="rounded p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"><ArrowUp className="h-3.5 w-3.5" /></button>
            <button type="button" disabled={index === count - 1} onClick={() => onPlan(edit.moveSection(plan, page.id, section.id, 1))} aria-label="Move section down" className="rounded p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"><ArrowDown className="h-3.5 w-3.5" /></button>
            <button type="button" onClick={() => onPlan(edit.removeSection(plan, page.id, section.id))} aria-label="Remove section" className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-red-600"><Trash2 className="h-3.5 w-3.5" /></button>
          </div>
        )}
        {images.slice(0, 2).map((image) => <ImageThumb key={image.id} projectId={projectId} image={image} size="h-10 w-10" />)}
      </div>
      {open && (
        <div className="space-y-3 border-t border-[#EEF0F2] p-3">
          {editing && (
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="text-xs text-zinc-600">Type<select value={section.type} onChange={(event) => set({ type: event.target.value })} className={`${field} mt-1`}>{TYPES.map((type) => <option key={type}>{type}</option>)}</select></label>
              <label className="text-xs text-zinc-600">Picture placement<select value={section.imagePlacement} onChange={(event) => set({ imagePlacement: event.target.value })} className={`${field} mt-1`}>{['none', 'left', 'right', 'top', 'background', 'gallery', 'inline'].map((value) => <option key={value}>{value}</option>)}</select></label>
            </div>
          )}
          <label className="block text-xs text-zinc-600">Purpose of this section{editing ? <input value={section.purpose} onChange={(event) => set({ purpose: event.target.value })} className={`${field} mt-1`} /> : <span className="mt-1 block text-sm text-zinc-800">{section.purpose || '—'}</span>}</label>
          <label className="block text-xs text-zinc-600">Instruction for the content{editing ? <textarea value={section.contentNote} onChange={(event) => set({ contentNote: event.target.value })} rows={2} placeholder="For example: show this as a table, keep it short, put the dates first" className="mt-1 w-full rounded-lg border border-[#D5D9DE] p-2 text-sm outline-none focus:border-zinc-900" /> : <span className="mt-1 block text-sm text-zinc-800">{section.contentNote || '—'}</span>}</label>
          <div>
            <p className="mb-1 text-xs font-semibold text-zinc-700">Content taken from your file</p>
            {section.sourceItemIds.length ? <ul className="space-y-1">{section.sourceItemIds.map((id) => <ItemRow key={id} item={content?.items[id]} editing={editing} onRemove={() => onPlan(edit.removeItem(plan, page.id, section.id, id))} />)}</ul> : <p className="text-xs text-zinc-500">None.</p>}
          </div>
          {images.length > 0 && <div><p className="mb-1 text-xs font-semibold text-zinc-700">Pictures from your file ({section.imagePlacement})</p><div className="flex flex-wrap gap-3">{images.map((image) => <ImageThumb key={image.id} projectId={projectId} image={image} onRemove={editing ? () => onPlan(edit.removeImage(plan, page.id, section.id, image.id)) : undefined} />)}</div></div>}
          {section.aiSuggestions.length > 0 && <div><p className="mb-1 text-xs font-semibold text-zinc-700">Wording suggested by the AI <span className="font-normal text-zinc-500">(not from your file)</span></p><ul className="list-disc space-y-0.5 pl-5 text-xs text-zinc-700">{section.aiSuggestions.map((line, i) => <li key={i}>{line}</li>)}</ul></div>}
          {section.missing.length > 0 && <div><p className="mb-1 text-xs font-semibold text-amber-800">Not in your file</p><ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-800">{section.missing.map((line, i) => <li key={i}>{line}</li>)}</ul></div>}
          {(section.interactive.length > 0 || section.cta) && <p className="text-xs text-zinc-600">{section.interactive.length > 0 && <>Interactive: {section.interactive.join(', ')}. </>}{section.cta && <>Button: “{section.cta.label}”{section.cta.target ? ` → ${section.cta.target}` : ''}.</>}</p>}
        </div>
      )}
    </li>
  );
}

export default function PlanPages({ projectId, content, plan, editing, onPlan }) {
  const [openPage, setOpenPage] = useState(plan.pages[0]?.id);
  const unplaced = edit.unplacedItems(plan, content);
  const targets = plan.pages.flatMap((page) => page.sections.map((section) => ({ id: section.id, label: `${page.title} › ${section.heading || section.type}` })));
  return (
    <div className="space-y-3">
      {plan.pages.map((page, pageIndex) => (
        <section key={page.id} className="rounded-2xl border border-[#E2E5E8] bg-white">
          <div className="flex items-center gap-2 p-3">
            <button type="button" onClick={() => setOpenPage(openPage === page.id ? null : page.id)} aria-expanded={openPage === page.id} aria-label={`${openPage === page.id ? 'Collapse' : 'Expand'} ${page.title}`} className="text-zinc-500">{openPage === page.id ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}</button>
            <FileText className="h-4 w-4 text-zinc-400" />
            <div className="min-w-0 flex-1">
              {editing ? <input aria-label="Page name" value={page.title} onChange={(event) => onPlan(edit.updatePage(plan, page.id, { title: event.target.value, navLabel: event.target.value }))} className="h-9 w-full rounded-lg border border-[#D5D9DE] px-2.5 text-sm font-semibold outline-none focus:border-zinc-900" /> : <h3 className="truncate text-sm font-semibold text-zinc-900">{page.title}</h3>}
              <p className="text-[11px] text-zinc-500">/{page.slug === 'home' ? '' : page.slug} · {page.sections.length} section(s){page.showInNav ? '' : ' · hidden from the menu'}</p>
            </div>
            {editing && (
              <div className="flex shrink-0 items-center gap-0.5">
                <button type="button" disabled={pageIndex === 0} onClick={() => onPlan(edit.movePage(plan, page.id, -1))} aria-label="Move page up" className="rounded p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"><ArrowUp className="h-4 w-4" /></button>
                <button type="button" disabled={pageIndex === plan.pages.length - 1} onClick={() => onPlan(edit.movePage(plan, page.id, 1))} aria-label="Move page down" className="rounded p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"><ArrowDown className="h-4 w-4" /></button>
                <button type="button" onClick={() => { if (window.confirm(`Remove the page "${page.title}"? Its content will be listed as not placed.`)) onPlan(edit.removePage(plan, page.id)); }} aria-label={`Remove page ${page.title}`} className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
              </div>
            )}
          </div>
          {openPage === page.id && (
            <div className="space-y-3 border-t border-[#EEF0F2] p-3">
              {editing ? <label className="block text-xs text-zinc-600">Objective of the page<input value={page.objective} onChange={(event) => onPlan(edit.updatePage(plan, page.id, { objective: event.target.value }))} className={`${field} mt-1`} /></label> : page.objective && <p className="text-xs text-zinc-600">{page.objective}</p>}
              <ul className="space-y-2">{page.sections.map((section, index) => <Section key={section.id} projectId={projectId} content={content} page={page} section={section} index={index} count={page.sections.length} editing={editing} plan={plan} onPlan={onPlan} />)}</ul>
              {editing && <button type="button" onClick={() => onPlan(edit.addSection(plan, page.id))} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-dashed border-[#C5CAD0] px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><Plus className="h-3.5 w-3.5" />Add section</button>}
            </div>
          )}
        </section>
      ))}
      {editing && <button type="button" onClick={() => onPlan(edit.addPage(plan))} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-dashed border-[#C5CAD0] px-4 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><Plus className="h-4 w-4" />Add page</button>}

      {content && unplaced.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50 p-3" aria-label="Content not placed">
          <h3 className="text-sm font-semibold text-amber-900">{unplaced.length} piece(s) of your file are not on any page</h3>
          <p className="mt-0.5 text-xs text-amber-800">{editing ? 'Put each one in a section, or leave it out on purpose.' : 'Turn on editing to place them, or approve the plan to leave them out.'}</p>
          <ul className="mt-2 max-h-72 space-y-1.5 overflow-y-auto">
            {unplaced.slice(0, 60).map((id) => (
              <li key={id} className="flex items-start gap-2 rounded-md bg-white p-2 text-xs">
                <div className="min-w-0 flex-1"><span className="mr-1 text-[10px] font-medium uppercase text-zinc-500">p.{content.items[id].page}</span>{content.items[id].text.slice(0, 160)}</div>
                {editing && (
                  <div className="flex shrink-0 gap-1">
                    <select aria-label="Add to section" defaultValue="" onChange={(event) => { if (event.target.value) onPlan(edit.addItem(plan, event.target.value, id)); }} className="h-7 max-w-[11rem] rounded border border-[#D5D9DE] text-[11px]"><option value="">Add to…</option>{targets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}</select>
                    <button type="button" onClick={() => onPlan(edit.omitItem(plan, id))} className="h-7 rounded border border-[#D5D9DE] px-2 text-[11px] text-zinc-600 hover:bg-zinc-50">Leave out</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {unplaced.length > 60 && <p className="mt-1 text-[11px] text-amber-800">+{unplaced.length - 60} more.</p>}
        </section>
      )}
    </div>
  );
}
