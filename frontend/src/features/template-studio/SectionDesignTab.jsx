import React, { useState } from 'react';
import { Block, Segmented, Slider } from './SectionAlignmentTab';
import { IMAGE_LAYOUTS } from './imageLayouts';
import SectionDesignExtras from './SectionDesignExtras';

const labelClass = 'mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-zinc-500';
const DEVICE_LABEL = { desktop: 'Desktop', tablet: 'Tablet', mobile: 'Mobile' };
const px = (value) => { const n = parseFloat(value); return Number.isFinite(n) ? Math.round(n) : 0; };
const toHex = (css, fallback = '#ffffff') => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(css || ''); if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return fallback; return `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`; };
const isHex = (value) => /^#[0-9a-f]{6}$/i.test(value);

// Width presets: what the section's own box does across the page. Full bleed spans the window; Full is the site's usual content width; Inset is narrower with side margins.
const WIDTHS = {
  bleed: [['maxWidth', 'none'], ['width', '100%'], ['marginLeft', '0px'], ['marginRight', '0px']],
  full: [['maxWidth', '1280px'], ['width', '100%'], ['marginLeft', 'auto'], ['marginRight', 'auto']],
  inset: [['maxWidth', '720px'], ['width', '100%'], ['marginLeft', 'auto'], ['marginRight', 'auto']]
};
const widthOf = (rs) => { const max = rs.maxWidth; if (!max || max === 'none') return 'bleed'; const n = px(max); return n >= 1100 ? 'full' : n > 0 ? 'inset' : 'bleed'; };
// A taller section centres its content between top and bottom (instead of leaving the extra height empty below it).
const centreIn = (rs) => [...((rs.display || '') === 'block' ? [['display', 'flow-root']] : []), ...((rs.display || '').includes('flex') && String(rs.flexDirection || '').startsWith('column') ? [['justifyContent', 'center']] : [['alignContent', 'center']])];
const HEIGHTS = { s: 320, m: 480, l: 640 };
const heightOf = (min) => (!min ? 'auto' : Object.entries(HEIGHTS).find(([, v]) => v === min)?.[0] || 'custom');
const SHADOWS = { none: 'none', soft: '0 2px 12px rgba(0,0,0,.08)', medium: '0 8px 28px rgba(0,0,0,.14)', strong: '0 18px 50px rgba(0,0,0,.25)' };
const shadowOf = (css) => (!css || css === 'none' ? 'none' : Object.entries(SHADOWS).find(([, v]) => v === css)?.[0] || 'medium');
// Colour presets set the section's background and text colour together; they never touch the website's global theme.
const PRESETS = [['Light', '#ffffff', '#1f2937'], ['Warm', '#f7f3ea', '#2b2823'], ['Sage', '#e8f0e8', '#243b27'], ['Dark', '#1f2937', '#f9fafb'], ['Forest', '#2f4a31', '#f4f1e8'], ['Ink', '#0f172a', '#e2e8f0']];

function Color({ label, value, disabled, onChange }) {
  const [text, setText] = useState('');
  const shown = text || value;
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <span className="flex items-center gap-1.5">
        <input type="color" disabled={disabled} value={value} onChange={(e) => { setText(''); onChange(e.target.value); }} className="h-7 w-9 shrink-0 cursor-pointer rounded-md border border-zinc-200 bg-white p-0.5" />
        <input type="text" disabled={disabled} value={shown} aria-label={`${label} hex`} maxLength={7} onChange={(e) => { const v = e.target.value.startsWith('#') ? e.target.value : `#${e.target.value}`; setText(v); if (isHex(v)) onChange(v.toLowerCase()); }} onBlur={() => setText('')}
          className="w-full rounded-md border border-zinc-200 bg-white px-2 py-1 font-mono text-xs text-zinc-800 focus:border-zinc-500 focus:outline-none" />
      </span>
    </label>
  );
}

/**
 * Section-level design settings (width, height, spacing, colours, border, columns), written as style changes of the section's own root
 * element. They go through the same live, per-device path as the Alignment tab: the preview updates at once, desktop / tablet / mobile
 * keep their own values, and Save writes them into the page code (version history and publishing see them like any other edit).
 */
