import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownRight, ArrowRight, ArrowUpRight, CalendarClock, Check, Coins, Copy, Download, FolderOpen, Gift, History, Minus, Plus, ReceiptText,
  Search, Settings2, ShieldAlert, Sparkles, Undo2, UserPlus, UserRound, UsersRound, Wallet, X, Zap, Equal
} from 'lucide-react';
import { adminService, adminError, errorCode } from '../../services/adminService';
import { toast } from '../../store/toastStore';
import { Async, Btn, Card, ConfirmDialog, EmptyState, Field, Input, Page, Pagination, Select, Stat, Table, TableSkeleton, Td, Textarea, Th, useAsync, useDebounced, dateTime, ago, fmt, muted, ink, line } from './ui';
import CreditDialog from './CreditDialog';

const TYPES = ['CREDIT_ALLOCATION', 'CREDIT_USAGE', 'CREDIT_DEDUCTION', 'CREDIT_ADJUSTMENT', 'CREDIT_REFUND', 'MONTHLY_CREDIT_ALLOCATION', 'CREDIT_EXPIRY'];
const TYPE_INFO = {
  CREDIT_ALLOCATION: { label: 'Given', icon: Gift, tone: 'bg-[#E8F0E8] text-[#33503A]' },
  CREDIT_USAGE: { label: 'Used', icon: Zap, tone: 'bg-[#E6EEF7] text-[#2F4E78]' },
  CREDIT_DEDUCTION: { label: 'Deducted', icon: Minus, tone: 'bg-[#F7E9E5] text-[#7A3A2E]' },
  CREDIT_ADJUSTMENT: { label: 'Adjusted', icon: Equal, tone: 'bg-[#EFE8F6] text-[#563A78]' },
  CREDIT_REFUND: { label: 'Refund', icon: Undo2, tone: 'bg-[#E8F0E8] text-[#33503A]' },
  MONTHLY_CREDIT_ALLOCATION: { label: 'Monthly', icon: CalendarClock, tone: 'bg-[#FBF1DC] text-[#7A5A1E]' },
  CREDIT_EXPIRY: { label: 'Expired', icon: History, tone: 'bg-[#EFEBE1] text-[#5B554A]' }
};
const typeInfo = (type) => TYPE_INFO[type] || { label: String(type || '').replace(/_/g, ' ').toLowerCase(), icon: ReceiptText, tone: 'bg-[#EFEBE1] text-[#5B554A]' };

const TABS = [
  { id: 'Transactions', label: 'Transactions', icon: ReceiptText },
  { id: 'Adjust a user', label: 'Adjust a user', icon: UserRound },
  { id: 'Project credits', label: 'Project credits', icon: FolderOpen },
  { id: 'Allocate to many', label: 'Allocate to many', icon: UsersRound },
  { id: 'Credit rules', label: 'Credit rules', icon: Settings2 }
];
const PLANS = ['Free Tier', 'Plus Plan', 'Pro Plan'];
const QUICK = [10, 50, 100, 500, 1000];

const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || '?';
function Avatar({ name, size = 'md' }) {
  const box = size === 'lg' ? 'h-11 w-11 text-sm' : size === 'sm' ? 'h-7 w-7 text-[10px]' : 'h-9 w-9 text-xs';
  return <span className={`flex shrink-0 items-center justify-center rounded-full bg-[#2F4A35] font-semibold text-white ${box}`}>{initials(name)}</span>;
}

function TypeChip({ type }) {
  const { label, icon: Icon, tone } = typeInfo(type);
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}><Icon className="h-3 w-3" />{label}</span>;
}

function Delta({ amount, className = '' }) {
  const up = amount > 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums ${up ? 'bg-[#E8F0E8] text-[#33503A]' : 'bg-[#F7E9E5] text-[#7A3A2E]'} ${className}`}>
      <Icon className="h-3 w-3" />{up ? '+' : ''}{fmt(amount)}
    </span>
  );
}

function Toggle({ checked, onChange, label, hint }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4">
      <span>
        <span className={`block text-sm font-medium ${ink}`}>{label}</span>
        {hint ? <span className={`block text-xs ${muted}`}>{hint}</span> : null}
      </span>
      <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}
        className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition ${checked ? 'bg-[#2F4A35]' : 'bg-[#D9D2C2]'}`}>
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${checked ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
    </label>
  );
}

function QuickAmounts({ value, onPick }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {QUICK.map((n) => (
        <button key={n} type="button" onClick={() => onPick(String(n))}
          className={`rounded-full border px-2.5 py-1 text-xs font-medium tabular-nums transition ${String(value) === String(n) ? 'border-[#2F4A35] bg-[#E8F0E8] text-[#33503A]' : 'border-[#E2DCCF] bg-white text-[#5B554A] hover:border-[#B9B2A2]'}`}>
          {fmt(n)}
        </button>
      ))}
    </div>
  );
}

