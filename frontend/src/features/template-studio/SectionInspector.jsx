import React from 'react';
import { ArrowDown, ArrowUp, Copy, CornerLeftUp, Trash2, SquareDashedMousePointer, Heading, MousePointerClick, Image as ImageIcon, Type } from 'lucide-react';
import { useVisualEditorStore } from '../visual-editor/visualEditorStore';
import SectionAlignmentTab from './SectionAlignmentTab';
import { ElementLinkButton } from './LinkEditor';


function ActionButton({ label, onClick, disabled, danger = false, children }) {
  return (
    <button type="button" title={label} aria-label={label} disabled={disabled} onClick={onClick}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition disabled:cursor-not-allowed disabled:opacity-40 ${danger ? 'hover:border-red-200 hover:bg-red-50 hover:text-red-600' : 'hover:bg-zinc-100 hover:text-zinc-900'}`}>
      {children}
    </button>
  );
}

/** The parent / child / move / delete buttons, shared by the properties panel and the floating toolbar. */
export function ElementActions({ element, caps, busy, onSelectParent, onSelectChild, onMove, onDelete, onDuplicate, onElementLink = null }) {
  const hasParent = (element.elementPath || []).length > 1;
  const kids = element.childList || [];
  const off = busy || !caps;
  return (
    <div className="flex items-center gap-1">
      <ActionButton label="Select the parent element" disabled={!hasParent || busy} onClick={onSelectParent}><CornerLeftUp className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={kids.length ? 'Select the first child element' : 'This element has no child to select'} disabled={!kids.length || busy} onClick={() => onSelectChild(kids[0].index)}><SquareDashedMousePointer className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={caps?.canMove ? 'Move up' : (caps?.reason || 'This element cannot be moved')} disabled={off || !caps.canMove} onClick={() => onMove('up')}><ArrowUp className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={caps?.canMove ? 'Move down' : (caps?.reason || 'This element cannot be moved')} disabled={off || !caps.canMove} onClick={() => onMove('down')}><ArrowDown className="h-3.5 w-3.5" /></ActionButton>
      {onDuplicate ? <ActionButton label={caps?.canDuplicate ? 'Duplicate' : (caps?.reason || 'This element cannot be duplicated')} disabled={off || !caps.canDuplicate} onClick={onDuplicate}><Copy className="h-3.5 w-3.5" /></ActionButton> : null}
      {onElementLink ? <ElementLinkButton element={element} disabled={busy} onElementLink={onElementLink} iconClass="h-3.5 w-3.5" className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40" activeClass="!border-[#2F7BFF] !text-[#2F7BFF]" /> : null}
      <ActionButton label={caps?.canDelete ? 'Delete' : (caps?.reason || 'This element cannot be deleted')} danger disabled={off || !caps.canDelete} onClick={onDelete}><Trash2 className="h-3.5 w-3.5" /></ActionButton>
    </div>
  );
}

function ScopeBlock({ caps, scope, onScope, busy }) {
  const instance = caps?.instance;
  const shared = instance?.shared;
  const all = scope === 'all';
  return (
    <div className="space-y-1.5 border-b border-zinc-200 bg-white px-4 py-2.5" data-edit-scope={all ? 'all' : 'instance'}>
      <div role="radiogroup" aria-label="Edit scope" className="flex overflow-hidden rounded-md border border-zinc-200 bg-zinc-50 p-0.5 text-xs">
        <button type="button" role="radio" aria-checked={!all} disabled={busy} onClick={() => onScope('instance')} className={`flex-1 rounded px-2 py-1.5 ${!all ? 'bg-white font-semibold text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}>This element only</button>
        <button type="button" role="radio" aria-checked={all} disabled={busy || !caps} onClick={() => onScope('all')} className={`flex-1 rounded px-2 py-1.5 ${all ? 'bg-[#FBF0D9] font-semibold text-[#8A6516] shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}>{shared ? `All instances · ${shared.count} pages` : 'All instances'}</button>
      </div>
      {shared ? (
        <p className="text-[11px] leading-snug text-zinc-500">
          <b className="text-zinc-700">Shared component</b> ({shared.component || shared.file}) — used on {shared.count} pages.{' '}
          {all ? 'Your change will be written into the shared component and shown on every page that uses it.' : 'Your change stays with this instance. The shared component keeps its original design for every other page.'}
        </p>
      ) : all ? <p className="text-[11px] leading-snug text-zinc-500">Your change applies to every copy of this element, such as every card of the list.</p> : null}
      {instance && !instance.instanceKnown && !all ? <p className="text-[11px] leading-snug text-amber-800">Which instance this is could not be told, so edits are refused instead of guessed. Select the element again, or choose All instances on purpose.</p> : null}
    </div>
  );
}

const KIND = {
  heading: { label: 'Heading', Icon: Heading },
  button: { label: 'Button', Icon: MousePointerClick },
  image: { label: 'Image', Icon: ImageIcon },
  text: { label: 'Text', Icon: Type },
};
const kindOf = (item) => (item.type === 'image' ? 'image' : /^h[1-6]$/.test(item.tag) ? 'heading' : item.tag === 'a' || item.tag === 'button' ? 'button' : 'text');

/** All the texts and pictures of the section, in the order they appear. */
function ContentList({ items = [] }) {
  if (!items.length) return <p className="p-6 text-center text-xs text-[#8A8374]">This section has no text or pictures.</p>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <p className="shrink-0 px-4 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wider text-[#8A8374]">In this section <span className="ml-1 font-medium normal-case tracking-normal">{items.length} {items.length === 1 ? 'item' : 'items'}</span></p>
      <ul className="min-h-0 flex-1 divide-y divide-[#EFEBE1] overflow-y-auto px-2 pb-3">
        {items.map((item, index) => {
          const { label, Icon } = KIND[kindOf(item)];
          return (
            <li key={index} className="flex items-start gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-[#F6F3EA]">
              {item.type === 'image' ? (
                <img src={item.src} alt="" onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }} className="h-11 w-11 shrink-0 rounded-md border border-[#E2DCCF] bg-[#EFEBE1] object-cover" />
              ) : (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#EFEBE1] text-[#5E7B5F]"><Icon className="h-3.5 w-3.5" aria-hidden="true" /></span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#8A8374]">{label}</span>
                <span className={`mt-0.5 line-clamp-3 break-words text-[13px] leading-snug ${kindOf(item) === 'heading' ? 'font-semibold' : ''} text-[#2B2823]`}>{item.type === 'image' ? (item.alt || item.src) : item.text}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const TABS = [['alignment', 'Alignment'], ['content', 'Content'], ['ai', 'AI']];

/**
 * The right-hand inspector of the Section Edit window: Alignment (how the selected element is placed, the whole section and the
 * screen-size overrides), Content (every text and picture of the section) and AI (optional instructions for bigger changes).
 * Text styles are changed with the toolbar over the selected text on the canvas.
 */
export default function SectionInspector({ tab, onTab, alignment, design, aiPanel, backgroundRow = null, scope, onScope, ...content }) {
  const element = useVisualEditorStore((state) => state.selectedElement);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="tablist" aria-label="Inspector" className="flex shrink-0 gap-1 border-b border-zinc-200 bg-white p-2">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => onTab(key)}
            className={`flex-1 rounded-md px-3 py-1.5 text-xs font-semibold transition ${tab === key ? 'bg-zinc-100 text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}>{label}</button>
        ))}
      </div>
      {backgroundRow}
      {element && tab !== 'content' ? <ScopeBlock caps={content.caps} scope={scope} onScope={onScope} busy={content.busy} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'alignment' ? <SectionAlignmentTab element={element} busy={content.busy} {...alignment} /> : null}
        {tab === 'content' ? <ContentList items={content.items} /> : null}
        {tab === 'ai' ? aiPanel : null}
      </div>
    </div>
  );
}
