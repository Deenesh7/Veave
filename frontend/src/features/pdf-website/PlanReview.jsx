import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Pencil, RefreshCw, MessageSquarePlus, Loader2, Save, Undo2, Rocket, X } from 'lucide-react';
import { documentProjectService, errorMessage, errorCode } from '../../services/documentProjectService';
import PlanPages from './PlanPages';
import AddFiles from './AddFiles';
import { OverviewTab, ImagesTab, DesignTab, ChecksTab } from './PlanTabs';
import { editable, sameJson } from './planEdit';

const TABS = [['pages', 'Pages and sections'], ['overview', 'Overview'], ['images', 'Pictures'], ['design', 'Design'], ['checks', 'Checks']];

function Modal({ title, children, onClose }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-xl">
        <div className="mb-3 flex items-center justify-between"><h3 className="text-sm font-semibold text-zinc-900">{title}</h3><button type="button" onClick={onClose} aria-label="Close" className="text-zinc-500 hover:text-zinc-900"><X className="h-4 w-4" /></button></div>
        {children}
      </div>
    </div>
  );
}

/** Review, edit and approve the website plan. Nothing is generated until the owner presses Approve & Generate. */
export default function PlanReview({ project, onChange, onError }) {
  const [content, setContent] = useState(null);
  const [tab, setTab] = useState('pages');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => editable(project.plan));
  const [working, setWorking] = useState('');
  const [modal, setModal] = useState(null);
  const [text, setText] = useState('');

  useEffect(() => { let alive = true; documentProjectService.content(project.id).then((value) => { if (alive) setContent(value); }).catch((failure) => onError(errorMessage(failure, 'The extracted content could not be loaded.'))); return () => { alive = false; }; }, [project.id, project.contentHash, onError]);
  // A new plan from the server (regenerated, or saved) replaces the draft.
  useEffect(() => { setDraft(editable(project.plan)); setEditing(false); }, [project.planRevision]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = useMemo(() => !sameJson(draft, editable(project.plan)), [draft, project.plan]);
  const errors = (project.planIssues || []).filter((issue) => issue.level === 'error');
  const loosePictures = (project.plan?.unplacedImages || []).filter((entry) => entry.reason === 'Not placed by the plan.').length;
  const act = async (name, fn) => { setWorking(name); try { onChange(await fn()); setModal(null); setText(''); } catch (failure) { onError(errorMessage(failure), errorCode(failure)); } finally { setWorking(''); } };

  const save = () => act('save', () => documentProjectService.savePlan(project.id, draft, project.planRevision, 'Edited by the owner'));
  const approveAndGenerate = async () => {
    setWorking('approve');
    try {
      await documentProjectService.approve(project.id, project.planRevision);
      onChange(await documentProjectService.generate(project.id));
    } catch (failure) { onError(errorMessage(failure), errorCode(failure)); } finally { setWorking(''); }
  };
  const blocked = dirty ? 'Save or discard your changes first.' : errors.length ? 'Fix the problems listed under Checks first.' : '';
  const planForView = { ...project.plan, ...draft };

  return (
    <div className="mx-auto w-full max-w-5xl p-4 sm:p-8">
      <div className="mb-4">
        <h2 className="text-lg font-semibold text-zinc-900">Review the website plan</h2>
        <p className="mt-1 text-sm text-zinc-500">Check the pages, the content taken from your file and the pictures. Nothing is built until you approve.{project.approved ? ' This version is approved.' : ''}</p>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2" aria-label="Your files">
        {project.documents.map((doc) => <span key={doc.id} className="inline-flex max-w-[16rem] items-center gap-1.5 rounded-full border border-[#E2E5E8] bg-white px-2.5 py-1 text-[11px] text-zinc-700"><span className="rounded bg-zinc-100 px-1 text-[9px] font-semibold uppercase text-zinc-500">{doc.format === 'pptx' ? 'PPT' : 'PDF'}</span><span className="truncate">{doc.name}</span></span>)}
        <AddFiles project={project} onChange={onChange} onError={onError} warnPlan />
      </div>

      {loosePictures > 0 && !dirty && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" role="status">
          <span className="min-w-0 flex-1">{loosePictures} picture{loosePictures === 1 ? '' : 's'} from your files {loosePictures === 1 ? 'is' : 'are'} not placed on any page, so {loosePictures === 1 ? 'it' : 'they'} would be missing from the website.</span>
          <button type="button" disabled={Boolean(working)} onClick={() => act('pictures', () => documentProjectService.placePictures(project.id))} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-amber-700 px-3 font-semibold text-white hover:bg-amber-800 disabled:opacity-50">{working === 'pictures' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Place them automatically</button>
        </div>
      )}

      <div role="tablist" aria-label="Plan sections" className="mb-4 flex flex-wrap gap-1 border-b border-[#E2E5E8]">
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} type="button" onClick={() => setTab(id)} className={`-mb-px border-b-2 px-3 py-2 text-xs font-medium ${tab === id ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'}`}>
            {label}{id === 'checks' && errors.length > 0 ? <span className="ml-1.5 rounded-full bg-red-600 px-1.5 text-[10px] text-white">{errors.length}</span> : null}
          </button>
        ))}
      </div>

      <div role="tabpanel" className="min-h-[18rem] pb-28">
        {tab === 'pages' && <PlanPages projectId={project.id} content={content} plan={planForView} editing={editing} onPlan={setDraft} />}
        {tab === 'overview' && <OverviewTab plan={planForView} analysis={project.analysis} editing={editing} onPlan={setDraft} />}
        {tab === 'images' && <ImagesTab projectId={project.id} content={content} plan={planForView} editing={editing} onPlan={setDraft} />}
        {tab === 'design' && <DesignTab plan={planForView} editing={editing} onPlan={setDraft} />}
        {tab === 'checks' && <ChecksTab project={project} plan={project.plan} draftPlan={planForView} content={content} />}
      </div>

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-[#E2E5E8] bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2 p-3">
          <button type="button" onClick={() => setModal('instructions')} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><MessageSquarePlus className="h-4 w-4" />Add Instructions</button>
          <button type="button" onClick={() => setModal('regenerate')} disabled={dirty} title={dirty ? 'Save or discard your changes first' : ''} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"><RefreshCw className="h-4 w-4" />Regenerate Plan</button>
          {!editing ? (
            <button type="button" onClick={() => setEditing(true)} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><Pencil className="h-4 w-4" />Edit Plan</button>
          ) : (
            <>
              <button type="button" onClick={save} disabled={!dirty || working === 'save'} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-zinc-800 px-3 text-xs font-semibold text-white hover:bg-zinc-900 disabled:opacity-50">{working === 'save' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}Save changes</button>
              <button type="button" onClick={() => { setDraft(editable(project.plan)); setEditing(false); }} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"><Undo2 className="h-4 w-4" />{dirty ? 'Discard' : 'Done'}</button>
            </>
          )}
          <div className="ml-auto flex items-center gap-3">
            {blocked && <span className="hidden text-xs text-amber-700 sm:inline">{blocked}</span>}
            <button type="button" onClick={approveAndGenerate} disabled={Boolean(blocked) || Boolean(working)} className="inline-flex h-10 items-center gap-2 rounded-xl bg-emerald-600 px-5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {working === 'approve' ? <Loader2 className="h-4 w-4 animate-spin" /> : project.approved ? <CheckCircle2 className="h-4 w-4" /> : <Rocket className="h-4 w-4" />}Approve &amp; Generate
            </button>
          </div>
        </div>
      </div>

      {modal === 'instructions' && (
        <Modal title="Add instructions" onClose={() => setModal(null)}>
          <p className="mb-2 text-xs text-zinc-600">Tell Veave what else the website must do or avoid. The plan will need to be approved again.</p>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} autoFocus className="w-full rounded-lg border border-[#D5D9DE] p-2.5 text-sm outline-none focus:border-zinc-900" placeholder="For example: add a separate Admissions page and keep the tone formal." />
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" disabled={!text.trim() || Boolean(working)} onClick={() => act('instructions', () => documentProjectService.addInstructions(project.id, text, false))} className="h-9 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium disabled:opacity-50">Save only</button>
            <button type="button" disabled={!text.trim() || Boolean(working)} onClick={() => act('instructions', () => documentProjectService.addInstructions(project.id, text, true))} className="h-9 rounded-lg bg-zinc-900 px-3 text-xs font-semibold text-white disabled:opacity-50">Save and update the plan</button>
          </div>
        </Modal>
      )}
      {modal === 'regenerate' && (
        <Modal title="Regenerate the plan" onClose={() => setModal(null)}>
          <p className="mb-2 text-xs text-zinc-600">The AI writes the plan again from your file. Say what should change (optional).</p>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} autoFocus className="w-full rounded-lg border border-[#D5D9DE] p-2.5 text-sm outline-none focus:border-zinc-900" placeholder="For example: fewer pages, put the departments on one page." />
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" onClick={() => setModal(null)} className="h-9 rounded-lg border border-[#D5D9DE] px-3 text-xs font-medium">Cancel</button>
            <button type="button" disabled={Boolean(working)} onClick={() => act('regenerate', () => documentProjectService.regenerate(project.id, text))} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-xs font-semibold text-white disabled:opacity-50">{working === 'regenerate' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Regenerate</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
