import type { Dashboard, DocumentStatus, Onboarding, Permission } from '@invoice-parser/shared-types';
import { useState, type ReactNode } from 'react';
import { get } from '../api';
import { DOC_STATUS_LABEL, ErrorBox, Loading, PageHeader, Button, Empty } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { formatCount, formatDateTime } from '../lib/format';
import { useSession, type Route } from '../state/session';

interface Step {
  key: string;
  label: string;
  hint: string;
  done: boolean;
  perm?: Permission;
  route: Route;
  action: string;
}

function steps(o: Onboarding): Step[] {
  return [
    {
      key: 'company',
      label: 'Add a client company',
      hint: 'Its GSTIN and state decide whether an invoice is a purchase or a sale, and which GST applies.',
      done: o.companies > 0,
      perm: 'manage_companies',
      route: { name: 'companies' },
      action: 'Companies',
    },
    {
      key: 'team',
      label: 'Add your team',
      hint: 'Give each person their own sign-in: Reviewers approve, Users upload and correct.',
      done: o.users > 1,
      perm: 'manage_users',
      route: { name: 'users' },
      action: 'Users',
    },
    {
      key: 'totp',
      label: 'Turn on two-step sign-in',
      hint: 'A code from an authenticator app protects your account if the password leaks.',
      done: o.my_totp_enabled,
      route: { name: 'account' },
      action: 'My account',
    },
    {
      key: 'upload',
      label: 'Upload the first invoices',
      hint: 'PDFs, scans and phone photos. Everything is read on this server; nothing is sent out.',
      done: o.documents > 0,
      perm: 'upload',
      route: { name: 'batches' },
      action: 'Batches & upload',
    },
    {
      key: 'review',
      label: 'Review and approve',
      hint: 'Check the highlighted fields against the page, correct anything wrong, then approve.',
      done: o.approved_or_exported > 0,
      perm: 'review',
      route: { name: 'queue', status: ['needs_review', 'blocked'] },
      action: 'Document queue',
    },
    {
      key: 'export',
      label: 'Export to Tally',
      hint: 'Approved invoices go into a copy of the TallyPrime import template, checked before release.',
      done: o.exports > 0,
      perm: 'export',
      route: { name: 'exports' },
      action: 'Tally exports',
    },
    {
      key: 'backup',
      label: 'Take a backup',
      hint: 'Backups run automatically too. Copy them to encrypted media off this machine.',
      done: o.last_backup_at !== null,
      perm: 'backup',
      route: { name: 'backups' },
      action: 'Backups',
    },
  ];
}

function GettingStarted({ onboarding }: { onboarding: Onboarding }): ReactNode {
  const { can, user, navigate, readOnly } = useSession();
  const storeKey = `ip.checklist.hidden.${user.id}`;
  const [hidden, setHidden] = useState(() => window.localStorage.getItem(storeKey) === '1');
  const list = steps(onboarding).filter((s) => !s.perm || can(s.perm));
  const left = list.filter((s) => !s.done);
  if (hidden || left.length === 0) return null;
  const next = left[0]!;
  return (
    <section className="card checklist" aria-labelledby="gs-title">
      <div className="row between">
        <h2 id="gs-title">
          Getting started{' '}
          <span className="muted small">
            {list.length - left.length} of {list.length} done
          </span>
        </h2>
        <Button
          small
          variant="ghost"
          onClick={() => {
            window.localStorage.setItem(storeKey, '1');
            setHidden(true);
          }}
        >
          Hide
        </Button>
      </div>
      <ol className="steps">
        {list.map((s) => (
          <li key={s.key} className={s.done ? 'step-done' : s === next ? 'step-next' : ''}>
            <span className="step-mark" aria-hidden>
              {s.done ? '✓' : ''}
            </span>
            <div className="step-text">
              <div className="step-label">
                {s.label}
                {s.done ? <span className="sr-only"> (done)</span> : null}
              </div>
              {!s.done ? <div className="small muted">{s.hint}</div> : null}
            </div>
            {!s.done ? (
              <Button small variant={s === next ? 'primary' : 'secondary'} disabled={readOnly && s.key !== 'totp'} onClick={() => navigate(s.route)}>
                {s.action}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function NextUp({ dash }: { dash: Dashboard }): ReactNode {
  const { can, navigate, readOnly } = useSession();
  const by = dash.documents_by_status;
  const toReview = (by.needs_review ?? 0) + (by.blocked ?? 0);
  const autoReady = by.auto_ready ?? 0;
  const approved = by.approved ?? 0;
  const problems = (by.failed ?? 0) + (by.password_required ?? 0) + (by.unsupported ?? 0);
  const items: { text: string; action: string; route: Route; primary?: boolean }[] = [];
  if (toReview && can('review'))
    items.push({
      text: `${formatCount(toReview)} document${toReview === 1 ? '' : 's'} waiting for review`,
      action: 'Start reviewing',
      route: { name: 'queue', status: ['needs_review', 'blocked'] },
      primary: true,
    });
  if (autoReady && can('approve'))
    items.push({
      text: `${formatCount(autoReady)} auto-ready: read with high confidence, can be approved in bulk`,
      action: 'Check and approve',
      route: { name: 'queue', status: ['auto_ready'] },
    });
  if (approved && can('export'))
    items.push({
      text: `${formatCount(approved)} approved and not yet exported`,
      action: 'Export to Tally',
      route: { name: 'exports' },
    });
  if (problems)
    items.push({
      text: `${formatCount(problems)} file${problems === 1 ? '' : 's'} could not be read (failed, password needed or unsupported)`,
      action: 'See problems',
      route: { name: 'queue', status: ['failed', 'password_required', 'unsupported'] },
    });
  if (!items.length) return null;
  return (
    <section className="card next-up" aria-labelledby="nu-title">
      <h2 id="nu-title">Next up</h2>
      <ul className="next-list">
        {items.map((i) => (
          <li key={i.action}>
            <span>{i.text}</span>
            <Button small variant={i.primary ? 'primary' : 'secondary'} disabled={readOnly && i.route.name === 'exports'} onClick={() => navigate(i.route)}>
              {i.action}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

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
          {dash.data.onboarding ? <GettingStarted onboarding={dash.data.onboarding} /> : null}
          <NextUp dash={dash.data} />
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
                <Empty>
                  No batches yet.{' '}
                  <button type="button" className="link" onClick={() => navigate({ name: 'batches' })}>
                    Upload invoices
                  </button>
                </Empty>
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
