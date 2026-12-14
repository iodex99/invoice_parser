import type { BulkApproveResult, DocumentList, DocumentSort, DocumentStatus } from '@invoice-parser/shared-types';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { Button, DOC_STATUS_LABEL, DocStatusBadge, Empty, ErrorBox, Loading, PageHeader } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { formatCount, formatDate, formatINR } from '../lib/format';
import { useSession, type Route } from '../state/session';

const FILTERS: { label: string; statuses: DocumentStatus[] }[] = [
  { label: 'To review', statuses: ['needs_review', 'blocked'] },
  { label: 'Auto-ready', statuses: ['auto_ready'] },
  { label: 'Needs review', statuses: ['needs_review'] },
  { label: 'Blocked', statuses: ['blocked'] },
  { label: 'Approved', statuses: ['approved'] },
  { label: 'Exported', statuses: ['exported'] },
  { label: 'Processing', statuses: ['queued', 'processing'] },
  { label: 'Problems', statuses: ['failed', 'password_required', 'unsupported'] },
  { label: 'Set aside', statuses: ['rejected', 'duplicate', 'excluded'] },
  { label: 'All', statuses: [] },
];

const PAGE = 100;

const SORTS: { value: string; label: string; sort: DocumentSort; order: 'asc' | 'desc' }[] = [
  { value: 'created-asc', label: 'Oldest upload first', sort: 'created', order: 'asc' },
  { value: 'created-desc', label: 'Newest upload first', sort: 'created', order: 'desc' },
  { value: 'invoice_date-desc', label: 'Invoice date, newest', sort: 'invoice_date', order: 'desc' },
  { value: 'invoice_date-asc', label: 'Invoice date, oldest', sort: 'invoice_date', order: 'asc' },
  { value: 'total-desc', label: 'Total, highest', sort: 'total', order: 'desc' },
  { value: 'total-asc', label: 'Total, lowest', sort: 'total', order: 'asc' },
  { value: 'name-asc', label: 'File name A–Z', sort: 'name', order: 'asc' },
  { value: 'status-asc', label: 'Status', sort: 'status', order: 'asc' },
];

const EMPTY_HINT: Record<string, string> = {
  'To review': 'Nothing is waiting for review.',
  'Auto-ready': 'No auto-ready documents. A document is auto-ready when every key field was read with high confidence and nothing needs checking.',
  Approved: 'No approved documents waiting for export.',
  Problems: 'No files failed, need a password or were unsupported.',
};

function countFor(counts: Partial<Record<DocumentStatus, number>> | undefined, statuses: DocumentStatus[]): number | null {
  if (!counts) return null;
  const keys = statuses.length ? statuses : (Object.keys(counts) as DocumentStatus[]);
  return keys.reduce((n, k) => n + (counts[k] ?? 0), 0);
}

