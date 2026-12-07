import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2 } from 'lucide-react';
import ImageThumb from './ImageThumb';
import * as edit from './planEdit';

const input = 'h-9 w-full rounded-lg border border-[#D5D9DE] bg-white px-2.5 text-sm outline-none focus:border-zinc-900 disabled:bg-zinc-50 disabled:text-zinc-700';
const area = 'w-full rounded-lg border border-[#D5D9DE] bg-white p-2.5 text-sm outline-none focus:border-zinc-900 disabled:bg-zinc-50 disabled:text-zinc-700';

function Field({ label, children }) { return <label className="block text-xs font-medium text-zinc-600">{label}<div className="mt-1">{children}</div></label>; }

export function OverviewTab({ plan, analysis, editing, onPlan }) {
  const set = (key, value) => onPlan(edit.setPath(plan, (draft) => { draft.overview[key] = value; }));
  const o = plan.overview;
  const explicit = analysis?.explicit || [];
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Website name"><input value={o.name} disabled={!editing} onChange={(e) => set('name', e.target.value)} className={input} /></Field>
        <Field label="Category"><input value={o.category} disabled={!editing} onChange={(e) => set('category', e.target.value)} className={input} /></Field>
        <Field label="Tagline"><input value={o.tagline} disabled={!editing} onChange={(e) => set('tagline', e.target.value)} className={input} /></Field>
        <Field label="Target audience"><input value={o.audience} disabled={!editing} onChange={(e) => set('audience', e.target.value)} className={input} /></Field>
      </div>
      <Field label="Purpose of the website"><textarea rows={2} value={o.purpose} disabled={!editing} onChange={(e) => set('purpose', e.target.value)} className={area} /></Field>
      <Field label="Design direction"><textarea rows={2} value={o.designDirection} disabled={!editing} onChange={(e) => set('designDirection', e.target.value)} className={area} /></Field>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-[#E2E5E8] bg-white p-3"><h4 className="text-xs font-semibold text-zinc-900">Found in your file</h4><ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-zinc-700">{explicit.length ? explicit.slice(0, 8).map((line, i) => <li key={i}>{line}</li>) : <li className="list-none text-zinc-400">—</li>}</ul></div>
        <div className="rounded-xl border border-[#E2E5E8] bg-white p-3"><h4 className="text-xs font-semibold text-zinc-900">Suggested by the AI</h4><ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-zinc-700">{plan.recommendations.length ? plan.recommendations.map((line, i) => <li key={i}>{line}</li>) : <li className="list-none text-zinc-400">—</li>}</ul></div>
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3"><h4 className="text-xs font-semibold text-amber-900">Missing from your file</h4><ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-amber-900">{plan.missingInformation.length ? plan.missingInformation.map((line, i) => <li key={i}>{line}</li>) : <li className="list-none text-amber-700">Nothing important is missing.</li>}</ul></div>
      </div>
    </div>
  );
}

