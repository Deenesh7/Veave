import React, { useState } from 'react';
import { Block, Segmented, Slider } from './SectionAlignmentTab';

const labelClass = 'mb-0.5 block text-[10px] font-bold uppercase tracking-wider text-zinc-500';
const isHex = (value) => /^#[0-9a-f]{6}$/i.test(value);
const RATIOS = [{ value: '', label: 'Auto' }, { value: '1 / 1', label: '1:1' }, { value: '4 / 3', label: '4:3' }, { value: '16 / 9', label: '16:9' }, { value: '3 / 4', label: '3:4' }];
const normRatio = (css) => String(css || '').replace(/\s*\/\s*/, ' / ').replace(/^(\d+) \/ 1$/, '$1 / 1');

function ColorField({ label, value, disabled, onChange }) {
  const [text, setText] = useState('');
  const shown = text || value || '#000000';
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <span className="flex items-center gap-1.5">
        <input type="color" disabled={disabled} value={isHex(value) ? value : '#000000'} onChange={(e) => { setText(''); onChange(e.target.value); }} className="h-7 w-9 shrink-0 cursor-pointer rounded-md border border-zinc-200 bg-white p-0.5" />
        <input type="text" disabled={disabled} value={shown} aria-label={`${label} hex`} maxLength={7}
          onChange={(e) => { const v = e.target.value.startsWith('#') ? e.target.value : `#${e.target.value}`; setText(v); if (isHex(v)) onChange(v.toLowerCase()); }} onBlur={() => setText('')}
          className="w-full rounded-md border border-zinc-200 bg-white px-2 py-1 font-mono text-xs text-zinc-800 focus:border-zinc-500 focus:outline-none" />
      </span>
    </label>
  );
}

/**
 * Settings for the parts inside a section, written for every heading / text / button / picture of the section at once (the frame applies
 * them one by one with the editor's own style messages, so they are per-device, undoable and saved with Save). Only the groups the section
 * really has are shown. `state` is what the frame reports (design-group-state); `onGroup(group, property, value)` changes a group.
 */
export default function SectionDesignExtras({ state, disabled, device, onGroup }) {
  if (!state) return null;
  const { headings, text, buttons, images, gallery } = state;
  const which = device === 'desktop' ? 'every screen' : device;
  return (
    <>
      {headings || text || buttons ? (
        <Block title="Text and button colors">
          <div className="grid grid-cols-2 gap-2">
            {headings ? <ColorField label="Heading" value={headings.color} disabled={disabled} onChange={(v) => onGroup('headings', 'color', v)} /> : null}
            {text ? <ColorField label="Body text" value={text.color} disabled={disabled} onChange={(v) => onGroup('text', 'color', v)} /> : null}
            {buttons ? <ColorField label="Button" value={buttons.background} disabled={disabled} onChange={(v) => onGroup('buttons', 'backgroundColor', v)} /> : null}
            {buttons ? <ColorField label="Button text" value={buttons.color} disabled={disabled} onChange={(v) => onGroup('buttons', 'color', v)} /> : null}
          </div>
          {buttons ? <Slider label="Button corner radius" value={buttons.radius} max={40} disabled={disabled} onChange={(v) => onGroup('buttons', 'borderRadius', `${v}px`)} /> : null}
          <p className="text-[10px] text-zinc-400">Applies to all {[headings && 'headings', text && 'text', buttons && 'buttons'].filter(Boolean).join(', ')} in this section on {which}. To change one, select it on the canvas.</p>
        </Block>
      ) : null}

      {images ? (
        <Block title="Pictures">
          <div>
            <span className={labelClass}>Cropping</span>
            <Segmented options={[{ value: 'cover', label: 'Crop to fill' }, { value: 'contain', label: 'Show whole picture' }]} value={images.fit} disabled={disabled} onChange={(v) => onGroup('images', 'objectFit', v)} />
          </div>
          <div>
            <span className={labelClass}>Aspect ratio</span>
            <Segmented options={RATIOS} value={normRatio(images.ratio)} disabled={disabled} onChange={(v) => { onGroup('images', 'aspectRatio', v); if (v) onGroup('images', 'height', 'auto'); }} />
          </div>
          <Slider label="Corner radius" value={images.radius} max={80} disabled={disabled} onChange={(v) => onGroup('images', 'borderRadius', `${v}px`)} />
          {gallery ? <Slider label="Space between pictures" value={gallery.gap} max={80} disabled={disabled} onChange={(v) => onGroup('gallery', 'gap', `${v}px`)} /> : null}
          <p className="text-[10px] text-zinc-400">{images.count} {images.count === 1 ? 'picture' : 'pictures'} change together on {which}. To move or crop one picture, select it on the canvas.</p>
        </Block>
      ) : null}
    </>
  );
}
