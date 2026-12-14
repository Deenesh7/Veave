import React, { useEffect, useRef, useState } from 'react';
import { Grid3x3 } from 'lucide-react';
import { ink, muted, line } from './ui';

export const DEFAULT_GRID = { show: true, square: true, cols: 24, gutter: 11, margin: 0, rows: false, rowSize: 40, place: true, cell: true, snap: false, snapColumns: true, snapElements: true, snapEdges: true, snapCenter: true };

/** What the preview frame needs to know to snap (the guide itself is never sent into the website). */
export const snapOf = (grid) => ({ square: grid.square, enabled: grid.snap, columns: grid.snapColumns, elements: grid.snapElements, edges: grid.snapEdges, center: grid.snapCenter, cols: grid.cols, gutter: grid.gutter, margin: grid.margin, rows: grid.rows, rowSize: grid.rowSize, place: grid.place, cell: grid.cell });

/**
 * The editor's grid guide, drawn only while something is being dragged or resized: rounded cells in `cols` columns with the gutter and the
 * outer margin, as one SVG pattern (a single element, never a box per cell), plus the centre line. It is drawn over everything, pictures included, so the cells under placed images stay visible. It is an absolutely positioned layer
 * of the studio window, a sibling of the preview frame inside the same scaled box: never part of the website, never takes a click, never
 * changes any size, not saved and not published. `box` is the section's content area in the frame's own coordinates.
 */
export function GridGuide({ box, grid, active }) {
  if (!grid.show || !active || !box || box.width < 40) return null;
  const square = Boolean(grid.square);
  // The grid covers what an element can really be moved in: the section's content area in columns, plus one column of cells in each side
  // margin (the space between the section's edge and its content). Nothing is drawn where an element cannot go.
  const pad = box.pad || { left: box.left, top: box.top, width: box.width, height: box.height };
  const left = pad.left;
  const top = pad.top;
  const height = pad.height;
  const frameWidth = pad.width;
  const contentLeft = box.left - pad.left;
  const cols = Math.max(1, Math.min(box.width < 600 ? 8 : 24, Number(grid.cols) || 12));
  const gutter = Math.max(0, Number(grid.gutter) || 0);
  const margin = Math.max(0, Math.min(box.width / 3, Number(grid.margin) || 0));
  const inner = box.width - 2 * margin;
  const width = (inner - gutter * (cols - 1)) / cols;
  if (!(width > 1) || !(height > 8)) return null;
  const row = square ? width : Math.max(8, Number(grid.rowSize) || 40);
  const rowGap = square ? gutter : Math.min(16, Math.max(4, Math.round(gutter / 2)));
  const sideLeft = 0;
  const sideRight = 0;
  const cell = (w) => ['rgba(255,255,255,0.55)', 'rgba(24,24,27,0.32)'].map((stroke, i) => <rect key={i} x="0.5" y="0.5" width={Math.max(1, w - 1)} height={Math.max(1, row - 1)} rx={Math.min(6, w / 4)} fill="none" stroke={stroke} strokeWidth={i ? 1 : 2} />);
  return (
    <div aria-hidden="true" data-studio-grid-overlay className="pointer-events-none absolute left-0 top-0 z-10 h-full w-full overflow-hidden">
      <svg className="absolute" style={{ left, top }} width={frameWidth} height={height}>
        <defs>
          <pattern id="studio-guide-cell" x={contentLeft + margin} y="0" width={width + gutter} height={row + rowGap} patternUnits="userSpaceOnUse">{cell(width)}</pattern>
          {sideLeft >= 8 ? <pattern id="studio-guide-cell-l" x="0" y="0" width={sideLeft} height={row + rowGap} patternUnits="userSpaceOnUse">{cell(sideLeft)}</pattern> : null}
          {sideRight >= 8 ? <pattern id="studio-guide-cell-r" x={contentLeft + box.width} y="0" width={sideRight} height={row + rowGap} patternUnits="userSpaceOnUse">{cell(sideRight)}</pattern> : null}
        </defs>
        <rect x={contentLeft + margin} y="0" width={inner} height={height} fill="url(#studio-guide-cell)" />
        {sideLeft >= 8 ? <rect x="0" y="0" width={sideLeft} height={height} fill="url(#studio-guide-cell-l)" /> : null}
        {sideRight >= 8 ? <rect x={contentLeft + box.width} y="0" width={sideRight} height={height} fill="url(#studio-guide-cell-r)" /> : null}
        <line x1={contentLeft + box.width / 2} x2={contentLeft + box.width / 2} y1="0" y2={height} stroke="#2F7BFF" strokeWidth="1" strokeDasharray="3 3" />
      </svg>
    </div>
  );
}

