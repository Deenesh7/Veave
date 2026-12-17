import React, { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';

/**
 * The one link box for everything that can be linked (words, numbers, pictures, icons, buttons, cards, containers): the address, "open in a
 * new tab", Apply, Remove link and Cancel. What the link goes on is decided by the caller; this only collects the address.
 *   label    what will be linked, shown in front of the address
 *   href     the address the target already has (null: no link yet)
 *   onApply(url, { newTab }) -> true when accepted
 */
export function LinkEditor({ label, href = null, newTab: initialNewTab = false, ready = true, disabled = false, onApply, onCancel }) {
  const [url, setUrl] = useState(href || '');
  const [newTab, setNewTab] = useState(Boolean(initialNewTab));
  const [sending, setSending] = useState(false);
  const field = useRef(null);
  // The existing address can arrive after the box opened (the preview answers a moment later): fill it in unless the owner already typed.
  useEffect(() => { if (href && !url) { setUrl(href); setNewTab(Boolean(initialNewTab)); } }, [href, initialNewTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async (remove = false) => {
    if ((!remove && !url.trim()) || sending || !onApply) return;
    setSending(true);
    try { if (await onApply(remove ? '' : url, { newTab })) onCancel?.(); } finally { setSending(false); }
  };
  return (
    <form className="flex flex-wrap items-center gap-2 rounded-xl bg-[#1E1D1B] p-2 text-white shadow-xl" aria-label="Link"
      onMouseDown={(event) => { if (event.target.tagName !== 'INPUT') event.preventDefault(); }} onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <style>{'.veave-link-input::selection{background:#fff;color:#1E1D1B;-webkit-text-fill-color:#1E1D1B}.veave-link-input::-moz-selection{background:#fff;color:#1E1D1B}'}</style>
      <span className="max-w-[9rem] truncate rounded-md bg-white/10 px-2 py-1 text-xs text-zinc-200" title={label}>{label}</span>
      <input ref={field} autoFocus type="text" value={url} disabled={disabled || sending} onChange={(event) => setUrl(event.target.value)} onFocus={(event) => { if (event.target.value) event.target.select(); }}
        onKeyDown={(event) => {
          // Select all, copy, paste and the like belong to this box: nothing around it may take them.
          event.stopPropagation();
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); event.currentTarget.select(); }
          if (event.key === 'Escape') { event.preventDefault(); onCancel?.(); }
        }}
        onPaste={(event) => {
          // A pasted address is cleaned of spaces and line breaks, then shown in full.
          const pasted = (event.clipboardData?.getData('text') || '').trim().replace(/\s+/g, '');
          if (!pasted) return;
          event.preventDefault(); event.stopPropagation();
          const input = event.currentTarget;
          const from = input.selectionStart ?? url.length; const to = input.selectionEnd ?? url.length;
          setUrl(`${url.slice(0, from)}${pasted}${url.slice(to)}`);
        }}
        onCopy={(event) => event.stopPropagation()} onCut={(event) => event.stopPropagation()}
        aria-label="Link address" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
        style={{ color: '#fff', caretColor: '#fff', colorScheme: 'dark', WebkitTextFillColor: '#fff' }}
        className="h-8 w-56 rounded-md border border-white/20 bg-transparent px-2 text-sm text-white veave-link-input focus:border-white/50 focus:outline-none" />
      <label className="flex items-center gap-1.5 text-xs text-zinc-200"><input type="checkbox" checked={newTab} disabled={disabled || sending} onChange={(event) => setNewTab(event.target.checked)} />Open in new tab</label>
      <button type="submit" disabled={disabled || sending || !url.trim() || !ready} className="h-8 rounded-md bg-white px-3 text-sm font-medium text-zinc-900 disabled:opacity-40">Apply</button>
      {href !== null ? <button type="button" disabled={disabled || sending} onClick={() => submit(true)} className="h-8 rounded-md border border-white/30 px-3 text-sm text-white hover:bg-white/10 disabled:opacity-40">Remove link</button> : null}
      <button type="button" aria-label="Cancel link" title="Cancel" onClick={() => onCancel?.()} className="h-8 rounded-md border border-white/30 px-3 text-sm text-white hover:bg-white/10">Cancel</button>
    </form>
  );
}

const WHAT = { img: 'Picture', svg: 'Icon', button: 'Button', a: 'Link', section: 'Section' };
const labelOf = (element) => (WHAT[element.tagName] || (/^h[1-6]$/.test(element.tagName) ? 'Heading' : element.childCount > 1 ? 'This element' : 'Element'));

/**
 * The Link button of the selection bar for any element, with its box. `className` styles the button for the bar it sits in.
 * The change is kept with the other changes of the window and written when Save is pressed.
 */
export function ElementLinkButton({ element, disabled, onElementLink, className = '', activeClass = '', iconClass = 'h-4 w-4' }) {
  const [open, setOpen] = useState(false);
  const linked = Boolean(element?.attributes?.href);
  const pending = element?.ref?.file === '__pending__' || String(element?.ref?.file || '').startsWith('__pending');
  useEffect(() => { setOpen(false); }, [element?.elementId]);
  return (
    <span className="relative inline-flex">
      <button type="button" title={pending ? 'Save this new element first, then link it' : linked ? 'Edit or remove the link' : 'Make this a link'} aria-label="Link" aria-pressed={open} disabled={disabled || pending || !onElementLink} onClick={() => setOpen((now) => !now)} className={`${className} ${linked || open ? activeClass : ''}`}><Link2 className={iconClass} /></button>
      {open ? (
        <div className="absolute left-0 top-full z-30 mt-2">
          <LinkEditor label={`${labelOf(element)}${linked ? ' link' : ''}`} href={linked ? element.attributes.href : null} newTab={Boolean(element.attributes?.linkNewTab)} disabled={disabled}
            onApply={(url, options) => onElementLink(url, options)} onCancel={() => setOpen(false)} />
        </div>
      ) : null}
    </span>
  );
}
