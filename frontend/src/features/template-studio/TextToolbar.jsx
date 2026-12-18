import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, BringToFront, SendToBack, ImagePlus, Maximize2, Minimize2, Square, Circle, AlignCenter, AlignLeft, AlignRight, Bold, ChevronDown, Italic, Link2, Minus, PenLine, Plus, Trash2, X } from 'lucide-react';
import { useTemplateStudioStore } from '../../store/templateStudioStore';
import { Thumb, pathInCode } from './ImageChangeModal';
import { LinkEditor, ElementLinkButton } from './LinkEditor';
import { useVisualEditorStore } from '../visual-editor/visualEditorStore';

const FONTS = ['Inter', 'Georgia', 'Playfair Display', 'Merriweather', 'Poppins', 'Roboto', 'Montserrat', 'Arial', 'Times New Roman', 'Courier New'];
const COLORS = ['#2B2823', '#5C564B', '#8A3F26', '#4F7A58', '#F3EEE6', '#FFFFFF'];

const rgbToHex = (value) => {
  const match = String(value || '').match(/rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/);
  if (!match) return /^#/.test(value || '') ? value.toUpperCase() : '#000000';
  return `#${match.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
};

const btn = 'inline-flex h-8 w-8 items-center justify-center rounded-md text-zinc-200 transition hover:bg-white/10 disabled:opacity-40';
const on = 'bg-white !text-zinc-900 hover:!bg-white';

/** The floating bar over a selected text on the canvas: font, size, bold, italic, alignment, colour and delete. */
export default function TextToolbar({ element, onStyle, onDelete, canDelete, disabled, linkPart = '', linkHref = null, linkNewTab = false, linkReady = false, onLink, onLinkOpen }) {
  const { updateElementStyle } = useVisualEditorStore();
  const [palette, setPalette] = useState(false);
  const [linking, setLinking] = useState(false);
  // Opening the box first asks the preview to keep the highlighted words (they stay until the link is applied or cancelled).
  const toggleLink = (open) => { setLinking(open); onLinkOpen?.(open); };
  const styles = element.computedStyles || {};
  const set = (prop, value) => { updateElementStyle(prop, value); onStyle(prop, value); };
  const size = Math.round(parseFloat(styles.fontSize) || 16);
  const family = String(styles.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
  const fonts = FONTS.includes(family) || !family ? FONTS : [family, ...FONTS];
  const bold = Number(styles.fontWeight) >= 600 || styles.fontWeight === 'bold';
  const italic = styles.fontStyle === 'italic';
  const align = ['center', 'right'].includes(styles.textAlign) ? styles.textAlign : 'left';
  const color = rgbToHex(styles.color);
  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex items-center gap-1 rounded-xl bg-[#1E1D1B] p-1.5 text-white shadow-xl" onMouseDown={(event) => { if (event.target.tagName !== 'SELECT' && event.target.tagName !== 'INPUT') event.preventDefault(); }}>
        <label className="relative flex items-center">
          <select value={family || FONTS[0]} disabled={disabled} onChange={(event) => set('fontFamily', event.target.value)} aria-label="Font" className="h-8 w-32 appearance-none rounded-md bg-transparent pl-2 pr-6 text-sm text-white focus:outline-none">
            {fonts.map((font) => <option key={font} value={font} className="text-black">{font}</option>)}
          </select>
          <ChevronDown className="pointer-events-none absolute right-1.5 h-4 w-4 text-zinc-300" />
        </label>
        <span className="mx-1 h-5 w-px bg-white/15" />
        <button type="button" title="Smaller" aria-label="Smaller" disabled={disabled || size <= 6} onClick={() => set('fontSize', `${size - 1}px`)} className={btn}><Minus className="h-4 w-4" /></button>
        <span className="w-8 text-center text-sm tabular-nums">{size}</span>
        <button type="button" title="Larger" aria-label="Larger" disabled={disabled} onClick={() => set('fontSize', `${size + 1}px`)} className={btn}><Plus className="h-4 w-4" /></button>
        <span className="mx-1 h-5 w-px bg-white/15" />
        <button type="button" title="Bold" aria-label="Bold" aria-pressed={bold} disabled={disabled} onClick={() => set('fontWeight', bold ? '400' : '700')} className={`${btn} ${bold ? on : ''}`}><Bold className="h-4 w-4" /></button>
        <button type="button" title="Italic" aria-label="Italic" aria-pressed={italic} disabled={disabled} onClick={() => set('fontStyle', italic ? 'normal' : 'italic')} className={`${btn} ${italic ? on : ''}`}><Italic className="h-4 w-4" /></button>
        <span className="mx-1 h-5 w-px bg-white/15" />
        {[['left', AlignLeft], ['center', AlignCenter], ['right', AlignRight]].map(([key, Icon]) => (
          <button key={key} type="button" title={`Align ${key}`} aria-label={`Align ${key}`} aria-pressed={align === key} disabled={disabled} onClick={() => set('textAlign', key)} className={`${btn} ${align === key ? on : ''}`}><Icon className="h-4 w-4" /></button>
        ))}
        <span className="mx-1 h-5 w-px bg-white/15" />
        <button type="button" title="Colour" aria-label="Colour" aria-expanded={palette} disabled={disabled} onClick={() => setPalette((open) => !open)} className={`${btn} ${palette ? on : ''}`}><span className="h-5 w-5 rounded-full border border-white/40" style={{ background: color }} /></button>
        <label title="Pick any colour" className={`${btn} cursor-pointer`}>
          <PenLine className="h-4 w-4" />
          <input type="color" value={color} disabled={disabled} onChange={(event) => set('color', event.target.value)} aria-label="Pick any colour" className="sr-only" />
        </label>
        <span className="mx-1 h-5 w-px bg-white/15" />
        <button type="button" title={linkHref ? 'Edit or remove this link' : linkPart ? 'Add a link to the selected words' : 'Add a link (select words first to link only those, otherwise the whole text is linked)'} aria-label="Link" aria-pressed={linking} disabled={disabled || !onLink} onClick={() => toggleLink(!linking)} className={`${btn} ${linking ? on : ''}`}><Link2 className="h-4 w-4" /></button>
        <span className="mx-1 h-5 w-px bg-white/15" />
        <button type="button" title="Delete" aria-label="Delete" disabled={disabled || !canDelete} onClick={onDelete} className={btn}><Trash2 className="h-4 w-4" /></button>
      </div>
      {linking ? (
        <LinkEditor label={linkPart ? `“${linkPart}”` : linkReady ? (linkHref !== null ? 'This link' : 'Whole text') : 'Select some text first'} href={linkHref} newTab={linkNewTab} ready={linkReady} disabled={disabled}
          onApply={(url, options) => onLink(url, options)} onCancel={() => toggleLink(false)} />
      ) : null}
      {palette ? (
        <div className="ml-auto flex items-center gap-2 rounded-xl bg-[#1E1D1B] p-2 shadow-xl">
          {COLORS.map((hex) => (
            <button key={hex} type="button" aria-label={hex} disabled={disabled} onClick={() => set('color', hex)} className={`h-8 w-8 rounded-full border border-white/30 ${color === hex.toUpperCase() ? 'ring-2 ring-white ring-offset-2 ring-offset-[#1E1D1B]' : ''}`} style={{ background: hex }} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const RADII = [['0px', 'Square corners', Square], ['12px', 'Rounded corners', null], ['9999px', 'Round', Circle]];

/** The floating bar over a selected picture: replace it, make it fill its frame, round its corners, delete it. */
export function ImageToolbar({ element, onStyle, onSwap, onReplace = null, onDelete, canDelete, disabled, onElementLink = null }) {
  const [picking, setPicking] = useState(false);
  const siteId = useTemplateStudioStore((state) => state.activeSiteId);
  const images = useTemplateStudioStore((state) => state.images);
  const imagesLoaded = useTemplateStudioStore((state) => state.imagesLoaded);
  useEffect(() => { if (!imagesLoaded) useTemplateStudioStore.getState().loadImages(); }, [imagesLoaded]);
  const library = (images || []).filter((image) => image.kind !== 'video' && !image.deletedAt);
  const currentPath = pathInCode(element.attributes?.src);
  const background = element.tagName !== 'img' && Boolean(element.hasBackground);   // a picture drawn as a CSS background: fit is background-size
  const { updateElementStyle } = useVisualEditorStore();
  const styles = element.computedStyles || {};
  const set = (prop, value) => { updateElementStyle(prop, value); onStyle(prop, value); };
  // A static element ignores z-index, so it is made positioned (in place) first; forward/backward move one step from the current layer.
  const depth = Number.isFinite(parseInt(styles.zIndex, 10)) ? parseInt(styles.zIndex, 10) : 0;
  const layer = (value, absolute = false) => {
    if (!styles.position || styles.position === 'static') set('position', 'relative');
    set('zIndex', String(absolute ? value : Math.max(-1, Math.min(value, 50))));
  };
  const radius = parseFloat(styles.borderTopLeftRadius || styles.borderRadius) || 0;
  const current = radius <= 0 ? '0px' : radius >= 999 || String(styles.borderRadius || '').includes('%') ? '9999px' : '12px';
  return (
    <div className="flex flex-col items-start gap-2">
    <div className="flex items-center gap-1 rounded-xl bg-[#1E1D1B] p-1.5 text-white shadow-xl">
      <button type="button" disabled={disabled} aria-expanded={onReplace ? undefined : picking} onClick={() => (onReplace ? onReplace() : setPicking((open) => !open))} className={`inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-sm hover:bg-white/10 disabled:opacity-40 ${picking ? 'bg-white !text-zinc-900 hover:!bg-white' : 'text-zinc-100'}`}><ImagePlus className="h-4 w-4" />Replace</button>
      <span className="mx-1 h-5 w-px bg-white/15" />
      {[['contain', 'Fit', Minimize2], ['cover', 'Fill', Maximize2]].map(([mode, label, Icon]) => (
        <button key={mode} type="button" disabled={disabled} onClick={() => set(background ? 'backgroundSize' : 'objectFit', mode === 'contain' ? 'contain' : 'cover')} aria-pressed={(background ? (styles.backgroundSize || 'auto') : (styles.objectFit || 'fill')) === mode} className={`inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-sm text-zinc-100 hover:bg-white/10 disabled:opacity-40 ${(styles.objectFit || 'fill') === mode ? 'bg-white/15' : ''}`}><Icon className="h-4 w-4" />{label}</button>
      ))}
      <span className="mx-1 h-5 w-px bg-white/15" />
      <span className="px-1.5 text-sm text-zinc-400">Corners</span>
      {RADII.map(([value, label, Icon]) => (
        <button key={value} type="button" title={label} aria-label={label} aria-pressed={current === value} disabled={disabled} onClick={() => set('borderRadius', value)} className={`${btn} ${current === value ? 'bg-white/15' : ''}`}>
          {Icon ? <Icon className="h-4 w-4" /> : <span className="h-4 w-4 rounded-[5px] border-2 border-current" />}
        </button>
      ))}
      <span className="mx-1 h-5 w-px bg-white/15" />
      {[['Send to back', SendToBack, () => layer(-1, true)], ['Move backward', ArrowDown, () => layer(depth - 1)], ['Move forward', ArrowUp, () => layer(depth + 1)], ['Bring to front', BringToFront, () => layer(20, true)]].map(([label, Icon, run]) => (
        <button key={label} type="button" title={label} aria-label={label} disabled={disabled} onClick={run} className={btn}><Icon className="h-4 w-4" /></button>
      ))}
      <span className="mx-1 h-5 w-px bg-white/15" />
      <ElementLinkButton element={element} disabled={disabled} onElementLink={onElementLink} className={btn} activeClass={on} />
      <button type="button" title="Delete" aria-label="Delete" disabled={disabled || !canDelete} onClick={onDelete} className={btn}><Trash2 className="h-4 w-4" /></button>
    </div>
    {picking ? (
      <div className="grid max-h-40 w-[17rem] max-w-full grid-cols-5 gap-1.5 overflow-y-auto rounded-xl bg-[#1E1D1B] p-1.5 shadow-xl">
        {!imagesLoaded ? <p className="col-span-5 p-2 text-xs text-zinc-400">Loading…</p> : null}
        {imagesLoaded && !library.length ? <p className="col-span-5 p-2 text-xs text-zinc-400">No pictures in the library yet.</p> : null}
        {library.map((image) => {
          const used = currentPath && String(image.path || '').replace(/^\/?public\//, '/').replace(/^([^/])/, '/$1') === currentPath;
          return (
            <button key={image.id} type="button" disabled={disabled} title={image.alt || image.name} onClick={() => { setPicking(false); onSwap(image); }} className={`aspect-square overflow-hidden rounded-md border-2 disabled:opacity-40 ${used ? 'border-white' : 'border-white/20 hover:border-white/60'}`}>
              <Thumb siteId={siteId} image={image} />
            </button>
          );
        })}
      </div>
    ) : null}
    </div>
  );
}