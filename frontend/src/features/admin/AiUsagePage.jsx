import React, { useState } from 'react';
import { BookOpen, Bot, ChevronDown, Clock, Coins, Cpu, DollarSign, ExternalLink, Image as ImageIcon, MessageSquare, Search, Server, Users, X, Zap } from 'lucide-react';
import { adminService, adminError } from '../../services/adminService';
import { Async, Btn, EmptyState, Input, Pagination, Select, Table, TableSkeleton, Td, Th, useAsync, useDebounced, ago, dateTime, fmt, ink, muted, line } from './ui';
import { DonutChart, compact } from './charts';

// The exact amount, not a rounded one: $24.755682, $0.000012, $3.50 (at least two decimals, at most six, no trailing zeros beyond that).
export const usd = (value) => {
  const text = Number(value || 0).toFixed(6).replace(/0+$/, '');
  const [whole, decimals = ''] = text.split('.');
  return `$${Number(whole).toLocaleString('en-US')}.${decimals.padEnd(2, '0')}`;
};
// A short amount for headlines: $1.03, $0.0042, $1,249.24.
export const usdShort = (value) => {
  const n = Number(value) || 0;
  if (n === 0) return '$0.00';
  if (Math.abs(n) < 0.01) return `$${n.toPrecision(2)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const PERIODS = [['1', '24 hours'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['0', 'All time']];
const periodWords = (days) => (days === '0' ? 'since the start' : days === '1' ? 'in the last 24 hours' : `in the last ${days} days`);

/** "anthropic/claude-sonnet-4" -> { name: "claude-sonnet-4", provider: "anthropic" }. */
const splitModel = (model = '') => {
  const text = String(model || '');
  const at = text.indexOf('/');
  return at > 0 ? { name: text.slice(at + 1), provider: text.slice(0, at) } : { name: text || 'Unknown', provider: '' };
};
const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || '?';

function ModelName({ model, extra }) {
  const { name, provider } = splitModel(model);
  return (
    <span className="min-w-0">
      <span className={`block truncate font-medium ${ink}`} title={model}>{name}{extra}</span>
      {provider ? <span className={`block text-[11px] ${muted}`}>{provider}</span> : null}
    </span>
  );
}

function Panel({ title, subtitle, icon: Icon, action, children, pad = true, id }) {
  return (
    <section id={id} className={`rounded-2xl border ${line} bg-white shadow-[0_1px_2px_rgba(43,40,35,0.04)]`}>
      <header className={`flex flex-wrap items-start justify-between gap-3 border-b ${line} px-4 py-3.5 sm:px-5`}>
        <div className="flex min-w-0 items-start gap-2.5">
          {Icon ? <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F3EFE5] text-[#2F4A35]"><Icon className="h-4 w-4" /></span> : null}
          <div className="min-w-0">
            <h2 className={`text-sm font-semibold ${ink}`}>{title}</h2>
            {subtitle ? <p className={`text-xs ${muted}`}>{subtitle}</p> : null}
          </div>
        </div>
        {action}
      </header>
      <div className={pad ? 'p-4 sm:p-5' : ''}>{children}</div>
    </section>
  );
}

function Kpi({ icon: Icon, label, value, explain, color, tint, children }) {
  return (
    <div className={`rounded-2xl border ${line} bg-white p-4 shadow-[0_1px_2px_rgba(43,40,35,0.04)]`}>
      <div className="flex items-start justify-between gap-2">
        <p className={`text-xs font-medium ${muted}`}>{label}</p>
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" style={{ background: tint, color }}><Icon className="h-4 w-4" /></span>
      </div>
      <p className={`mt-1 text-3xl font-semibold tabular-nums tracking-tight ${ink}`}>{value}</p>
      {children}
      <p className={`mt-2 text-[11px] leading-snug ${muted}`}>{explain}</p>
    </div>
  );
}

function ShareBar({ value, max, color = '#2F4A35' }) {
  return (
    <span className="block h-1.5 w-full overflow-hidden rounded-full bg-[#F1EDE4]">
      <span className="block h-full rounded-full" style={{ width: `${max ? Math.max(3, (value / max) * 100) : 0}%`, background: color }} />
    </span>
  );
}

const GLOSSARY = [
  ['Request', 'One question sent to the AI and its answer. Building one website can take many requests.'],
  ['Token', 'The unit the AI counts text in, about ¾ of a word. 1,000,000 tokens is roughly 750,000 words.'],
  ['Input / output', 'Input is what we send to the AI (the prompt and the code). Output is what the AI writes back. Output usually costs more.'],
  ['OpenRouter cost', 'Real money (US dollars) that OpenRouter, the AI provider, charges Veave for the request.'],
  ['Credits', 'What the user pays inside Veave. Unlimited accounts (Post Paid, or invited by the root) use AI without paying credits, so their credits stay at 0.'],
  ['Model', 'Which AI answered, for example Claude or GPT. Bigger models write better but cost more per token.']
];

function Glossary() {
  const [open, setOpen] = useState(false);
  return (
    <div className={`rounded-2xl border ${line} bg-[#FBF9F4]`}>
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left sm:px-5">
        <span className={`flex items-center gap-2 text-sm font-medium ${ink}`}><BookOpen className="h-4 w-4 text-[#2F4A35]" />What do these words mean?</span>
        <ChevronDown className={`h-4 w-4 text-[#7A7366] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open ? (
        <dl className="grid gap-x-6 gap-y-3 border-t border-[#E2DCCF] px-4 py-4 sm:grid-cols-2 sm:px-5">
          {GLOSSARY.map(([term, text]) => (
            <div key={term}><dt className={`text-xs font-semibold ${ink}`}>{term}</dt><dd className={`text-xs ${muted}`}>{text}</dd></div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

/**
 * What the AI really used, from the answers OpenRouter gave: cost, tokens and requests for everyone, for each model and for each user,
 * next to the credits users were charged. The search box filters all of it (user name or email, model, feature, OpenRouter request id).
 */
export default function AiUsagePage() {
  const [days, setDays] = useState('30');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState(null); // a user whose requests are shown in the log: { id, name, email }
  const q = useDebounced(search);
  const summary = useAsync(() => adminService.aiUsageSummary({ days, q }), [days, q]);
  const pickUser = (user) => { setPicked(user); setTimeout(() => document.getElementById('ai-request-log')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className={`font-serif text-2xl sm:text-3xl ${ink}`}>AI Usage</h1>
          <p className={`mt-1 max-w-2xl text-sm ${muted}`}>How much the AI was used, what it cost Veave on OpenRouter, and how many credits users paid for it.</p>
        </div>
        <div className={`flex rounded-xl border ${line} bg-white p-1`} role="group" aria-label="Period">
          {PERIODS.map(([value, label]) => (
            <button key={value} type="button" onClick={() => setDays(value)} aria-pressed={days === value}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${days === value ? 'bg-[#2F4A35] text-white shadow-sm' : 'text-[#5B554A] hover:bg-[#F5F1E8]'}`}>{label}</button>
          ))}
        </div>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A39C8C]" />
        <Input value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setSearch(''); }}
          placeholder="Search a user, an email, a model, a feature or a request id" className="w-full rounded-2xl py-3 pl-11 pr-10 text-sm shadow-sm" aria-label="Search AI usage" />
        {search ? <button type="button" onClick={() => setSearch('')} aria-label="Clear search" className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1 text-[#A39C8C] hover:bg-[#EFEBE1] hover:text-[#2B2823]"><X className="h-4 w-4" /></button> : null}
      </div>

      <Async state={summary} errorFallback={(error) => adminError(error)} skeleton={(
        <div className="space-y-4">
          <div className="h-16 animate-pulse rounded-2xl bg-[#EFEBE1]" />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="h-40 animate-pulse rounded-2xl bg-[#EFEBE1]" />)}</div>
        </div>
      )}>
        {({ totals, models, work = [], openrouter, activity }) => {
          const requests = Number(totals.requests) || 0;
          const cost = Number(totals.costUsd) || 0;
          const tokens = Number(totals.totalTokens) || 0;
          const inTokens = Number(totals.inputTokens) || 0;
          const outTokens = Number(totals.outputTokens) || 0;
          const perRequest = requests ? cost / requests : 0;
          const perMillion = tokens ? (cost / tokens) * 1e6 : 0;
          const inPct = tokens ? Math.round((inTokens / tokens) * 100) : 0;
          const topCost = Math.max(0, ...models.map((row) => Number(row.costUsd) || 0));
          const donutRows = (() => {
            const sorted = models.filter((row) => Number(row.costUsd) > 0).map((row) => ({ name: splitModel(row.model).name, cost: Number(row.costUsd) })).sort((a, b) => b.cost - a.cost);
            if (sorted.length <= 6) return sorted;
            return [...sorted.slice(0, 5), { name: 'Other models', cost: sorted.slice(5).reduce((s, r) => s + r.cost, 0) }];
          })();
          const limit = openrouter.available && openrouter.limitUsd != null ? Number(openrouter.limitUsd) : null;
          return (
            <div className={`space-y-5 transition-opacity ${summary.loading ? 'opacity-60' : ''}`}>
              <div className="flex items-start gap-3 rounded-2xl border border-[#D6E2D6] bg-gradient-to-r from-[#EEF4EE] to-[#F8FAF6] px-4 py-3.5 sm:px-5">
                <Bot className="mt-0.5 h-5 w-5 shrink-0 text-[#2F4A35]" />
                <p className={`text-sm leading-relaxed ${ink}`}>
                  {q ? <>For <strong>“{q}”</strong> {periodWords(days)}: </> : <>{periodWords(days).charAt(0).toUpperCase() + periodWords(days).slice(1)}, </>}
                  {requests ? (
                    <>
                      <strong>{fmt(totals.users)} user{totals.users === 1 ? '' : 's'}</strong> made <strong>{fmt(requests)} AI request{requests === 1 ? '' : 's'}</strong>.
                      They cost Veave <strong>{usdShort(cost)}</strong> on OpenRouter (about <strong>{usdShort(perRequest)}</strong> per request)
                      and used <strong>{compact(tokens)} tokens</strong>. Users paid <strong>{fmt(totals.creditsUsed)} credits</strong> for it.
                    </>
                  ) : <>no AI requests were made.</>}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Kpi icon={DollarSign} label="Money spent on AI" value={usdShort(cost)} color="#A4493A" tint="#F7E9E5"
                  explain={`What OpenRouter charged Veave ${periodWords(days)}. Exact: ${usd(cost)}.`} />
                <Kpi icon={MessageSquare} label="AI requests" value={fmt(requests)} color="#4F79A8" tint="#E6EEF7"
                  explain={requests ? `About ${usdShort(perRequest)} each, from ${fmt(totals.users)} user${totals.users === 1 ? '' : 's'}.` : 'Each question sent to the AI counts as one request.'} />
                <Kpi icon={Cpu} label="Tokens used" value={compact(tokens)} color="#7B5EA7" tint="#EFE8F6"
                  explain={tokens ? `≈ ${compact(tokens * 0.75)} words. About ${usdShort(perMillion)} per million tokens.` : 'Tokens are pieces of text, about ¾ of a word.'}>
                  {tokens ? (
                    <div className="mt-2">
                      <div className="flex h-2 overflow-hidden rounded-full bg-[#F1EDE4]">
                        <div className="h-full bg-[#7B5EA7]" style={{ width: `${inPct}%` }} />
                        <div className="h-full bg-[#C9B6E4]" style={{ width: `${100 - inPct}%` }} />
                      </div>
                      <div className={`mt-1 flex justify-between text-[11px] ${muted}`}>
                        <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-[#7B5EA7]" />Read {compact(inTokens)}</span>
                        <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-[#C9B6E4]" />Wrote {compact(outTokens)}</span>
                      </div>
                    </div>
                  ) : null}
                </Kpi>
                <Kpi icon={Coins} label="Credits users paid" value={fmt(totals.creditsUsed)} color="#C9963D" tint="#FBF1DC"
                  explain={Number(totals.creditsUsed) ? 'Credits taken from users’ balances for these AI requests.' : 'No credits were charged. Unlimited accounts (Post Paid or invited by the root) use AI for free.'} />
              </div>

              <div className="grid gap-4 lg:grid-cols-3">
                <Panel icon={Server} title="OpenRouter account" subtitle="The provider’s own bill for the whole key">
                  {openrouter.available ? (
                    <div className="space-y-4">
                      <div>
                        <p className={`text-xs ${muted}`}>Spent since the key was made</p>
                        <p className={`text-3xl font-semibold tabular-nums ${ink}`}>{usdShort(openrouter.usageUsd)}</p>
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        {[['Today', openrouter.dailyUsd], ['This week', openrouter.weeklyUsd], ['This month', openrouter.monthlyUsd]].map(([label, value]) => (
                          <div key={label} className={`rounded-xl border ${line} bg-[#FBF9F4] px-2.5 py-2`}>
                            <p className={`text-[11px] ${muted}`}>{label}</p>
                            <p className={`text-sm font-semibold tabular-nums ${ink}`}>{value == null ? '—' : usdShort(value)}</p>
                          </div>
                        ))}
                      </div>
                      {limit != null ? (
                        <div>
                          <div className={`mb-1 flex justify-between text-xs ${muted}`}><span>Spending limit</span><span className="tabular-nums">{usdShort(openrouter.usageUsd)} of {usdShort(limit)}</span></div>
                          <ShareBar value={Math.min(Number(openrouter.usageUsd) || 0, limit)} max={limit} color={(Number(openrouter.usageUsd) || 0) / (limit || 1) > 0.85 ? '#A4493A' : '#2F4A35'} />
                          {openrouter.remainingUsd != null ? <p className={`mt-1 text-[11px] ${muted}`}>{usdShort(openrouter.remainingUsd)} left before OpenRouter stops answering.</p> : null}
                        </div>
                      ) : <p className={`text-[11px] ${muted}`}>No spending limit is set on this key.</p>}
                      <p className={`text-[11px] ${muted}`}>This can be higher than the totals above: it counts every request made with the key, including ones before Veave started logging.</p>
                    </div>
                  ) : <p className={`text-sm ${muted}`}>{openrouter.reason}</p>}
                </Panel>

                <Panel icon={Zap} title="Where the money went" subtitle="Share of the cost by AI model" >
                  {donutRows.length ? <DonutChart rows={donutRows} labelKey="name" valueKey="cost" unit="spent" format={usdShort} valueFormat={usdShort} vertical /> : <EmptyState title="No cost yet" />}
                  {donutRows.length ? <p className={`mt-3 text-[11px] ${muted}`}>Hover a slice or a name to see how much that model cost.</p> : null}
                </Panel>

                <Panel icon={Clock} title="Quick facts" subtitle={periodWords(days).replace(/^in /, 'In ')}>
                  <dl className="space-y-3 text-sm">
                    {[
                      ['Average cost per request', usd(perRequest)],
                      ['Cost per million tokens', usdShort(perMillion)],
                      ['Most expensive model', models.length ? splitModel([...models].sort((a, b) => b.costUsd - a.costUsd)[0].model).name : '—'],
                      ['Most used model', models.length ? splitModel([...models].sort((a, b) => b.requests - a.requests)[0].model).name : '—'],
                      ['Models used', fmt(models.length)],
                      ['Read vs written', tokens ? `${inPct}% / ${100 - inPct}%` : '—']
                    ].map(([label, value]) => (
                      <div key={label} className="flex items-center justify-between gap-3 border-b border-[#F1EDE4] pb-2 last:border-0 last:pb-0">
                        <dt className={muted}>{label}</dt><dd className={`truncate text-right font-semibold tabular-nums ${ink}`} title={String(value)}>{value}</dd>
                      </div>
                    ))}
                  </dl>
                </Panel>
              </div>

              <WorkPanel work={work} />

              <Panel pad={false} icon={Cpu} title="Cost by AI model" subtitle="Which AI answered, how often, how many tokens it read and wrote, and what it cost (from Veave’s own log)">
                {models.length ? (
                  <div className="px-3 pb-3">
                    <Table>
                      <thead><tr><Th>Model</Th><Th className="text-right">Requests</Th><Th className="text-right">Read (input)</Th><Th className="text-right">Wrote (output)</Th><Th className="text-right">Total tokens</Th><Th className="w-[24%]">Cost</Th><Th>Last used</Th></tr></thead>
                      <tbody>{models.map((row) => (
                        <tr key={row.model} className="hover:bg-[#FBF9F4]">
                          <Td><ModelName model={row.model} extra={row.legacy ? <span className="ml-1.5 rounded-full bg-[#EFEBE1] px-1.5 py-0.5 text-[10px] font-normal text-[#5B554A]">older records</span> : null} /></Td>
                          <Td className="text-right tabular-nums">{fmt(row.requests)}</Td>
                          <Td className="text-right tabular-nums" title={fmt(row.inputTokens)}>{compact(row.inputTokens)}</Td>
                          <Td className="text-right tabular-nums" title={fmt(row.outputTokens)}>{compact(row.outputTokens)}</Td>
                          <Td className="text-right font-medium tabular-nums" title={fmt(row.totalTokens)}>{compact(row.totalTokens)}</Td>
                          <Td>
                            <div className="flex items-center gap-2">
                              <ShareBar value={Number(row.costUsd) || 0} max={topCost} color="#A4493A" />
                              <span className={`w-24 shrink-0 text-right font-semibold tabular-nums ${ink}`} title={usd(row.costUsd)}>{usdShort(row.costUsd)}</span>
                            </div>
                          </Td>
                          <Td className="whitespace-nowrap"><span className="text-sm">{ago(row.lastAt)}</span><span className={`block text-[11px] ${muted}`}>{dateTime(row.lastAt)}</span></Td>
                        </tr>
                      ))}</tbody>
                    </Table>
                  </div>
                ) : <EmptyState title="No model matches">Try another search or a longer period.</EmptyState>}
              </Panel>

              <Panel pad={false} icon={ExternalLink} title="OpenRouter’s own figures" subtitle="What OpenRouter itself reports for the last 30 days, to check against Veave’s log">
                {activity.available ? (activity.models.length ? (
                  <div className="px-3 pb-3">
                    <Table>
                      <thead><tr><Th>Model</Th><Th className="text-right">Requests</Th><Th className="text-right">Read (prompt)</Th><Th className="text-right">Written (completion)</Th><Th className="text-right">Cost</Th></tr></thead>
                      <tbody>{activity.models.map((row) => (
                        <tr key={row.model} className="hover:bg-[#FBF9F4]">
                          <Td><ModelName model={row.model} /></Td>
                          <Td className="text-right tabular-nums">{fmt(row.requests)}</Td>
                          <Td className="text-right tabular-nums" title={fmt(row.promptTokens)}>{compact(row.promptTokens)}</Td>
                          <Td className="text-right tabular-nums" title={fmt(row.completionTokens)}>{compact(row.completionTokens)}</Td>
                          <Td className={`text-right font-semibold tabular-nums ${ink}`} title={usd(row.usageUsd)}>{usdShort(row.usageUsd)}</Td>
                        </tr>
                      ))}</tbody>
                    </Table>
                  </div>
                ) : <EmptyState title="OpenRouter reports no usage" />) : (
                  <div className="flex items-start gap-2 px-4 py-4 text-sm sm:px-5"><span className={muted}>{activity.reason}</span></div>
                )}
              </Panel>
            </div>
          );
        }}
      </Async>

      <UserTable days={days} q={q} onPick={pickUser} />
      <RequestLog days={days} q={q} picked={picked} onClear={() => setPicked(null)} />
      <Glossary />
    </div>
  );
}