/** Debounced copy of a value. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

export function QueueScreen({ initial }: { initial: Extract<Route, { name: 'queue' }> }): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify, user } = useSession();
  const [statuses, setStatuses] = useState<DocumentStatus[]>(
    (initial.status as DocumentStatus[] | undefined) ?? (initial.batchId ? [] : ['needs_review', 'blocked']),
  );
  const [batchId, setBatchId] = useState<string | undefined>(initial.batchId);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState(SORTS[0]!.value);
  const term = useDebounced(search.trim(), 300);
  const sort = SORTS.find((x) => x.value === sortKey) ?? SORTS[0]!;
  const searchRef = useRef<HTMLInputElement>(null);

  // "/" jumps to the search box, as in most list screens
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null;
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => setOffset(0), [term, sortKey]);

  const list = useLoad(
    () =>
      get<DocumentList>('/api/documents', {
        company_id: batchId ? '' : (companyId ?? ''),
        batch_id: batchId ?? '',
        status: statuses,
        q: term,
        sort: sort.sort,
        order: sort.order,
        limit: PAGE,
        offset,
      }),
    [companyId, batchId, statuses.join(','), offset, term, sortKey],
  );
  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const processing = items.some((d) => d.status === 'queued' || d.status === 'processing');
  useInterval(() => void list.reload(), processing ? 2000 : null);

  const autoReady = items.filter((d) => d.status === 'auto_ready');
  const canBulk = can('approve') && !readOnly;

  const toggle = (id: string): void =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const bulkApprove = async (): Promise<void> => {
    if (!selected.size) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<BulkApproveResult>('/api/documents/bulk-approve', { document_ids: [...selected] });
      notify(
        `Approved ${r.approved.length}.${r.skipped.length ? ` Skipped ${r.skipped.length} (changed, locked or not auto-ready — review them one by one).` : ''}`,
        r.skipped.length ? 'info' : 'success',
      );
      setSelected(new Set());
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const open = (id: string): void => navigate({ name: 'review', docId: id, queue: items.map((d) => d.id) });
  const total = list.data?.total ?? 0;

  return (
    <div>
      <PageHeader
        title="Document queue"
        sub={batchId ? 'Filtered to one batch' : company?.name}
        actions={
          <>
            {batchId ? (
              <Button small onClick={() => setBatchId(undefined)}>
                Show all batches
              </Button>
            ) : null}
            <Button small onClick={() => void list.reload()}>
              Refresh
            </Button>
          </>
        }
      />
      <div className="queue-tools">
        <div className="search">
          <label htmlFor="queue-search" className="sr-only">
            Search documents
          </label>
          <input
            id="queue-search"
            ref={searchRef}
            className="input"
            type="search"
            placeholder="Search file, invoice no., GSTIN, party or amount   ( / )"
            value={search}
            maxLength={100}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearch('');
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={sortKey} onChange={(e) => setSortKey(e.target.value)}>
            {SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => {
          const on = f.statuses.join(',') === statuses.join(',');
          const n = countFor(list.data?.counts, f.statuses);
          return (
            <button
              key={f.label}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              onClick={() => {
                setStatuses(f.statuses);
                setOffset(0);
                setSelected(new Set());
              }}
            >
              {f.label}
              {n !== null ? <span className="chip-n">{formatCount(n)}</span> : null}
            </button>
          );
        })}
      </div>
      {canBulk && autoReady.length > 0 ? (
        <div className="toolbar">
          <label className="check">
            <input
              type="checkbox"
              checked={autoReady.every((d) => selected.has(d.id))}
              onChange={(e) => setSelected(e.target.checked ? new Set(autoReady.map((d) => d.id)) : new Set())}
            />{' '}
            Select all auto-ready on this page ({autoReady.length})
          </label>
          <Button variant="primary" small busy={busy} disabled={!selected.size} onClick={() => void bulkApprove()}>
            Approve selected ({selected.size})
          </Button>
          <span className="muted small">Only auto-ready documents (every key field strong, no warnings) can be approved in bulk.</span>
        </div>
      ) : null}
      <ErrorBox message={error ?? list.error} onRetry={list.error ? () => void list.reload() : undefined} />
      {list.loading && !list.data ? <Loading /> : null}
      {list.data && items.length === 0 ? (
        <Empty>
          {term ? (
            <>
              Nothing matches “{term}” here.{' '}
              {statuses.length ? (
                <button type="button" className="link" onClick={() => setStatuses([])}>
                  Search all statuses
                </button>
              ) : null}
            </>
          ) : (
            <>
              {EMPTY_HINT[FILTERS.find((f) => f.statuses.join(',') === statuses.join(','))?.label ?? ''] ??
                'No documents match this filter.'}{' '}
              {can('upload') && !readOnly ? (
                <button type="button" className="link" onClick={() => navigate({ name: 'batches' })}>
                  Upload invoices
                </button>
              ) : null}
            </>
          )}
        </Empty>
      ) : null}
      {items.length > 0 ? (
        <div className="table-wrap">
          <table className="table table-click">
            <thead>
              <tr>
                <th aria-label="Select" />
                <th>File</th>
                <th>Invoice no.</th>
                <th>Date</th>
                <th>Supplier</th>
                <th>Buyer</th>
                <th className="right">Total</th>
                <th>Type</th>
                <th>Status</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id} onDoubleClick={() => open(d.id)}>
                  <td>
                    {d.status === 'auto_ready' && canBulk ? (
                      <input
                        type="checkbox"
                        aria-label={`Select ${d.original_name}`}
                        checked={selected.has(d.id)}
                        onChange={() => toggle(d.id)}
                      />
                    ) : null}
                  </td>
                  <td>
                    <button type="button" className="link" onClick={() => open(d.id)}>
                      {d.original_name}
                    </button>
                    {d.part_index ? <span className="muted small"> (part {d.part_index + 1})</span> : null}
                    {d.locked_by && d.locked_by !== user.id ? (
                      <span className="badge" title="Open for review on another computer. Next passes over it.">
                        {d.locked_by_name ? `${d.locked_by_name} is reviewing` : 'In review'}
                      </span>
                    ) : null}
                  </td>
                  <td className="mono nowrap">{d.invoice_number ?? '—'}</td>
                  <td className="nowrap num">{formatDate(d.invoice_date)}</td>
                  <td className="ellipsis">{d.supplier ?? '—'}</td>
                  <td className="ellipsis">{d.buyer ?? '—'}</td>
                  <td className="right num nowrap">{formatINR(d.grand_total)}</td>
                  <td className="cap">{d.category?.replace('_', ' ') ?? '—'}</td>
                  <td>
                    <DocStatusBadge status={d.status} />
                    {d.duplicates ? (
                      <span
                        className="badge badge-warn"
                        title={`Looks like ${d.duplicates === 1 ? 'another document' : `${d.duplicates} other documents`} (the same file, the same supplier and invoice number, or a page that looks the same). Open it to compare.`}
                      >
                        Possible duplicate
                      </span>
                    ) : null}
                  </td>
                  <td className="small ellipsis" title={d.status_reason ?? ''}>
                    {d.status_reason ?? ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {total > PAGE ? (
        <div className="row gap pager">
          <Button small disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <span className="small">
            {formatCount(offset + 1)}–{formatCount(Math.min(offset + PAGE, total))} of {formatCount(total)}
          </span>
          <Button small disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      ) : list.data ? (
        <div className="small muted">
          {formatCount(total)} document(s){statuses.length ? ` · ${statuses.map((s) => DOC_STATUS_LABEL[s]).join(', ')}` : ''}
        </div>
      ) : null}
    </div>
  );
}
