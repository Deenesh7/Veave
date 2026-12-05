import React, { useState } from 'react';
import { Building2, Cpu, UserCheck, UserX } from 'lucide-react';
import { adminService, adminError } from '../../services/adminService';
import { Async, Badge, EmptyState, Page, Pagination, SearchInput, Stat, StatusBadge, Table, TableSkeleton, Td, Th, useAsync, useDebounced, dateOnly, fmt } from './ui';

/** Everyone on the Post Paid Plan (no credit, token, storage or project limit): how many, how they got there, and what they used this month. */
export default function PostPaidPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const term = useDebounced(search);
  const state = useAsync(() => adminService.postPaid({ search: term, page }), [term, page]);

  return (
    <Page title="Post Paid" subtitle="Accounts on the Post Paid Plan: no credit, token, storage or project limit, billed after use.">
      <Async state={state} errorFallback={(error) => adminError(error)} skeleton={<TableSkeleton rows={4} />}>
        {(data) => (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="On Post Paid" value={fmt(data.totals.users)} hint={`${fmt(data.totals.changedThisMonth)} changed this month`} icon={Building2} />
              <Stat label="Active" value={fmt(data.totals.active)} icon={UserCheck} />
              <Stat label="Suspended" value={fmt(data.totals.suspended)} icon={UserX} tone="amber" />
              <Stat label="Tokens this month" value={fmt(data.totals.tokensThisMonth)} hint={`${fmt(data.totals.requestsThisMonth)} requests`} icon={Cpu} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <SearchInput value={search} onChange={(value) => { setSearch(value); setPage(1); }} placeholder="Search name or email" />
              <p className="text-xs text-[#7A7366]">{fmt(data.total)} account{data.total === 1 ? '' : 's'}</p>
            </div>
            {data.users.length === 0 ? <EmptyState title={term ? 'No match' : 'Nobody is on the Post Paid Plan yet'}>{term ? 'Try another name or email.' : 'Accounts move here when they invite a watched account, or when an admin sets the plan.'}</EmptyState> : (
              <div className="overflow-hidden rounded-xl border border-[#E2DCCF] bg-white">
                <Table>
                  <thead><tr><Th>Account</Th><Th>Status</Th><Th>How</Th><Th>Since</Th><Th className="text-right">Projects</Th><Th className="text-right">Tokens this month</Th><Th className="text-right">Requests</Th></tr></thead>
                  <tbody>
                    {data.users.map((user) => (
                      <tr key={user.id}>
                        <Td><p className="font-medium">{user.name}</p><p className="text-xs text-[#7A7366]">{user.email}</p></Td>
                        <Td><StatusBadge status={user.status} /></Td>
                        <Td>{/^Invited /.test(user.how) ? <Badge tone="green">{user.how}</Badge> : <span className="text-[#7A7366]">{user.how}</span>}</Td>
                        <Td>{dateOnly(user.since)}</Td>
                        <Td className="text-right tabular-nums">{fmt(user.projects)}</Td>
                        <Td className="text-right tabular-nums">{fmt(user.tokensThisMonth)}</Td>
                        <Td className="text-right tabular-nums">{fmt(user.requestsThisMonth)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                <Pagination page={data.page} pages={data.pages} total={data.total} onPage={setPage} label="accounts" />
              </div>
            )}
          </>
        )}
      </Async>
    </Page>
  );
}
