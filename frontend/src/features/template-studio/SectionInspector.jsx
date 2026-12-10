import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, CornerLeftUp, ImagePlus, MousePointerClick, Trash2, TriangleAlert, SquareDashedMousePointer } from 'lucide-react';
import { useVisualEditorStore } from '../visual-editor/visualEditorStore';
import { InspectorBreadcrumb } from '../visual-editor/InspectorBreadcrumb';
import { TypographyPanel } from '../visual-editor/TypographyPanel';
import { ColorPanel } from '../visual-editor/ColorPanel';
import { LayoutPanel } from '../visual-editor/LayoutPanel';
import { BorderPanel } from '../visual-editor/BorderPanel';
import { AutoLayoutPanel } from '../visual-editor/AutoLayoutPanel';
import { SpacingPanel } from '../visual-editor/SpacingPanel';

const fieldClass = 'w-full rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-800 focus:border-zinc-500 focus:outline-none';
const labelClass = 'mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-zinc-500';

function Collapsible({ title, children, open: initial = false }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="border-b border-zinc-200/80">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-bold text-zinc-800 hover:bg-zinc-50">
        <span>{title}</span>{open ? <ChevronUp className="h-3.5 w-3.5 text-zinc-400" /> : <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />}
      </button>
      {open ? <div className="space-y-2.5 px-4 pb-4 pt-1">{children}</div> : null}
    </div>
  );
}

/** A text box that applies its value when the owner leaves it or presses Enter. */
function Field({ label, value, onCommit, placeholder = '' }) {
  const [text, setText] = useState(value ?? '');
  useEffect(() => { setText(value ?? ''); }, [value]);
  const commit = () => { if (text !== (value ?? '')) onCommit(text); };
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <input value={text} placeholder={placeholder} onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} className={fieldClass} />
    </label>
  );
}

function Choice({ label, value, options, onCommit }) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <select value={options.includes(value) ? value : ''} onChange={(event) => onCommit(event.target.value)} className={fieldClass}>
        {!options.includes(value) ? <option value="">{value || 'Default'}</option> : null}
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
  );
}

const SHADOWS = { none: 'none', soft: '0 1px 3px rgba(0,0,0,.12)', medium: '0 4px 12px rgba(0,0,0,.15)', large: '0 12px 32px rgba(0,0,0,.22)' };

/** The properties the Visual Editor's own panels do not have: line and letter spacing, shadow, limits, position, flex and grid, object fit. */
function AdvancedPanel({ element, onStyle }) {
  const { updateElementStyle } = useVisualEditorStore();
  const styles = element.computedStyles || {};
  const set = (prop) => (value) => { updateElementStyle(prop, value); onStyle(prop, value); };
  const display = styles.display || '';
  const isFlex = display.includes('flex');
  const isGrid = display.includes('grid');
  const positioned = styles.position && styles.position !== 'static';
  const shadowName = Object.keys(SHADOWS).find((name) => SHADOWS[name] === styles.boxShadow) || (styles.boxShadow === 'none' ? 'none' : '');
  return (
    <Collapsible title="Advanced">
      <div className="grid grid-cols-2 gap-2">
        <Field label="Line height" value={styles.lineHeight} onCommit={set('lineHeight')} placeholder="1.5 or 24px" />
        <Field label="Letter spacing" value={styles.letterSpacing} onCommit={set('letterSpacing')} placeholder="0.05em" />
        <Choice label="Text transform" value={styles.textTransform} options={['none', 'uppercase', 'lowercase', 'capitalize']} onCommit={set('textTransform')} />
        <Choice label="Text decoration" value={styles.textDecorationLine} options={['none', 'underline', 'line-through', 'overline']} onCommit={set('textDecorationLine')} />
        <Choice label="Shadow" value={shadowName} options={Object.keys(SHADOWS)} onCommit={(name) => set('boxShadow')(SHADOWS[name])} />
        <Choice label="Overflow" value={styles.overflow} options={['visible', 'hidden', 'auto', 'scroll']} onCommit={set('overflow')} />
        <Field label="Min width" value={styles.minWidth} onCommit={set('minWidth')} />
        <Field label="Max width" value={styles.maxWidth} onCommit={set('maxWidth')} />
        <Field label="Min height" value={styles.minHeight} onCommit={set('minHeight')} />
        <Field label="Max height" value={styles.maxHeight} onCommit={set('maxHeight')} />
        <Choice label="Position" value={styles.position} options={['static', 'relative', 'absolute', 'sticky']} onCommit={set('position')} />
        <Field label="Z-index" value={styles.zIndex === 'auto' ? '' : styles.zIndex} onCommit={set('zIndex')} />
        {positioned ? ['top', 'right', 'bottom', 'left'].map((side) => <Field key={side} label={side} value={styles[side] === 'auto' ? '' : styles[side]} onCommit={set(side)} />) : null}
        <Field label="Row gap" value={styles.rowGap === 'normal' ? '' : styles.rowGap} onCommit={set('rowGap')} />
        <Field label="Column gap" value={styles.columnGap === 'normal' ? '' : styles.columnGap} onCommit={set('columnGap')} />
        <Choice label="Align self" value={styles.alignSelf} options={['auto', 'flex-start', 'center', 'flex-end', 'stretch']} onCommit={set('alignSelf')} />
        {isFlex ? (
          <>
            <Field label="Flex grow" value={styles.flexGrow} onCommit={set('flexGrow')} />
            <Field label="Flex shrink" value={styles.flexShrink} onCommit={set('flexShrink')} />
            <Field label="Flex basis" value={styles.flexBasis === 'auto' ? '' : styles.flexBasis} onCommit={set('flexBasis')} />
          </>
        ) : null}
        {isGrid ? (
          <>
            <Field label="Grid columns" value={styles.gridTemplateColumns === 'none' ? '' : styles.gridTemplateColumns} onCommit={set('gridTemplateColumns')} placeholder="repeat(3, 1fr)" />
            <Field label="Grid rows" value={styles.gridTemplateRows === 'none' ? '' : styles.gridTemplateRows} onCommit={set('gridTemplateRows')} />
          </>
        ) : null}
        {element.tagName === 'img' ? (
          <>
            <Choice label="Object fit" value={styles.objectFit} options={['cover', 'contain', 'fill', 'none', 'scale-down']} onCommit={set('objectFit')} />
            <Field label="Object position" value={styles.objectPosition} onCommit={set('objectPosition')} placeholder="50% 50%" />
          </>
        ) : null}
      </div>
    </Collapsible>
  );
}

