import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { hostingService, hostingErrorMessage } from '../../services/hostingService';
import DomainTypeSelector from './DomainTypeSelector';
import DnsRecordTable from './DnsRecordTable';
import { TYPE_TEXT, buildRecords, classify, cleanHost, describeSetup, typeMismatch } from './domainSetup';

const payload = (response) => response?.data?.data ?? response?.data ?? response;

/**
 * The domain setup form of the publish screen: type selector, example, the DNS record(s) for that type, and the domain box.
 * Fully controlled by the parent (type, value, www). Reports what the server says about the typed name through `onInfo`
 * ({ info, problem, checking, mismatch, targetsMissing }) so the parent can decide whether Connect is allowed.
 */
export function DomainSetupFields({ type, onType, value, onValue, includeWww, onIncludeWww, targets, projectId = null, disabled = false, onInfo = null, children = null }) {
  const [info, setInfo] = useState(null);
  const [problem, setProblem] = useState('');
  const [checking, setChecking] = useState(false);
  const host = cleanHost(value);

  // Ask the server how it classifies the typed name (the same rules the connection uses) once typing pauses.
  useEffect(() => {
    setProblem('');
    if (host.length < 4 || !host.includes('.')) { setInfo(null); setChecking(false); return undefined; }
    let cancelled = false;
    setChecking(true);
    const timer = setTimeout(async () => {
      try { const next = payload(await hostingService.checkDomainName(host, projectId)); if (!cancelled) setInfo(next); }
      catch (error) { if (!cancelled) { setInfo(null); setProblem(hostingErrorMessage(error, 'That is not a valid domain name.')); } }
      finally { if (!cancelled) setChecking(false); }
    }, 450);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [host, projectId]);

  const mismatch = typeMismatch(type, value, info);
  // The root domain shows just the A record for @. A www row appears only when the owner typed a www address themselves (then www is part of the connection).
  const records = buildRecords({ type, input: value, info, targets, includeWww: type === 'root' && Boolean(classify(value, info)?.typedWww) });
  const targetsMissing = records.some((record) => record.missing);
  const text = describeSetup(type, value, info);

  useEffect(() => { onInfo?.({ info, problem, checking, mismatch, targetsMissing }); }, [info, problem, checking, mismatch?.message, targetsMissing]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-3">
      <DomainTypeSelector value={type} onChange={onType} disabled={disabled} />

      <div className="space-y-0.5">
        <p className="text-xs font-medium text-zinc-800" aria-live="polite">{text.description}</p>
        {text.detail && <p className="text-[11px] text-zinc-500">{text.detail}</p>}
      </div>

      <DnsRecordTable records={records} />
      <p className="text-[11px] text-zinc-500">Add {records.length > 1 ? 'these records' : 'this record'} in the DNS settings of the company you bought the domain from. You can do it before or after verifying.</p>
      {targetsMissing && <p className="text-[11px] text-amber-700" role="status">This server has no publishing address configured, so a domain cannot be connected here yet.</p>}
      {type === 'subdomain' && !targets?.cnameTarget && !targets?.ingressHost && !targetsMissing && <p className="text-[11px] text-zinc-500">No CNAME target is configured for this site yet, so a subdomain is connected with an A record to the server, the same address as a root domain.</p>}

      <label className="block space-y-1">
        <span className="block text-[11px] font-semibold text-zinc-700">{TYPE_TEXT[type].inputLabel}</span>
        <input value={value} onChange={(event) => onValue(event.target.value)} disabled={disabled} spellCheck={false} autoComplete="off" inputMode="url" placeholder={TYPE_TEXT[type].placeholder}
          className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs font-mono outline-none transition-colors focus:border-zinc-900 disabled:cursor-not-allowed disabled:opacity-60" aria-label={TYPE_TEXT[type].inputLabel} />
      </label>

      {checking && <p className="flex items-center gap-1.5 text-[11px] text-zinc-500"><Loader2 className="h-3 w-3 animate-spin" /> Checking {host}…</p>}
      {!checking && problem && <p className="text-[11px] text-rose-700" role="alert">{problem}</p>}
      {!checking && !problem && mismatch && (
        <p className="text-[11px] text-amber-800" role="alert">
          {mismatch.message}{' '}
          <button type="button" onClick={() => onType(mismatch.switchTo)} disabled={disabled} className="font-semibold underline underline-offset-2 hover:text-amber-950 cursor-pointer">Switch to {mismatch.switchTo === 'root' ? 'Root Domain' : 'Subdomain'}</button>
        </p>
      )}
      {!checking && !problem && !mismatch && info && (
        <p className={`text-[11px] ${info.available ? 'text-emerald-700' : 'text-rose-700'}`}>
          {info.available ? `${info.hostname} can be connected. DNS is hosted at ${info.dns?.providerLabel || 'your DNS provider'}${info.dns?.automatic ? ' and Veave can configure it automatically.' : '.'}` : info.reason}
        </p>
      )}

      {children}
    </div>
  );
}

export default DomainSetupFields;
