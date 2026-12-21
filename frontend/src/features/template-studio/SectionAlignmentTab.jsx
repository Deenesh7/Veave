import React, { useEffect, useState } from 'react';
import { AlignHorizontalDistributeCenter, AlignVerticalDistributeCenter, AlignCenter, AlignLeft, AlignRight, AlignStartVertical, AlignCenterVertical, AlignEndVertical, RotateCcw } from 'lucide-react';

const labelClass = 'mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-zinc-500';
const fieldClass = 'w-full rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-800 focus:border-zinc-500 focus:outline-none';
const px = (value) => { const n = parseFloat(value); return Number.isFinite(n) ? Math.round(n) : 0; };
const hex = (css) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css || ''); return m ? `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}` : '#ffffff'; };
const DEVICE_LABEL = { desktop: 'Desktop', tablet: 'Tablet', mobile: 'Mobile' };

export const HEADINGS = { section: 'text-[11px] font-bold uppercase tracking-wider text-zinc-500' };

/**
 * What Left / Center / Right and Top / Center / Bottom mean depends on the layout the element sits in: in flex and grid the
 * element's own alignment is written, in normal flow its auto margins are. Nothing is turned into absolute positioning.
 */
export function alignmentStyles(element, axis, index) {
  const layout = element.layout || {};
  const parent = layout.parentDisplay || '';
  const flex = parent.includes('flex');
  const column = (layout.parentDirection || '').startsWith('column');
  const grid = parent.includes('grid');
  const start = ['flex-start', 'center', 'flex-end'][index];
  const edge = ['start', 'center', 'end'][index];
  const margins = (a, b) => [[a, index === 0 ? '0px' : 'auto'], [b, index === 2 ? '0px' : 'auto']];
  if (axis === 'h') {
    const out = [];
    if (grid) out.push(['justifySelf', edge]);
    else if (flex && column) out.push(['alignSelf', start]);
    else {
      margins('marginLeft', 'marginRight').forEach((pair) => out.push(pair));
      if (element.tagName === 'img' && (element.computedStyles?.display || '').startsWith('inline')) out.push(['display', 'block']);
    }
    if (element.leafText) out.push(['textAlign', ['left', 'center', 'right'][index]]);
    return out;
  }
  if (grid || (flex && !column)) return [['alignSelf', start]];
  if (flex && column) return margins('marginTop', 'marginBottom');
  return null;
}

export function Segmented({ options, value, onChange, disabled }) {
  return (
    <div className="flex overflow-hidden rounded-md border border-zinc-200 bg-zinc-50 p-0.5">
      {options.map((option) => (
        <button key={option.value} type="button" disabled={disabled || option.disabled} title={option.title || option.label} aria-label={option.title || option.label} aria-pressed={value === option.value} onClick={() => onChange(option.value)}
          className={`flex flex-1 items-center justify-center rounded px-2 py-1.5 text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${value === option.value ? 'bg-white font-semibold text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'}`}>
          {option.icon || option.label}
        </button>
      ))}
    </div>
  );
}

export function Slider({ label, value, min = 0, max = 200, step = 1, onChange, disabled }) {
  const [local, setLocal] = useState(value);
  useEffect(() => { setLocal(value); }, [value]);
  return (
    <label className="block">
      <span className="flex items-center justify-between text-xs text-zinc-700"><span>{label}</span><span className="tabular-nums text-zinc-500">{local}px</span></span>
      <input type="range" min={min} max={max} step={step} value={Math.min(max, Math.max(min, local))} disabled={disabled} aria-label={label}
        onChange={(event) => setLocal(Number(event.target.value))} onMouseUp={() => onChange(local)} onTouchEnd={() => onChange(local)} onKeyUp={() => onChange(local)}
        className="mt-1 h-1.5 w-full cursor-pointer accent-blue-600 disabled:opacity-50" />
    </label>
  );
}

function Text({ label, value, onCommit, placeholder = '', disabled }) {
  const [text, setText] = useState(value ?? '');
  useEffect(() => { setText(value ?? ''); }, [value]);
  const commit = () => { if (text !== (value ?? '')) onCommit(text); };
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <input value={text} disabled={disabled} placeholder={placeholder} onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} className={fieldClass} />
    </label>
  );
}

