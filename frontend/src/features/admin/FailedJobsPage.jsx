import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, CircleAlert, Coins, DollarSign, Zap } from 'lucide-react';
import { adminService } from '../../services/adminService';
import { Async, Badge, Card, EmptyState, Page, Pagination, Select, Stat, Table, TableSkeleton, Td, Th, dateTime, fmt, muted, ink, useAsync } from './ui';
import { compact } from './charts';
import { usd, usdShort } from './AiUsagePage';

// Failed jobs for the root administrator: what each failed job cost in AI and why it failed. The server refuses everyone else too.

const PERIODS = [['1', '24 hours'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['0', 'All time']];
const SOURCES = [['', 'All kinds'], ['generation', 'Website jobs'], ['template', 'Template Studio'], ['request', 'Edits and chat']];
const SOURCE_LABEL = { generation: 'Website job', template: 'Template Studio', request: 'Edit / chat' };

// What each stored failure code means, in plain words. A code not listed here is shown as it is, with the job's own error message.
const REASONS = {
  INTENT_NOT_MET: 'The AI\'s result did not do what the user asked, even after repairs.',
  PAGE_VALIDATION_FAILED: 'The generated page failed the page checks (structure, content or layout).',
  BUILD_VALIDATION_FAILED: 'The generated code did not build.',
  FINAL_VALIDATION_FAILED: 'The final files failed the final validation, so nothing was saved.',
  STALE_VALIDATION: 'The files changed after they were validated, so nothing was saved.',
  JOB_ABANDONED: 'The job stopped responding (server restart or crash) and was given up after retries.',
  REQUEST_ABANDONED: 'The request stopped responding and was given up.',
  JOB_TIMEOUT: 'The job ran past its time limit.',
  JOB_FAILED: 'An unexpected error. See the error message.',
  AI_BUDGET_EXHAUSTED: 'The job used up its AI budget (calls, tokens or time) before it finished.',
  AI_MODEL_CONFIG_INVALID: 'An AI model setting is invalid.',
  PROVIDER_CREDITS: 'The AI provider account ran out of credits.',
  PROVIDER_AUTH: 'The AI provider refused the API key.',
  PROVIDER_RATE_LIMIT: 'The AI provider rate-limited the requests.',
  PROVIDER_MODEL: 'The AI model was unavailable or refused the request.',
  PROVIDER_TIMEOUT: 'The AI provider did not answer in time.',
  MODEL_ANSWER_UNUSABLE: 'The AI\'s answer could not be used (empty or not in the expected form).',
  AI_RESPONSE_MALFORMED: 'The AI\'s answer was malformed.',
  REPAIR_EXHAUSTED: 'The automatic repairs ran out before the result passed its checks.',
  NEEDS_CLARIFICATION: 'The AI needed the user to clarify what they meant.',
  IMAGE_CHECK_FAILED: 'The images failed their check.',
  LAYOUT_CHECK_FAILED: 'The layout failed its visual check.',
  INSUFFICIENT_CREDITS: 'The user did not have enough credits.',
  none: 'No failure code was recorded. See the error message.'
};
const explain = (code) => REASONS[code || 'none'] || null;

const seconds = (ms) => {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

function Cost({ job }) {
  if (job.costSource === 'unknown') return <span className={muted} title="No AI calls were found for this job.">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`font-semibold tabular-nums ${ink}`} title={usd(job.cost)}>{usdShort(job.cost)}</span>
      {job.costSource === 'estimated' ? <Badge tone="amber">estimate</Badge> : null}
    </span>
  );
}

function JobRow({ job }) {
  const [open, setOpen] = useState(false);
  const reason = job.errorCode || 'none';
  return (
    <>
      <tr className="cursor-pointer hover:bg-[#FBF9F4]" onClick={() => setOpen((value) => !value)}>
        <Td className="whitespace-nowrap">{dateTime(job.failedAt)}</Td>
        <Td>
          {job.userId ? <Link to={`/admin/users/${job.userId}`} onClick={(event) => event.stopPropagation()} className="font-medium text-[#2F4A35] hover:underline">{job.userName || job.userEmail || 'User'}</Link> : <span className={muted}>—</span>}
          {job.userEmail && job.userName ? <p className={`text-xs ${muted}`}>{job.userEmail}</p> : null}
        </Td>
        <Td><p>{SOURCE_LABEL[job.source]}</p><p className={`text-xs ${muted}`}>{job.type}</p></Td>
        <Td><Badge tone="red">{reason}</Badge></Td>
        <Td className="text-right"><Cost job={job} /></Td>
        <Td className="text-right tabular-nums">{job.costSource === 'unknown' ? '—' : fmt(job.calls)}</Td>
        <Td className="text-right tabular-nums" title={fmt(job.tokens)}>{job.costSource === 'unknown' ? '—' : compact(job.tokens)}</Td>
        <Td className="text-right tabular-nums">{seconds(job.durationMs)}</Td>
        <Td className="w-8"><ChevronDown className={`h-4 w-4 ${muted} transition-transform ${open ? 'rotate-180' : ''}`} /></Td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={9} className="border-b border-[#EFEBE1] bg-[#FBF9F4] px-4 py-3 text-sm">
            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[10rem_1fr]">
              <dt className={muted}>Why it failed</dt><dd className={ink}>{explain(reason) || reason}</dd>
              <dt className={muted}>Error message</dt><dd className={`whitespace-pre-wrap break-words ${ink}`}>{job.error || '—'}</dd>
              {job.instruction ? <><dt className={muted}>What the user asked</dt><dd className={`whitespace-pre-wrap break-words ${ink}`}>{job.instruction}</dd></> : null}
              {job.step ? <><dt className={muted}>Step when it failed</dt><dd className={ink}>{job.step}</dd></> : null}
              {job.budgetStop ? <><dt className={muted}>AI budget stop</dt><dd className={ink}>{job.budgetStop.reason}{job.budgetStop.kind ? ` (${job.budgetStop.kind})` : ''}</dd></> : null}
              {job.models?.length ? <><dt className={muted}>Models used</dt><dd className={ink}>{job.models.join(', ')}</dd></> : null}
              <dt className={muted}>AI calls</dt><dd className={ink}>{job.costSource === 'unknown' ? 'None found' : `${fmt(job.calls)} (${fmt(job.failedCalls)} failed)`}</dd>
              <dt className={muted}>Cost</dt>
              <dd className={ink}>
                {job.costSource === 'unknown' ? 'No AI calls were found for this job.' : usd(job.cost)}
                {job.costSource === 'estimated' ? <span className={`ml-1 ${muted}`}>(estimated: this job ran before calls were linked to jobs, so its cost comes from the user's AI calls while it ran)</span> : null}
              </dd>
              <dt className={muted}>User charged credits</dt><dd className={ink}>{job.charged ? 'Yes' : 'No'}</dd>
              <dt className={muted}>Job ID</dt><dd className={`font-mono text-xs ${ink}`}>{job.id}</dd>
            </dl>
          </td>
        </tr>
      ) : null}
    </>
  );
}

