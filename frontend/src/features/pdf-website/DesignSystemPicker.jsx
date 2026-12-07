import React, { useEffect, useMemo, useState } from 'react';
import { Check, Palette, RotateCcw } from 'lucide-react';
import useThemePaletteStore from '../../store/themePaletteStore';

// Every theme is a set of real colours, so the website is built with exactly what you see here.
export const PRESETS = [
  { id: 'indigo', name: 'Indigo', desc: 'Confident, modern', colors: { primary: '#4F46E5', secondary: '#7C3AED', accent: '#F59E0B', background: '#FFFFFF', surface: '#F5F3FF', text: '#1E1B4B' } },
  { id: 'ocean', name: 'Ocean', desc: 'Calm and trustworthy', colors: { primary: '#0369A1', secondary: '#0EA5E9', accent: '#14B8A6', background: '#F8FBFD', surface: '#E8F4FA', text: '#0C2A3D' } },
  { id: 'emerald', name: 'Emerald', desc: 'Fresh, growth, health', colors: { primary: '#047857', secondary: '#10B981', accent: '#F59E0B', background: '#FFFFFF', surface: '#ECFDF5', text: '#0F2A22' } },
  { id: 'rose', name: 'Rose', desc: 'Warm and friendly', colors: { primary: '#BE123C', secondary: '#F43F5E', accent: '#FB923C', background: '#FFFBFB', surface: '#FFF1F2', text: '#3B0A19' } },
  { id: 'sunset', name: 'Sunset', desc: 'Energetic orange', colors: { primary: '#C2410C', secondary: '#F97316', accent: '#EAB308', background: '#FFFAF5', surface: '#FFEDD5', text: '#3A1A08' } },
  { id: 'violet', name: 'Violet', desc: 'Creative and bold', colors: { primary: '#6D28D9', secondary: '#A855F7', accent: '#EC4899', background: '#FFFFFF', surface: '#F5F0FF', text: '#2A1055' } },
  { id: 'teal', name: 'Teal', desc: 'Clean and academic', colors: { primary: '#0F766E', secondary: '#14B8A6', accent: '#F97316', background: '#F7FDFC', surface: '#E3F6F4', text: '#0B2B28' } },
  { id: 'navy', name: 'Navy and gold', desc: 'Formal, institutional', colors: { primary: '#1E3A8A', secondary: '#334155', accent: '#CA8A04', background: '#FFFFFF', surface: '#EFF3FA', text: '#0F172A' } },
  { id: 'slate', name: 'Slate', desc: 'Neutral and sharp', colors: { primary: '#334155', secondary: '#64748B', accent: '#2563EB', background: '#F8FAFC', surface: '#EEF2F6', text: '#0F172A' } },
  { id: 'mono', name: 'Monochrome', desc: 'High contrast', colors: { primary: '#111111', secondary: '#525252', accent: '#DC2626', background: '#FFFFFF', surface: '#F5F5F5', text: '#0A0A0A' } },
  { id: 'midnight', name: 'Midnight', desc: 'Dark theme', colors: { primary: '#818CF8', secondary: '#38BDF8', accent: '#FBBF24', background: '#0B1020', surface: '#151B30', text: '#E5E9F5' } }
];
const FIELDS = [['primary', 'Primary'], ['secondary', 'Secondary'], ['accent', 'Accent'], ['background', 'Background'], ['surface', 'Cards'], ['text', 'Text']];
const HEX = /^#[0-9a-f]{6}$/i;

/** The theme the server expects: colours in the shape of customTokens. */
export const tokensOf = (theme) => ({ name: theme.name, primary: theme.colors.primary, secondary: theme.colors.secondary, accent: theme.colors.accent, background: theme.colors.background, card: theme.colors.surface, text: theme.colors.text });

function Preview({ colors, name }) {
  return (
    <div className="overflow-hidden rounded-xl border border-black/10 shadow-sm" style={{ background: colors.background, color: colors.text }} aria-label={`Preview of ${name}`}>
      <div className="flex items-center justify-between px-4 py-2.5" style={{ background: colors.surface }}>
        <span className="text-xs font-bold" style={{ color: colors.primary }}>Your website</span>
        <span className="flex gap-3 text-[10px] opacity-70"><span>Home</span><span>About</span><span>Contact</span></span>
      </div>
      <div className="px-4 py-5">
        <p className="text-base font-bold leading-tight" style={{ color: colors.text }}>A heading in your theme</p>
        <p className="mt-1 text-[11px] opacity-70">Body text on the background colour.</p>
        <div className="mt-3 flex gap-2">
          <span className="rounded-md px-3 py-1.5 text-[11px] font-semibold" style={{ background: colors.primary, color: colors.background }}>Primary button</span>
          <span className="rounded-md px-3 py-1.5 text-[11px] font-semibold" style={{ background: colors.accent, color: '#111' }}>Accent</span>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2">
          {[colors.secondary, colors.primary].map((color, i) => <div key={i} className="rounded-lg p-2.5 text-[10px]" style={{ background: colors.surface, borderLeft: `3px solid ${color}` }}>Card text</div>)}
        </div>
      </div>
    </div>
  );
}

