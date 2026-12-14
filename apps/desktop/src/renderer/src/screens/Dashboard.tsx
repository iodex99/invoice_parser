import type { Dashboard, DocumentStatus, Onboarding, Permission } from '@invoice-parser/shared-types';
import { useState, type ReactNode } from 'react';
import { get } from '../api';
import { Icon, type IconName } from '../components/Icon';
import { Button, ErrorBox, Loading } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { stageSplit, type Stage } from '../lib/dashboard';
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
  icon: IconName;
}

function steps(o: Onboarding): Step[] {
  return [
    {
      key: 'company',
      label: 'Add a client company',
      hint: 'Its GSTIN and state decide whether an invoice is a purchase or a sale, and which GST applies.',
      done: o.companies > 0,
      perm: 'manage_companies',
      route: { name: 'companies', edit: 'new' },
      action: 'New company',
      icon: 'building',
    },
    {
      key: 'team',
      label: 'Add your team',
      hint: 'Give each person their own sign-in. Users do the daily work; only the Firm Admin manages users and the licence.',
      done: o.users > 1,
      perm: 'manage_users',
      route: { name: 'users' },
      action: 'Users',
      icon: 'users',
    },
    {
      key: 'totp',
      label: 'Turn on two-step sign-in',
      hint: 'A code from an authenticator app protects your account if the password leaks.',
      done: o.my_totp_enabled,
      route: { name: 'account' },
      action: 'My account',
      icon: 'lock',
    },
    {
      key: 'upload',
      label: 'Upload the first invoices',
      hint: 'PDFs, scans and phone photos. Everything is read on this server; nothing is sent out.',
      done: o.documents > 0,
      perm: 'upload',
      route: { name: 'batches' },
      action: 'Upload',
      icon: 'upload',
    },
    {
      key: 'review',
      label: 'Review and approve',
      hint: 'Check the highlighted fields against the page, correct anything wrong, then approve.',
      done: o.approved_or_exported > 0,
      perm: 'review',
      route: { name: 'queue', status: ['needs_review', 'blocked'] },
      action: 'Review',
      icon: 'eye',
    },
    {
      key: 'export',
      label: 'Export to Tally',
      hint: 'Approved invoices go into a copy of the TallyPrime import template, checked before release.',
      done: o.exports > 0,
      perm: 'export',
      route: { name: 'exports' },
      action: 'Exports',
      icon: 'export',
    },
    {
      key: 'backup',
      label: 'Take a backup',
      hint: 'Backups run automatically too. Copy them to encrypted media off this machine.',
      done: o.last_backup_at !== null,
      perm: 'backup',
      route: { name: 'backups' },
      action: 'Backups',
      icon: 'database',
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
  const done = list.length - left.length;
  return (
    <section className="card checklist" aria-labelledby="gs-title">
      <div className="card-head">
        <div>
          <h2 id="gs-title">Getting started</h2>
          <div className="meter-row">
            <div
              className="meter"
              role="meter"
              aria-valuemin={0}
              aria-valuemax={list.length}
              aria-valuenow={done}
              aria-label="Setup steps done"
            >
              <span style={{ width: `${(done / list.length) * 100}%` }} />
            </div>
            <span className="small muted">
              {done} of {list.length} done
            </span>
          </div>
        </div>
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
        {left.map((s) => (
          <li key={s.key} className={s === next ? 'step-next' : ''}>
            <span className="step-mark" aria-hidden>
              <Icon name={s.icon} size={15} />
            </span>
            <div className="step-text">
              <div className="step-label">{s.label}</div>
              <div className="small muted">{s.hint}</div>
            </div>
            <Button
              small
              variant={s === next ? 'primary' : 'secondary'}
              disabled={readOnly && s.key !== 'totp'}
              onClick={() => navigate(s.route)}
            >
              {s.action}
            </Button>
          </li>
        ))}
      </ol>
      {done ? (
        <ul className="done-chips" aria-label="Done">
          {list
            .filter((s) => s.done)
            .map((s) => (
              <li key={s.key}>
                <Icon name="check" size={13} strokeWidth={2.6} />
                {s.label}
              </li>
            ))}
        </ul>
      ) : null}
    </section>
  );
}

interface NextItem {
  text: string;
  detail: string;
  action: string;
  route: Route;
  icon: IconName;
  n: number;
}

function NextUp({ dash }: { dash: Dashboard }): ReactNode {
  const { can, navigate, readOnly } = useSession();
  const by = dash.documents_by_status;
  const toReview = (by.needs_review ?? 0) + (by.blocked ?? 0);
  const autoReady = by.auto_ready ?? 0;
  const approved = by.approved ?? 0;
  const problems = (by.failed ?? 0) + (by.password_required ?? 0) + (by.unsupported ?? 0);
  const items: NextItem[] = [];
  if (toReview && can('review'))
    items.push({
      n: toReview,
      text: `document${toReview === 1 ? '' : 's'} waiting for review`,
      detail: 'Compare the highlighted fields with the page, correct what is wrong, approve.',
      action: 'Start reviewing',
      route: { name: 'queue', status: ['needs_review', 'blocked'] },
      icon: 'eye',
    });
  if (autoReady && can('approve'))
    items.push({
      n: autoReady,
      text: 'auto-ready',
      detail: 'Read with high confidence and nothing flagged. Can be approved together.',
      action: 'Check and approve',
      route: { name: 'queue', status: ['auto_ready'] },
      icon: 'zap',
    });
  if (approved && can('export'))
    items.push({
      n: approved,
      text: 'approved, not yet exported',
      detail: 'Package them for TallyPrime import.',
      action: 'Export to Tally',
      route: { name: 'exports' },
      icon: 'export',
    });
  if (problems)
    items.push({
      n: problems,
      text: `file${problems === 1 ? '' : 's'} could not be read`,
      detail: 'Failed, password-protected or not a supported file.',
      action: 'See problems',
      route: { name: 'queue', status: ['failed', 'password_required', 'unsupported'] },
      icon: 'alert',
    });
  if (!items.length) {
    return (
      <section className="spotlight spotlight-calm" aria-label="Next up">
        <div className="spotlight-icon">
          <Icon name="check" size={26} strokeWidth={2.2} />
        </div>
        <div className="spotlight-body">
          <div className="spotlight-eyebrow">All caught up</div>
          <div className="spotlight-title">Nothing is waiting for you</div>
          <div className="spotlight-detail">New uploads appear here as soon as they have been read.</div>
        </div>
        {can('upload') ? (
          <Button variant="primary" className="btn-lg" disabled={readOnly} onClick={() => navigate({ name: 'batches' })}>
            <Icon name="upload" size={16} /> Upload invoices
          </Button>
        ) : null}
      </section>
    );
  }
  const [first, ...rest] = items;
  return (
    <section className="next-up" aria-labelledby="nu-title">
      <h2 id="nu-title" className="sr-only">
        Next up
      </h2>
      <div className="spotlight">
        <div className="spotlight-icon">
          <Icon name={first!.icon} size={26} />
        </div>
        <div className="spotlight-body">
          <div className="spotlight-eyebrow">Next up</div>
          <div className="spotlight-title">
            <span className="spotlight-n">{formatCount(first!.n)}</span> {first!.text}
          </div>
          <div className="spotlight-detail">{first!.detail}</div>
        </div>
        <Button
          variant="primary"
          className="btn-lg btn-on-dark"
          disabled={readOnly && first!.route.name === 'exports'}
          onClick={() => navigate(first!.route)}
        >
          {first!.action} <Icon name="arrowRight" size={16} />
        </Button>
      </div>
      {rest.length ? (
        <ul className="next-list">
          {rest.map((i) => (
            <li key={i.action}>
              <button
                type="button"
                className="next-item"
                disabled={readOnly && i.route.name === 'exports'}
                onClick={() => navigate(i.route)}
              >
                <span className="next-ico">
                  <Icon name={i.icon} size={17} />
                </span>
                <span className="next-text">
                  <strong>{formatCount(i.n)}</strong> {i.text}
                  <span className="small muted">{i.detail}</span>
                </span>
                <span className="next-go">
                  {i.action} <Icon name="arrowRight" size={14} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

interface Kpi {
  label: string;
  caption: string;
  statuses: DocumentStatus[];
  icon: IconName;
  tone: string;
}

const KPIS: Kpi[] = [
  { label: 'To review', caption: 'needs review or blocked', statuses: ['needs_review', 'blocked'], icon: 'eye', tone: 'warn' },
  { label: 'Auto-ready', caption: 'high confidence, nothing flagged', statuses: ['auto_ready'], icon: 'zap', tone: 'accent' },
  { label: 'Approved', caption: 'ready for the next export', statuses: ['approved'], icon: 'check', tone: 'ok' },
  { label: 'Exported', caption: 'in a Tally export', statuses: ['exported'], icon: 'export', tone: 'violet' },
];

function StageBar({ stages, total }: { stages: Stage[]; total: number }): ReactNode {
  const { navigate } = useSession();
  const shown = stages.filter((s) => s.n > 0);
  const pct = (n: number): string => `${Math.round((n / total) * 100)}%`;
  return (
    <div className="stagebar-wrap">
      <div
        className="stagebar"
        role="group"
        aria-label={`Where documents stand: ${shown.map((s) => `${s.label} ${s.n} (${pct(s.n)})`).join(', ')}`}
      >
        {shown.map((s) => (
          <button
            key={s.key}
            type="button"
            className={`stage-block series-${s.slot}`}
            style={{ flexGrow: s.n }}
            aria-label={`${s.label}: ${formatCount(s.n)} of ${formatCount(total)} (${pct(s.n)}). Open in the queue.`}
            onClick={() => navigate({ name: 'queue', status: s.statuses })}
          >
            {s.n / total >= 0.09 ? <span className="stage-pct">{pct(s.n)}</span> : null}
            <span className="stage-tip" role="tooltip">
              <strong>{s.label}</strong> {formatCount(s.n)} · {pct(s.n)}
            </span>
          </button>
        ))}
      </div>
      <ul className="legend">
        {stages.map((s) => (
          <li key={s.key} className={s.n ? '' : 'legend-zero'}>
            <span className={`swatch series-${s.slot}`} aria-hidden />
            <span className="legend-label">{s.label}</span>
            <span className="legend-n num">{formatCount(s.n)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function greeting(now: Date): string {
  const h = Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(now));
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

function todayLabel(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-IN', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).formatToParts(now);
  const get1 = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return `${get1('weekday')}, ${get1('day')}-${get1('month')}-${get1('year')}`;
}

export function DashboardScreen(): ReactNode {
  const { companyId, company, navigate, user, can, readOnly } = useSession();
  const dash = useLoad(
    () => get<Dashboard>('/api/dashboard', companyId ? { company_id: companyId } : undefined),
    [companyId],
  );
  const busy = (dash.data?.queue.queued ?? 0) + (dash.data?.queue.running ?? 0) > 0;
  useInterval(() => void dash.reload(), busy ? 5000 : 30000);
  const now = new Date();
  const by = dash.data?.documents_by_status ?? {};
  const split = stageSplit(by);
  const firstName = user.display_name.split(/\s+/)[0] ?? user.display_name;

  return (
    <div className="dash">
      <header className="hero">
        <div>
          <div className="eyebrow">{todayLabel(now)}</div>
          <h1 className="hero-title">
            {greeting(now)}, {firstName}
          </h1>
          <div className="hero-sub">
            <Icon name="building" size={15} /> {company ? company.name : 'All companies'}
          </div>
        </div>
        <div className="hero-actions">
          <Button onClick={() => void dash.reload()} aria-label="Refresh">
            <Icon name="refresh" size={16} className={dash.loading ? 'spin' : undefined} />
          </Button>
          {can('upload') ? (
            <Button variant="primary" disabled={readOnly} onClick={() => navigate({ name: 'batches' })}>
              <Icon name="upload" size={16} /> Upload invoices
            </Button>
          ) : null}
        </div>
      </header>
      <ErrorBox message={dash.error} onRetry={() => void dash.reload()} />
      {!dash.data && dash.loading ? <Loading /> : null}
      {dash.data ? (
        <>
          <NextUp dash={dash.data} />
          {dash.data.onboarding ? <GettingStarted onboarding={dash.data.onboarding} /> : null}

          <section className="kpis" aria-label="Documents by stage">
            {KPIS.map((k) => {
              const n = k.statuses.reduce((a, s) => a + (by[s] ?? 0), 0);
              return (
                <button key={k.label} type="button" className={`kpi kpi-${k.tone}`} onClick={() => navigate({ name: 'queue', status: k.statuses })}>
                  <span className="kpi-ico">
                    <Icon name={k.icon} size={18} />
                  </span>
                  <span className="kpi-n">{formatCount(n)}</span>
                  <span className="kpi-l">{k.label}</span>
                  <span className="kpi-c">{k.caption}</span>
                </button>
              );
            })}
          </section>

          <div className="dash-grid">
            <section className="card" aria-labelledby="st-title">
              <div className="card-head">
                <div>
                  <h2 id="st-title">Where documents stand</h2>
                  <div className="small muted">
                    {formatCount(split.total)} document{split.total === 1 ? '' : 's'}
                    {company ? ` for ${company.name.replace(/\.$/, '')}` : ''}. Click a part to open it.
                  </div>
                </div>
              </div>
              {split.total ? (
                <StageBar stages={split.stages} total={split.total} />
              ) : (
                <div className="empty-mini">No documents yet. Upload invoices to see them move through the stages.</div>
              )}
            </section>

            <section className="card" aria-labelledby="q-title">
              <div className="card-head">
                <h2 id="q-title">Processing</h2>
                <span className={`live ${busy ? 'live-on' : ''}`}>
                  <span className="live-dot" aria-hidden /> {busy ? 'Reading now' : 'Idle'}
                </span>
              </div>
              <div className="mini-stats">
                <div>
                  <span className="mini-n">{formatCount(dash.data.queue.queued)}</span>
                  <span className="mini-l">Waiting</span>
                </div>
                <div>
                  <span className="mini-n">{formatCount(dash.data.queue.running)}</span>
                  <span className="mini-l">Being read</span>
                </div>
                <div>
                  <span className={`mini-n${dash.data.queue.failed ? ' text-err' : ''}`}>{formatCount(dash.data.queue.failed)}</span>
                  <span className="mini-l">Failed jobs</span>
                </div>
              </div>
              <div className="mini-foot">
                <Icon name="clock" size={15} />
                {dash.data.average_processing_seconds
                  ? `About ${dash.data.average_processing_seconds.toFixed(1)} s per file on this server`
                  : 'No timing yet'}
              </div>
            </section>
          </div>

          <section className="card" aria-labelledby="rb-title">
            <div className="card-head">
              <h2 id="rb-title">Recent batches</h2>
              <Button small variant="ghost" onClick={() => navigate({ name: 'batches' })}>
                All batches <Icon name="arrowRight" size={14} />
              </Button>
            </div>
            {dash.data.recent_batches.length === 0 ? (
              <div className="empty-mini">
                No batches yet.{' '}
                <button type="button" className="link" onClick={() => navigate({ name: 'batches' })}>
                  Upload invoices
                </button>
              </div>
            ) : (
              <ul className="batch-list">
                {dash.data.recent_batches.map((b) => (
                  <li key={b.id}>
                    <button type="button" className="batch-row" onClick={() => navigate({ name: 'queue', batchId: b.id })}>
                      <span className="batch-ico">
                        <Icon name="layers" size={16} />
                      </span>
                      <span className="batch-name">{b.name}</span>
                      <span className={`pill pill-${b.status}`}>{b.status}</span>
                      <span className="batch-date small muted">{formatDateTime(b.created_at)}</span>
                      <Icon name="chevronRight" size={16} className="batch-go" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
