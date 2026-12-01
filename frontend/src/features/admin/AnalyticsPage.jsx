import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, ArrowRight, CalendarRange, CheckCircle2, Coins, Download, Gift, Globe2, LayoutTemplate, PieChart, TrendingUp, UserPlus, Users, Wallet, Zap } from 'lucide-react';
import { adminService, adminError } from '../../services/adminService';
import { toast } from '../../store/toastStore';
import { Async, Btn, EmptyState, Input, Page, useAsync, fmt, ink, muted, line } from './ui';
import { BarChart, DonutChart, LineChart, RankedBars, Sparkline, compact } from './charts';

const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '1 year']];
const sum = (rows = [], key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
const iso = (date) => date.toISOString().slice(0, 10);

function ChartCard({ title, subtitle, icon: Icon, onExport, exporting, className = '', children }) {
  return (
    <section className={`rounded-2xl border ${line} bg-white p-4 shadow-[0_1px_2px_rgba(43,40,35,0.04)] sm:p-5 ${className}`}>
      <header className="mb-4 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {Icon ? <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F3EFE5] text-[#2F4A35]"><Icon className="h-4 w-4" /></span> : null}
          <div className="min-w-0">
            <h2 className={`text-sm font-semibold ${ink}`}>{title}</h2>
            {subtitle ? <p className={`text-xs ${muted}`}>{subtitle}</p> : null}
          </div>
        </div>
        {onExport ? <Btn size="sm" variant="ghost" onClick={onExport} busy={exporting} title="Download as CSV"><Download className="h-3.5 w-3.5" />CSV</Btn> : null}
      </header>
      {children}
    </section>
  );
}

function Kpi({ icon: Icon, label, value, hint, color, tint, spark, sparkKey, children }) {
  return (
    <div className={`relative overflow-hidden rounded-2xl border ${line} bg-white p-4 shadow-[0_1px_2px_rgba(43,40,35,0.04)]`}>
      <div className="flex items-start justify-between gap-2">
        <p className={`text-xs font-medium ${muted}`}>{label}</p>
        <span className="flex h-8 w-8 items-center justify-center rounded-lg" style={{ background: tint, color }}><Icon className="h-4 w-4" /></span>
      </div>
      <p className={`mt-1 text-3xl font-semibold tabular-nums tracking-tight ${ink}`}>{value}</p>
      {hint ? <p className={`text-xs ${muted}`}>{hint}</p> : null}
      {spark ? <div className="-mx-1 mt-2"><Sparkline data={spark} valueKey={sparkKey} color={color} /></div> : null}
      {children}
    </div>
  );
}

