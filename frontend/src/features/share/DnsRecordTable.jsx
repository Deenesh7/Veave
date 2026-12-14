import React, { useEffect, useRef, useState } from 'react';
import { Copy, Check } from 'lucide-react';

/** Type | Name | Value, with a copy button on the name and the value. `records` = [{ type, name, value, missing? }]. */
export function DnsRecordTable({ records }) {
  const [copied, setCopied] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (key, text) => {
    if (!text) return;
    try { await navigator.clipboard?.writeText(text); }
    catch { /* the clipboard can be blocked; the text is still on screen */ }
    setCopied(key);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(''), 1600);
  };
  const CopyButton = ({ id, text, label }) => (
    <button type="button" onClick={() => copy(id, text)} disabled={!text} aria-label={`Copy ${label}`} title={`Copy ${label}`}
      className="ml-1.5 inline-flex shrink-0 items-center gap-1 rounded p-0.5 text-zinc-400 hover:text-zinc-800 disabled:opacity-30 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400">
      {copied === id ? <><Check className="h-3 w-3 text-emerald-600" /><span className="font-sans text-[10px] font-medium text-emerald-700" role="status">Copied</span></> : <Copy className="h-3 w-3" />}
    </button>
  );
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white" role="table" aria-label="DNS records to add">
      <div role="row" className="grid grid-cols-[3.5rem_minmax(0,0.8fr)_minmax(0,1.6fr)] gap-x-3 border-b border-zinc-200 bg-zinc-50 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">
        <span role="columnheader">Type</span><span role="columnheader">Name</span><span role="columnheader">Value</span>
      </div>
      {records.map((record, index) => (
        <div key={`${record.type}-${record.name}`} role="row" className={`grid grid-cols-[3.5rem_minmax(0,0.8fr)_minmax(0,1.6fr)] items-center gap-x-3 px-3 py-2 font-mono text-[11px] text-zinc-900 ${index ? 'border-t border-zinc-100' : ''}`}>
          <span role="cell" className="font-semibold">{record.type}</span>
          <span role="cell" className="flex min-w-0 items-center"><span className="truncate" title={record.name}>{record.name}</span><CopyButton id={`${record.type}-${record.name}-name`} text={record.name} label="name" /></span>
          <span role="cell" className="flex min-w-0 items-center">
            {record.missing ? <span className="font-sans text-amber-700">Not configured on this server</span> : <span className="break-all">{record.value}</span>}
            {!record.missing && <CopyButton id={`${record.type}-${record.name}-value`} text={record.value} label="value" />}
          </span>
        </div>
      ))}
    </div>
  );
}

export default DnsRecordTable;
