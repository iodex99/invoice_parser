import type { Batch, DocumentStatus } from '@invoice-parser/shared-types';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { del, errorMessage, get, patch, post, unwrap } from '../api';
import { Icon } from '../components/Icon';
import { ListTools, PickFilter, PickSort } from '../components/ListTools';
import { MenuButton } from '../components/Menu';
import { PhoneCaptureDialog } from '../components/PhoneCapture';
import {
  Button,
  Empty,
  ErrorBox,
  Loading,
  Notice,
  PageHeader,
  PromptDialog,
  rowOpens,
  SelectField,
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
} from '../lib/batchList';
import { onFilesOffered, takeFiles } from '../lib/dropped';
import { formatCount, formatDateTime } from '../lib/format';
import { countOn } from '../lib/listTools';
import { contents } from '../lib/stages';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';
import type { Result, UploadOutcome, UploadProgress, UploadTarget } from '../../../shared/ipc';

const IN_FLIGHT: DocumentStatus[] = ['queued', 'processing'];
/** The most recent uploads the list loads; filters and sorting work within these. */
const LIST_LIMIT = 200;
const ACCEPTED = /\.(pdf|png|jpe?g|tiff?|bmp|webp)$/i;
const STATUS_OPTIONS = [
  { value: 'all' as BatchFilter['status'], label: 'Any' },
  ...(Object.entries(BATCH_STATUS_LABEL) as [Batch['status'], string][]).map(([value, label]) => ({ value, label })),
];