function MediaPanel({ element, onAttr, onReplaceImage, disabled }) {
  const attrs = element.attributes || {};
  const isImage = element.tagName === 'img';
  const isLink = element.tagName === 'a' || element.isLink;
  if (!isImage && !isLink) return null;
  return (
    <Collapsible title={isImage ? 'Image' : 'Link'} open>
      {isImage ? (
        <>
          {attrs.src ? <img src={attrs.src} alt="" className="h-24 w-full rounded-lg border border-zinc-200 bg-zinc-100 object-cover" /> : null}
          <button type="button" disabled={disabled} onClick={onReplaceImage} className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"><ImagePlus className="h-3.5 w-3.5" />Replace image</button>
          <Field label="Image source" value={attrs.src} onCommit={(value) => onAttr('src', value)} />
          <Field label="Alt text" value={attrs.alt} onCommit={(value) => onAttr('alt', value)} placeholder="Describe the picture" />
          {element.imageInfo?.width ? <p className="text-[10px] text-zinc-400">Original size {element.imageInfo.width}×{element.imageInfo.height}px</p> : null}
        </>
      ) : null}
      {isLink ? <Field label="Link address" value={attrs.href} onCommit={(value) => onAttr('href', value)} placeholder="/about or https://…" /> : null}
    </Collapsible>
  );
}

