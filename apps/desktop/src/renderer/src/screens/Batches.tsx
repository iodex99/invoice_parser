import type { Batch, DocumentStatus } from '@invoice-parser/shared-types';
import { useEffect, useMemo, useState, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, patch, post, unwrap } from '../api';
import { PhoneCaptureDialog } from '../components/PhoneCapture';
import {
  Button,
  DOC_STATUS_LABEL,
  Empty,
  ErrorBox,
  IconButton,
  Loading,
  Notice,
  PageHeader,
  PromptDialog,
  SortHeading,
  TextField,
} from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import {
  BATCH_SORTS,
  BATCH_STATUS_LABEL,
  CONTENT_FILTERS,
  CREATED_FILTERS,
  DEFAULT_BATCH_FILTER,
  batchSortFrom,
  batchSortValue,
  contentCounts,
  filterBatches,
  isBatchFiltered,
  toggleBatchSort,
  type BatchFilter,
  type BatchSortColumn,
  type CreatedFilter,
} from '../lib/batchList';
import { formatCount, formatDateTime } from '../lib/format';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';
import type { UploadOutcome, UploadProgress } from '../../../shared/ipc';

const IN_FLIGHT: DocumentStatus[] = ['queued', 'processing'];
/** The most recent batches the list loads; filters and sorting work within these. */
const LIST_LIMIT = 200;
const ACCEPTED = /\.(pdf|png|jpe?g|tiff?|bmp|webp)$/i;