/**
 * Choose a theme (a ready-made one or one of your saved palettes) and change any of its colours. `value` is { name, colors }; every change
 * calls onChange with the new theme, so the website is built with exactly these colours.
 */
export default function DesignSystemPicker({ value, onChange }) {
  const { palettes, fetchPalettes } = useThemePaletteStore();
  const [baseId, setBaseId] = useState(PRESETS[0].id);
  useEffect(() => { fetchPalettes().catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const saved = useMemo(() => (palettes || []).map((p) => ({ id: `saved-${p._id}`, name: String(p.name).replace(/\s+\d{10,}$/, ''), desc: 'Your saved palette', colors: { primary: p.colors?.primary || '#3B9FE8', secondary: p.colors?.secondary || '#64748B', accent: p.colors?.accent || '#0EA5E9', background: p.colors?.background || '#FFFFFF', surface: p.colors?.card || '#F8FAFC', text: p.colors?.foreground || '#111827' } })), [palettes]);
  const all = [...PRESETS, ...saved];
  const base = all.find((entry) => entry.id === baseId) || PRESETS[0];
  const changed = FIELDS.some(([key]) => value.colors[key].toLowerCase() !== base.colors[key].toLowerCase());

  const choose = (entry) => { setBaseId(entry.id); onChange({ name: entry.name, colors: { ...entry.colors } }); };
  const setColor = (key, color) => onChange({ name: changed || color.toLowerCase() !== base.colors[key].toLowerCase() ? `${base.name} (customised)` : base.name, colors: { ...value.colors, [key]: color } });

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_16rem]">
      <div>
        <div role="radiogroup" aria-label="Theme" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {all.map((entry) => {
            const active = entry.id === baseId;
            return (
              <button key={entry.id} type="button" role="radio" aria-checked={active} onClick={() => choose(entry)} className={`relative rounded-xl border p-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 ${active ? 'border-zinc-900 bg-white shadow-sm' : 'border-[#E2E5E8] bg-white hover:border-zinc-400'}`}>
                <span className="flex h-7 overflow-hidden rounded-md ring-1 ring-black/10" aria-hidden="true">
                  {['primary', 'secondary', 'accent', 'surface', 'background'].map((key) => <span key={key} className="h-full flex-1" style={{ background: entry.colors[key] }} />)}
                </span>
                <span className="mt-2 flex items-center justify-between gap-1"><span className="truncate text-xs font-semibold text-zinc-900">{entry.name}</span>{active && <Check className="h-3.5 w-3.5 shrink-0 text-zinc-900" aria-label="Selected" />}</span>
                <span className="block truncate text-[10px] text-zinc-500">{entry.desc}</span>
              </button>
            );
          })}
        </div>

        <div className="mt-4 rounded-xl border border-[#E2E5E8] bg-white p-3">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900"><Palette className="h-3.5 w-3.5" />Change the colours</h4>
            {changed && <button type="button" onClick={() => choose(base)} className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-600 hover:text-zinc-900"><RotateCcw className="h-3 w-3" />Reset to {base.name}</button>}
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
            {FIELDS.map(([key, label]) => (
              <label key={key} className="flex items-center gap-2 text-[11px] text-zinc-600">
                <input type="color" aria-label={`${label} colour`} value={HEX.test(value.colors[key]) ? value.colors[key] : '#ffffff'} onChange={(event) => setColor(key, event.target.value)} className="h-8 w-9 shrink-0 cursor-pointer rounded border border-[#D5D9DE] bg-white p-0.5" />
                <span className="min-w-0"><span className="block font-medium text-zinc-800">{label}</span><code className="text-[10px] text-zinc-500">{value.colors[key]}</code></span>
              </label>
            ))}
          </div>
        </div>
      </div>
      <div className="lg:sticky lg:top-4 lg:self-start">
        <p className="mb-1.5 text-[11px] font-medium text-zinc-500">Preview: {value.name}</p>
        <Preview colors={value.colors} name={value.name} />
      </div>
    </div>
  );
}
