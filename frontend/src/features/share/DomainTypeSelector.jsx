import React from 'react';
import { DOMAIN_TYPES } from './domainSetup';

/**
 * Segmented control: Root Domain | Subdomain. The white pill slides behind the active option (no layout shift: it is a transform of one absolutely
 * positioned element). Controlled: the parent owns `value`.
 */
export function DomainTypeSelector({ value, onChange, disabled = false }) {
  const index = Math.max(0, DOMAIN_TYPES.findIndex((item) => item.id === value));
  const move = (event) => {
    if (disabled || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? DOMAIN_TYPES.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + DOMAIN_TYPES.length) % DOMAIN_TYPES.length;
    onChange(DOMAIN_TYPES[next].id);
  };
  return (
    <div role="radiogroup" aria-label="Domain type" onKeyDown={move} className={`relative grid grid-cols-2 rounded-lg bg-zinc-100 p-0.5 ${disabled ? 'opacity-60' : ''}`}>
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] rounded-md bg-white transition-transform duration-200 ease-out motion-reduce:transition-none"
        style={{ transform: `translateX(${index * 100}%)`, boxShadow: '0 1px 2px rgba(0,0,0,0.06)' }} />
      {DOMAIN_TYPES.map((item) => {
        const active = item.id === value;
        return (
          <button key={item.id} type="button" role="radio" aria-checked={active} tabIndex={active ? 0 : -1} disabled={disabled} onClick={() => onChange(item.id)}
            className={`relative z-10 h-8 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${active ? 'text-zinc-900' : 'text-zinc-500 hover:text-zinc-700'} ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export default DomainTypeSelector;
