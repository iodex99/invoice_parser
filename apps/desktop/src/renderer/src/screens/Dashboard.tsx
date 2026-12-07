import type { Dashboard, DocumentStatus } from '@invoice-parser/shared-types';
import type { ReactNode } from 'react';
import { get } from '../api';
import { DOC_STATUS_LABEL, ErrorBox, Loading, PageHeader, Button, Empty } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { formatCount, formatDateTime } from '../lib/format';
import { useSession } from '../state/session';

const ORDER: DocumentStatus[] = [
  'needs_review',
  'blocked',
  'auto_ready',
  'approved',
  'exported',
  'queued',
  'processing',
  'failed',
  'password_required',
  'unsupported',
  'duplicate',
  'rejected',
  'excluded',
];

export function DashboardScreen(): ReactNode {
  const { companyId, company, navigate } = useSession();
  const dash = useLoad(
    () => get<Dashboard>('/api/dashboard', companyId ? { company_id: companyId } : undefined),
    [companyId],
  );
  const busy = (dash.data?.queue.queued ?? 0) + (dash.data?.queue.running ?? 0) > 0;
  useInterval(() => void dash.reload(), busy ? 5000 : 30000);

  return (
    <div>
      <PageHeader
        title="Dashboard"
        sub={company ? company.name : 'All companies'}
        actions={
          <Button small onClick={() => void dash.reload()}>
            Refresh
          </Button>
        }
      />
      <ErrorBox message={dash.error} onRetry={() => void dash.reload()} />
      {!dash.data && dash.loading ? <Loading /> : null}
      {dash.data ? (
        <>
          <section aria-label="Documents by status">
            <div className="tiles">
              {ORDER.filter((s) => (dash.data!.documents_by_status[s] ?? 0) > 0 || ['needs_review', 'auto_ready', 'approved'].includes(s)).map(
                (s) => (
                  <button
                    key={s}
                    type="button"
                    className={`tile tile-${s}`}
                    onClick={() => navigate({ name: 'queue', status: [s] })}
                  >
                    <span className="tile-n">{formatCount(dash.data!.documents_by_status[s] ?? 0)}</span>
                    <span className="tile-l">{DOC_STATUS_LABEL[s]}</span>
                  </button>
                ),
              )}
            </div>
          </section>
          <div className="grid-2">
            <section className="card" aria-labelledby="q-title">
              <h2 id="q-title">Processing queue</h2>
              <dl className="kv">
                <dt>Waiting</dt>
                <dd>{formatCount(dash.data.queue.queued)}</dd>
                <dt>Being read now</dt>
                <dd>{formatCount(dash.data.queue.running)}</dd>
                <dt>Failed jobs</dt>
                <dd>{formatCount(dash.data.queue.failed)}</dd>
                <dt>Average time per file</dt>
                <dd>{dash.data.average_processing_seconds ? `${dash.data.average_processing_seconds.toFixed(1)} s` : '—'}</dd>
              </dl>
            </section>
            <section className="card" aria-labelledby="rb-title">
              <h2 id="rb-title">Recent batches</h2>
              {dash.data.recent_batches.length === 0 ? (
                <Empty>No batches yet. Create one under Batches & upload.</Empty>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Batch</th>
                      <th>Status</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dash.data.recent_batches.map((b) => (
                      <tr key={b.id}>
                        <td>
                          <button
                            type="button"
                            className="link"
                            onClick={() => navigate({ name: 'queue', batchId: b.id })}
                          >
                            {b.name}
                          </button>
                        </td>
                        <td className="cap">{b.status}</td>
                        <td>{formatDateTime(b.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