function defaultBatchName(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `Upload ${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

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

/** What an upload holds: a progress bar while files are being read, then the invoices by what they wait for. */
function Contents({ b }: { b: Batch }): ReactNode {
  if (!b.documents) return <span className="muted">No files</span>;
  const reading = isBatchBusy(b);
  return (
    <>
      {reading ? <Progress b={b} /> : null}
      <span className="holds">
        {contents(b.documents_by_status)
          .filter((c) => c.key !== 'reading')
          .map((c) => (
            <span key={c.key} className={`hold hold-${c.key}`}>
              {c.text}
            </span>
          ))}
      </span>
    </>
  );
}

export function BatchesScreen(): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify } = useSession();
  const list = useLoad(
    () => (companyId ? get<Batch[]>(`/api/companies/${companyId}/batches`, { limit: LIST_LIMIT }) : Promise.resolve([])),
    [companyId],
  );
  const { reload } = list;
  const [error, setError] = useState<string | null>(null);
  /** What is going on: "upload", or an action and the upload it is for. */
  const [busy, setBusy] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Batch | null>(null);
  const [deleting, setDeleting] = useState<Batch | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [lastUpload, setLastUpload] = useState<(UploadOutcome & { name: string }) | null>(null);
  const canUpload = can('upload') && !readOnly;
  // files go into a new upload named after the date, unless the person says otherwise
  const [choosing, setChoosing] = useState(false);
  const [name, setName] = useState('');
  const [into, setInto] = useState('');
  const [phone, setPhone] = useState(false);
  const open = (list.data ?? []).filter((b) => b.status === 'open' || b.status === 'paused');
  const intoBatch = open.find((b) => b.id === into);
  const [filter, setFilter] = useState<BatchFilter>(DEFAULT_BATCH_FILTER);
  const set = (part: Partial<BatchFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const clear = (): void => setFilter((f) => ({ ...DEFAULT_BATCH_FILTER, sort: f.sort }));
  const shown = useMemo(() => filterBatches(list.data ?? [], filter), [list.data, filter]);
  const counts = contentCounts(list.data ?? [], filter);
  const heading = (label: string, by: BatchSortColumn): ReactNode => (
    <SortHeading
      label={label}
      state={ariaSort(filter.sort, by)}
      onSort={() => setFilter((f) => ({ ...f, sort: toggleBatchSort(f.sort, by) }))}
    />
  );
  // another company: its own list, and its own place for the files
  useEffect(() => {
    setFilter(DEFAULT_BATCH_FILTER);
    setInto('');
    setName('');
    setChoosing(false);
    setLastUpload(null);
  }, [companyId]);

  // poll every 2 s while anything is waiting or being read
  const polling = (list.data ?? []).some(isBatchBusy);
  useInterval(() => void reload(), polling ? 2000 : null);

  useEffect(() => window.ip.onUploadProgress(setProgress), []);

  // files sent for one company are not reported under another one chosen meanwhile
  const shownFor = useRef(companyId);
  shownFor.current = companyId;

  const report = (upload: string, r: UploadOutcome): void => {
    if (shownFor.current === companyId) setLastUpload({ ...r, name: upload });
    const off = r.rejected.length + r.failed.length;
    const files = `${formatCount(r.accepted)} ${r.accepted === 1 ? 'file' : 'files'} uploaded.`;
    notify(off ? `${files} ${formatCount(off)} not added: see the list.` : `${files} Reading has started.`, off ? 'info' : 'success');
  };

  const run = async (
    what: string,
    to: { target: UploadTarget; name: string },
    go: (target: UploadTarget) => Promise<Result<UploadOutcome>>,
    skipped: { name: string; reason: string }[] = [],
  ): Promise<void> => {
    setError(null);
    setBusy(what);
    try {
      const r = unwrap(await go(to.target));
      if (!r.cancelled) {
        report(r.batch?.name ?? to.name, { ...r, failed: [...r.failed, ...skipped] });
        setName('');
        setInto('');
        setChoosing(false);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      await reload();
      setBusy(null);
      setProgress(null);
    }
  };

  const destination = (): { target: UploadTarget; name: string } | null => {
    if (intoBatch) return { target: intoBatch.id, name: intoBatch.name };
    if (!companyId) return null;
    const n = name.trim() || defaultBatchName();
    return { target: { companyId, name: n }, name: n };
  };

  const chooseFiles = async (): Promise<void> => {
    const to = destination();
    if (to) await run('upload', to, (t) => window.ip.chooseAndUploadFiles(t));
  };

  const dropFiles = async (files: File[]): Promise<void> => {
    const to = destination();
    if (!to || !files.length) return;
    const usable = files.filter((f) => ACCEPTED.test(f.name));
    if (!usable.length) {
      setError('Only PDFs and pictures (PNG, JPG, TIFF, BMP, WebP) can be added.');
      return;
    }
    const skipped = files.filter((f) => !ACCEPTED.test(f.name)).map((f) => ({ name: f.name, reason: 'Not a PDF or a picture.' }));
    await run('upload', to, (t) => window.ip.uploadDroppedFiles(t, usable), skipped);
  };

  // files dropped on this or any other screen; one lot at a time
  const takeWaiting = (): void => {
    if (!canUpload || !companyId) return;
    const files = takeFiles();
    if (!files) return;
    if (busy) notify('Wait until the current upload has finished, then drop these files again.', 'info');
    else void dropFiles(files);
  };
  useEffect(() => {
    takeWaiting();
    return onFilesOffered(takeWaiting);
  });

  const act = async (b: Batch, action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    const ask = isBatchBusy(b)
      ? `Stop reading "${b.name}"? Files not read yet will be left out.`
      : `Close "${b.name}"? No more files can be added to it. Its invoices stay as they are.`;
    if (action === 'cancel' && !window.confirm(ask)) return;
    setError(null);
    setBusy(`${action}:${b.id}`);
    try {
      await post<Batch>(`/api/batches/${b.id}/${action}`);
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const rename = async (to: string): Promise<void> => {
    if (!renaming || !to) return;
    setError(null);
    try {
      await patch<Batch>(`/api/batches/${renaming.id}`, { name: to });
      notify('Renamed.', 'success');
      await reload();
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
      notify(`Deleted the upload and ${formatCount(r.documents)} invoice(s) in it.`, 'success');
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDeleting(null);
    }
  };

  const closePhone = useCallback((): void => {
    setPhone(false);
    void reload();
  }, [reload]);

  if (!companyId) {
    return (
      <div>
        <PageHeader title="Upload" />
        <Empty>
          {can('manage_companies') ? (
            <>
              Add a company first.{' '}
              <button type="button" className="link" onClick={() => navigate({ name: 'companies', edit: 'new' })}>
                New company
              </button>
            </>
          ) : (
            'Choose a company at the top first.'
          )}
        </Empty>
      </div>
    );
  }

  const uploading = busy === 'upload' || !!busy?.startsWith('upload:');
  const off = lastUpload ? [...lastUpload.rejected, ...lastUpload.failed] : [];
  return (
    <div>
      <PageHeader title="Upload" sub={company?.name} />
      {canUpload ? (
        <section className="drop" aria-label="Add invoices">
          <span className="drop-ico" aria-hidden>
            <Icon name="upload" size={26} />
          </span>
          <div className="drop-title">
            {uploading
              ? progress
                ? `Uploading ${formatCount(progress.sent)} of ${formatCount(progress.total)}…`
                : 'Uploading…'
              : 'Drag invoices here'}
          </div>
          <div className="small muted">PDFs, scans and photos. One file can hold many invoices. Everything stays on this server.</div>
          <div className="drop-actions">
            <Button variant="primary" className="btn-lg" busy={uploading} disabled={!!busy} onClick={() => void chooseFiles()}>
              Choose files…
            </Button>
            <Button className="btn-lg" disabled={!!busy} onClick={() => setPhone(true)} title="Photograph paper invoices">
              <Icon name="phone" size={16} /> Use a phone…
            </Button>
          </div>
          {choosing ? (
            <div className="drop-into">
              {open.length ? (
                <SelectField
                  label="Put them in"
                  value={intoBatch?.id ?? ''}
                  onChange={setInto}
                  options={[{ value: '', label: 'A new upload' }, ...open.map((b) => ({ value: b.id, label: b.name }))]}
                />
              ) : null}
              {intoBatch ? null : (
                <TextField label="Name (optional)" value={name} onChange={setName} maxLength={256} placeholder="e.g. Purchase bills April" />
              )}
            </div>
          ) : (
            <button type="button" className="link small" onClick={() => setChoosing(true)}>
              {open.length ? 'Name this upload, or add to an earlier one' : 'Name this upload'}
            </button>
          )}
        </section>
      ) : null}
      {phone ? (
        <PhoneCaptureDialog
          companyId={companyId}
          batchId={intoBatch?.id ?? null}
          batchName={name.trim() || undefined}
          onClose={closePhone}
          onOpenBatch={(id) => {
            setPhone(false);
            navigate({ name: 'queue', batchId: id });
          }}
        />
      ) : null}
      <ErrorBox message={error} />
      {off.length ? (
        <Notice kind="warning">
          <div>
            <strong>
              {formatCount(off.length)} of {formatCount(off.length + lastUpload!.accepted)} not added
            </strong>{' '}
            to {lastUpload!.name}:
          </div>
          <ul className="compact-list">
            {off.slice(0, 30).map((r, i) => (
              <li key={i}>
                {r.name}: {r.reason}
              </li>
            ))}
            {off.length > 30 ? <li>and {formatCount(off.length - 30)} more</li> : null}
          </ul>
          <Button small variant="ghost" onClick={() => setLastUpload(null)}>
            Dismiss
          </Button>
        </Notice>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      <ErrorBox message={list.error} onRetry={() => void reload()} />
      {renaming ? (
        <PromptDialog title="Rename upload" label="Name" initial={renaming.name} confirmLabel="Rename" requireText
          onClose={() => setRenaming(null)} onSubmit={rename} />
      ) : null}
      {deleting ? (
        <PromptDialog title={`Delete "${deleting.name}"`} label="Reason (kept in the audit log)"
          confirmLabel={`Delete with ${formatCount(deleting.documents)} invoice(s)`} danger requireText
          onClose={() => setDeleting(null)} onSubmit={remove}>
          <p className="small">
            This removes the upload and <strong>every invoice in it</strong> ({formatCount(deleting.documents)}), with
            what was read from them and their files, from this server. Export files already made are kept. Backups
            made earlier still contain them until they are pruned. This cannot be undone.
          </p>
        </PromptDialog>
      ) : null}
      {list.data?.length ? (
        <>
          <h2 className="list-title">Earlier uploads</h2>
          <ListTools
            search={{ label: 'Search uploads', placeholder: 'Search by name', value: filter.q, onChange: (q) => set({ q }) }}
            tabs={{
              label: 'What is in them',
              value: filter.content,
              options: CONTENT_FILTERS.map((c) => ({ ...c, n: counts[c.value] })),
              onChange: (content) => set({ content }),
            }}
            filters={
              <>
                <PickFilter label="Uploaded" value={filter.created} options={CREATED_FILTERS} onChange={(created) => set({ created })} />
                <PickFilter label="Status" value={filter.status} options={STATUS_OPTIONS} onChange={(status) => set({ status })} />
                <PickSort value={batchSortValue(filter.sort)} options={BATCH_SORTS} onChange={(v) => set({ sort: batchSortFrom(v) })} />
              </>
            }
            on={countOn(filter.created !== 'any', filter.status !== 'all')}
            total={list.data.length}
            shown={shown.length}
            filtered={isBatchFiltered(filter)}
            onClear={clear}
          />
          {list.data.length >= LIST_LIMIT ? (
            <p className="small muted">
              The {formatCount(LIST_LIMIT)} most recent uploads are listed. Older invoices are under Invoices.
            </p>
          ) : null}
          {shown.length === 0 ? <Empty>No upload matches.</Empty> : null}
        </>
      ) : null}
      {shown.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Upload', 'name')}
              {heading('Invoices', 'documents')}
              {heading('Uploaded', 'created')}
              <th className="col-more">
                <span className="sr-only">More</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((b) => {
              const live = canUpload && (b.status === 'open' || b.status === 'paused');
              const openIt = (): void => void navigate({ name: 'queue', batchId: b.id });
              return (
                <tr key={b.id} {...rowOpens(openIt)}>
                  <td>
                    <button type="button" className="link row-name" onClick={openIt}>
                      {b.name}
                    </button>
                    {b.status === 'paused' || b.status === 'cancelled' ? (
                      <span className={`pill pill-${b.status}`}>{BATCH_STATUS_LABEL[b.status]}</span>
                    ) : null}
                  </td>
                  <td>
                    <Contents b={b} />
                  </td>
                  <td className="nowrap muted">{formatDateTime(b.created_at)}</td>
                  <td className="col-more">
                    <MenuButton
                      label={`More for ${b.name}`}
                      busy={!!busy && busy.endsWith(`:${b.id}`)}
                      items={[
                        live && {
                          label: 'Add files…',
                          icon: 'plus',
                          disabled: !!busy,
                          onSelect: () =>
                            void run(`upload:${b.id}`, { target: b.id, name: b.name }, (t) => window.ip.chooseAndUploadFiles(t)),
                        },
                        live && b.status === 'open'
                          ? { label: 'Pause reading', icon: 'pause', disabled: !!busy, onSelect: () => void act(b, 'pause') }
                          : null,
                        live && b.status === 'paused'
                          ? { label: 'Carry on reading', icon: 'play', disabled: !!busy, onSelect: () => void act(b, 'resume') }
                          : null,
                        canUpload && { label: 'Rename…', icon: 'edit', disabled: !!busy, onSelect: () => setRenaming(b) },
                        live && {
                          label: isBatchBusy(b) ? 'Stop reading…' : 'Close to more files…',
                          icon: 'x',
                          danger: isBatchBusy(b),
                          disabled: !!busy,
                          onSelect: () => void act(b, 'cancel'),
                        },
                        can('manage_settings') && {
                          label: 'Delete…',
                          icon: 'trash',
                          danger: true,
                          disabled: !!busy || isBatchBusy(b),
                          hint: isBatchBusy(b) ? 'After its invoices have been read' : undefined,
                          onSelect: () => setDeleting(b),
                        },
                      ]}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