function ActionButton({ label, onClick, disabled, danger = false, children }) {
  return (
    <button type="button" title={label} aria-label={label} disabled={disabled} onClick={onClick}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition disabled:cursor-not-allowed disabled:opacity-40 ${danger ? 'hover:border-red-200 hover:bg-red-50 hover:text-red-600' : 'hover:bg-zinc-100 hover:text-zinc-900'}`}>
      {children}
    </button>
  );
}

/** The parent / child / move / delete buttons, shared by the properties panel and the floating toolbar. */
export function ElementActions({ element, caps, busy, onSelectParent, onSelectChild, onMove, onDelete }) {
  const hasParent = (element.elementPath || []).length > 1;
  const kids = element.childList || [];
  const off = busy || !caps;
  return (
    <div className="flex items-center gap-1">
      <ActionButton label="Select the parent element" disabled={!hasParent || busy} onClick={onSelectParent}><CornerLeftUp className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={kids.length ? 'Select the first child element' : 'This element has no child to select'} disabled={!kids.length || busy} onClick={() => onSelectChild(kids[0].index)}><SquareDashedMousePointer className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={caps?.canMove ? 'Move up' : (caps?.reason || 'This element cannot be moved')} disabled={off || !caps.canMove} onClick={() => onMove('up')}><ArrowUp className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={caps?.canMove ? 'Move down' : (caps?.reason || 'This element cannot be moved')} disabled={off || !caps.canMove} onClick={() => onMove('down')}><ArrowDown className="h-3.5 w-3.5" /></ActionButton>
      <ActionButton label={caps?.canDelete ? 'Delete' : (caps?.reason || 'This element cannot be deleted')} danger disabled={off || !caps.canDelete} onClick={onDelete}><Trash2 className="h-3.5 w-3.5" /></ActionButton>
    </div>
  );
}

/**
 * The right-hand properties panel of the Section Edit window. It is the Visual Editor's own panels (typography, colors, layout, border,
 * auto layout, spacing, breadcrumb) fed from the same store, plus what that editor lacks: advanced properties, media, element actions
 * and the notice when a change reaches further than this one element.
 */
export default function SectionInspector({ caps, capsLoading, busy, onStyle, onText, onAttr, onSelect, onMove, onDelete, onReplaceImage }) {
  const element = useVisualEditorStore((state) => state.selectedElement);
  if (!element) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-100 bg-zinc-50 text-zinc-600"><MousePointerClick className="h-6 w-6" /></span>
        <h4 className="mb-1 text-sm font-bold text-zinc-800">Select an element</h4>
        <p className="max-w-[240px] text-xs leading-relaxed text-zinc-500">Click any heading, text, button, picture, card or container in the section to change its text, style, size, spacing or position. No AI needed.</p>
      </div>
    );
  }
  const ref = element.ref || {};
  const repeated = ref.repeatTotal > 1;
  const elsewhere = ref.copyTotal > 1 && ref.copyTotal > (ref.repeatTotal || 1);
  const sharedFiles = caps?.shared || [];
  const isText = element.leafText || ['p', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'button', 'label', 'li'].includes(element.tagName);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-zinc-200 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] font-bold text-zinc-700">&lt;{element.tagName}&gt;</span>
            <p className="mt-1 truncate font-mono text-[10px] text-zinc-500" title={`${element.sourceFile}:${element.sourceLine}`}>{element.sourceFile}:{element.sourceLine}</p>
          </div>
          <ElementActions element={element} caps={capsLoading ? null : caps} busy={busy}
            onSelectParent={() => onSelect({ type: 'select-parent-element' })} onSelectChild={(index) => onSelect({ type: 'select-child-element', index })}
            onMove={onMove} onDelete={onDelete} />
        </div>
        {element.childList?.length > 1 ? (
          <label className="flex items-center gap-2 text-[11px] text-zinc-500">
            <span>Children</span>
            <select value="" onChange={(event) => { if (event.target.value !== '') onSelect({ type: 'select-child-element', index: Number(event.target.value) }); }} className={`${fieldClass} !w-auto flex-1`}>
              <option value="">Select a child…</option>
              {element.childList.map((child) => <option key={child.index} value={child.index}>{`<${child.tag}>${child.label ? ` ${child.label}` : ''}`}</option>)}
            </select>
          </label>
        ) : null}
        {sharedFiles.length || elsewhere || repeated || caps?.reason ? (
          <div role="note" className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-900">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="space-y-1">
              {sharedFiles.length ? <p><b>Shared component.</b> {sharedFiles.map((item) => (item.usedBy?.length ? `${item.file} is also used by ${item.usedBy.join(', ')}` : `${item.file} is part of the site layout`)).join('; ')}. A change here changes it everywhere; you will be asked to confirm.</p> : null}
              {elsewhere && !sharedFiles.length ? <p><b>Used in several places.</b> This element is written once but shown {ref.copyTotal} times on this page, so a style change appears in every one of them.</p> : null}
              {repeated && !elsewhere ? <p><b>Repeated item.</b> {ref.repeatTotal} items share this design: style and attribute changes apply to all of them; text, copy, move and delete apply to this item.</p> : null}
              {caps?.reason ? <p>{caps.reason}</p> : null}
            </div>
          </div>
        ) : null}
      </div>
      <InspectorBreadcrumb onSelectAncestor={(item, index) => {
        const path = element.elementPath || [];
        const depth = path.length > 4 ? path.length - 4 + index : index;
        onSelect({ type: 'select-ancestor-depth', depth });
      }} />
      <div className="min-h-0 flex-1 divide-y divide-zinc-100 overflow-y-auto" key={element.elementId}>
        <MediaPanel element={element} onAttr={onAttr} onReplaceImage={onReplaceImage} disabled={busy} />
        {isText ? <TypographyPanel onApplyStyle={onStyle} onApplyText={onText} /> : null}
        <ColorPanel onApplyStyle={onStyle} />
        <LayoutPanel onApplyStyle={onStyle} />
        <SpacingPanel onApplyStyle={onStyle} />
        <BorderPanel onApplyStyle={onStyle} />
        <AutoLayoutPanel onApplyStyle={onStyle} />
        <AdvancedPanel element={element} onStyle={onStyle} />
      </div>
    </div>
  );
}