export function ImagesTab({ projectId, content, plan, editing, onPlan }) {
  const images = content ? Object.values(content.images) : [];
  const placement = new Map();
  plan.pages.forEach((page) => page.sections.forEach((section) => section.imageIds.forEach((id) => placement.set(id, `${page.title} › ${section.heading || section.type}`))));
  const logo = plan.design?.logoImageId;
  const targets = plan.pages.flatMap((page) => page.sections.map((section) => ({ id: section.id, label: `${page.title} › ${section.heading || section.type}` })));
  if (!images.length) return <p className="rounded-xl border border-[#E2E5E8] bg-white p-4 text-sm text-zinc-600">No pictures were found in the file. The website will be built without photographs; none are taken from other places.</p>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-600">Only pictures from your file are used. Each one is placed in the section where it belongs; a picture that cannot be used is listed with the reason.</p>
      <ul className="grid gap-3 sm:grid-cols-2">
        {images.map((image) => {
          const where = logo === image.id ? 'Header logo' : placement.get(image.id);
          const note = image.unsuitable ? `Not used: ${image.unsuitable}.` : image.duplicateOf ? `Not used: same picture as ${image.duplicateOf}.` : null;
          return (
            <li key={image.id} className="flex gap-3 rounded-xl border border-[#E2E5E8] bg-white p-3">
              <ImageThumb projectId={projectId} image={image} size="h-24 w-24" />
              <div className="min-w-0 flex-1 text-xs">
                <p className="font-medium text-zinc-900">{image.unit === 'slide' ? 'Slide' : 'PDF page'} {image.page ?? '?'} · {image.width}×{image.height}</p>
                {image.caption && <p className="mt-0.5 text-zinc-600">“{image.caption}”</p>}
                {image.alt && !image.caption && <p className="mt-0.5 text-zinc-500">Looks like: {image.alt}</p>}
                <p className={`mt-1 ${where ? 'text-emerald-700' : 'text-amber-700'}`}>{where ? `Used in: ${where}` : note || 'Not placed on any page.'}</p>
                {editing && !note && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    <select aria-label={`Place picture from page ${image.page}`} value="" onChange={(e) => { if (e.target.value) onPlan(edit.addImage(plan, e.target.value, image.id)); }} className="h-7 max-w-[12rem] rounded border border-[#D5D9DE] text-[11px]"><option value="">{where ? 'Also use in…' : 'Place in…'}</option>{targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</select>
                    <button type="button" onClick={() => onPlan(edit.setPath(plan, (draft) => { draft.design.logoImageId = logo === image.id ? null : image.id; }))} className="h-7 rounded border border-[#D5D9DE] px-2 text-[11px] text-zinc-600 hover:bg-zinc-50">{logo === image.id ? 'Not the logo' : 'Use as logo'}</button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const COLORS = ['primary', 'secondary', 'accent', 'background', 'text'];
export function DesignTab({ plan, editing, onPlan }) {
  const d = plan.design;
  const set = (fn) => onPlan(edit.setPath(plan, (draft) => fn(draft.design)));
  return (
    <div className="space-y-5">
      <div>
        <h4 className="text-xs font-semibold text-zinc-900">Colour palette</h4>
        <div className="mt-2 flex flex-wrap gap-3">
          {COLORS.map((key) => (
            <label key={key} className="text-xs text-zinc-600"><span className="block capitalize">{key}</span>
              <span className="mt-1 flex items-center gap-2"><input type="color" aria-label={`${key} colour`} disabled={!editing} value={/^#[0-9a-f]{6}$/i.test(d.palette?.[key] || '') ? d.palette[key] : '#ffffff'} onChange={(e) => set((design) => { design.palette = { ...design.palette, [key]: e.target.value }; })} className="h-9 w-10 cursor-pointer rounded border border-[#D5D9DE] bg-white p-0.5 disabled:cursor-default" /><code className="text-[11px]">{d.palette?.[key] || '—'}</code></span>
            </label>
          ))}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Heading font"><input value={d.typography?.heading || ''} disabled={!editing} onChange={(e) => set((design) => { design.typography = { ...design.typography, heading: e.target.value }; })} className={input} /></Field>
        <Field label="Body font"><input value={d.typography?.body || ''} disabled={!editing} onChange={(e) => set((design) => { design.typography = { ...design.typography, body: e.target.value }; })} className={input} /></Field>
      </div>
      {[['layout', 'Layout'], ['header', 'Header and navigation'], ['footer', 'Footer'], ['sections', 'Section design'], ['cards', 'Cards'], ['imageTreatment', 'Image treatment'], ['responsive', 'Responsive behaviour']].map(([key, label]) => (
        <Field key={key} label={label}><textarea rows={2} value={d[key] || ''} disabled={!editing} onChange={(e) => set((design) => { design[key] = e.target.value; })} className={area} /></Field>
      ))}
    </div>
  );
}

export function ChecksTab({ project, plan, content, draftPlan }) {
  const issues = project.planIssues || [];
  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level !== 'error');
  const coverage = plan.coverage;
  const unplaced = edit.unplacedItems(draftPlan, content).length;
  const stats = project.contentStats;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-4">
        {[['Pages or slides', stats?.pages ?? '—'], ['Content pieces', stats?.coverableItems ?? '—'], ['Pictures found', stats ? `${stats.usableImages}/${stats.images} usable` : '—'], ['Not placed yet', content ? unplaced : (coverage?.unmapped?.length ?? '—')]].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-[#E2E5E8] bg-white p-3"><p className="text-[11px] text-zinc-500">{label}</p><p className="mt-0.5 text-lg font-semibold text-zinc-900">{value}</p></div>
        ))}
      </div>
      {(stats?.scannedPages > 0 || stats?.unreadablePages?.length > 0) && (
        <div className="rounded-xl border border-[#E2E5E8] bg-white p-3 text-xs text-zinc-700">
          {stats.scannedPages > 0 && <p>{stats.scannedPages} scanned page(s); {stats.ocrPages} read with OCR.</p>}
          {stats.unreadablePages.length > 0 && <p className="mt-1 text-amber-700">Unreadable: {stats.unreadablePages.map((p) => `page ${p.page} (${p.reason})`).join('; ')}.</p>}
        </div>
      )}
      {issues.length === 0 ? <p className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800"><CheckCircle2 className="h-4 w-4" />No problems found in the plan.</p> : (
        <ul className="space-y-1.5">
          {errors.map((issue, i) => <li key={`e${i}`} className="flex gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-800"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span><b>Must fix:</b> {issue.message}</span></li>)}
          {warnings.map((issue, i) => <li key={`w${i}`} className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{issue.message}</span></li>)}
        </ul>
      )}
    </div>
  );
}