function defaultBatchName(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `Upload ${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');

export function isBatchBusy(b: Batch): boolean {
  return IN_FLIGHT.some((s) => (b.documents_by_status[s] ?? 0) > 0);
}

function Progress({ b }: { b: Batch }): ReactNode {
  const total = b.documents || 0;
  const pending = IN_FLIGHT.reduce((n, s) => n + (b.documents_by_status[s] ?? 0), 0);
  const done = total - pending;
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="progress-wrap">
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}
        aria-label={`${done} of ${total} files read`}>
        <div className="progress-bar" style={{ width: `${pct}%` }} />
      </div>
      <span className="small muted">
        {formatCount(done)} / {formatCount(total)} read
      </span>
    </div>
  );
}

/** Search, status, when it was made and sort, with content chips that count within the other filters. */
function BatchFilters({
  filter,
  onChange,
  batches,
  shown,
}: {
  filter: BatchFilter;
  onChange: (f: BatchFilter) => void;
  batches: Batch[];
  shown: number;
}): ReactNode {
  const counts = contentCounts(batches, filter);
  const set = (part: Partial<BatchFilter>): void => onChange({ ...filter, ...part });
  const current = batchSortValue(filter.sort);
  return (
    <>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="batch-search" className="sr-only">
            Search batches
          </label>
          <input
            id="batch-search"
            className="input"
            type="search"
            placeholder="Search batch name"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Status</span>
          <select
            className="input"
            value={filter.status}
            onChange={(e) => set({ status: e.target.value as BatchFilter['status'] })}
          >
            <option value="all">All</option>
            {Object.entries(BATCH_STATUS_LABEL).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Created</span>
          <select className="input" value={filter.created} onChange={(e) => set({ created: e.target.value as CreatedFilter })}>
            {CREATED_FILTERS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={current} onChange={(e) => set({ sort: batchSortFrom(e.target.value) })}>
            {BATCH_SORTS.find((o) => o.value === current) ? null : <option value={current}>Column order</option>}
            {BATCH_SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips user-chips" role="group" aria-label="Filter by what is in the batch">
        {CONTENT_FILTERS.map((c) => {
          const on = filter.content === c.value;
          return (
            <button
              key={c.value}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              title={c.title}
              onClick={() => set({ content: c.value })}
            >
              {c.label}
              <span className="chip-n">{counts[c.value]}</span>
            </button>
          );
        })}
        {isBatchFiltered(filter) ? (
          <span className="user-shown muted small" role="status">
            Showing {shown} of {batches.length}
            {' · '}
            <button type="button" className="link" onClick={() => onChange({ ...DEFAULT_BATCH_FILTER, sort: filter.sort })}>
              Clear filters
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

export function BatchesScreen(): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify } = useSession();
  const list = useLoad(
    () => (companyId ? get<Batch[]>(`/api/companies/${companyId}/batches`, { limit: LIST_LIMIT }) : Promise.resolve([])),
    [companyId],
  );
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Batch | null>(null);
  const [deleting, setDeleting] = useState<Batch | null>(null);
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [lastUpload, setLastUpload] = useState<(UploadOutcome & { batch: string }) | null>(null);
  const canUpload = can('upload') && !readOnly;
  const [target, setTarget] = useState<string>('');
  const [dragging, setDragging] = useState(false);
  const [phone, setPhone] = useState(false);
  const open = (list.data ?? []).filter((b) => b.status === 'open' || b.status === 'paused');
  const [filter, setFilter] = useState<BatchFilter>(DEFAULT_BATCH_FILTER);
  const shown = useMemo(() => filterBatches(list.data ?? [], filter), [list.data, filter]);
  const sortBy = (by: BatchSortColumn): void => setFilter((f) => ({ ...f, sort: toggleBatchSort(f.sort, by) }));
  const heading = (label: string, by: BatchSortColumn): ReactNode => (
    <SortHeading label={label} state={ariaSort(filter.sort, by)} onSort={() => sortBy(by)} />
  );
  // the company changes the list, so its filters start again
  useEffect(() => setFilter(DEFAULT_BATCH_FILTER), [companyId]);
  const targetBatch = open.find((b) => b.id === target) ?? open[0];

  // poll every 2 s while anything is queued or being read
  const polling = (list.data ?? []).some(isBatchBusy);
  useInterval(() => void list.reload(), polling ? 2000 : null);

  useEffect(() => window.ip.onUploadProgress(setUpload), []);

  const create = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!companyId || !name.trim()) return;
    setError(null);
    setBusy('create');
    try {
      await post<Batch>(`/api/companies/${companyId}/batches`, { name: name.trim() });
      setName('');
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const addFiles = async (b: Batch): Promise<void> => {
    setError(null);
    setBusy(`upload:${b.id}`);
    try {
      const r = unwrap(await window.ip.chooseAndUploadFiles(b.id));
      if (!r.cancelled) report(b, r);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
      setUpload(null);
    }
  };

  /** Batch to add files to: the chosen open batch, or a new one named after the date. */
  const ensureBatch = async (): Promise<Batch | null> => {
    if (targetBatch) return targetBatch;
    if (!companyId) return null;
    const b = await post<Batch>(`/api/companies/${companyId}/batches`, { name: defaultBatchName() });
    setTarget(b.id);
    return b;
  };

  const report = (b: Batch, r: UploadOutcome): void => {
    setLastUpload({ ...r, batch: b.name });
    const off = r.rejected.length + r.failed.length;
    notify(
      `${formatCount(r.accepted)} file(s) added to ${b.name}.${off ? ` ${formatCount(off)} not added — see the list.` : ' Reading has started.'}`,
      off ? 'info' : 'success',
    );
  };

  const dropFiles = async (files: File[]): Promise<void> => {
    if (!files.length) return;
    const usable = files.filter((f) => ACCEPTED.test(f.name));
    if (!usable.length) {
      setError('Only PDF and image files (PNG, JPG, TIFF, BMP, WebP) can be added.');
      return;
    }
    setError(null);
    setBusy('drop');
    try {
      const b = await ensureBatch();
      if (!b) return;
      const r = unwrap(await window.ip.uploadDroppedFiles(b.id, usable));
      const skipped = files.filter((f) => !ACCEPTED.test(f.name)).map((f) => ({ name: f.name, reason: 'Not a PDF or image file.' }));
      report(b, { ...r, failed: [...r.failed, ...skipped] });
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
      setUpload(null);
    }
  };

  const chooseFiles = async (): Promise<void> => {
    setError(null);
    setBusy('drop');
    try {
      const b = await ensureBatch();
      if (!b) return;
      const r = unwrap(await window.ip.chooseAndUploadFiles(b.id));
      if (!r.cancelled) report(b, r);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
      setUpload(null);
    }
  };

  const act = async (b: Batch, action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    if (action === 'cancel' && !window.confirm(`Cancel batch "${b.name}"? Files not yet read will be excluded.`)) return;
    setError(null);
    setBusy(`${action}:${b.id}`);
    try {
      await post<Batch>(`/api/batches/${b.id}/${action}`);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const rename = async (name: string): Promise<void> => {
    if (!renaming || !name) return;
    setError(null);
    try {
      await patch<Batch>(`/api/batches/${renaming.id}`, { name });
      notify('Batch renamed.', 'success');
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRenaming(null);
    }
  };

  const remove = async (reason: string): Promise<void> => {
    if (!deleting) return;
    setError(null);
    try {
      const r = await del<{ documents: number }>(`/api/batches/${deleting.id}`, { reason });
      notify(`Deleted the batch and ${formatCount(r.documents)} invoice(s) in it.`, 'success');
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDeleting(null);
    }
  };

  if (!companyId) {
    return (
      <div>
        <PageHeader title="Batches & upload" />
        <Empty>Add or choose a company first.</Empty>
      </div>
    );
  }

  return (
    <div
      onDragOver={(e) => {
        if (!canUpload || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!canUpload || !hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        if (!busy) void dropFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <PageHeader title="Batches & upload" sub={company?.name} />
      {canUpload ? (
        <section className={`dropzone${dragging ? ' dropzone-on' : ''}`} aria-label="Add invoices">
          <div className="dropzone-main">
            <div className="dropzone-title">{dragging ? 'Drop to add these files' : 'Drag invoices here'}</div>
            <div className="small muted">
              PDFs, scans and photos (PNG, JPG, TIFF). One file can hold many invoices. Files are read on this server only.
            </div>
          </div>
          <div className="dropzone-side">
            {open.length > 1 ? (
              <label className="small">
                Add to{' '}
                <select className="input" value={targetBatch?.id ?? ''} onChange={(e) => setTarget(e.target.value)}>
                  {open.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="small muted">
                {targetBatch ? (
                  <>
                    Adds to <strong>{targetBatch.name}</strong>
                  </>
                ) : (
                  'A new batch is created for them'
                )}
              </span>
            )}
            <Button variant="primary" busy={busy === 'drop'} disabled={!!busy} onClick={() => void chooseFiles()}>
              Choose files…
            </Button>
            <Button disabled={!!busy} onClick={() => setPhone(true)} title="Paper invoices: photograph them with a phone">
              Photograph with phone…
            </Button>
          </div>
        </section>
      ) : null}
      {phone && companyId ? (
        <PhoneCaptureDialog
          companyId={companyId}
          batchId={targetBatch?.id ?? null}
          onClose={() => {
            setPhone(false);
            void list.reload();
          }}
          onOpenBatch={(id) => {
            setPhone(false);
            navigate({ name: 'queue', batchId: id });
          }}
        />
      ) : null}
      {canUpload ? (
        <form className="card row gap end" onSubmit={(e) => void create(e)} aria-label="New batch">
          <TextField label="Or start a new batch" value={name} onChange={setName} maxLength={256}
            placeholder="e.g. Purchase bills April 2025" />
          <Button type="submit" variant="primary" busy={busy === 'create'} disabled={!name.trim()}>
            Create batch
          </Button>
        </form>
      ) : null}
      <ErrorBox message={error} />
      {upload ? (
        <Notice>
          Uploading {formatCount(upload.sent)} of {formatCount(upload.total)} file(s)…
        </Notice>
      ) : null}
      {lastUpload && (lastUpload.rejected.length > 0 || lastUpload.failed.length > 0) ? (
        <Notice kind="warning">
          <div>
            <strong>{lastUpload.batch}:</strong> {lastUpload.accepted} accepted, {lastUpload.rejected.length} rejected
            {lastUpload.failed.length ? `, ${lastUpload.failed.length} not added` : ''}.
          </div>
          <ul className="compact-list">
            {[...lastUpload.rejected, ...lastUpload.failed].slice(0, 30).map((r, i) => (
              <li key={i}>
                {r.name}: {r.reason}
              </li>
            ))}
          </ul>
          <Button small variant="ghost" onClick={() => setLastUpload(null)}>
            Dismiss
          </Button>
        </Notice>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      <ErrorBox message={list.error} onRetry={() => void list.reload()} />
      {renaming ? (
        <PromptDialog title="Rename batch" label="Name" initial={renaming.name} confirmLabel="Rename" requireText
          onClose={() => setRenaming(null)} onSubmit={rename} />
      ) : null}
      {deleting ? (
        <PromptDialog title={`Delete batch "${deleting.name}"`} label="Reason (kept in the audit log)"
          confirmLabel={`Delete batch and ${formatCount(deleting.documents)} invoice(s)`} danger requireText
          onClose={() => setDeleting(null)} onSubmit={remove}>
          <p className="small">
            This removes the batch and <strong>every invoice in it</strong> ({formatCount(deleting.documents)}), with
            what was read from them and their files, from this server. Export files already made are kept. Backups
            made earlier still contain them until they are pruned. This cannot be undone.
          </p>
        </PromptDialog>
      ) : null}
      {list.data && list.data.length === 0 ? (
        <Empty>No batches yet for this company. Drop invoices above to start one.</Empty>
      ) : null}
      {list.data && list.data.length > 0 ? (
        <BatchFilters filter={filter} onChange={setFilter} batches={list.data} shown={shown.length} />
      ) : null}
      {list.data && list.data.length >= LIST_LIMIT ? (
        <p className="small muted">
          The {formatCount(LIST_LIMIT)} most recent batches are listed. Find an older invoice in the Document queue.
        </p>
      ) : null}
      {list.data && list.data.length > 0 && shown.length === 0 ? (
        <Empty>
          No batch matches these filters.{' '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_BATCH_FILTER, sort: filter.sort })}>
            Clear filters
          </button>
        </Empty>
      ) : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Batch', 'name')}
              {heading('Status', 'status')}
              <th>Progress</th>
              {heading('Documents', 'documents')}
              {heading('Created', 'created')}
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((b) => (
              <tr key={b.id}>
                <td>
                  <button type="button" className="link" onClick={() => navigate({ name: 'queue', batchId: b.id })}>
                    {b.name}
                  </button>
                </td>
                <td>{BATCH_STATUS_LABEL[b.status] ?? b.status}</td>
                <td>{b.documents ? <Progress b={b} /> : <span className="muted">No files</span>}</td>
                <td className="small">
                  {Object.entries(b.documents_by_status)
                    .filter(([, n]) => (n ?? 0) > 0)
                    .map(([s, n]) => `${DOC_STATUS_LABEL[s as DocumentStatus] ?? s} ${formatCount(n)}`)
                    .join(' · ') || '—'}
                </td>
                <td>{formatDateTime(b.created_at)}</td>
                <td className="right nowrap">
                  {canUpload && (b.status === 'open' || b.status === 'paused') ? (
                    <Button small variant="primary" busy={busy === `upload:${b.id}`} disabled={!!busy}
                      onClick={() => void addFiles(b)}>
                      Add files…
                    </Button>
                  ) : null}
                  {canUpload && b.status === 'open' ? (
                    <Button small busy={busy === `pause:${b.id}`} disabled={!!busy} onClick={() => void act(b, 'pause')}>
                      Pause
                    </Button>
                  ) : null}
                  {canUpload && b.status === 'paused' ? (
                    <Button small busy={busy === `resume:${b.id}`} disabled={!!busy} onClick={() => void act(b, 'resume')}>
                      Resume
                    </Button>
                  ) : null}
                  {canUpload && (b.status === 'open' || b.status === 'paused') ? (
                    <Button small variant="danger" busy={busy === `cancel:${b.id}`} disabled={!!busy}
                      onClick={() => void act(b, 'cancel')}>
                      Cancel
                    </Button>
                  ) : null}
                  <Button small variant="ghost" onClick={() => navigate({ name: 'queue', batchId: b.id })}>
                    Documents
                  </Button>
                  <span className="row-icons">
                    {canUpload ? (
                      <IconButton icon="edit" label={`Rename ${b.name}`} disabled={!!busy} onClick={() => setRenaming(b)} />
                    ) : null}
                    {can('manage_settings') ? (
                      <IconButton
                        icon="trash"
                        danger
                        label={isBatchBusy(b) ? 'Delete (wait until its invoices have been read)' : `Delete ${b.name}`}
                        disabled={!!busy || isBatchBusy(b)}
                        onClick={() => setDeleting(b)}
                      />
                    ) : null}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