export default function SectionDesignTab({ root, device, busy, onRootStyle, onHeightChosen, onChangeImageLayout, imageLayout, pictureCount = 0, imageLayoutBusy, groupState, onGroupStyle }) {
  const rs = root?.computedStyles || {};
  const off = busy || !root;
  const set = (pairs) => pairs.forEach(([prop, value]) => onRootStyle(prop, value));
  const grid = (rs.display || '').includes('grid');
  const minHeight = rs.minHeight && rs.minHeight !== '0px' && rs.minHeight !== 'auto' ? px(rs.minHeight) : 0;
  const hMode = heightOf(minHeight);
  const [customHeight, setCustomHeight] = useState(false);
  const [convertTo, setConvertTo] = useState('');
  const columns = grid ? (String(rs.gridTemplateColumns || '').split(' ').filter(Boolean).length || 1) : 0;
  const bg = toHex(rs.backgroundColor);
  const text = toHex(rs.color, '#1f2937');
  const border = toHex(rs.borderTopColor, '#e5e7eb');

  return (
    <div>
      <p className="border-b border-zinc-100 bg-zinc-50 px-4 py-2 text-[11px] leading-snug text-zinc-500">
        Section design for <b className="text-zinc-700">{DEVICE_LABEL[device]}</b>. {device === 'desktop' ? 'Applies to every screen unless tablet or mobile has its own value.' : `Applies only below ${device === 'tablet' ? '1024' : '768'}px; desktop keeps its own.`} Changes show at once and are saved with Save.
      </p>
      {!root ? <p className="px-4 py-3 text-xs text-zinc-500">Select a section to design it.</p> : null}

      {imageLayout || pictureCount >= 2 ? (
        <Block title="Layout type">
          <select value={imageLayout || ''} disabled={busy || imageLayoutBusy} aria-label="Layout type"
            onChange={(e) => { if (imageLayout) onChangeImageLayout(e.target.value); else if (e.target.value) setConvertTo(e.target.value); }}
            className="w-full rounded-md border border-zinc-200 bg-white px-2 py-1.5 text-xs text-zinc-800 focus:border-zinc-500 focus:outline-none">
            {imageLayout ? null : <option value="">Choose a gallery type…</option>}
            {['Gallery', 'Balanced', 'Feature', 'Flowing'].map((group) => <optgroup key={group} label={group === 'Gallery' ? 'Galleries' : `Compositions: ${group}`}>{IMAGE_LAYOUTS.filter((l) => l.group === group).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</optgroup>)}
          </select>
          {imageLayout ? <p className="text-[10px] text-zinc-400">Your pictures, their order and alt text are kept. Save or discard other edits first.</p> : null}
          {!imageLayout && convertTo ? (
            <div className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-900">
              <p>This section shows {pictureCount} pictures. They become <b>{IMAGE_LAYOUTS.find((l) => l.id === convertTo)?.name}</b> with their order and alt text. The heading is kept as the gallery title; other text and buttons in this section are removed (Version history can bring them back).</p>
              <div className="flex gap-2">
                <button type="button" disabled={busy || imageLayoutBusy} onClick={() => { const id = convertTo; setConvertTo(''); onChangeImageLayout(id, true); }} className="rounded bg-zinc-900 px-2 py-1 font-semibold text-white disabled:opacity-50">Make gallery</button>
                <button type="button" onClick={() => setConvertTo('')} className="rounded border border-amber-300 px-2 py-1">Cancel</button>
              </div>
            </div>
          ) : null}
        </Block>
      ) : null}

      <Block title="Width">
        <Segmented options={[{ value: 'bleed', label: 'Full bleed' }, { value: 'full', label: 'Full' }, { value: 'inset', label: 'Inset' }]} value={widthOf(rs)} disabled={off} onChange={(v) => set(WIDTHS[v])} />
        <p className="text-[10px] text-zinc-400">Full bleed: edge to edge. Full: 1280px. Inset: a narrow 720px column. The section's own box changes, so it shows most with a background colour.</p>
      </Block>

      <Block title="Height">
        <Segmented options={[{ value: 'auto', label: 'Auto' }, { value: 's', label: 'S' }, { value: 'm', label: 'M' }, { value: 'l', label: 'L' }, { value: 'custom', label: 'Custom' }]}
          value={customHeight ? 'custom' : hMode} disabled={off}
          onChange={(v) => { if (v === 'custom') { setCustomHeight(true); onHeightChosen?.(true); if (!minHeight) { onRootStyle('minHeight', '400px'); set(centreIn(rs)); } return; } setCustomHeight(false); onHeightChosen?.(v !== 'auto'); onRootStyle('minHeight', v === 'auto' ? '' : `${HEIGHTS[v]}px`); if (v !== 'auto') set(centreIn(rs)); }} />
        {customHeight || hMode === 'custom' ? <Slider label="Custom height" value={minHeight || 400} min={120} max={1400} step={4} disabled={off} onChange={(v) => { onHeightChosen?.(true); onRootStyle('minHeight', `${v}px`); set(centreIn(rs)); }} /> : null}
        <p className="text-[10px] text-zinc-400">A minimum height with the content centred in it. The section grows with its content, so nothing is clipped.</p>
      </Block>

      {grid ? (
        <Block title="Columns">
          <Segmented options={[1, 2, 3, 4].map((n) => ({ value: n, label: String(n) }))} value={columns} disabled={off} onChange={(n) => onRootStyle('gridTemplateColumns', `repeat(${n}, minmax(0, 1fr))`)} />
          <p className="text-[10px] text-zinc-400">Change the screen size above to give tablet or mobile their own column count.</p>
        </Block>
      ) : null}

      <Block title="Colors">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Color presets">
          {PRESETS.map(([name, back, front]) => (
            <button key={name} type="button" disabled={off} title={name} aria-label={`${name} preset`} onClick={() => set([['backgroundColor', back], ['color', front]])}
              className="flex h-8 w-12 items-center justify-center rounded-md border border-zinc-200 text-[11px] font-semibold disabled:opacity-40" style={{ background: back, color: front }}>Aa</button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Color label="Background" value={bg} disabled={off} onChange={(v) => onRootStyle('backgroundColor', v)} />
          <Color label="Text" value={text} disabled={off} onChange={(v) => onRootStyle('color', v)} />
        </div>
        <p className="text-[10px] text-zinc-400">Only this section changes; the website's theme colours are not touched. Colours of a single heading or button: select it on the canvas.</p>
      </Block>

      <SectionDesignExtras state={groupState} disabled={off} device={device} onGroup={(g, p, v) => onGroupStyle?.(g, p, v)} />

      <Block title="Spacing">
        <Slider label="Top padding" value={px(rs.paddingTop)} max={320} disabled={off} onChange={(v) => onRootStyle('paddingTop', `${v}px`)} />
        <Slider label="Bottom padding" value={px(rs.paddingBottom)} max={320} disabled={off} onChange={(v) => onRootStyle('paddingBottom', `${v}px`)} />
        <Slider label="Left padding" value={px(rs.paddingLeft)} max={240} disabled={off} onChange={(v) => onRootStyle('paddingLeft', `${v}px`)} />
        <Slider label="Right padding" value={px(rs.paddingRight)} max={240} disabled={off} onChange={(v) => onRootStyle('paddingRight', `${v}px`)} />
        {grid || (rs.display || '').includes('flex') ? (<>
          <Slider label="Column gap" value={px(rs.columnGap)} max={160} disabled={off} onChange={(v) => onRootStyle('columnGap', `${v}px`)} />
          <Slider label="Row gap" value={px(rs.rowGap)} max={160} disabled={off} onChange={(v) => onRootStyle('rowGap', `${v}px`)} />
        </>) : null}
      </Block>

      <Block title="Border and shadow">
        <Slider label="Corner radius" value={px(rs.borderTopLeftRadius)} max={80} disabled={off} onChange={(v) => onRootStyle('borderRadius', `${v}px`)} />
        <Slider label="Border width" value={px(rs.borderTopWidth)} max={16} disabled={off} onChange={(v) => set([['borderStyle', v ? 'solid' : 'none'], ['borderWidth', `${v}px`], ['borderColor', border]])} />
        <Color label="Border color" value={border} disabled={off} onChange={(v) => set([['borderStyle', 'solid'], ['borderColor', v]])} />
        <div>
          <span className={labelClass}>Shadow</span>
          <Segmented options={Object.keys(SHADOWS).map((k) => ({ value: k, label: k[0].toUpperCase() + k.slice(1) }))} value={shadowOf(rs.boxShadow)} disabled={off} onChange={(k) => onRootStyle('boxShadow', SHADOWS[k])} />
        </div>
      </Block>
    </div>
  );
}