const Check = ({ label, checked, onChange, disabled }) => (
  <label className={`flex items-center justify-between gap-3 py-1 text-xs ${disabled ? 'opacity-40' : ''} ${ink}`}>
    <span>{label}</span>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} className="h-3.5 w-3.5 accent-[#2F7BFF]" />
  </label>
);
const Num = ({ label, value, min, max, onChange }) => (
  <label className={`flex items-center justify-between gap-3 py-1 text-xs ${ink}`}>
    <span>{label}</span>
    <input type="number" value={value} min={min} max={max} onChange={(event) => { const n = Number(event.target.value); if (Number.isFinite(n)) onChange(Math.max(min, Math.min(max, n))); }} className={`w-16 rounded border ${line} bg-white px-1.5 py-0.5 text-right text-xs`} />
  </label>
);

/** The Grid button and its settings: show the guide, its columns, gutter, margin and rows, and the optional snapping. */
export function GridMenu({ grid, onChange }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => { if (box.current && !box.current.contains(event.target)) setOpen(false); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} title="Grid and snapping (the grid shows while you drag)" className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium ${open ? 'bg-[#EAE5D9]' : ''} ${ink} hover:bg-[#EAE5D9]`}>
        <Grid3x3 className="h-4 w-4" />Grid
      </button>
      {open ? (
        <div role="dialog" aria-label="Grid guide and snapping" className={`absolute right-0 top-full z-50 mt-1 w-64 rounded-lg border ${line} bg-white p-3 shadow-xl`}>
          <p className={`mb-1 text-[10px] font-semibold uppercase tracking-wider ${muted}`}>Guide (editor only)</p>
          <Check label="Show the grid while dragging" checked={grid.show} onChange={(value) => onChange({ show: value })} />
          <Check label="Square cells" checked={grid.square} onChange={(value) => onChange({ square: value })} />
          <Check label="Drag elements anywhere on the grid" checked={grid.place} onChange={(value) => onChange({ place: value })} />
          <Check label="Snap elements to the grid cells" checked={grid.cell} disabled={!grid.place} onChange={(value) => onChange({ cell: value })} />
          <Num label="Columns" value={grid.cols} min={1} max={24} onChange={(value) => onChange({ cols: value })} />
          <Num label="Gutter (px)" value={grid.gutter} min={0} max={80} onChange={(value) => onChange({ gutter: value })} />
          <Num label="Outer margin (px)" value={grid.margin} min={0} max={400} onChange={(value) => onChange({ margin: value })} />
          {grid.square ? null : <Check label="Row guides" checked={grid.rows} onChange={(value) => onChange({ rows: value })} />}
          {grid.rows && !grid.square ? <Num label="Row height (px)" value={grid.rowSize} min={8} max={200} onChange={(value) => onChange({ rowSize: value })} /> : null}
          <p className={`mb-1 mt-2 border-t ${line} pt-2 text-[10px] font-semibold uppercase tracking-wider ${muted}`}>Snapping (free-positioned elements)</p>
          <Check label="Enable snapping" checked={grid.snap} onChange={(value) => onChange({ snap: value })} />
          <Check label="Snap to columns" checked={grid.snapColumns} disabled={!grid.snap} onChange={(value) => onChange({ snapColumns: value })} />
          <Check label="Snap to nearby elements" checked={grid.snapElements} disabled={!grid.snap} onChange={(value) => onChange({ snapElements: value })} />
          <Check label="Snap to parent edges" checked={grid.snapEdges} disabled={!grid.snap} onChange={(value) => onChange({ snapEdges: value })} />
          <Check label="Snap to center lines" checked={grid.snapCenter} disabled={!grid.snap} onChange={(value) => onChange({ snapCenter: value })} />
          <p className={`mt-2 text-[10px] leading-snug ${muted}`}>The guide is only a reference. It never changes the website, and nothing snaps unless snapping is on.</p>
        </div>
      ) : null}
    </div>
  );
}