/** Each kind of work (website generation, photo enhance, voice input...) and, inside it, which model spent which tokens and money. */
function WorkPanel({ work }) {
  const [open, setOpen] = useState(() => new Set(work.slice(0, 1).map((row) => row.feature)));
  const toggle = (feature) => setOpen((current) => { const next = new Set(current); if (next.has(feature)) next.delete(feature); else next.add(feature); return next; });
  const top = Math.max(0, ...work.map((row) => Number(row.costUsd) || 0));
  const allOpen = work.length > 0 && work.every((row) => open.has(row.feature));
  return (
    <Panel pad={false} icon={Zap} title="Cost by work" subtitle="What the AI was used for. Open a row to see which models did that work, with the tokens they read and wrote and what each cost."
      action={work.length > 1 ? <Btn size="sm" variant="ghost" onClick={() => setOpen(allOpen ? new Set() : new Set(work.map((row) => row.feature)))}>{allOpen ? 'Close all' : 'Open all'}</Btn> : null}>
      {work.length ? (
        <div className="px-3 pb-3">
          <Table>
            <thead><tr><Th>Work</Th><Th className="text-right">Requests</Th><Th className="text-right">Read (input)</Th><Th className="text-right">Wrote (output)</Th><Th className="text-right">Total tokens</Th><Th className="w-[22%]">Cost</Th><Th>Last used</Th></tr></thead>
            <tbody>
              {work.map((row) => {
                const isOpen = open.has(row.feature);
                return (
                  <React.Fragment key={row.feature}>
                    <tr className="cursor-pointer hover:bg-[#FBF9F4]" onClick={() => toggle(row.feature)} aria-expanded={isOpen}>
                      <Td>
                        <span className="flex items-center gap-2">
                          <ChevronDown className={`h-4 w-4 shrink-0 text-[#7A7366] transition-transform ${isOpen ? '' : '-rotate-90'}`} />
                          <span className="min-w-0">
                            <span className={`block truncate font-medium ${ink}`}>{row.feature}</span>
                            <span className={`block text-[11px] ${muted}`}>{row.models.length} model{row.models.length === 1 ? '' : 's'}</span>
                          </span>
                        </span>
                      </Td>
                      <Td className="text-right tabular-nums">{fmt(row.requests)}</Td>
                      <Td className="text-right tabular-nums" title={fmt(row.inputTokens)}>{compact(row.inputTokens)}</Td>
                      <Td className="text-right tabular-nums" title={fmt(row.outputTokens)}>{compact(row.outputTokens)}</Td>
                      <Td className="text-right font-medium tabular-nums" title={fmt(row.totalTokens)}>{compact(row.totalTokens)}</Td>
                      <Td>
                        <div className="flex items-center gap-2">
                          <ShareBar value={Number(row.costUsd) || 0} max={top} color="#2F4A35" />
                          <span className={`w-20 shrink-0 text-right font-semibold tabular-nums ${ink}`} title={usd(row.costUsd)}>{usdShort(row.costUsd)}</span>
                        </div>
                      </Td>
                      <Td className="whitespace-nowrap"><span className="text-sm">{ago(row.lastAt)}</span></Td>
                    </tr>
                    {isOpen ? row.models.map((model) => (
                      <tr key={`${row.feature}-${model.model}`} className="bg-[#FBF9F4]/70">
                        <Td className="pl-10"><ModelName model={model.model} /></Td>
                        <Td className="text-right tabular-nums text-[#5B554A]">{fmt(model.requests)}</Td>
                        <Td className="text-right tabular-nums text-[#5B554A]" title={fmt(model.inputTokens)}>{compact(model.inputTokens)}</Td>
                        <Td className="text-right tabular-nums text-[#5B554A]" title={fmt(model.outputTokens)}>{compact(model.outputTokens)}</Td>
                        <Td className="text-right tabular-nums text-[#5B554A]" title={fmt(model.totalTokens)}>{compact(model.totalTokens)}</Td>
                        <Td>
                          <div className="flex items-center gap-2">
                            <ShareBar value={Number(model.costUsd) || 0} max={Number(row.costUsd) || 0} color="#8FA990" />
                            <span className="w-20 shrink-0 text-right tabular-nums text-[#5B554A]" title={usd(model.costUsd)}>{usdShort(model.costUsd)}</span>
                          </div>
                        </Td>
                        <Td className={`text-[11px] ${muted}`}>{row.costUsd ? `${Math.round(((Number(model.costUsd) || 0) / row.costUsd) * 100)}% of this work` : ''}</Td>
                      </tr>
                    )) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </Table>
        </div>
      ) : <EmptyState title="No AI work in this period">Try a longer period or another search.</EmptyState>}
    </Panel>
  );
}

function UserTable({ days, q, onPick }) {
  const [sort, setSort] = useState('cost');
  const [page, setPage] = useState(1);
  const state = useAsync(() => adminService.aiUsageUsers({ days, q, sort, page, limit: 15 }), [days, q, sort, page]);
  return (
    <Panel pad={false} icon={Users} title="Cost by user" subtitle="Who used the AI, what it cost, and the credits they paid. Click “See requests” for the details."
      action={<Select value={sort} onChange={(event) => { setSort(event.target.value); setPage(1); }} className="w-auto" aria-label="Sort"><option value="cost">Highest cost</option><option value="requests">Most requests</option><option value="tokens">Most tokens</option><option value="recent">Most recent</option></Select>}>
      <Async state={state} errorFallback={(error) => adminError(error)} skeleton={<TableSkeleton />}>
        {({ users, total, pages }) => {
          const top = Math.max(0, ...users.map((user) => Number(user.costUsd) || 0));
          return users.length === 0 ? <EmptyState title="No usage found">Try a longer period or another search.</EmptyState> : (
            <div className="px-3 pb-3">
              <Table>
                <thead><tr><Th>User</Th><Th className="text-right">Requests</Th><Th className="text-right">Tokens</Th><Th className="w-[20%]">Cost to Veave</Th><Th className="text-right">Credits paid</Th><Th>Main models</Th><Th>Last request</Th><Th /></tr></thead>
                <tbody>{users.map((user) => (
                  <tr key={user.id} className="hover:bg-[#FBF9F4]">
                    <Td>
                      <div className="flex items-center gap-2.5">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#2F4A35] text-[11px] font-semibold text-white">{initials(user.name || user.email)}</span>
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 truncate font-medium">{user.name}{user.plan === 'Post Paid Plan' ? <span className="rounded-full bg-[#EFE8F6] px-1.5 py-0.5 text-[10px] font-medium text-[#563A78]">Post Paid</span> : null}</p>
                          <p className={`truncate text-xs ${muted}`}>{user.email}{user.plan && user.plan !== 'Post Paid Plan' ? ` · ${user.plan}` : ''}</p>
                        </div>
                      </div>
                    </Td>
                    <Td className="text-right tabular-nums">{fmt(user.requests)}</Td>
                    <Td className="text-right tabular-nums" title={fmt(user.totalTokens)}>{compact(user.totalTokens)}</Td>
                    <Td>
                      <div className="flex items-center gap-2">
                        <ShareBar value={Number(user.costUsd) || 0} max={top} color="#A4493A" />
                        <span className={`w-20 shrink-0 text-right font-semibold tabular-nums ${ink}`} title={usd(user.costUsd)}>{usdShort(user.costUsd)}</span>
                      </div>
                    </Td>
                    <Td className="text-right tabular-nums">{Number(user.creditsUsed) ? fmt(user.creditsUsed) : <span className={muted} title="Not charged (unlimited account) or no credits used">0</span>}</Td>
                    <Td className="text-xs">
                      {user.models.length ? (
                        <div className="flex max-w-[16rem] flex-wrap gap-1">
                          {user.models.map((model) => <span key={model.model} title={`${model.model}: ${usd(model.costUsd)} · ${fmt(model.requests)} requests`} className="rounded-full border border-[#E2DCCF] bg-[#FBF9F4] px-2 py-0.5 text-[11px] text-[#5B554A]">{splitModel(model.model).name}</span>)}
                        </div>
                      ) : <span className={muted}>—</span>}
                    </Td>
                    <Td className="whitespace-nowrap"><span className="text-sm">{ago(user.lastAt)}</span><span className={`block text-[11px] ${muted}`}>{dateTime(user.lastAt)}</span></Td>
                    <Td className="text-right"><Btn size="sm" onClick={() => onPick({ id: user.id, name: user.name, email: user.email })}>See requests</Btn></Td>
                  </tr>
                ))}</tbody>
              </Table>
              <Pagination page={page} pages={pages} total={total} onPage={setPage} label="users" />
            </div>
          );
        }}
      </Async>
    </Panel>
  );
}

function RequestLog({ days, q, picked, onClear }) {
  const [page, setPage] = useState(1);
  const userId = picked?.id || '';
  const state = useAsync(() => adminService.aiUsageLog({ days, q, userId, page, limit: 25 }), [days, q, userId, page]);
  return (
    <Panel pad={false} id="ai-request-log" icon={MessageSquare} title="Every AI request" subtitle={picked ? `Only ${picked.name || picked.email}, newest first` : 'Each row is one call to the AI, newest first'}
      action={picked ? (
        <span className="flex items-center gap-1.5 rounded-full border border-[#2F4A35] bg-[#E8F0E8] py-1 pl-3 pr-1 text-xs font-medium text-[#33503A]">
          {picked.email || picked.name}
          <button type="button" onClick={() => { onClear(); setPage(1); }} aria-label="Show everyone" title="Show everyone" className="rounded-full p-0.5 hover:bg-white"><X className="h-3.5 w-3.5" /></button>
        </span>
      ) : null}>
      <Async state={state} errorFallback={(error) => adminError(error)} skeleton={<TableSkeleton />}>
        {({ entries, total, pages }) => (entries.length === 0 ? <EmptyState title="No requests">Nothing matches this period or search.</EmptyState> : (
          <div className="px-3 pb-3">
            <Table>
              <thead><tr><Th>When</Th><Th>User</Th><Th>Model</Th><Th>What for</Th><Th className="text-right">Read</Th><Th className="text-right">Wrote</Th><Th className="text-right">Cost</Th><Th className="text-right">Took</Th></tr></thead>
              <tbody>{entries.map((row) => (
                <tr key={row.id} className="hover:bg-[#FBF9F4]" title={row.generationId ? `OpenRouter id: ${row.generationId}` : undefined}>
                  <Td className="whitespace-nowrap"><span className="text-sm">{ago(row.at)}</span><span className={`block text-[11px] ${muted}`}>{dateTime(row.at)}</span></Td>
                  <Td><p className="truncate font-medium">{row.userName || '—'}</p><p className={`truncate text-xs ${muted}`}>{row.userEmail}</p></Td>
                  <Td>
                    <div className="flex items-center gap-1.5">
                      {row.kind === 'image' ? <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[#4F79A8]" aria-label="Image" /> : null}
                      <ModelName model={row.model || '—'} extra={row.older ? <span className="ml-1.5 rounded-full bg-[#EFEBE1] px-1.5 py-0.5 text-[10px] font-normal text-[#5B554A]">older record</span> : null} />
                    </div>
                  </Td>
                  <Td>{row.feature ? <span className="rounded-full bg-[#F3EFE5] px-2 py-0.5 text-[11px] text-[#5B554A]">{row.feature}</span> : <span className={muted}>—</span>}</Td>
                  <Td className="text-right tabular-nums" title={fmt(row.inputTokens)}>{compact(row.inputTokens)}</Td>
                  <Td className="text-right tabular-nums" title={fmt(row.outputTokens)}>{compact(row.outputTokens)}</Td>
                  <Td className={`text-right font-semibold tabular-nums ${ink}`} title={usd(row.costUsd)}>{usdShort(row.costUsd)}</Td>
                  <Td className={`text-right tabular-nums ${muted}`}>{row.seconds ? `${row.seconds}s` : '—'}</Td>
                </tr>
              ))}</tbody>
            </Table>
            <Pagination page={page} pages={pages} total={total} onPage={setPage} label="requests" />
          </div>
        ))}
      </Async>
    </Panel>
  );
}
