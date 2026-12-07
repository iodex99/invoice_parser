import type { Batch, DocumentStatus } from '@invoice-parser/shared-types';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, get, post, unwrap } from '../api';
import { Button, DOC_STATUS_LABEL, Empty, ErrorBox, Loading, Notice, PageHeader, TextField } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { formatCount, formatDateTime } from '../lib/format';
import { useSession } from '../state/session';
import type { UploadOutcome, UploadProgress } from '../../../shared/ipc';

const IN_FLIGHT: DocumentStatus[] = ['queued', 'processing'];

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

export function BatchesScreen(): ReactNode {
  const { companyId, company, can, readOnly, navigate, notify } = useSession();
  const list = useLoad(
    () => (companyId ? get<Batch[]>(`/api/companies/${companyId}/batches`, { limit: 100 }) : Promise.resolve([])),
    [companyId],
  );
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [lastUpload, setLastUpload] = useState<(UploadOutcome & { batch: string }) | null>(null);
  const canUpload = can('upload') && !readOnly;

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
      if (!r.cancelled) {
        setLastUpload({ ...r, batch: b.name });
        notify(`${r.accepted} file(s) added to ${b.name}.`, r.rejected.length || r.failed.length ? 'info' : 'success');
      }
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

  if (!companyId) {
    return (
      <div>
        <PageHeader title="Batches & upload" />
        <Empty>Add or choose a company first.</Empty>
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Batches & upload" sub={company?.name} />
      {canUpload ? (
        <form className="card row gap end" onSubmit={(e) => void create(e)} aria-label="New batch">
          <TextField label="New batch name" value={name} onChange={setName} maxLength={256}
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
            {lastUpload.failed.length ? `, ${lastUpload.failed.length} not sent` : ''}.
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
      {list.data && list.data.length === 0 ? <Empty>No batches yet for this company.</Empty> : null}
      {list.data && list.data.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              <th>Batch</th>
              <th>Status</th>
              <th>Progress</th>
              <th>Documents</th>
              <th>Created</th>
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((b) => (
              <tr key={b.id}>
                <td>
                  <button type="button" className="link" onClick={() => navigate({ name: 'queue', batchId: b.id })}>
                    {b.name}
                  </button>
                </td>
                <td className="cap">{b.status}</td>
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
