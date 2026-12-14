import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, Loader2, CheckCircle2, AlertTriangle, Copy, Check, RotateCw, Circle } from 'lucide-react';
import { hostingService, hostingErrorMessage } from '../../services/hostingService';
import Dropdown from '../../components/ui/Dropdown';
import DnsSetupPicker from './DnsSetupPicker';
import DomainSetupFields from './DomainSetupFields';
import { cleanHost } from './domainSetup';

// Unwraps either axios responses ({data:{success,data}}) or already-unwrapped api helpers.
const payload = (response) => response?.data?.data ?? response?.data ?? response;
const POLL_MS = 4000;
const SLOW_POLL_MS = 30000;

function StepIcon({ state }) {
  if (state === 'done') return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />;
  if (state === 'running') return <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-700" />;
  if (state === 'action_required') return <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />;
  if (state === 'failed') return <AlertTriangle className="w-3.5 h-3.5 text-rose-600" />;
  return <Circle className="w-3.5 h-3.5 text-zinc-300" />;
}

/**
 * Connects a custom domain. Everything shown here is the real state of the server-side workflow (verification, DNS,
 * deployment, HTTPS, live checks); success is only displayed once the backend's outside-in checks have passed.
 */
export function DomainSection({ projectId, hideConnectForm = false, reloadKey = 0, onChange = null, site = null }) {
  const [state, setState] = useState({ domain: null });
  const [input, setInput] = useState('');
  const [includeWww, setIncludeWww] = useState(true);
  const [canonical, setCanonical] = useState('none');
  const [type, setType] = useState('root');
  const [targets, setTargets] = useState({ ipv4: null, ipv6: null, cnameTarget: null });
  const [typedCheck, setTypedCheck] = useState({ info: null, problem: '', checking: false, mismatch: null, targetsMissing: false });
  const [dnsMode, setDnsMode] = useState('manual');
  const [accounts, setAccounts] = useState([]);
  const [support, setSupport] = useState({ available: true, reason: '' });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const timer = useRef(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const next = payload(await hostingService.getDomain(projectId)) || { domain: null };
      if (alive.current) setState(next);
      return next;
    } catch { return null; }
  }, [projectId]);

  useEffect(() => { onChange?.(state); }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  useEffect(() => { if (projectId) load(); }, [projectId, load, reloadKey]);
  useEffect(() => {
    hostingService.getConfig().then((res) => { const data = payload(res); const info = data?.customDomains; if (info) setSupport({ available: Boolean(info.available), reason: info.reason || '' }); if (data?.dns) setTargets({ ipv4: data.dns.ipv4 || null, ipv6: data.dns.ipv6 || null, cnameTarget: data.dns.cnameTarget || null, baseDomain: data.baseDomain || '' }); }).catch(() => {});
  }, []);

  // Follow the workflow while it is running; check slowly once it is live.
  useEffect(() => {
    clearTimeout(timer.current);
    if (!state.domain && hideConnectForm) { timer.current = setTimeout(load, POLL_MS); return () => clearTimeout(timer.current); } // the connection appears once publishing starts
    if (!state.domain || state.state === 'failed') return undefined;
    const delay = state.stage === 'active' ? SLOW_POLL_MS : POLL_MS;
    timer.current = setTimeout(load, delay);
    return () => clearTimeout(timer.current);
  }, [state, load, hideConnectForm]);

  const run = async (name, fn) => {
    setBusy(name); setError('');
    try { return await fn(); } catch (e) { setError(hostingErrorMessage(e, 'Domain request failed.')); return null; } finally { setBusy(''); }
  };

  const connect = () => run('connect', async () => { const www = type === 'root' && includeWww; setState(payload(await hostingService.connectDomain(projectId, cleanHost(input), { includeWww: www, canonical: www ? canonical : 'none', dnsMode, domainType: type })) || { domain: null }); });
  const checkAgain = () => run('verify', async () => setState(payload(await hostingService.verifyDomain(projectId))));
  const retry = () => run('retry', async () => setState(payload(await hostingService.retryDomain(projectId))));
  const confirm = () => run('confirm', async () => setState(payload(await hostingService.confirmDomainReplace(projectId))));
  const remove = () => run('remove', async () => { await hostingService.removeDomain(projectId); setState({ domain: null }); setInput(''); });
  const copy = (key, value) => { navigator.clipboard?.writeText(value); setCopied(key); setTimeout(() => setCopied(''), 1500); };

  const autoReady = dnsMode === 'manual' || accounts.some((account) => account.provider === dnsMode && account.connected);
  const live = state.stage === 'active';
  const failed = state.state === 'failed';
  const needsAction = state.state === 'action_required';

  return (
    <div className="rounded-xl border border-[#DDE2E5] bg-white p-3 space-y-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase text-zinc-500">
        <Globe className="w-3.5 h-3.5" /> Custom domain
      </div>

      {!state.domain && hideConnectForm && <p className="text-[11px] text-zinc-500">Press Connect above. The ownership record to add appears here, and Publish unlocks once it is verified.</p>}
      {!state.domain && !hideConnectForm && (
        <>
          <p className="text-[11px] text-zinc-500">Add the DNS record below at your domain provider, then enter the domain you own. Veave checks public DNS, sets up what it can, publishes your site and turns on HTTPS.</p>
          {!support.available && <p className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-900" role="status">{support.reason}</p>}
          <DomainSetupFields type={type} onType={setType} value={input} onValue={setInput} includeWww={includeWww} onIncludeWww={setIncludeWww} targets={{ ...targets, ingressHost: site?.slug && site.subdomainEnabled !== false && targets.baseDomain ? `${site.slug}.${targets.baseDomain}` : null }} disabled={!!busy || !support.available} onInfo={setTypedCheck}>
            <DnsSetupPicker value={dnsMode} onChange={setDnsMode} onAccounts={setAccounts} disabled={!!busy} />
            {!autoReady && <p className="text-[11px] text-amber-700">Connect your {dnsMode === 'godaddy' ? 'GoDaddy' : 'Cloudflare'} account above first, or choose Manual.</p>}
            {type === 'root' && includeWww && (
              <label className="flex items-center gap-2 text-[11px] text-zinc-600">Preferred address
                <Dropdown value={canonical} onChange={(e) => setCanonical(e.target.value)} className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px]" aria-label="Preferred address">
                  <option value="none">Serve both</option>
                  <option value="apex">Redirect www to the root</option>
                  <option value="www">Redirect the root to www</option>
                </Dropdown>
              </label>
            )}
            <button type="button" onClick={connect} disabled={!input || !!busy || !autoReady || !support.available || Boolean(typedCheck.mismatch) || Boolean(typedCheck.problem) || typedCheck.targetsMissing}
              className="px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-semibold hover:bg-black disabled:opacity-50 cursor-pointer">
              {busy === 'connect' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : dnsMode === 'manual' ? "I've added the DNS records" : 'Connect'}
            </button>
          </DomainSetupFields>
        </>
      )}

      {state.domain && (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-mono font-semibold text-zinc-800 truncate">{state.domain}</span>
            <span className={`text-[11px] font-semibold flex items-center gap-1 ${live ? 'text-emerald-600' : failed ? 'text-rose-600' : needsAction ? 'text-amber-600' : 'text-zinc-600'}`}>
              {live ? <CheckCircle2 className="w-3.5 h-3.5" /> : failed || needsAction ? <AlertTriangle className="w-3.5 h-3.5" /> : <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {state.headline}
            </span>
          </div>

          <ol className="space-y-1">
            {(state.steps || []).map((step) => (
              <li key={step.key} className={`text-[11px] ${step.state === 'pending' ? 'text-zinc-400' : 'text-zinc-700'}`}>
                <span className="flex items-center gap-2"><StepIcon state={step.state} /> {step.label}</span>
                {step.detail && step.state !== 'pending' && <span className={`ml-5 block ${step.state === 'failed' ? 'text-rose-700' : step.state === 'action_required' ? 'text-amber-700' : 'text-zinc-500'}`}>{step.detail}</span>}
              </li>
            ))}
          </ol>

          {state.hostStatus?.length > 0 && (
            <ul className="space-y-1" aria-label="Status of each address">
              {state.hostStatus.map((host) => (
                <li key={host.hostname} className="rounded-lg border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-zinc-800 truncate">{host.hostname}</span>
                    <span className={`font-semibold ${host.served ? 'text-emerald-700' : 'text-zinc-500'}`}>{host.served ? 'Published' : 'Not published yet'}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-zinc-600">
                    <span>DNS: {host.dns.ok ? <b className="text-emerald-700">confirmed</b> : host.dns.checked ? <b className="text-amber-700">not pointing at Veave yet</b> : 'waiting'}</span>
                    <span>HTTPS: {host.ssl.status === 'active' ? <b className="text-emerald-700">active{host.ssl.expiresAt ? ` until ${new Date(host.ssl.expiresAt).toISOString().slice(0, 10)}` : ''}</b> : host.ssl.error ? <b className="text-amber-700">{host.ssl.error}</b> : 'waiting'}</span>
                  </div>
                  {!host.dns.ok && host.dns.problem && <p className="mt-0.5 text-amber-700">{host.dns.problem}</p>}
                </li>
              ))}
            </ul>
          )}

          {needsAction && state.action && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-2.5 space-y-1.5">
              <p className="text-[11px] text-amber-900">{state.action.message}</p>
              {state.action.records?.length > 0 && (
                <table className="w-full text-[11px] font-mono">
                  <thead><tr className="text-zinc-400 text-left"><th className="pr-2">Type</th><th className="pr-2">Name</th><th className="pr-2">Value</th><th className="pr-2">TTL</th><th /></tr></thead>
                  <tbody>
                    {state.action.records.map((r) => (
                      <tr key={`${r.type}-${r.name}`} className="align-top">
                        <td className="pr-2 py-0.5 font-bold">{r.type}</td>
                        <td className="pr-2 py-0.5">{r.name}</td>
                        <td className="pr-2 py-0.5 break-all">{r.data}</td>
                        <td className="pr-2 py-0.5">{r.ttl || 600}</td>
                        <td className="py-0.5 pl-1 whitespace-nowrap">
                          <button type="button" onClick={() => copy(`${r.type}-${r.name}-name`, r.name)} className="text-zinc-400 hover:text-zinc-800 cursor-pointer mr-1" title="Copy name">
                            {copied === `${r.type}-${r.name}-name` ? <Check className="w-3 h-3 text-emerald-600" /> : <span className="text-[9px] font-sans font-semibold">name</span>}
                          </button>
                          <button type="button" onClick={() => copy(`${r.type}-${r.name}`, r.data)} className="text-zinc-400 hover:text-zinc-800 cursor-pointer" title="Copy value">
                            {copied === `${r.type}-${r.name}` ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {state.action.type === 'repoint-to-prove' && (
                <ol className="list-decimal pl-4 text-[11px] text-amber-900 space-y-0.5">
                  <li>At your DNS provider, change the A record to any other address (or delete it).</li>
                  <li>Wait until the DNS answers below stop showing the Veave address (Check again refreshes them).</li>
                  <li>Set the A record back to the value above. Veave connects the domain once every resolver returns it.</li>
                </ol>
              )}
              {state.action.observed?.length > 0 && (
                <div className="space-y-1" aria-label="What public DNS answers">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">What public DNS answers now</p>
                  {state.action.observed.map((host) => (
                    <div key={host.hostname} className="rounded border border-amber-200 bg-white/70 p-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-mono truncate">{host.hostname}</span>
                        <span className={host.ok ? 'text-emerald-700 font-semibold' : 'text-amber-800 font-semibold'}>{host.ok ? 'correct' : (({ propagating: 'still updating', 'wrong-ip': 'points elsewhere', conflict: 'extra A records', 'stale-aaaa': 'old IPv6 record', cname: 'CNAME in the way', timeout: 'no answer yet', 'not-found': 'not found yet' })[host.state] || 'not ready')}</span>
                      </div>
                      {host.resolvers?.length > 0 && (
                        <ul className="mt-0.5 font-mono text-[10px] text-zinc-600">
                          {host.resolvers.map((resolver) => (
                            <li key={resolver.server} className="flex gap-2"><span className="w-20 shrink-0 text-zinc-400">{resolver.server}</span><span className="break-all">{resolver.status === 'timeout' ? 'no answer' : [...(resolver.a || []), ...(resolver.cname || []).map((name) => `CNAME ${name}`), ...(resolver.aaaa || []).map((address) => `AAAA ${address}`)].join(', ') || 'no record'}</span></li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {state.action.conflicts?.length > 0 && (
                <ul className="list-disc pl-4 text-[11px] text-amber-900 space-y-0.5">{state.action.conflicts.map((c) => <li key={`${c.code}-${c.name}`}>{c.message}</li>)}</ul>
              )}
              {state.lastError && <p className="text-[11px] text-amber-800 whitespace-pre-wrap">{state.lastError}</p>}
            </div>
          )}

          {failed && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-[11px] text-rose-800 space-y-1" role="alert">
              <p className="font-semibold">Publishing failed{state.failure?.stage ? ` while ${state.failure.stage.replace(/_/g, ' ')}` : ''}</p>
              <p className="whitespace-pre-wrap break-words">{state.failure?.message || state.lastError}</p>
              {state.failure?.recoverable === false && <p>This cannot be retried. Disconnect it and start again.</p>}
            </div>
          )}

          {live && state.health?.problems?.length > 0 && (
            <p className="text-[11px] text-amber-700">A recent check found a problem: {state.health.problems[0]}</p>
          )}
          {live && state.url && <a href={state.url} target="_blank" rel="noreferrer" className="text-xs font-semibold text-emerald-700 underline break-all">Open {state.url}</a>}

          <div className="flex items-center gap-2 flex-wrap">
            {needsAction && state.action?.type === 'confirm-replace' && (
              <button type="button" onClick={confirm} disabled={!!busy} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-semibold hover:bg-black disabled:opacity-50 cursor-pointer">
                {busy === 'confirm' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Replace these records'}
              </button>
            )}
            {(needsAction || (!live && !failed)) && state.action?.type !== 'confirm-replace' && (
              <button type="button" onClick={checkAgain} disabled={!!busy} className="px-3 py-1.5 rounded-lg border border-zinc-200 text-xs font-semibold hover:bg-zinc-50 disabled:opacity-50 cursor-pointer flex items-center gap-1">
                {busy === 'verify' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <><RotateCw className="w-3 h-3" /> Check again</>}
              </button>
            )}
            {failed && state.failure?.recoverable !== false && (
              <button type="button" onClick={retry} disabled={!!busy} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-semibold hover:bg-black disabled:opacity-50 cursor-pointer">
                {busy === 'retry' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Retry'}
              </button>
            )}
            <button type="button" onClick={remove} disabled={!!busy} className="ml-auto px-2 py-1 text-xs text-rose-600 hover:text-rose-800 cursor-pointer">Disconnect</button>
          </div>
        </>
      )}

      {error && <p className="text-[11px] text-rose-700 whitespace-pre-wrap" role="alert">{error}</p>}
    </div>
  );
}

export default DomainSection;