function Select({ label, value, options, onChange, disabled }) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <select value={options.includes(value) ? value : ''} disabled={disabled} onChange={(event) => onChange(event.target.value)} className={fieldClass}>
        {!options.includes(value) ? <option value="">{value || 'Default'}</option> : null}
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
  );
}

export function Block({ title, children }) {
  return (
    <section className="space-y-2.5 border-b border-zinc-100 px-4 py-3">
      <h5 className={HEADINGS.section}>{title}</h5>
      {children}
    </section>
  );
}

const MODE_LABEL = { flow: 'Flow', grid: 'Grid', absolute: 'Free position' };
const FLOW_LABEL = { block: 'normal flow', 'flex-row': 'a flex row', 'flex-column': 'a flex column', 'wrap-row': 'a wrapping flex row', 'wrap-column': 'a wrapping flex column' };
const int = (value) => { const n = parseInt(value, 10); return Number.isFinite(n) ? n : null; };

/**
 * How the selected element is placed, in the mode it really has: in a flow it is reordered by dragging; in a grid it has a column,
 * a row and spans; with Free position it has X and Y inside its parent. A container can also be turned into a grid (and back).
 */
function LayoutBlock({ element, busy, onLayout, onStyle, grouped, onDistribute }) {
  const info = element?.layoutInfo;
  if (!element || !info) return <Block title="Layout"><p className="rounded-md border border-dashed border-zinc-200 px-2.5 py-2 text-xs text-zinc-500">Select an element to see how it is placed.</p></Block>;
  const p = info.placement;
  const pg = info.parentGrid;
  const own = info.ownGrid;
  const alignEdges = (edges) => <Segmented options={edges.map(([value, label, Icon, rotate]) => ({ value, label, icon: <Icon className={`h-4 w-4 ${rotate ? 'rotate-90' : ''}`} /> }))} value={null} disabled={busy} onChange={(edge) => onLayout({ action: 'align', edge })} />;
  return (
    <Block title="Layout">
      <div className="rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-600">
        <b className="text-zinc-800">{MODE_LABEL[info.mode]}</b>
        {info.mode === 'flow' ? <> · in {FLOW_LABEL[info.flow] || 'the flow'}. Drag it to reorder.</> : null}
        {info.mode === 'grid' && pg ? <> · in a {pg.columns}-column grid. Drag it to another cell, pull a handle to change its span.</> : null}
        {info.mode === 'absolute' ? <> · placed from the top left of its parent. Drag it anywhere inside the parent.</> : null}
      </div>

      {info.mode === 'grid' && p ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Text label="Column" value={String(p.col)} disabled={busy} onCommit={(value) => int(value) && onLayout({ action: 'place', col: int(value) })} />
            <Text label="Row" value={String(p.row)} disabled={busy} onCommit={(value) => int(value) && onLayout({ action: 'place', row: int(value) })} />
            <Text label="Column span" value={String(p.colSpan)} disabled={busy} onCommit={(value) => int(value) && onLayout({ action: 'place', colSpan: int(value) })} />
            <Text label="Row span" value={String(p.rowSpan)} disabled={busy} onCommit={(value) => int(value) && onLayout({ action: 'place', rowSpan: int(value) })} />
          </div>
          <div><span className={labelClass}>Align in its cells</span>{alignEdges([['left', 'Left', AlignLeft], ['center', 'Center', AlignCenter], ['right', 'Right', AlignRight]])}<div className="mt-1.5">{alignEdges([['top', 'Top', AlignStartVertical, true], ['middle', 'Middle', AlignCenterVertical, true], ['bottom', 'Bottom', AlignEndVertical, true]])}</div></div>
          {info.explicit ? <button type="button" disabled={busy} onClick={() => onLayout({ action: 'unplace' })} className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"><RotateCcw className="h-3 w-3" />Let the grid place it</button> : null}
        </>
      ) : null}

      {info.mode === 'absolute' && info.local ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Text label="X" value={String(info.local.x)} disabled={busy} onCommit={(value) => { const n = parseFloat(value); if (Number.isFinite(n)) onLayout({ action: 'xy', x: n }); }} />
            <Text label="Y" value={String(info.local.y)} disabled={busy} onCommit={(value) => { const n = parseFloat(value); if (Number.isFinite(n)) onLayout({ action: 'xy', y: n }); }} />
            <Text label="Width" value={String(info.local.w)} disabled={busy} onCommit={(value) => { const n = parseFloat(value); if (n > 0) onStyle('width', `${Math.round(n)}px`); }} />
            <Text label="Height" value={String(info.local.h)} disabled={busy} onCommit={(value) => { const n = parseFloat(value); if (n > 0) onStyle('height', `${Math.round(n)}px`); }} />
          </div>
          <p className="text-[10px] text-zinc-400">X and Y are measured from the top left of the parent, in pixels.</p>
          <div><span className={labelClass}>Align in parent</span>{alignEdges([['left', 'Left', AlignLeft], ['center', 'Center', AlignCenter], ['right', 'Right', AlignRight]])}<div className="mt-1.5">{alignEdges([['top', 'Top', AlignStartVertical, true], ['middle', 'Middle', AlignCenterVertical, true], ['bottom', 'Bottom', AlignEndVertical, true]])}</div></div>
        </>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {info.mode !== 'absolute' ? <button type="button" disabled={busy} onClick={() => onLayout({ action: 'free-on' })} title="Takes the element out of the flow and places it freely inside its parent, exactly where it is now" className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40">Free position</button> : null}
        {info.mode === 'absolute' && info.free ? <button type="button" disabled={busy} onClick={() => onLayout({ action: 'free-off' })} className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40">Back into the flow</button> : null}
        {info.legacyOffset ? <button type="button" disabled={busy} onClick={() => onLayout({ action: 'reset-offset' })} title="Removes a position offset saved by an earlier version of the editor" className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs text-amber-900 hover:bg-amber-100 disabled:opacity-40"><RotateCcw className="h-3 w-3" />Remove old offset</button> : null}
      </div>

      {info.container ? (
        <div className="space-y-2 rounded-md border border-zinc-200 p-2.5">
          <span className={labelClass}>This container</span>
          {own ? (
            <>
              <p className="text-[11px] text-zinc-500">A grid of {own.columns} columns and {own.rows} rows. Its children are placed in its cells.</p>
              <div className="grid grid-cols-2 gap-2">
                <Text label="Columns" value={String(own.columns)} disabled={busy} onCommit={(value) => int(value) && onLayout({ action: 'grid-columns', columns: int(value) })} />
                <Text label="Gap (px)" value={String(own.colGap)} disabled={busy} onCommit={(value) => int(value) !== null && onLayout({ action: 'grid-gap', gap: int(value) })} />
              </div>
              {own.inline ? <button type="button" disabled={busy} onClick={() => onLayout({ action: 'to-flow' })} className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40">Back to flow layout</button> : null}
            </>
          ) : (
            <>
              <p className="text-[11px] text-zinc-500">Its children follow the flow. As a grid, each child gets cells of its own and can be dragged between them.</p>
              <button type="button" disabled={busy} onClick={() => onLayout({ action: 'make-grid', columns: 12, gap: 20 })} className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40">Make it a 12-column grid</button>
            </>
          )}
        </div>
      ) : null}

      {grouped >= 3 ? (
        <div>
          <span className={labelClass}>Distribute {grouped} selected</span>
          <Segmented options={[{ value: 'x', label: 'Horizontally', icon: <AlignHorizontalDistributeCenter className="h-4 w-4" /> }, { value: 'y', label: 'Vertically', icon: <AlignVerticalDistributeCenter className="h-4 w-4" /> }]} value={null} disabled={busy} onChange={onDistribute} />
        </div>
      ) : null}
    </Block>
  );
}

const ENTRANCES = { none: '', fade: 've-fade 0.6s ease both', rise: 've-rise 0.6s ease both' };
const entranceOf = (name) => (name === 've-fade' ? 'fade' : name === 've-rise' ? 'rise' : 'none');

/**
 * The Alignment tab: the whole section first (text alignment, padding, height, entrance, layout), then the selected element
 * (alignment, size, spacing) and the screen-size overrides. Every control writes a real style; none of them asks the AI.
 */
export default function SectionAlignmentTab({ onLayout, onDistribute, grouped, element, root, device, busy, overrides, onStyle, onRootStyle, onRootManaged, onReset, onResetAll }) {
  const rs = root?.computedStyles || {};
  const es = element?.computedStyles || {};
  const rootIsFlex = (rs.display || '').includes('flex');
  const rootIsGrid = (rs.display || '').includes('grid');
  const setRoot = (props, value) => (Array.isArray(props) ? props : [props]).forEach((prop) => onRootStyle(prop, value));
  const textAlign = ['left', 'center', 'right'].includes(rs.textAlign) ? rs.textAlign : (rs.textAlign === 'start' ? 'left' : '');
  const horizontal = rs.paddingLeft !== undefined ? px(rs.paddingLeft) : 0;
  const vertical = rs.paddingTop !== undefined ? px(rs.paddingTop) : 0;
  const height = rs.minHeight && rs.minHeight !== '0px' && rs.minHeight !== 'auto' ? px(rs.minHeight) : px(rs.boxHeight);
  const hOptions = [{ value: 0, label: 'Left', icon: <AlignLeft className="h-4 w-4" /> }, { value: 1, label: 'Center', icon: <AlignCenter className="h-4 w-4" /> }, { value: 2, label: 'Right', icon: <AlignRight className="h-4 w-4" /> }];
  const vPlan = element ? alignmentStyles(element, 'v', 0) : null;
  const vOptions = [{ value: 0, label: 'Top', icon: <AlignStartVertical className="h-4 w-4 rotate-90" />, disabled: !vPlan }, { value: 1, label: 'Center', icon: <AlignCenterVertical className="h-4 w-4 rotate-90" />, disabled: !vPlan }, { value: 2, label: 'Bottom', icon: <AlignEndVertical className="h-4 w-4 rotate-90" />, disabled: !vPlan }];
  const alignElement = (axis) => (index) => { (alignmentStyles(element, axis, index) || []).forEach(([prop, value]) => onStyle(prop, value)); };
  const hiddenHere = element?.layout?.hidden || false;
  const overrideList = Object.entries(overrides || {});
  const entrance = entranceOf(String(rs.animationName || '').split(',')[0].trim());

  return (
    <div>
      <p className="border-b border-zinc-100 bg-zinc-50 px-4 py-2 text-[11px] leading-snug text-zinc-500">
        Editing <b className="text-zinc-700">{DEVICE_LABEL[device]}</b>.{' '}
        {device === 'desktop' ? 'Changes apply to every screen size unless tablet or mobile has its own value.' : `Changes apply only below ${device === 'tablet' ? '1024' : '768'}px. Desktop keeps its own styles.`}
      </p>

      <LayoutBlock element={element} busy={busy} onLayout={onLayout} onStyle={onStyle} grouped={grouped} onDistribute={onDistribute} />

      <Block title="Selected element">
        {element ? (
          <>
            <div className="rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-600">
              <span className="font-mono font-semibold text-zinc-800">&lt;{element.tagName}&gt;</span>{element.text ? <span className="ml-1.5 truncate">{element.text.slice(0, 40)}</span> : null}
            </div>
            <div>
              <span className={labelClass}>Horizontal</span>
              <Segmented options={hOptions} value={null} disabled={busy} onChange={alignElement('h')} />
            </div>
            <div>
              <span className={labelClass}>Vertical</span>
              <Segmented options={vOptions} value={null} disabled={busy} onChange={alignElement('v')} />
              {!vPlan ? <p className="mt-1 text-[10px] text-zinc-400">Vertical alignment needs a flex or grid parent. This element sits in normal flow, so only its position in the order and spacing can change.</p> : null}
            </div>
          </>
        ) : <p className="rounded-md border border-dashed border-zinc-200 px-2.5 py-2 text-xs text-zinc-500">Select a text or image on the canvas to align it within the section.</p>}
      </Block>

      <Block title="All text in section">
        <Segmented options={[{ value: 'left', label: 'Left', icon: <AlignLeft className="h-4 w-4" /> }, { value: 'center', label: 'Center', icon: <AlignCenter className="h-4 w-4" /> }, { value: 'right', label: 'Right', icon: <AlignRight className="h-4 w-4" /> }]}
          value={textAlign} disabled={busy || !root} onChange={(value) => setRoot('textAlign', value)} />
      </Block>

      <Block title="Spacing">
        <Slider label="Horizontal padding" value={horizontal} max={240} disabled={busy || !root} onChange={(value) => setRoot(['paddingLeft', 'paddingRight'], `${value}px`)} />
        <Slider label="Vertical padding" value={vertical} max={240} disabled={busy || !root} onChange={(value) => setRoot(['paddingTop', 'paddingBottom'], `${value}px`)} />
        <Slider label="Section height" value={height} min={0} max={1400} step={4} disabled={busy || !root} onChange={(value) => setRoot('minHeight', `${value}px`)} />
        <div className="grid grid-cols-2 gap-2">
          <Text label="Height" value={rs.height === 'auto' ? '' : rs.height} placeholder="auto" disabled={busy || !root} onCommit={(value) => setRoot('height', value)} />
          <Text label="Min height" value={rs.minHeight === '0px' ? '' : rs.minHeight} placeholder="0" disabled={busy || !root} onCommit={(value) => setRoot('minHeight', value)} />
          <Text label="Section width" value={rs.maxWidth === 'none' ? '' : rs.maxWidth} placeholder="max width" disabled={busy || !root} onCommit={(value) => setRoot('maxWidth', value)} />
          <Select label="Overflow" value={rs.overflow} options={['visible', 'hidden', 'auto', 'scroll']} disabled={busy || !root} onChange={(value) => setRoot('overflow', value)} />
        </div>
      </Block>

      <Block title="Section layout">
        <div className="grid grid-cols-2 gap-2">
          {rootIsFlex ? <Select label="Direction" value={rs.flexDirection} options={['row', 'row-reverse', 'column', 'column-reverse']} disabled={busy} onChange={(value) => setRoot('flexDirection', value)} /> : null}
          {rootIsFlex || rootIsGrid ? <Select label="Distribution" value={rs.justifyContent} options={['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly']} disabled={busy} onChange={(value) => setRoot('justifyContent', value)} /> : null}
          {rootIsFlex || rootIsGrid ? <Select label="Align items" value={rs.alignItems} options={['stretch', 'flex-start', 'center', 'flex-end', 'baseline']} disabled={busy} onChange={(value) => setRoot('alignItems', value)} /> : null}
          {rootIsFlex || rootIsGrid ? <Text label="Column gap" value={rs.columnGap === 'normal' ? '' : rs.columnGap} placeholder="24px" disabled={busy} onCommit={(value) => setRoot('columnGap', value)} /> : null}
          {rootIsFlex || rootIsGrid ? <Text label="Row gap" value={rs.rowGap === 'normal' ? '' : rs.rowGap} placeholder="24px" disabled={busy} onCommit={(value) => setRoot('rowGap', value)} /> : null}
          {rootIsGrid ? <Text label="Grid columns" value={rs.gridTemplateColumns === 'none' ? '' : rs.gridTemplateColumns} placeholder="repeat(3, 1fr)" disabled={busy} onCommit={(value) => setRoot('gridTemplateColumns', value)} /> : null}
          <label className="block">
            <span className={labelClass}>Background color</span>
            <input type="color" disabled={busy || !root} value={hex(rs.backgroundColor)} onChange={(event) => setRoot('backgroundColor', event.target.value)} className="h-7 w-full cursor-pointer rounded-md border border-zinc-200 bg-white p-0.5" />
          </label>
          <Text label="Background image" value={(rs.backgroundImage || '').startsWith('url(') ? rs.backgroundImage.replace(/^url\(["']?|["']?\)$/g, '') : ''} placeholder="/images/hero.jpg" disabled={busy || !root}
            onCommit={(value) => { setRoot('backgroundImage', value ? `url(${value})` : ''); if (value) { setRoot('backgroundSize', 'cover'); setRoot('backgroundPosition', 'center'); } }} />
        </div>
        {!rootIsFlex && !rootIsGrid ? <p className="text-[10px] text-zinc-400">This section uses normal flow: it has no direction, columns or gap of its own. Select a grid or flex container inside it to change those.</p> : null}
      </Block>

      <Block title="Behaviour">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-700">Entrance</span>
          <Segmented options={[{ value: 'none', label: 'None' }, { value: 'fade', label: 'Fade' }, { value: 'rise', label: 'Rise' }]} value={entrance} disabled={busy || !root} onChange={(value) => onRootManaged('animation', ENTRANCES[value])} />
        </div>
        <label className="flex items-center justify-between gap-2 text-xs text-zinc-700">
          <span>Hide on mobile (section)</span>
          <input type="checkbox" disabled={busy || !root} checked={Boolean(root?.layout?.hidden && device === 'mobile')} onChange={(event) => onRootStyle('display', event.target.checked ? 'none' : '', 'mobile')} className="h-4 w-4 accent-blue-600" />
        </label>
      </Block>

      {element ? (
        <Block title="Element size and spacing">
          <div className="grid grid-cols-2 gap-2">
            <Text label="Width" value={es.width} disabled={busy} onCommit={(value) => onStyle('width', value)} />
            <Text label="Height" value={es.height} disabled={busy} onCommit={(value) => onStyle('height', value)} />
            <Text label="Padding top" value={es.paddingTop} disabled={busy} onCommit={(value) => onStyle('paddingTop', value)} />
            <Text label="Padding bottom" value={es.paddingBottom} disabled={busy} onCommit={(value) => onStyle('paddingBottom', value)} />
            <Text label="Padding left" value={es.paddingLeft} disabled={busy} onCommit={(value) => onStyle('paddingLeft', value)} />
            <Text label="Padding right" value={es.paddingRight} disabled={busy} onCommit={(value) => onStyle('paddingRight', value)} />
            <Text label="Margin top" value={es.marginTop} disabled={busy} onCommit={(value) => onStyle('marginTop', value)} />
            <Text label="Margin bottom" value={es.marginBottom} disabled={busy} onCommit={(value) => onStyle('marginBottom', value)} />
            {(es.display || '').includes('flex') || (es.display || '').includes('grid') ? <Text label="Gap" value={es.gap === 'normal' ? '' : es.gap} disabled={busy} onCommit={(value) => onStyle('gap', value)} /> : null}
          </div>
          <p className="text-[10px] text-zinc-400">Drag the element on the canvas to reorder it in its row, column or grid. Margins and gaps keep the layout responsive.</p>
        </Block>
      ) : null}

      {element ? (
        <Block title={`Responsive · ${DEVICE_LABEL[device]}`}>
          <label className="flex items-center justify-between gap-2 text-xs text-zinc-700">
            <span>{device === 'desktop' ? 'Hide this element' : `Hide on ${device}`}</span>
            <input type="checkbox" disabled={busy} checked={Boolean(hiddenHere)} onChange={(event) => onStyle('display', event.target.checked ? 'none' : '')} className="h-4 w-4 accent-blue-600" />
          </label>
          {device !== 'desktop' ? (
            overrideList.length ? (
              <ul className="space-y-1">
                {overrideList.map(([prop, value]) => (
                  <li key={prop} className="flex items-center justify-between gap-2 rounded border border-zinc-200 bg-white px-2 py-1 text-[11px]">
                    <span className="truncate"><span className="font-mono text-zinc-700">{prop}</span>: <span className="text-zinc-500">{value}</span></span>
                    <button type="button" disabled={busy} onClick={() => onReset(prop)} title={`Reset ${prop} on ${device}`} aria-label={`Reset ${prop} on ${device}`} className="text-zinc-400 hover:text-zinc-800"><RotateCcw className="h-3 w-3" /></button>
                  </li>
                ))}
                <li><button type="button" disabled={busy} onClick={onResetAll} className="text-[11px] font-medium text-[#A4493A] underline underline-offset-2">Reset all {device} overrides</button></li>
              </ul>
            ) : <p className="text-[10px] text-zinc-400">No {device}-only styles on this element yet.</p>
          ) : null}
        </Block>
      ) : null}
    </div>
  );
}
