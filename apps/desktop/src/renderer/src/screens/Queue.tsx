import type {
  Batch,
  BulkApproveResult,
  DocumentList,
  DocumentSort,
  DocumentStatus,
  DocumentSummary,
} from '@invoice-parser/shared-types';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { del, errorMessage, get, post } from '../api';
import { DateField } from '../components/DateField';
import { ListTools, PickFilter, PickSort } from '../components/ListTools';
import { MenuButton } from '../components/Menu';
import {
  Button,
  DocStatusBadge,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  PageHeader,
  PromptDialog,
  rowOpens,
  SortHeading,
} from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { formatCount, formatDate, formatINR } from '../lib/format';
import { routeLabel } from '../lib/history';
import {
  INVOICE_PERIODS,
  VOUCHER_TYPES,
  ariaQueueSort,
  invoiceRange,
  otherParty,
  parseQueueSort,
  queueFiltersOn,
  queueSortValue,
  toggleQueueSort,
  type InvoicePeriod,
} from '../lib/queueFilter';
import { countIn, STAGES, stage, type StageKey } from '../lib/stages';
import { useSession, type Route } from '../state/session';

type TabKey = StageKey | 'all';
/** These four and All keep their place; the rest appear only with something in them. */
const FIXED: StageKey[] = ['check', 'ready', 'approved', 'exported'];
const CHECK = stage('check').statuses;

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

const EMPTY_HINT: Partial<Record<TabKey, string>> = {
  check: 'Nothing to check.',
  ready: 'Nothing is waiting for approval. Invoices come here when they were read clearly and nothing was flagged.',
  approved: 'No approved invoices are waiting for export.',
  exported: 'Nothing has been exported yet.',
};