export default function FailedJobsPage() {
  const [days, setDays] = useState('30');
  const [source, setSource] = useState('');
  const [reason, setReason] = useState('');
  const [page, setPage] = useState(1);
  const state = useAsync(() => adminService.aiUsageFailedJobs({ days, source: source || undefined, reason: reason || undefined, page, limit: 25 }), [days, source, reason, page]);
  const change = (setter) => (event) => { setter(event.target.value); setPage(1); };

  return (
    <Page
      title="Failed Jobs"
      subtitle="Every failed AI job: what it cost and why it failed."
      actions={(
        <div className="flex flex-wrap gap-2">
          <Select value={source} onChange={change(setSource)}>{SOURCES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select>
          <Select value={days} onChange={change(setDays)}>{PERIODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select>
        </div>
      )}
    >
      <Async state={state} skeleton={<TableSkeleton rows={8} />}>
        {(result) => (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Failed jobs" value={fmt(result.totals.jobs)} icon={CircleAlert} tone="red" hint={`${fmt(result.totals.charged)} charged the user credits`} />
              <Stat label="AI cost of failed jobs" value={usdShort(result.totals.cost + result.totals.estimatedCost)} icon={DollarSign}
                hint={result.totals.estimatedCost ? `${usdShort(result.totals.cost)} exact + ${usdShort(result.totals.estimatedCost)} estimated` : 'Exact, from the AI call log'} />
              <Stat label="AI calls" value={fmt(result.totals.calls)} icon={Zap} hint={result.totals.unknownCost ? `${fmt(result.totals.unknownCost)} jobs with no calls found` : 'Calls made by failed jobs'} />
              <Stat label="Tokens" value={compact(result.totals.tokens)} icon={Coins} hint={`${fmt(result.totals.tokens)} tokens`} />
            </div>

            <Card title="Why jobs failed" pad={false} action={reason ? <button type="button" className="text-xs font-medium text-[#2F4A35] hover:underline" onClick={() => { setReason(''); setPage(1); }}>Show all reasons</button> : null}>
              {result.reasons.length ? (
                <Table>
                  <thead><tr><Th>Reason</Th><Th>What it means</Th><Th className="text-right">Jobs</Th><Th className="text-right">Cost</Th><Th className="text-right">Tokens</Th></tr></thead>
                  <tbody>
                    {result.reasons.map((row) => (
                      <tr key={row.reason} className={`cursor-pointer hover:bg-[#FBF9F4] ${reason === row.reason ? 'bg-[#F3EFE5]' : ''}`} onClick={() => { setReason(reason === row.reason ? '' : row.reason); setPage(1); }}>
                        <Td><Badge tone="red">{row.reason}</Badge></Td>
                        <Td className="max-w-md"><p>{explain(row.reason) || '—'}</p>{row.example ? <p className={`mt-0.5 truncate text-xs ${muted}`} title={row.example}>e.g. {row.example}</p> : null}</Td>
                        <Td className="text-right tabular-nums">{fmt(row.jobs)}</Td>
                        <Td className="text-right">
                          <span className={`font-semibold tabular-nums ${ink}`} title={usd(row.cost + row.estimatedCost)}>{usdShort(row.cost + row.estimatedCost)}</span>
                          {row.estimatedCost ? <p className={`text-[11px] ${muted}`}>incl. {usdShort(row.estimatedCost)} estimated</p> : null}
                        </Td>
                        <Td className="text-right tabular-nums" title={fmt(row.tokens)}>{compact(row.tokens)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              ) : <EmptyState title="No failed jobs in this period" />}
            </Card>

            <Card title={reason ? `Failed jobs: ${reason}` : 'Failed jobs'} pad={false}>
              {result.jobs.length ? (
                <>
                  <Table>
                    <thead><tr><Th>Failed</Th><Th>User</Th><Th>Job</Th><Th>Reason</Th><Th className="text-right">Cost</Th><Th className="text-right">Calls</Th><Th className="text-right">Tokens</Th><Th className="text-right">Ran for</Th><Th /></tr></thead>
                    <tbody>{result.jobs.map((job) => <JobRow key={`${job.source}:${job.id}`} job={job} />)}</tbody>
                  </Table>
                  <Pagination page={result.page} pages={result.pages} total={result.total} onPage={setPage} label="failed jobs" />
                </>
              ) : <EmptyState title="No failed jobs match" />}
            </Card>
          </div>
        )}
      </Async>
    </Page>
  );
}
