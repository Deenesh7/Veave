import React, { useEffect, useMemo, useState } from 'react';
import { Check, Loader2, Monitor, Smartphone, Tablet, TriangleAlert } from 'lucide-react';
import { Modal, PrimaryButton, GhostButton } from './ui';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { FAMILIES, TEMPLATES, CLASSIC_TEMPLATES } from './sectionLayouts';
import { DEVICES, DevicePreview, Thumbnail } from './SectionLayoutPreview';

const DEVICE_ICON = { desktop: Monitor, tablet: Tablet, mobile: Smartphone };

/**
 * "Change layout" for ANY existing section. The studio reads the section (its pictures, names, designations, texts, links), offers only the
 * layouts that suit that kind of content, previews every one of them with that same content and applies the chosen one. Nothing is uploaded,
 * generated or deleted: the section is rewritten with the layout and keeps its identity, position, settings and data.
 */
export default function SectionLayoutModal({ open, section, onClose, onApplied, zClass = 'z-50' }) {
  const inspect = useTemplateStudioStore((state) => state.inspectSectionLayout);
  const applyToStore = useTemplateStudioStore((state) => state.applySectionLayout);
  const [info, setInfo] = useState(null); // null while loading
  const [family, setFamily] = useState(null);
  const [selected, setSelected] = useState(null);
  const [group, setGroup] = useState('All');
  const [device, setDevice] = useState('desktop');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [acceptShared, setAcceptShared] = useState(false);

  const load = async (nextFamily) => {
    setInfo(null); setError('');
    const result = await inspect(section.id, nextFamily);
    setInfo(result);
    if (result.supported) setFamily(result.family);
  };
  useEffect(() => {
    if (!open || !section) return;
    setFamily(null); setSelected(null); setGroup('All'); setDevice('desktop'); setAcceptShared(false);
    load(null);
  }, [open, section?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const templates = useMemo(() => {
    if (!info?.supported) return [];
    const list = [...TEMPLATES.filter((item) => item.family === family), ...(info.classic && family === 'images' ? CLASSIC_TEMPLATES : [])];
    return list;
  }, [info, family]);
  const groups = useMemo(() => ['All', ...new Set(templates.map((item) => item.group))], [templates]);
  const shown = templates.filter((item) => group === 'All' || item.group === group);
  const chosen = templates.find((item) => item.id === selected) || shown.find((item) => item.id === info?.current) || shown[0] || null;
  const records = info?.records || [];
  const isCurrent = chosen && info?.current === chosen.id;

  const apply = async () => {
    if (!chosen || busy) return;
    setBusy(true); setError('');
    const result = await applyToStore(section.id, chosen.id, acceptShared);
    setBusy(false);
    if (result.ok) { onApplied?.(); onClose(); return; }
    if (result.shared) { setInfo((value) => ({ ...value, shared: result.shared })); setError(result.error); return; }
    setError(result.error || 'The layout could not be changed.');
  };

  const sharedBlock = info?.supported && info.shared?.length > 0;
  return (
    <Modal open={open} size="xl" zClass={zClass} onClose={busy ? () => {} : onClose} title={`Change layout${section ? ` · ${section.name}` : ''}`}>
      {!info ? (
        <div className="flex h-72 items-center justify-center gap-2 text-sm text-[#7A7366]"><Loader2 className="h-4 w-4 animate-spin" />Reading the section…</div>
      ) : !info.supported ? (
        <div role="alert" className="mx-auto flex max-w-xl flex-col items-center gap-3 py-12 text-center">
          <TriangleAlert className="h-7 w-7 text-[#B7791F]" aria-hidden="true" />
          <p className="text-sm font-medium text-[#2B2823]">This section’s layout can’t be changed here</p>
          <p className="text-sm leading-relaxed text-[#5C574B]">{info.reason}</p>
          <p className="text-xs text-[#8A8374]">Nothing was changed. You can still edit this section’s texts and pictures directly, or describe the change to the AI.</p>
          <GhostButton onClick={onClose}>Close</GhostButton>
        </div>
      ) : (
        <div className="flex max-h-[76vh] min-h-[460px] flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 text-xs text-[#5C574B]">
              <span className="font-semibold text-[#2B2823]">{FAMILIES[family].label}</span> layouts · using this section’s {records.length} {records.length === 1 ? 'item' : 'items'}. Their pictures, order, names, designations, links and alt text are kept; nothing is uploaded again.
            </div>
            {info.families.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Kind of layout">
                {info.families.map((item) => (
                  <button key={item.id} type="button" role="tab" aria-selected={family === item.id} disabled={busy} onClick={() => { setSelected(null); setGroup('All'); load(item.id); }}
                    className={`rounded-full px-3 py-1 text-xs ${family === item.id ? 'bg-[#2B2823] text-white' : 'bg-[#F4F1E8] text-[#5C574B] hover:bg-[#EAE5D6]'}`}>{item.label}</button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 md:flex-row">
            <div className="flex min-h-0 flex-col md:w-[320px] md:shrink-0">
              <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label="Layout style">
                {groups.map((name) => (
                  <button key={name} type="button" role="tab" aria-selected={group === name} onClick={() => setGroup(name)}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] ${group === name ? 'bg-[#5E7B5F] text-white' : 'bg-[#F4F1E8] text-[#5C574B] hover:bg-[#EAE5D6]'}`}>{name}</button>
                ))}
              </div>
              <ul aria-label="Layouts" className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto pr-1 [max-height:60vh]">
                {shown.map((item) => {
                  const on = chosen?.id === item.id;
                  return (
                    <li key={item.id}>
                      <button type="button" disabled={busy} onClick={() => setSelected(item.id)} aria-pressed={on} aria-label={`${item.name}${info.current === item.id ? ', current layout' : ''}`}
                        className={`block w-full rounded-xl border bg-white p-2 text-left transition hover:shadow-md disabled:opacity-60 ${on ? 'border-[#5E7B5F] ring-2 ring-[#5E7B5F]/40' : 'border-[#E2DCCF] hover:border-[#BDB6A3]'}`}>
                        <Thumbnail tpl={item} records={records} />
                        <div className="flex items-center justify-between gap-2 px-1 pb-0.5 pt-2">
                          <div className="min-w-0"><p className="truncate text-sm font-medium text-[#2B2823]">{item.name}</p><p className="text-[11px] text-[#8A8577]">{item.group}</p></div>
                          {info.current === item.id ? <span className="flex shrink-0 items-center gap-1 text-[11px] text-[#3F6B43]"><Check className="h-3.5 w-3.5" />Current</span> : null}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
              {chosen ? (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-serif text-base text-[#2B2823]">{chosen.name}</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-[#5C574B]">{chosen.description}</p>
                    </div>
                    <div className="flex rounded-md border border-[#E2DCCF] p-0.5" role="group" aria-label="Preview screen size">
                      {Object.entries(DEVICES).map(([key, item]) => { const Icon = DEVICE_ICON[key]; return (
                        <button key={key} type="button" aria-pressed={device === key} title={`${item.label} preview`} onClick={() => setDevice(key)} className={`rounded p-1.5 ${device === key ? 'bg-[#EFEBE1]' : ''}`}><Icon className="h-4 w-4" /></button>
                      ); })}
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-[#F4F1E8] p-3 [max-height:52vh]" aria-label="Preview with this section’s content">
                    <DevicePreview key={chosen.id} tpl={chosen} records={records} device={device} />
                  </div>
                </>
              ) : null}
            </div>
          </div>

          {sharedBlock ? (
            <label className="flex cursor-pointer items-start gap-2 rounded-md bg-[#FBF0D9] px-3 py-2 text-xs text-[#6B4F10]">
              <input type="checkbox" checked={acceptShared} onChange={(event) => setAcceptShared(event.target.checked)} className="mt-0.5 accent-[#5E7B5F]" />
              <span>This section is a shared component also used by {info.shared.join(', ')}. Changing its layout changes it on all of those pages too.</span>
            </label>
          ) : null}
          {error ? <p role="alert" className="rounded-md bg-[#F6E6E2] px-3 py-2 text-xs text-[#8F3E31]">{error}</p> : null}
          <div className="flex items-center justify-between gap-3 border-t border-[#E2DCCF] pt-3">
            <p className="text-[11px] text-[#8A8374]">You can change the layout again at any time. Every change is saved in the version history.</p>
            <div className="flex gap-2">
              <GhostButton onClick={onClose} disabled={busy}>Cancel</GhostButton>
              <PrimaryButton onClick={apply} disabled={busy || !chosen || isCurrent || (sharedBlock && !acceptShared)}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}{isCurrent ? 'Current layout' : 'Apply layout'}
              </PrimaryButton>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