function MiniStat({ icon: Icon, label, value, hint }) {
  return (
    <div className={`flex items-center gap-3 rounded-xl border ${line} bg-[#FBF9F4] px-3.5 py-3`}>
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white text-[#5B554A] shadow-sm"><Icon className="h-4 w-4" /></span>
      <div className="min-w-0">
        <p className={`truncate text-[11px] font-medium uppercase tracking-wide ${muted}`}>{label}</p>
        <p className={`text-lg font-semibold tabular-nums ${ink}`}>{value}{hint ? <span className={`ml-1.5 text-xs font-normal ${muted}`}>{hint}</span> : null}</p>
      </div>
    </div>
  );
}

function SectionTitle({ children }) {
  return <h2 className={`pt-2 text-xs font-semibold uppercase tracking-[0.12em] ${muted}`}>{children}</h2>;
}

export default function AnalyticsPage() {
  const [range, setRange] = useState({ days: '30', from: '', to: '' });
  const custom = Boolean(range.from || range.to);
  const params = custom ? { from: range.from, to: range.to } : { days: range.days };
  const state = useAsync(() => adminService.analytics(params), [range.days, range.from, range.to]);
  const [exporting, setExporting] = useState('');
  const exportReport = async (report) => {
    setExporting(report);
    try { await adminService.download(adminService.analyticsExportUrl({ ...params, report }), `${report}.csv`); }
    catch (error) { toast.error(adminError(error, 'The export failed.')); } finally { setExporting(''); }
  };
  const csv = (report) => ({ onExport: () => exportReport(report), exporting: exporting === report });
  const periodText = custom ? `${range.from || '…'} to ${range.to || 'today'}` : `the last ${PERIODS.find(([v]) => v === range.days)?.[1] || `${range.days} days`}`;

  return (
    <Page title="Analytics" subtitle={`Users, credits, website generations and subscriptions for ${periodText}.`}
      actions={(
        <div className="flex flex-wrap items-center gap-2">
          <div className={`flex rounded-xl border ${line} bg-white p-1`} role="group" aria-label="Period">
            {PERIODS.map(([value, label]) => (
              <button key={value} type="button" onClick={() => setRange({ days: value, from: '', to: '' })} aria-pressed={!custom && range.days === value}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${!custom && range.days === value ? 'bg-[#2F4A35] text-white shadow-sm' : 'text-[#5B554A] hover:bg-[#F5F1E8]'}`}>{label}</button>
            ))}
            <button type="button" onClick={() => setRange(custom ? { days: '30', from: '', to: '' } : { days: range.days, from: iso(new Date(Date.now() - 29 * 86400000)), to: iso(new Date()) })} aria-pressed={custom}
              className={`flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition ${custom ? 'bg-[#2F4A35] text-white shadow-sm' : 'text-[#5B554A] hover:bg-[#F5F1E8]'}`}><CalendarRange className="h-3.5 w-3.5" />Custom</button>
          </div>
          {custom ? (
            <div className="flex items-center gap-1.5">
              <Input type="date" value={range.from} onChange={(event) => setRange({ ...range, from: event.target.value })} className="w-auto" aria-label="From" />
              <ArrowRight className="h-3.5 w-3.5 text-[#A39C8C]" />
              <Input type="date" value={range.to} onChange={(event) => setRange({ ...range, to: event.target.value })} className="w-auto" aria-label="To" />
            </div>
          ) : null}
        </div>
      )}>
      <Async state={state} errorFallback={(error) => adminError(error)} skeleton={(
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="h-36 animate-pulse rounded-2xl bg-[#EFEBE1]" />)}</div>
          <div className="grid gap-4 lg:grid-cols-3"><div className="h-72 animate-pulse rounded-2xl bg-[#EFEBE1] lg:col-span-2" /><div className="h-72 animate-pulse rounded-2xl bg-[#EFEBE1]" /></div>
        </div>
      )}>
        {(data) => {
          const newUsers = sum(data.userGrowth, 'users');
          const websites = sum(data.generations, 'websites');
          const completed = sum(data.generations, 'completed');
          const failed = sum(data.generations, 'failed');
          const consumed = Number(data.credits.consumed) || 0;
          const rate = completed + failed ? Math.round((completed / (completed + failed)) * 100) : null;
          const totalUsers = data.userGrowth.length ? data.userGrowth[data.userGrowth.length - 1].total : data.credits.users;
          const maxActive = Math.max(1, ...data.mostActiveUsers.map((user) => Number(user.credits) || 0));
          return (
            <div className={`space-y-4 transition-opacity ${state.loading ? 'opacity-60' : ''}`}>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Kpi icon={UserPlus} label="New users" value={fmt(newUsers)} hint={`${fmt(totalUsers)} accounts in total`} color="#2F4A35" tint="#E8F0E8" spark={data.userGrowth} sparkKey="users" />
                <Kpi icon={Globe2} label="Websites created" value={fmt(websites)} hint={`${fmt(completed)} jobs completed`} color="#4F79A8" tint="#E6EEF7" spark={data.generations} sparkKey="websites" />
                <Kpi icon={Zap} label="Credits consumed" value={fmt(consumed)} hint={`${fmt(data.credits.averageConsumptionPerUser)} per active user`} color="#A4493A" tint="#F7E9E5" spark={data.dailyCredits} sparkKey="credits" />
                <Kpi icon={CheckCircle2} label="Generation success" value={rate === null ? '—' : `${rate}%`} hint={failed ? `${fmt(failed)} failed of ${fmt(completed + failed)}` : 'No failed jobs'} color="#C9963D" tint="#FBF1DC">
                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#F7E9E5]">
                    <div className="h-full rounded-full bg-gradient-to-r from-[#5E7B5F] to-[#2F4A35] transition-all duration-700" style={{ width: `${rate ?? 0}%` }} />
                  </div>
                  <div className={`mt-1.5 flex justify-between text-[11px] ${muted}`}><span>{fmt(completed)} done</span><span>{fmt(failed)} failed</span></div>
                </Kpi>
              </div>

              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <MiniStat icon={Gift} label="Distributed" value={compact(data.credits.distributed)} hint="credits" />
                <MiniStat icon={Wallet} label="Held by users" value={compact(data.credits.remaining)} hint="right now" />
                <MiniStat icon={Coins} label="Average per user" value={fmt(data.credits.averageConsumptionPerUser)} hint="credits" />
                <MiniStat icon={Users} label="Accounts" value={fmt(data.credits.users)} />
              </div>

              <SectionTitle>Growth</SectionTitle>
              <div className="grid gap-4 lg:grid-cols-3">
                <ChartCard className="lg:col-span-2" icon={TrendingUp} title="User growth" subtitle="Total accounts (line) and new sign-ups each day (bars)" {...csv('growth')}>
                  <LineChart data={data.userGrowth} series={[{ key: 'total', label: 'Total users', color: '#2F4A35' }, { key: 'users', label: 'New users', color: '#C9963D', type: 'bar', axis: 'right' }]} />
                </ChartCard>
                <ChartCard icon={PieChart} title="Subscriptions" subtitle="Accounts on each plan" {...csv('subscriptions')}>
                  <DonutChart rows={data.subscriptions} labelKey="plan" valueKey="users" unit="users" />
                </ChartCard>
              </div>

              <SectionTitle>Credits</SectionTitle>
              <div className="grid gap-4 lg:grid-cols-2">
                <ChartCard icon={Activity} title="Daily credit consumption" subtitle={`${fmt(consumed)} credits used in this period`} {...csv('consumption')}>
                  <LineChart data={data.dailyCredits} series={[{ key: 'credits', label: 'Credits used', color: '#A4493A' }]} />
                </ChartCard>
                <ChartCard icon={Coins} title="Monthly credit consumption" subtitle="The last 12 months">
                  <BarChart data={data.monthlyCredits} xKey="month" yKey="credits" color="#A4493A" label="Credits used" />
                </ChartCard>
              </div>

              <SectionTitle>Website generations</SectionTitle>
              <div className="grid gap-4 lg:grid-cols-2">
                <ChartCard icon={Globe2} title="Daily website generations" subtitle="Websites created and how the jobs ended" {...csv('generations')}>
                  <LineChart data={data.generations} series={[{ key: 'websites', label: 'Websites created', color: '#2F4A35' }, { key: 'completed', label: 'Jobs completed', color: '#4F79A8' }, { key: 'failed', label: 'Jobs failed', color: '#A4493A' }]} />
                </ChartCard>
                <ChartCard icon={LayoutTemplate} title="Monthly website generations" subtitle="The last 12 months">
                  <BarChart data={data.monthlyGenerations} xKey="month" yKey="websites" color="#2F4A35" label="Websites" />
                </ChartCard>
              </div>

              <SectionTitle>Leaders</SectionTitle>
              <div className="grid gap-4 lg:grid-cols-2">
                <ChartCard icon={LayoutTemplate} title="Most popular templates" subtitle="Websites made from each template" {...csv('templates')}>
                  <RankedBars rows={data.popularTemplates} labelKey="name" valueKey="websites" suffix=" sites" color="#2F4A35" />
                </ChartCard>
                <ChartCard icon={Users} title="Most active users" subtitle="Who used the most credits" {...csv('users')}>
                  {data.mostActiveUsers.length ? (
                    <ul className="space-y-1">
                      {data.mostActiveUsers.map((user, i) => (
                        <li key={user.userId}>
                          <Link to={`/admin/users/${user.userId}`} className="group flex items-center gap-3 rounded-xl px-2 py-2 transition hover:bg-[#F5F1E8]">
                            <span className={`w-4 text-right text-xs font-semibold tabular-nums ${muted}`}>{i + 1}</span>
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#2F4A35] text-[11px] font-semibold text-white">{String(user.name || user.email || '?').trim().split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase()}</span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center justify-between gap-2">
                                <span className={`truncate text-sm font-medium ${ink} group-hover:underline`}>{user.name || user.email}</span>
                                <span className={`shrink-0 text-sm font-semibold tabular-nums ${ink}`}>{fmt(user.credits)}</span>
                              </span>
                              <span className="mt-1 flex items-center gap-2">
                                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#F1EDE4]"><span className="block h-full rounded-full bg-gradient-to-r from-[#D58A7C] to-[#A4493A]" style={{ width: `${Math.max(4, ((Number(user.credits) || 0) / maxActive) * 100)}%` }} /></span>
                                <span className={`shrink-0 text-[11px] ${muted}`}>{user.plan}</span>
                              </span>
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  ) : <EmptyState title="No usage in this period" />}
                </ChartCard>
              </div>
            </div>
          );
        }}
      </Async>
    </Page>
  );
}