/** Debounced copy of a value. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

export function QueueScreen({ route }: { route: Extract<Route, { name: 'queue' }> }): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify, user, previous, back } = useSession();
  // the filter, search and sort live in the route, so Back from an invoice returns to the same list
  const statuses = useMemo(
    () => (route.status as DocumentStatus[] | undefined) ?? (route.batchId ? [] : CHECK),
    [route.status, route.batchId],
  );
  const batchId = route.batchId;
  const sort = parseQueueSort(route.sort);
  const sortKey = queueSortValue(sort);
  const period = (INVOICE_PERIODS.some((p) => p.value === route.period) ? route.period : 'any') as InvoicePeriod;
  const dates = invoiceRange(period, route.from ?? '', route.to ?? '');
  const range = 'range' in dates ? dates.range : null;
  const types = route.type ?? [];
  const dupOnly = !!route.dup;
  const update = (change: Partial<Extract<Route, { name: 'queue' }>>): void =>
    void navigate({ ...route, ...change }, { replace: true });
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<DocumentSummary | null>(null);
  /** The invoices about to be approved together, while the person confirms. */
  const [approving, setApproving] = useState<string[] | null>(null);
  const [search, setSearch] = useState(route.q ?? '');
  const term = useDebounced(search.trim(), 300);
  const searchRef = useRef<HTMLInputElement>(null);
  const batches = useLoad(
    () => (companyId ? get<Batch[]>(`/api/companies/${companyId}/batches`, { limit: 200 }) : Promise.resolve([] as Batch[])),
    [companyId],
  );
  // a batch filter left over from another company no longer applies
  const batchList = batches.data ?? [];
  const batchName = batchList.find((b) => b.id === batchId)?.name;
  const strayBatch = !!batchId && !!batches.data && !batchName && batchList.length < 200;
  useEffect(() => {
    if (strayBatch) update({ batchId: undefined });
  }, [strayBatch]);
  // typed search goes into the route once it settles; a route opened elsewhere (the sidebar) brings its own
  useEffect(() => {
    if ((route.q ?? '') !== term) update({ q: term || undefined });
  }, [term]);
  useEffect(() => {
    if ((route.q ?? '') !== term) setSearch(route.q ?? '');
  }, [route.q]);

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
  const filterKey = `${statuses.join(',')}|${batchId ?? ''}|${term}|${sortKey}|${JSON.stringify(range)}|${types.join(',')}|${dupOnly}`;
  const clearFilters = (): void => {
    setSearch('');
    update({ q: undefined, batchId: undefined, period: undefined, from: undefined, to: undefined, type: undefined, dup: undefined });
  };
  const filtersOn = queueFiltersOn({ ...route, q: term });
  const filtered = filtersOn.length > 0;
  const heading = (label: string, by: Parameters<typeof toggleQueueSort>[1], className?: string): ReactNode => (
    <SortHeading
      label={label}
      className={className}
      state={ariaQueueSort(sort, by)}
      onSort={() => update({ sort: queueSortValue(toggleQueueSort(sort, by)) })}
    />
  );
  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
  }, [filterKey]);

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
        ...(range ?? {}),
        category: types,
        ...(dupOnly ? { duplicates: true } : {}),
      }),
    [companyId, filterKey, offset],
    !!range,
  );
  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const processing = items.some((d) => d.status === 'queued' || d.status === 'processing');
  // kept up to date by itself: there is no refresh button
  const { reload } = list;
  // (not while the dates typed are incomplete: the list would come back without them)
  const datesOk = !!range;
  useInterval(() => void reload(), !datesOk ? null : processing ? 2000 : 30000);
  useEffect(() => {
    if (!datesOk) return;
    const again = (): void => void reload();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [reload, datesOk]);

  const autoReady = items.filter((d) => d.status === 'auto_ready');
  const canBulk = can('approve') && !readOnly;
  const ticked = autoReady.filter((d) => selected.has(d.id)).map((d) => d.id);
  const counts = list.data?.counts ?? {};
  const tab: TabKey = statuses.length ? (STAGES.find((s) => statuses.every((x) => s.statuses.includes(x)))?.key ?? 'all') : 'all';

  const toggle = (id: string): void =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const bulkApprove = async (): Promise<void> => {
    if (!approving?.length) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<BulkApproveResult>('/api/documents/bulk-approve', { document_ids: approving });
      notify(
        `Approved ${r.approved.length}.${r.skipped.length ? ` Skipped ${r.skipped.length} (changed since, or open on another computer): check them one by one.` : ''}`,
        r.skipped.length ? 'info' : 'success',
      );
      setSelected(new Set());
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      setApproving(null);
    }
  };

  const open = (id: string): void => void navigate({ name: 'review', docId: id, queue: items.map((d) => d.id) });
  const total = list.data?.total ?? 0;
  const canDelete = can('manage_settings');

  const remove = async (reason: string): Promise<void> => {
    if (!deleting) return;
    setError(null);
    try {
      await del(`/api/documents/${deleting.id}`, { version: deleting.version, reason });
      notify(`Deleted ${deleting.original_name}.`, 'success');
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDeleting(null);
    }
  };

  const tabs = [
    ...FIXED.map(stage),
    ...STAGES.filter((x) => !FIXED.includes(x.key)),
  ].map((x) => ({ value: x.key as TabKey, label: x.label, n: countIn(counts, x.statuses), keep: FIXED.includes(x.key) }));
  tabs.splice(FIXED.length, 0, {
    value: 'all',
    label: 'All',
    n: Object.values(counts).reduce((n, x) => n + (x ?? 0), 0),
    keep: true,
  });
  const readyElsewhere = countIn(counts, stage('ready').statuses);

  return (
    <div>
      <PageHeader
        title="Invoices"
        sub={batchId ? `In \u201c${batchName ?? '…'}\u201d` : company?.name}
        back={
          batchId
            ? previous?.name === 'batches' || previous?.name === 'dashboard'
              ? { label: routeLabel(previous), onClick: back }
              : { label: 'Upload', onClick: () => navigate({ name: 'batches' }) }
            : undefined
        }
        actions={
          canBulk && autoReady.length ? (
            <Button
              variant="primary"
              busy={busy}
              title="Only invoices read clearly, with nothing flagged, can be approved together"
              onClick={() => setApproving(ticked.length ? ticked : autoReady.map((d) => d.id))}
            >
              {ticked.length ? `Approve ${ticked.length} selected` : `Approve all ${autoReady.length} ready`}
            </Button>
          ) : null
        }
      />
      <ListTools<TabKey>
        always
        search={{
          label: 'Search invoices',
          placeholder: 'Party, number, amount, file…',
          value: search,
          onChange: setSearch,
          inputRef: searchRef,
        }}
        tabs={{
          label: 'Show',
          value: tab,
          options: tabs,
          onChange: (t) => update({ status: t === 'all' ? [] : stage(t).statuses }),
        }}
        filters={
          <>
            {tab === 'check' ? (
              <PickFilter
                label="To check"
                value={statuses.length === 1 ? statuses[0]! : ''}
                options={[
                  { value: '', label: 'All' },
                  { value: 'needs_review', label: 'Only to look at' },
                  { value: 'blocked', label: 'Only what must be fixed' },
                ]}
                onChange={(v) => update({ status: v ? [v] : CHECK })}
              />
            ) : null}
            <PickFilter
              label="Upload"
              value={batchId ?? ''}
              options={[
                { value: '', label: 'All uploads' },
                ...(batchId && !batchName ? [{ value: batchId, label: 'This upload' }] : []),
                ...batchList.map((b) => ({ value: b.id, label: `${b.name} (${formatCount(b.documents)})` })),
              ]}
              onChange={(v) => update({ batchId: v || undefined, status: statuses })}
            />
            <PickFilter
              label="Invoice date"
              value={period}
              options={INVOICE_PERIODS}
              title="Financial years and quarters run April to March"
              onChange={(v) => update({ period: v === 'any' ? undefined : v })}
            />
            {period === 'dates' ? (
              <div className="lt-dates">
                <DateField label="From" value={route.from ?? ''} onChange={(v) => update({ from: v || undefined })} />
                <DateField label="To" value={route.to ?? ''} onChange={(v) => update({ to: v || undefined })} />
              </div>
            ) : null}
            <PickFilter
              label="Type"
              value={types[0] ?? ''}
              options={[{ value: '', label: 'All types' }, ...VOUCHER_TYPES]}
              onChange={(v) => update({ type: v ? [v] : undefined })}
            />
            <label className="check">
              <input type="checkbox" checked={dupOnly} onChange={(e) => update({ dup: e.target.checked || undefined })} />{' '}
              Possible duplicates only
            </label>
            <PickSort value={sortKey} options={SORTS} onChange={(v) => update({ sort: v })} />
          </>
        }
        on={filtersOn.filter((f) => f !== 'search').length + (tab === 'check' && statuses.length === 1 ? 1 : 0)}
        total={total}
        filtered={filtered}
        filteredBy={filtersOn.join(', ')}
        onClear={clearFilters}
      />
      {'error' in dates ? <ErrorBox message={dates.error} /> : null}
      <ErrorBox message={error ?? list.error} onRetry={list.error ? () => void list.reload() : undefined} />
      {approving ? (
        <Modal
          title={approving.length === 1 ? 'Approve this invoice?' : `Approve these ${approving.length} invoices?`}
          onClose={() => setApproving(null)}
          footer={
            <>
              <Button onClick={() => setApproving(null)}>Cancel</Button>
              <Button variant="primary" busy={busy} onClick={() => void bulkApprove()}>
                Approve {approving.length}
              </Button>
            </>
          }
        >
          <p>
            They were read clearly and nothing was flagged, but nobody has looked at them yet. Once approved, they can be
            exported to Tally.
          </p>
          {total > PAGE && !ticked.length ? <p className="small muted">These are the ones on this page.</p> : null}
        </Modal>
      ) : null}
      {deleting ? (
        <PromptDialog title={`Delete ${deleting.original_name}`} label="Reason (kept in the audit log)"
          confirmLabel="Delete permanently" danger requireText onClose={() => setDeleting(null)} onSubmit={remove}>
          <p className="small">
            This removes the invoice, everything read from it and its page images from this server. Backups made
            earlier still contain it until they are pruned, and files already imported into Tally are not affected.
            This cannot be undone.
          </p>
        </PromptDialog>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      {list.data && items.length === 0 ? (
        <Empty>
          {filtered ? (
            <>
              {term ? `Nothing matches \u201c${term}\u201d here.` : 'No invoice matches these filters.'}{' '}
              {statuses.length && term ? (
                <button type="button" className="link" onClick={() => update({ status: [] })}>
                  Look in all invoices
                </button>
              ) : (
                <button type="button" className="link" onClick={clearFilters}>
                  Clear filters
                </button>
              )}
            </>
          ) : (
            <>
              {EMPTY_HINT[tab] ?? 'No invoices here.'}{' '}
              {tab === 'check' && readyElsewhere && can('approve') ? (
                <button type="button" className="link" onClick={() => update({ status: stage('ready').statuses })}>
                  See the {formatCount(readyElsewhere)} ready to approve
                </button>
              ) : can('upload') && !readOnly && (tab === 'check' || tab === 'all') ? (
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
          <table className="table queue-table">
            <thead>
              <tr>
                {canBulk && autoReady.length ? (
                  <th className="col-tick">
                    <input
                      type="checkbox"
                      aria-label="Select all that are ready to approve"
                      title="Select all that are ready to approve"
                      checked={autoReady.every((d) => selected.has(d.id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(autoReady.map((d) => d.id)) : new Set())}
                    />
                  </th>
                ) : null}
                <th>Party</th>
                <th>Invoice no.</th>
                {heading('Date', 'invoice_date')}
                {heading('Total', 'total', 'right')}
                <th>Type</th>
                {heading('Status', 'status')}
                <th className="col-more">
                  <span className="sr-only">More</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => {
                const party = otherParty(d, company?.name);
                const file = `${d.original_name}${d.part_index ? ` (part ${d.part_index + 1})` : ''}`;
                return (
                  <tr key={d.id} {...rowOpens(() => open(d.id))}>
                    {canBulk && autoReady.length ? (
                      <td className="col-tick">
                        {d.status === 'auto_ready' ? (
                          <input
                            type="checkbox"
                            aria-label={`Select ${file}`}
                            checked={selected.has(d.id)}
                            onChange={() => toggle(d.id)}
                          />
                        ) : null}
                      </td>
                    ) : null}
                    <td className="q-party" title={`Supplier: ${d.supplier ?? 'not read'}\nBuyer: ${d.buyer ?? 'not read'}`}>
                      <button type="button" className="link row-name" onClick={() => open(d.id)}>
                        {party ?? file}
                      </button>
                      {party ? <span className="sub-line">{file}</span> : null}
                      {d.locked_by && d.locked_by !== user.id ? (
                        <span className="badge" title="Open on another computer. Next passes over it.">
                          {d.locked_by_name ? `${d.locked_by_name} has it open` : 'Open elsewhere'}
                        </span>
                      ) : null}
                    </td>
                    <td className="mono nowrap">{d.invoice_number ?? '—'}</td>
                    <td className="nowrap num">{formatDate(d.invoice_date)}</td>
                    <td className="right num nowrap">{formatINR(d.grand_total)}</td>
                    <td className="cap nowrap">{d.category?.replace('_', ' ') ?? '—'}</td>
                    <td className="q-status">
                      <DocStatusBadge status={d.status} />
                      {d.duplicates ? (
                        <span
                          className="badge badge-warn"
                          title={`Looks like ${d.duplicates === 1 ? 'another invoice' : `${d.duplicates} other invoices`} (the same file, the same supplier and invoice number, or a page that looks the same). Open it to compare.`}
                        >
                          Possible duplicate
                        </span>
                      ) : null}
                      {d.status_reason ? (
                        <span className="sub-line" title={d.status_reason}>
                          {d.status_reason}
                        </span>
                      ) : null}
                    </td>
                    <td className="col-more">
                      <MenuButton
                        label={`More for ${file}`}
                        items={[
                          canDelete && d.status !== 'processing'
                            ? { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDeleting(d) }
                            : null,
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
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
      ) : null}
    </div>
  );
}
