import React from 'react';
import { Check, Loader2, XCircle, FileText, Image as ImageIcon, Layers, LayoutTemplate } from 'lucide-react';

const dot = (status) => (status === 'done' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : status === 'running' ? <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-700" /> : status === 'failed' ? <span className="h-2 w-2 rounded-full bg-red-500" /> : <span className="h-2 w-2 rounded-full bg-zinc-300" />);

function Phase({ label, detail, state }) {
  return (
    <li className="flex min-w-0 flex-1 items-start gap-3">
      <span className={`mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full border text-[11px] font-semibold ${state === 'done' ? 'border-emerald-600 bg-emerald-600 text-white' : state === 'active' ? 'border-zinc-900 bg-white text-zinc-900' : 'border-zinc-300 bg-white text-zinc-400'}`}>
        {state === 'done' ? <Check className="h-3.5 w-3.5" /> : state === 'active' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : ''}
      </span>
      <span className="min-w-0"><span className={`block text-sm font-medium ${state === 'pending' ? 'text-zinc-400' : 'text-zinc-900'}`}>{label}</span><span className="block truncate text-xs text-zinc-500">{detail}</span></span>
    </li>
  );
}

/** The build, as it really is: the job's own numbers, and every page and section with the state the writer has reached. */
export default function BuildingView({ project, busy, onCancel }) {
  const job = project.generation || {};
  const plan = project.approvedPlan || project.plan;
  const sections = job.sections;
  const pageList = job.pageList || [];
  // The job reports 30% for the whole writing stage; the written sections show how far it really is between 30% and the build at about 68%.
  const reported = job.progress ?? 5;
  const written = sections?.total ? sections.completed / sections.total : 0;
  const percent = Math.max(2, Math.min(100, reported >= 30 && reported < 68 && sections?.total ? Math.round(30 + written * 36) : reported));
  const preparing = !pageList.length;
  const shellDone = job.shell === 'done';
  const allWritten = sections && sections.total > 0 && sections.completed >= sections.total;
  const checking = (job.progress ?? 0) >= 68;
  const planPages = plan?.pages?.length ?? pageList.length;
  const planSections = plan?.pages?.reduce((sum, page) => sum + page.sections.length, 0) ?? sections?.total ?? 0;
  const planPictures = plan?.imageMap ? new Set([...plan.imageMap.map((entry) => entry.imageId), plan.design?.logoImageId].filter(Boolean)).size : 0;
  const palette = plan?.design?.palette || {};

  return (
    <div className="mx-auto w-full max-w-6xl p-4 sm:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold text-zinc-900 sm:text-2xl">Building your website</h2>
          <p className="mt-1 text-sm text-zinc-600" aria-live="polite">{job.stepName || project.stage}</p>
        </div>
        <p className="text-4xl font-semibold tabular-nums text-zinc-900">{percent}<span className="text-xl text-zinc-400">%</span></p>
      </div>
      <div className="mt-4 h-2 overflow-hidden rounded-full bg-zinc-200/70" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full bg-zinc-900 transition-all duration-700" style={{ width: `${percent}%` }} />
      </div>

      <ol className="mt-6 grid gap-4 rounded-2xl border border-[#E2E5E8] bg-white p-4 sm:grid-cols-4" aria-label="Build stages">
        <Phase label="Prepare" detail={preparing ? 'Plan, content and pictures' : 'Plan, content and pictures ready'} state={preparing ? 'active' : 'done'} />
        <Phase label="Design and navigation" detail={shellDone ? 'Header, footer and colours' : 'Header, footer and colours'} state={preparing ? 'pending' : shellDone ? 'done' : 'active'} />
        <Phase label="Write the pages" detail={sections ? `${sections.completed} of ${sections.total} sections` : 'Waiting'} state={!shellDone ? 'pending' : allWritten ? 'done' : 'active'} />
        <Phase label="Build and check" detail={checking ? (job.validation?.stage ? `Checking: ${job.validation.stage}` : 'Compiling and testing every page') : 'Compile, links, pictures, layout'} state={checking ? 'active' : 'pending'} />
      </ol>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_18rem]">
        <section aria-label="Pages">
          {preparing ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
              {(plan?.pages || [{}, {}, {}]).slice(0, 6).map((page, index) => (
                <div key={page.id || index} className="rounded-2xl border border-[#E2E5E8] bg-white p-4">
                  <p className="truncate text-sm font-semibold text-zinc-900">{page.title || 'Page'}</p>
                  <p className="text-[11px] text-zinc-500">{page.sections ? `${page.sections.length} section(s) planned` : ' '}</p>
                  <div className="mt-3 space-y-2">{[0, 1, 2].map((i) => <div key={i} className="h-3 animate-pulse rounded bg-zinc-100" style={{ width: `${88 - i * 18}%` }} />)}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {pageList.map((page) => {
                const done = page.sections.filter((section) => section.status === 'done').length;
                const total = page.sections.length || 1;
                return (
                  <div key={page.id} className="rounded-2xl border border-[#E2E5E8] bg-white p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0"><p className="truncate text-sm font-semibold text-zinc-900">{page.name}</p><p className="text-[11px] text-zinc-500">{page.route}</p></div>
                      <span className="shrink-0 text-xs tabular-nums text-zinc-500">{done}/{page.sections.length}</span>
                    </div>
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-zinc-100"><div className="h-full bg-emerald-600 transition-all duration-500" style={{ width: `${(done / total) * 100}%` }} /></div>
                    <ul className="mt-3 space-y-1.5">
                      {page.sections.map((section) => (
                        <li key={section.id} className="flex items-center gap-2 text-xs"><span className="grid h-4 w-4 shrink-0 place-items-center">{dot(section.status)}</span><span className={`truncate ${section.status === 'done' ? 'text-zinc-700' : section.status === 'running' ? 'font-medium text-zinc-900' : 'text-zinc-400'}`}>{section.heading}</span></li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <aside className="space-y-3 lg:sticky lg:top-4 lg:self-start">
          <div className="rounded-2xl border border-[#E2E5E8] bg-white p-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Approved plan</h3>
            <dl className="mt-3 space-y-2.5 text-sm">
              {[[FileText, 'Pages', planPages], [Layers, 'Sections', planSections], [ImageIcon, 'Pictures from your files', planPictures], [LayoutTemplate, 'Files read', project.documents?.length ?? 0]].map(([Icon, label, value]) => (
                <div key={label} className="flex items-center justify-between gap-2"><dt className="flex items-center gap-2 text-zinc-600"><Icon className="h-4 w-4 text-zinc-400" />{label}</dt><dd className="font-semibold tabular-nums text-zinc-900">{value}</dd></div>
              ))}
            </dl>
            {Object.keys(palette).length > 0 && <div className="mt-4 flex h-6 overflow-hidden rounded-md ring-1 ring-black/10" aria-label="Colour palette">{['primary', 'secondary', 'accent', 'surface', 'background', 'text'].filter((key) => palette[key]).map((key) => <span key={key} className="flex-1" style={{ background: palette[key] }} title={`${key} ${palette[key]}`} />)}</div>}
          </div>
          <p className="px-1 text-xs leading-relaxed text-zinc-500">You can leave this page. The work continues, and you can return from “Continue where you stopped”. The editor opens by itself when it is ready.</p>
          <button type="button" disabled={busy} onClick={onCancel} className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-[#D5D9DE] bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"><XCircle className="h-4 w-4" />Cancel generation</button>
        </aside>
      </div>
    </div>
  );
}