function Segmented({ value, onChange, options, label }) {
  return (
    <div className="grid gap-1 rounded-xl border border-[#E2DCCF] bg-[#F3EFE5] p-1 text-sm" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }} role="group" aria-label={label}>
      {options.map(({ id, label: text, icon: Icon }) => (
        <button key={id} type="button" onClick={() => onChange(id)} aria-pressed={value === id}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 font-medium transition ${value === id ? `bg-white shadow-sm ${ink}` : `${muted} hover:text-[#2B2823]`}`}>
          {Icon ? <Icon className="h-3.5 w-3.5" /> : null}{text}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------------------ Page */

export default function CreditsPage() {
  const [tab, setTab] = useState('Transactions');
  const summary = useAsync(() => adminService.creditSummary(), []);
  return (
    <Page title="Credit Management" subtitle="Every credit change is recorded with who made it, why, and the balance before and after.">
      <Async state={summary} errorFallback={(error) => adminError(error)} skeleton={<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="h-28 animate-pulse rounded-xl bg-[#EFEBE1]" />)}</div>}>
        {({ totals }) => <Overview totals={totals} />}
      </Async>

      <nav className="flex gap-1 overflow-x-auto rounded-xl border border-[#E2DCCF] bg-white p-1" aria-label="Credit sections">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button key={id} type="button" onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}
            className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition ${tab === id ? 'bg-[#2F4A35] text-white shadow-sm' : 'text-[#5B554A] hover:bg-[#F5F1E8] hover:text-[#2B2823]'}`}>
            <Icon className="h-4 w-4" />{label}
          </button>
        ))}
      </nav>

      {tab === 'Transactions' ? <Transactions /> : null}
      {tab === 'Project credits' ? <ProjectCredits onChanged={summary.reload} /> : null}
      {tab === 'Adjust a user' ? <AdjustUser onChanged={() => { summary.reload(); setTab('Transactions'); }} /> : null}
      {tab === 'Allocate to many' ? <Allocate onChanged={summary.reload} /> : null}
      {tab === 'Credit rules' ? <Rules /> : null}
    </Page>
  );
}

