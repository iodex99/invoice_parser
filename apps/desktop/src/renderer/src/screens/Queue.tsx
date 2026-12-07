import type { BulkApproveResult, DocumentList, DocumentStatus } from '@invoice-parser/shared-types';
import { useMemo, useState, type ReactNode } from 'react';
import { errorMessage, post } from '../api';
import { get } from '../api';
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

export function QueueScreen({ initial }: { initial: Extract<Route, { name: 'queue' }> }): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify } = useSession();
  const [statuses, setStatuses] = useState<DocumentStatus[]>(
    (initial.status as DocumentStatus[] | undefined) ?? (initial.batchId ? [] : ['needs_review', 'blocked']),
  );
  const [batchId, setBatchId] = useState<string | undefined>(initial.batchId);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const list = useLoad(
    () =>
      get<DocumentList>('/api/documents', {
        company_id: batchId ? '' : (companyId ?? ''),
        batch_id: batchId ?? '',
        status: statuses,
        limit: PAGE,
        offset,
      }),
    [companyId, batchId, statuses.join(','), offset],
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
      <div className="chips" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => {
          const on = f.statuses.join(',') === statuses.join(',');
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
      {list.data && items.length === 0 ? <Empty>No documents match this filter.</Empty> : null}
      {items.length > 0 ? (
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
                  {d.locked_by ? <span className="badge" title="Someone is reviewing this">In review</span> : null}
                </td>
                <td className="mono">{d.invoice_number ?? '—'}</td>
                <td>{formatDate(d.invoice_date)}</td>
                <td className="ellipsis">{d.supplier ?? '—'}</td>
                <td className="ellipsis">{d.buyer ?? '—'}</td>
                <td className="right num">{formatINR(d.grand_total)}</td>
                <td className="cap">{d.category?.replace('_', ' ') ?? '—'}</td>
                <td>
                  <DocStatusBadge status={d.status} />
                  {d.duplicates ? <span className="badge doc-duplicate">Dup?</span> : null}
                </td>
                <td className="small ellipsis" title={d.status_reason ?? ''}>
                  {d.status_reason ?? ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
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