function Overview({ totals }) {
  const given = Number(totals.distributed) || 0;
  const parts = [
    { key: 'consumed', label: 'Used by generations', value: Number(totals.consumed) || 0, bar: 'bg-[#4F79A8]' },
    { key: 'deducted', label: 'Deducted by admins', value: Number(totals.deducted) || 0, bar: 'bg-[#C9963D]' },
    { key: 'remaining', label: 'Still held by users', value: Number(totals.remaining) || 0, bar: 'bg-[#5E7B5F]' }
  ];
  const sum = parts.reduce((s, p) => s + p.value, 0) || 1;
  const usedPct = given ? Math.min(100, Math.round(((Number(totals.consumed) || 0) / given) * 100)) : 0;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Distributed" value={fmt(totals.distributed)} hint="Credits given or bought" icon={Gift} tone="green" />
        <Stat label="Consumed" value={fmt(totals.consumed)} hint={given ? `${usedPct}% of what was given` : 'Used by generations'} icon={Zap} tone="blue" />
        <Stat label="Deducted by admins" value={fmt(totals.deducted)} hint="Taken back manually" icon={Minus} tone="amber" />
        <Stat label="Held by users" value={fmt(totals.remaining)} hint={`${fmt(totals.users)} accounts`} icon={Wallet} tone="purple" />
      </div>
      <div className={`rounded-xl border ${line} bg-white p-4`}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className={`text-xs font-medium uppercase tracking-wide ${muted}`}>Where the credits went</p>
          <p className={`text-xs tabular-nums ${muted}`}>{fmt(sum === 1 && !parts.some((p) => p.value) ? 0 : sum)} credits</p>
        </div>
        <div className="flex h-2.5 overflow-hidden rounded-full bg-[#EFEBE1]">
          {parts.map((p) => (p.value ? <div key={p.key} className={`${p.bar} h-full transition-all`} style={{ width: `${(p.value / sum) * 100}%` }} title={`${p.label}: ${fmt(p.value)}`} /> : null))}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1 text-xs">
          {parts.map((p) => (
            <span key={p.key} className="flex items-center gap-1.5 text-[#5B554A]">
              <span className={`h-2 w-2 rounded-full ${p.bar}`} />{p.label}
              <span className={`font-semibold tabular-nums ${ink}`}>{fmt(p.value)}</span>
              <span className={muted}>({Math.round((p.value / sum) * 100)}%)</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------------------------------------------------- Transactions */

function Transactions() {
  const [filters, setFilters] = useState({ q: '', type: '', direction: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const q = useDebounced(filters.q);
  const params = { ...filters, q };
  const state = useAsync(() => adminService.creditTransactions({ ...params, page, limit: 25 }), [q, filters.type, filters.direction, filters.from, filters.to, page]);
  const set = (key) => (event) => { setFilters((f) => ({ ...f, [key]: event.target.value })); setPage(1); };
  const [exporting, setExporting] = useState(false);
  const filtered = Boolean(filters.q || filters.type || filters.direction || filters.from || filters.to);
  const exportCsv = async () => {
    setExporting(true);
    try { await adminService.download(adminService.creditExportUrl({ ...params, q: undefined }), 'credit-transactions.csv'); }
    catch (error) { toast.error(adminError(error, 'The export failed.')); } finally { setExporting(false); }
  };
  const copy = (id) => { navigator.clipboard?.writeText(id).then(() => toast.success('Transaction id copied.')).catch(() => {}); };
  return (
    <Card pad={false}>
      <div className={`space-y-3 border-b ${line} p-3`}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A39C8C]" />
            <Input value={filters.q} onChange={(event) => { setFilters((f) => ({ ...f, q: event.target.value })); setPage(1); }} placeholder="Search user name or email" className="w-full pl-9" aria-label="Search user name or email" />
          </div>
          <Btn onClick={exportCsv} busy={exporting}><Download className="h-4 w-4" />Export CSV</Btn>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={filters.type} onChange={set('type')} className="w-auto" aria-label="Type"><option value="">All types</option>{TYPES.map((type) => <option key={type} value={type}>{typeInfo(type).label}</option>)}</Select>
          <Select value={filters.direction} onChange={set('direction')} className="w-auto" aria-label="Direction"><option value="">Added and used</option><option value="in">Credits added</option><option value="out">Credits removed</option></Select>
          <div className="flex items-center gap-1.5">
            <Input type="date" value={filters.from} onChange={set('from')} className="w-auto" aria-label="From date" />
            <ArrowRight className="h-3.5 w-3.5 text-[#A39C8C]" />
            <Input type="date" value={filters.to} onChange={set('to')} className="w-auto" aria-label="To date" />
          </div>
          {filtered ? <Btn variant="ghost" size="sm" onClick={() => { setFilters({ q: '', type: '', direction: '', from: '', to: '' }); setPage(1); }}><X className="h-3.5 w-3.5" />Clear filters</Btn> : null}
        </div>
      </div>
      <Async state={state} errorFallback={(error) => adminError(error)} skeleton={<TableSkeleton />}>
        {({ transactions, total, pages }) => (transactions.length === 0 ? <EmptyState title="No transactions found">Change the filters, or make a credit change to see it here.</EmptyState> : (
          <div className="px-3 pb-3">
            <Table>
              <thead><tr><Th>User</Th><Th>Type</Th><Th className="text-right">Change</Th><Th className="text-right">Balance</Th><Th>Reason</Th><Th>By</Th><Th>When</Th></tr></thead>
              <tbody>{transactions.map((row) => (
                <tr key={row.transactionId} className="group hover:bg-[#FBF9F4]">
                  <Td>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={row.user.name || row.user.email} size="sm" />
                      <div className="min-w-0">
                        <p className="truncate font-medium">{row.user.name || 'Unknown'}</p>
                        <p className={`truncate text-xs ${muted}`}>{row.user.email}</p>
                      </div>
                    </div>
                  </Td>
                  <Td><TypeChip type={row.type} /></Td>
                  <Td className="text-right"><Delta amount={row.amount} /></Td>
                  <Td className="whitespace-nowrap text-right tabular-nums">
                    <span className={muted}>{row.previousBalance ?? '—'}</span>
                    <ArrowRight className="mx-1 inline h-3 w-3 text-[#B9B2A2]" />
                    <span className="font-semibold">{row.newBalance ?? '—'}</span>
                  </Td>
                  <Td className="max-w-[16rem]">
                    <p className="truncate" title={row.reason}>{row.reason || <span className={muted}>—</span>}</p>
                    <button type="button" onClick={() => copy(row.transactionId)} title={`Copy ${row.transactionId}`} className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-[#A39C8C] hover:text-[#5B554A]">
                      {row.transactionId.slice(0, 12)}…<Copy className="h-2.5 w-2.5 opacity-0 transition group-hover:opacity-100" />
                    </button>
                  </Td>
                  <Td className="text-xs">{row.admin?.email ? row.admin.email : <span className="inline-flex items-center gap-1 rounded-full bg-[#EFEBE1] px-2 py-0.5 text-[11px] text-[#5B554A]"><Sparkles className="h-3 w-3" />System</span>}</Td>
                  <Td className="whitespace-nowrap">
                    <p className="text-sm">{ago(row.createdAt)}</p>
                    <p className={`text-[11px] ${muted}`}>{dateTime(row.createdAt)}</p>
                  </Td>
                </tr>))}</tbody>
            </Table>
            <Pagination page={page} pages={pages} total={total} onPage={setPage} label="transactions" />
          </div>
        ))}
      </Async>
    </Card>
  );
}

/* ---------------------------------------------------------------------------------------------------------------------- Pick a user */

/** Pick a user by name or email. */
function UserPicker({ onPick, placeholder = 'Search a user by name or email', exclude = [] }) {
  const [text, setText] = useState('');
  const q = useDebounced(text, 300);
  const state = useAsync(() => (q.trim().length >= 2 ? adminService.users({ q, limit: 8 }) : Promise.resolve({ users: [] })), [q]);
  const users = (state.data?.users || []).filter((user) => !exclude.includes(user.id));
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A39C8C]" />
        <Input value={text} onChange={(event) => setText(event.target.value)} placeholder={placeholder} aria-label={placeholder} className="w-full pl-9" />
      </div>
      {q.trim().length >= 2 ? (
        <ul className="max-h-72 divide-y divide-[#EFEBE1] overflow-y-auto rounded-xl border border-[#E2DCCF] bg-white shadow-sm">
          {users.map((user) => (
            <li key={user.id}>
              <button type="button" onClick={() => { onPick(user); setText(''); }} className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition hover:bg-[#F5F1E8]">
                <Avatar name={user.name || user.email} size="sm" />
                <span className="min-w-0 flex-1"><span className="block truncate font-medium">{user.name}</span><span className={`block truncate text-xs ${muted}`}>{user.email}</span></span>
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-[#FBF1DC] px-2 py-0.5 text-xs font-semibold tabular-nums text-[#7A5A1E]"><Coins className="h-3 w-3" />{fmt(user.balance)}</span>
              </button>
            </li>
          ))}
          {state.loading && !users.length ? <li className={`px-3 py-3 text-sm ${muted}`}>Searching…</li> : null}
          {!state.loading && !users.length ? <li className={`px-3 py-3 text-sm ${muted}`}>No users found.</li> : null}
        </ul>
      ) : <p className={`text-xs ${muted}`}>Type at least 2 letters of a name or email.</p>}
    </div>
  );
}

function AdjustUser({ onChanged }) {
  const [user, setUser] = useState(null);
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <Card title="Add, deduct or adjust a user's credits">
        <div className="space-y-4">
          {user ? (
            <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[#E2DCCF] bg-gradient-to-br from-[#FBF9F4] to-[#F3EFE5] p-4">
              <Avatar name={user.name || user.email} size="lg" />
              <div className="min-w-0 flex-1">
                <p className={`truncate text-base font-semibold ${ink}`}>{user.name}</p>
                <p className={`truncate text-sm ${muted}`}>{user.email}</p>
              </div>
              <div className="text-right">
                <p className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>Balance</p>
                <p className={`text-2xl font-semibold tabular-nums ${ink}`}>{fmt(user.balance)}</p>
              </div>
              <div className="flex w-full gap-2 sm:w-auto">
                <Btn variant="primary" onClick={() => setUser({ ...user, open: true })}><Coins className="h-4 w-4" />Change credits</Btn>
                <Btn variant="ghost" onClick={() => setUser(null)}>Pick another</Btn>
              </div>
            </div>
          ) : <UserPicker onPick={setUser} />}
        </div>
        {user?.open ? <CreditDialog open user={user} onClose={() => setUser({ ...user, open: false })} onDone={() => { setUser(null); onChanged(); }} /> : null}
      </Card>
      <Card title="What you can do">
        <ul className="space-y-3 text-sm">
          {[[Plus, 'Add', 'Give extra credits (an allocation).'], [Minus, 'Deduct', 'Take credits away, never below zero.'], [Equal, 'Set to', 'Set the balance to an exact number.'], [Undo2, 'Refund', 'Give back credits used by a failed run.']].map(([Icon, title, text]) => (
            <li key={title} className="flex gap-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F3EFE5] text-[#2F4A35]"><Icon className="h-4 w-4" /></span>
              <span><span className={`block font-medium ${ink}`}>{title}</span><span className={`block text-xs ${muted}`}>{text}</span></span>
            </li>
          ))}
        </ul>
        <p className={`mt-4 rounded-lg bg-[#F5F1E8] p-3 text-xs ${muted}`}>Each change is saved in the ledger with your reason, and the user is notified.</p>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------------------------- Project credits */

/** Credits of one project: a project with a balance of its own pays for the generations in it before its owner does. */
function ProjectCredits({ onChanged }) {
  const [text, setText] = useState('');
  const q = useDebounced(text, 300);
  const list = useAsync(() => adminService.searchProjects({ q }), [q]);
  const [picked, setPicked] = useState(null);
  const detail = useAsync(() => (picked ? adminService.projectCredits(picked) : Promise.resolve(null)), [picked]);
  const [form, setForm] = useState({ action: 'add', amount: '', reason: '' });
  const [busy, setBusy] = useState(false);
  const amount = Number(form.amount);
  const valid = Number.isInteger(amount) && amount >= (form.action === 'set' ? 0 : 1) && form.amount !== '' && form.reason.trim().length >= 3;
  const submit = async () => {
    setBusy(true);
    try {
      await adminService.changeProjectCredits(picked, { action: form.action, amount, reason: form.reason.trim(), idempotencyKey: `proj-${picked}-${Date.now()}` });
      toast.success('Project credits updated.');
      setForm({ action: 'add', amount: '', reason: '' }); detail.reload(); list.reload(); onChanged?.();
    } catch (error) { toast.error(adminError(error)); } finally { setBusy(false); }
  };
  const project = detail.data?.project;
  const current = project?.creditBalance ?? 0;
  const preview = form.amount === '' || !Number.isInteger(amount) ? null : form.action === 'set' ? amount : form.action === 'deduct' ? Math.max(0, current - amount) : current + amount;
  const projects = list.data?.projects || [];
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <Card title="Choose a project" action={<span className={`text-xs ${muted}`}>{projects.length ? `${fmt(projects.length)} shown` : ''}</span>}>
        <div className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#A39C8C]" />
            <Input value={text} onChange={(event) => setText(event.target.value)} placeholder="Project name, owner name or email" aria-label="Search projects" className="w-full pl-9" />
          </div>
          <ul className="max-h-[28rem] space-y-1.5 overflow-y-auto pr-0.5">
            {projects.map((item) => {
              const active = picked === item.id;
              return (
                <li key={item.id}>
                  <button type="button" onClick={() => setPicked(item.id)}
                    className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left text-sm transition ${active ? 'border-[#2F4A35] bg-[#E8F0E8]/60 shadow-sm' : 'border-[#EFEBE1] bg-white hover:border-[#D9D2C2] hover:bg-[#FBF9F4]'}`}>
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${active ? 'bg-[#2F4A35] text-white' : 'bg-[#F3EFE5] text-[#5B554A]'}`}><FolderOpen className="h-4 w-4" /></span>
                    <span className="min-w-0 flex-1"><span className="block truncate font-medium">{item.name}</span><span className={`block truncate text-xs ${muted}`}>{item.owner?.name} · {item.owner?.email}</span></span>
                    {item.creditBalance === null
                      ? <span className={`shrink-0 rounded-full bg-[#EFEBE1] px-2 py-0.5 text-[11px] ${muted}`}>Owner pays</span>
                      : <span className="flex shrink-0 items-center gap-1 rounded-full bg-[#FBF1DC] px-2 py-0.5 text-xs font-semibold tabular-nums text-[#7A5A1E]"><Coins className="h-3 w-3" />{fmt(item.creditBalance)}</span>}
                  </button>
                </li>
              );
            })}
            {list.loading && !projects.length ? Array.from({ length: 4 }, (_, i) => <li key={i} className="h-14 animate-pulse rounded-xl bg-[#EFEBE1]" />) : null}
            {!list.loading && !projects.length ? <li><EmptyState title="No projects found">Try another name or email.</EmptyState></li> : null}
          </ul>
        </div>
      </Card>

      <Card title={project ? project.name : 'Project credits'}>
        {!picked ? (
          <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F3EFE5] text-[#2F4A35]"><FolderOpen className="h-6 w-6" /></span>
            <p className={`text-sm font-medium ${ink}`}>Pick a project on the left</p>
            <p className={`max-w-sm text-xs ${muted}`}>Generations in a project use its own credits first. When they run out, the owner's credits are used.</p>
          </div>
        ) : (
          <Async state={detail} errorFallback={(error) => adminError(error)} skeleton={<TableSkeleton rows={3} />}>
            {(data) => data && (
              <div className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#E2DCCF] bg-gradient-to-br from-[#FBF9F4] to-[#F3EFE5] p-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={data.project.owner?.name || data.project.owner?.email} />
                    <div className="min-w-0">
                      <p className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>Owner</p>
                      <p className="truncate text-sm font-medium">{data.project.owner?.name || '—'}</p>
                      <p className={`truncate text-xs ${muted}`}>{data.project.owner?.email}</p>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>Project balance</p>
                    {data.project.creditBalance === null
                      ? <p className={`text-sm font-medium ${ink}`}>None yet <span className={`block text-xs font-normal ${muted}`}>the owner pays</span></p>
                      : <p className={`text-3xl font-semibold tabular-nums ${ink}`}>{fmt(data.project.creditBalance)}</p>}
                  </div>
                </div>

                <Segmented label="Action" value={form.action} onChange={(action) => setForm({ ...form, action })}
                  options={[{ id: 'add', label: 'Add', icon: Plus }, { id: 'deduct', label: 'Deduct', icon: Minus }, { id: 'set', label: 'Set to', icon: Equal }]} />

                <div className="space-y-2">
                  <Field label="Credits"><Input type="number" min={form.action === 'set' ? 0 : 1} value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} placeholder="0" className="w-full text-lg font-semibold tabular-nums" /></Field>
                  <QuickAmounts value={form.amount} onPick={(value) => setForm({ ...form, amount: value })} />
                </div>

                {preview !== null ? (
                  <div className="flex items-center justify-between rounded-lg border border-dashed border-[#D9D2C2] px-3 py-2 text-sm">
                    <span className={muted}>New balance</span>
                    <span className="flex items-center gap-2 tabular-nums"><span className={muted}>{fmt(current)}</span><ArrowRight className="h-3.5 w-3.5 text-[#B9B2A2]" /><span className={`text-base font-semibold ${ink}`}>{fmt(preview)}</span></span>
                  </div>
                ) : null}

                <Field label="Reason" hint="Saved in the ledger and the audit log; the owner is notified."><Textarea rows={2} value={form.reason} onChange={(event) => setForm({ ...form, reason: event.target.value })} placeholder="For example: credits for the client demo" /></Field>
                <Btn variant="primary" busy={busy} disabled={!valid} onClick={submit} className="w-full sm:w-auto"><Check className="h-4 w-4" />Apply change</Btn>

                <div className={`border-t ${line} pt-4`}>
                  <p className={`mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide ${muted}`}><History className="h-3.5 w-3.5" />Recent changes</p>
                  {data.history.length ? (
                    <ol className="max-h-60 space-y-0 overflow-y-auto">
                      {data.history.map((row) => (
                        <li key={row.transactionId} className="relative flex items-start gap-3 border-l-2 border-[#EFEBE1] py-2 pl-4">
                          <span className={`absolute -left-[5px] top-3.5 h-2 w-2 rounded-full ${row.amount > 0 ? 'bg-[#5E7B5F]' : 'bg-[#A4493A]'}`} />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm" title={row.reason}>{row.reason}</p>
                            <p className={`text-[11px] ${muted}`}>{dateTime(row.createdAt)}</p>
                          </div>
                          <div className="shrink-0 text-right">
                            <Delta amount={row.amount} />
                            <p className={`mt-0.5 text-[11px] tabular-nums ${muted}`}>balance {fmt(row.newBalance)}</p>
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : <p className={`text-xs ${muted}`}>No changes yet.</p>}
                </div>
              </div>
            )}
          </Async>
        )}
      </Card>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------------------------- Allocate to many */

function Allocate({ onChanged }) {
  const [mode, setMode] = useState('selected');
  const [picked, setPicked] = useState([]);
  const [plans, setPlans] = useState([]);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const batch = useRef(`batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const valid = Number.isInteger(Number(amount)) && Number(amount) >= 1 && reason.trim().length >= 3 && (mode === 'all' || picked.length > 0);

  const run = async (confirmed) => {
    setBusy(true);
    try {
      const result = await adminService.allocateCredits({ all: mode === 'all', userIds: picked.map((user) => user.id), plans, amount: Number(amount), reason: reason.trim(), confirm: confirmed, batchKey: batch.current });
      toast.success(`${fmt(result.applied)} user${result.applied === 1 ? '' : 's'} received ${fmt(amount)} credits${result.duplicates ? ` (${result.duplicates} already done)` : ''}${result.failedCount ? `, ${result.failedCount} failed` : ''}.`);
      setConfirm(null); setPicked([]); setAmount(''); setReason(''); batch.current = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      onChanged();
    } catch (error) {
      if (errorCode(error) === 'CONFIRMATION_REQUIRED') setConfirm(adminError(error)); else { toast.error(adminError(error)); setConfirm(null); }
    } finally { setBusy(false); }
  };

  const each = Number(amount) || 0;
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
      <Card title="Give credits to several users">
        <div className="space-y-5">
          <div className="grid gap-2 sm:grid-cols-2">
            {[['selected', 'Selected users', 'Pick the people one by one', UserPlus], ['all', 'All eligible users', 'Every active account, or some plans', UsersRound]].map(([value, label, hint, Icon]) => (
              <button key={value} type="button" onClick={() => setMode(value)} aria-pressed={mode === value}
                className={`flex items-start gap-3 rounded-xl border p-3 text-left transition ${mode === value ? 'border-[#2F4A35] bg-[#E8F0E8]/60 shadow-sm' : 'border-[#E2DCCF] bg-white hover:border-[#B9B2A2]'}`}>
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${mode === value ? 'bg-[#2F4A35] text-white' : 'bg-[#F3EFE5] text-[#5B554A]'}`}><Icon className="h-4 w-4" /></span>
                <span><span className={`block text-sm font-semibold ${ink}`}>{label}</span><span className={`block text-xs ${muted}`}>{hint}</span></span>
              </button>
            ))}
          </div>

          {mode === 'selected' ? (
            <div className="space-y-3">
              <UserPicker exclude={picked.map((user) => user.id)} onPick={(user) => setPicked((list) => (list.some((item) => item.id === user.id) ? list : [...list, user]))} />
              {picked.length ? (
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <p className={`text-xs font-medium ${ink}`}>{picked.length} selected</p>
                    <button type="button" onClick={() => setPicked([])} className={`text-xs ${muted} hover:text-[#2B2823]`}>Clear all</button>
                  </div>
                  <ul className="flex flex-wrap gap-1.5">
                    {picked.map((user) => (
                      <li key={user.id} className="flex items-center gap-1.5 rounded-full border border-[#E2DCCF] bg-white py-0.5 pl-0.5 pr-1 text-xs">
                        <Avatar name={user.name || user.email} size="sm" />
                        <span className="max-w-[10rem] truncate font-medium">{user.name}</span>
                        <button type="button" onClick={() => setPicked((list) => list.filter((item) => item.id !== user.id))} aria-label={`Remove ${user.name}`} className="rounded-full p-0.5 text-[#7A7366] hover:bg-[#EFEBE1] hover:text-[#2B2823]"><X className="h-3 w-3" /></button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-[#E2DCCF] bg-[#FBF9F4] p-4">
              <p className="text-sm">Every active (not suspended) account that is charged for credits gets the credits. Limit it to some plans if you want:</p>
              <div className="flex flex-wrap gap-2">
                {PLANS.map((plan) => {
                  const on = plans.includes(plan);
                  return (
                    <button key={plan} type="button" aria-pressed={on} onClick={() => setPlans((list) => (on ? list.filter((item) => item !== plan) : [...list, plan]))}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${on ? 'border-[#2F4A35] bg-[#2F4A35] text-white' : 'border-[#D9D2C2] bg-white text-[#5B554A] hover:border-[#B9B2A2]'}`}>
                      {on ? <Check className="h-3 w-3" /> : null}{plan}
                    </button>
                  );
                })}
              </div>
              <p className={`text-xs ${muted}`}>{plans.length ? `Only ${plans.join(', ')}.` : 'No plan picked: all plans.'}</p>
            </div>
          )}

          <div className="space-y-2">
            <Field label="Credits per user"><Input type="number" min="1" step="1" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="0" className="w-full text-lg font-semibold tabular-nums sm:max-w-xs" /></Field>
            <QuickAmounts value={amount} onPick={setAmount} />
          </div>
          <Field label="Reason"><Input maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="For example: launch week bonus" /></Field>
        </div>
      </Card>

      <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
        <Card title="Summary">
          <dl className="space-y-2.5 text-sm">
            <div className="flex justify-between gap-2"><dt className={muted}>Who</dt><dd className="text-right font-medium">{mode === 'all' ? (plans.length ? plans.join(', ') : 'All eligible users') : `${fmt(picked.length)} user${picked.length === 1 ? '' : 's'}`}</dd></div>
            <div className="flex justify-between gap-2"><dt className={muted}>Each gets</dt><dd className="font-medium tabular-nums">{fmt(each)} credits</dd></div>
            {mode === 'selected' ? (
              <div className={`flex justify-between gap-2 border-t ${line} pt-2.5`}><dt className={muted}>Total</dt><dd className={`text-xl font-semibold tabular-nums ${ink}`}>{fmt(each * picked.length)}</dd></div>
            ) : null}
            <div className={`border-t ${line} pt-2.5`}><dt className={`text-xs ${muted}`}>Reason</dt><dd className="mt-0.5 break-words text-sm">{reason.trim() || <span className={muted}>Not written yet</span>}</dd></div>
          </dl>
          <Btn variant="primary" disabled={!valid} busy={busy && !confirm} onClick={() => run(false)} className="mt-4 w-full"><Gift className="h-4 w-4" />Give credits</Btn>
          {!valid ? <p className={`mt-2 text-center text-[11px] ${muted}`}>{mode === 'selected' && !picked.length ? 'Add at least one user.' : each < 1 ? 'Enter the credits per user.' : 'Write a reason (3+ letters).'}</p> : null}
        </Card>
        <p className={`px-1 text-xs ${muted}`}>Running the same batch twice never gives credits twice. Every user gets a ledger entry.</p>
      </div>

      <ConfirmDialog open={Boolean(confirm)} title="Confirm this allocation" danger confirmLabel="Yes, give the credits" busy={busy} onClose={() => setConfirm(null)} onConfirm={() => run(true)}>
        <p className="rounded-lg bg-[#FBF1DC] p-3 text-[#7A5A1E]">{confirm}</p><p>Each user gets a ledger entry, and you can see the whole batch in the audit log. Running the same batch twice does not give credits twice.</p>
      </ConfirmDialog>
    </div>
  );
}

/* ---------------------------------------------------------------------------------------------------------------------- Credit rules */

function RuleCard({ icon: Icon, title, text, children }) {
  return (
    <section className={`rounded-xl border ${line} bg-white p-4`}>
      <div className="mb-4 flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#F3EFE5] text-[#2F4A35]"><Icon className="h-4 w-4" /></span>
        <div><h3 className={`text-sm font-semibold ${ink}`}>{title}</h3>{text ? <p className={`text-xs ${muted}`}>{text}</p> : null}</div>
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function Rules() {
  const state = useAsync(() => adminService.settings(), []);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (state.data) setForm(state.data.credits); }, [state.data]);
  const save = async () => {
    setBusy(true);
    try { await adminService.saveSettings('credits', form); toast.success('Credit rules saved.'); state.reload(); }
    catch (error) { toast.error(adminError(error)); } finally { setBusy(false); }
  };
  if (!form) return <Async state={state} errorFallback={(error) => adminError(error)}>{() => null}</Async>;
  const num = (value) => (value === '' ? '' : Number(value));
  const dirty = state.data && JSON.stringify(form) !== JSON.stringify(state.data.credits);
  const monthly = form.monthlyAllocation;
  const setMonthly = (patch) => setForm({ ...form, monthlyAllocation: { ...monthly, ...patch } });
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <RuleCard icon={UserPlus} title="New users" text="What every new account starts with.">
          <Field label="Credits for each new account" hint="Applies to accounts created from now on. Existing balances are never changed."><Input type="number" min="0" value={form.newUserCredits} onChange={(event) => setForm({ ...form, newUserCredits: num(event.target.value) })} /></Field>
        </RuleCard>

        <RuleCard icon={CalendarClock} title="Monthly allocation" text="Top up users automatically every month.">
          <Toggle checked={monthly.enabled} onChange={(enabled) => setMonthly({ enabled })} label="Give credits every month" hint="Runs once per calendar month, never twice for the same user and month." />
          <div className={monthly.enabled ? '' : 'pointer-events-none opacity-50'}>
            <Field label="Credits per user each month"><Input type="number" min="0" value={monthly.amount} onChange={(event) => setMonthly({ amount: num(event.target.value) })} /></Field>
            <p className={`mb-1.5 mt-3 text-xs font-medium ${ink}`}>Plans <span className={`font-normal ${muted}`}>(none picked = all plans)</span></p>
            <div className="flex flex-wrap gap-2">
              {PLANS.map((plan) => {
                const on = monthly.plans.includes(plan);
                return (
                  <button key={plan} type="button" aria-pressed={on} onClick={() => setMonthly({ plans: on ? monthly.plans.filter((item) => item !== plan) : [...monthly.plans, plan] })}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${on ? 'border-[#2F4A35] bg-[#2F4A35] text-white' : 'border-[#D9D2C2] bg-white text-[#5B554A] hover:border-[#B9B2A2]'}`}>
                    {on ? <Check className="h-3 w-3" /> : null}{plan}
                  </button>
                );
              })}
            </div>
          </div>
        </RuleCard>

        <RuleCard icon={History} title="Credit expiry" text="Remove granted credits that sit unused.">
          <Toggle checked={form.expiry.enabled} onChange={(enabled) => setForm({ ...form, expiry: { ...form.expiry, enabled } })} label="Expire unused granted credits" hint="Never removes more than the user still has." />
          <div className={form.expiry.enabled ? '' : 'pointer-events-none opacity-50'}>
            <Field label="Expire after (days)" hint="Admin-granted and monthly credits older than this are removed."><Input type="number" min="1" value={form.expiry.days} onChange={(event) => setForm({ ...form, expiry: { ...form.expiry, days: num(event.target.value) } })} /></Field>
          </div>
        </RuleCard>

        <RuleCard icon={ShieldAlert} title="Safety and alerts" text="Guards against mistakes and unusual use.">
          <Field label="Confirm changes of at least (credits)" hint="A single change this large asks for confirmation."><Input type="number" min="1" value={form.largeAdjustmentThreshold} onChange={(event) => setForm({ ...form, largeAdjustmentThreshold: num(event.target.value) })} /></Field>
          <Field label="Unusual usage alert (credits in one charge)"><Input type="number" min="1" value={form.unusualUsageCredits} onChange={(event) => setForm({ ...form, unusualUsageCredits: num(event.target.value) })} /></Field>
          <Field label="Low balance means (credits or fewer)"><Input type="number" min="0" value={form.lowBalanceThreshold} onChange={(event) => setForm({ ...form, lowBalanceThreshold: num(event.target.value) })} /></Field>
        </RuleCard>
      </div>

      <div className={`sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border ${line} bg-white/95 px-4 py-3 shadow-[0_8px_24px_rgba(43,40,35,0.10)] backdrop-blur`}>
        <p className={`text-sm ${dirty ? ink : muted}`}>{dirty ? 'You have unsaved changes.' : 'All changes saved.'}</p>
        <div className="flex gap-2">
          {dirty ? <Btn variant="ghost" onClick={() => setForm(state.data.credits)}>Discard</Btn> : null}
          <Btn variant="primary" busy={busy} disabled={!dirty} onClick={save}><Check className="h-4 w-4" />Save credit rules</Btn>
        </div>
      </div>
    </div>
  );
}
