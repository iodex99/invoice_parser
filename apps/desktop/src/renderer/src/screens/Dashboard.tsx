import type { Dashboard, DocumentList, Onboarding, Permission } from '@invoice-parser/shared-types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { get } from '../api';
import { Icon, type IconName } from '../components/Icon';
import { MenuButton } from '../components/Menu';
import { Button, ErrorBox, Loading, PageHeader } from '../components/ui';
import { useInterval, useLoad } from '../hooks';
import { BATCH_STATUS_LABEL } from '../lib/batchList';
import { formatCount, formatDateTime } from '../lib/format';
import { parseQueueSort } from '../lib/queueFilter';
import { nextStep, stage, stageCounts, type NextStep, type StageCount, type StageKey } from '../lib/stages';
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
      label: 'Check and approve',
      hint: 'Compare the marked values with the page, correct anything wrong, then approve.',
      done: o.approved_or_exported > 0,
      perm: 'review',
      route: { name: 'queue', status: ['needs_review', 'blocked'] },
      action: 'Invoices',
      icon: 'eye',
    },
    {
      key: 'export',
      label: 'Export to Tally',
      hint: 'Approved invoices go into an Excel file that TallyPrime can import.',
      done: o.exports > 0,
      perm: 'export',
      route: { name: 'exports' },
      action: 'Export',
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

/** Setting up, as one line: the next step and how far it is. The whole list opens on request. */
function GettingStarted({ onboarding, main }: { onboarding: Onboarding; main: boolean }): ReactNode {
  const { can, user, navigate, readOnly } = useSession();
  const storeKey = `ip.checklist.hidden.${user.id}`;
  const [hidden, setHidden] = useState(() => window.localStorage.getItem(storeKey) === '1');
  const [all, setAll] = useState(false);
  const list = steps(onboarding).filter((s) => !s.perm || can(s.perm));
  const left = list.filter((s) => !s.done);
  if (hidden || left.length === 0) return null;
  const next = left[0]!;
  const done = list.length - left.length;
  return (
    <section className="card setup" aria-labelledby="gs-title">
      <div className="setup-line">
        <span className="step-mark" aria-hidden>
          <Icon name={next.icon} size={16} />
        </span>
        <div className="setup-text">
          <div id="gs-title" className="small muted">
            Getting started · {done} of {list.length} done
          </div>
          <div className="step-label">{next.label}</div>
          <div className="small muted">{next.hint}</div>
        </div>
        <Button variant={main ? 'primary' : 'secondary'} disabled={readOnly && next.key !== 'totp'} onClick={() => navigate(next.route)}>
          {next.action}
        </Button>
        <MenuButton
          label="More for getting started"
          items={[
            { label: all ? 'Show only the next step' : 'See all steps', onSelect: () => setAll((v) => !v) },
            {
              label: 'Hide this',
              onSelect: () => {
                window.localStorage.setItem(storeKey, '1');
                setHidden(true);
              },
            },
          ]}
        />
      </div>
      {all ? (
        <ol className="setup-all">
          {list.map((s) => (
            <li key={s.key} className={s.done ? 'step-done' : ''}>
              <Icon name={s.done ? 'check' : s.icon} size={15} />
              {s.done ? (
                <span>
                  {s.label}
                  <span className="sr-only"> (done)</span>
                </span>
              ) : (
                <button type="button" className="link" onClick={() => navigate(s.route)}>
                  {s.label}
                </button>
              )}
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

const NEXT_ICON: Record<NextStep['key'], IconName> = { check: 'eye', ready: 'check', approved: 'export', problems: 'alert' };

/** The one thing to do next. */
function NextUp({ next, reading }: { next: NextStep | null; reading: number }): ReactNode {
  const { can, navigate, readOnly, companyId } = useSession();
  const [opening, setOpening] = useState(false);
  // someone who has gone elsewhere while the list loads is not taken away from there
  const here = useRef<string | null>(null);
  useEffect(() => {
    here.current = companyId ?? '';
    return () => {
      here.current = null;
    };
  }, [companyId]);
  /** Straight to the first invoice, with the rest behind it; the list when there is none after all. */
  const startChecking = async (route: Route): Promise<void> => {
    setOpening(true);
    try {
      const { sort, order } = parseQueueSort(undefined);
      const from = companyId ?? '';
      const list = await get<DocumentList>('/api/documents', {
        company_id: companyId ?? '',
        status: stage('check').statuses,
        sort,
        order,
        limit: 100,
      });
      if (here.current !== from) return;
      // one a colleague has open is passed over, as "Next" does
      const free = list.items.find((d) => !d.locked_by) ?? list.items[0];
      navigate(free ? { name: 'review', docId: free.id, queue: list.items.map((d) => d.id) } : route);
    } catch {
      if (here.current !== null) navigate(route); // the list says what is wrong
    } finally {
      setOpening(false);
    }
  };
  if (!next) {
    return (
      <section className="spotlight spotlight-calm" aria-label="Next">
        <div className="spotlight-icon">
          <Icon name={reading ? 'clock' : 'check'} size={26} strokeWidth={2.2} />
        </div>
        <div className="spotlight-body">
          <div className="spotlight-title">
            {reading ? `Reading ${formatCount(reading)} ${reading === 1 ? 'file' : 'files'}` : 'Nothing is waiting for you'}
          </div>
          <div className="spotlight-detail">
            {reading ? 'You can carry on with other work; they show up here when read.' : 'Upload invoices, or drop files anywhere on this window.'}
          </div>
        </div>
        {can('upload') ? (
          <Button variant="primary" className="btn-lg" disabled={readOnly} onClick={() => navigate({ name: 'batches' })}>
            <Icon name="upload" size={16} /> Upload invoices
          </Button>
        ) : null}
      </section>
    );
  }
  return (
    <section className="spotlight" aria-label="Next">
      <div className="spotlight-icon">
        <Icon name={NEXT_ICON[next.key]} size={26} />
      </div>
      <div className="spotlight-body">
        <div className="spotlight-title">
          <span className="spotlight-n">{formatCount(next.n)}</span> {next.title}
        </div>
        <div className="spotlight-detail">{next.detail}</div>
      </div>
      <Button
        variant="primary"
        className="btn-lg btn-on-dark"
        busy={opening}
        onClick={() => (next.key === 'check' ? void startChecking(next.route) : navigate(next.route))}
      >
        {next.action} <Icon name="arrowRight" size={16} />
      </Button>
    </section>
  );
}

const MAIN: StageKey[] = ['reading', 'check', 'ready', 'approved', 'exported'];

/** Every invoice, on its way to Tally. Each part opens its list; what is off the way is named below, if there is any. */
function Flow({ stages, seconds }: { stages: StageCount[]; seconds: number | null }): ReactNode {
  const { navigate } = useSession();
  const open = (s: StageCount): void => void navigate({ name: 'queue', status: s.statuses });
  const off = stages.filter((s) => !MAIN.includes(s.key) && s.n > 0);
  return (
    <section className="card flow" aria-label="Where the invoices are">
      <ol className="flow-line">
        {stages
          .filter((s) => MAIN.includes(s.key))
          .map((s) => (
            <li key={s.key}>
              <button type="button" className={`flow-step flow-${s.key}${s.n ? '' : ' flow-zero'}`} onClick={() => open(s)}>
                <span className="flow-n num">{formatCount(s.n)}</span>
                <span className="flow-l">{s.label}</span>
                <span className="flow-c">
                  {s.key === 'reading' && s.n && seconds ? `about ${Math.max(1, Math.round(seconds))} s a file` : s.caption}
                </span>
              </button>
            </li>
          ))}
      </ol>
      {off.length ? (
        <p className="flow-off small muted">
          {off.map((s, i) => (
            <span key={s.key}>
              {i ? ' · ' : ''}
              <button type="button" className="link" onClick={() => open(s)}>
                {formatCount(s.n)} {s.label.toLowerCase()}
              </button>
            </span>
          ))}
        </p>
      ) : null}
    </section>
  );
}

function greeting(now: Date): string {
  const h = Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(now));
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

export function DashboardScreen(): ReactNode {
  const { companyId, company, navigate, user, can, readOnly } = useSession();
  const dash = useLoad(
    () => get<Dashboard>('/api/dashboard', companyId ? { company_id: companyId } : undefined),
    [companyId],
  );
  const { reload } = dash;
  const working = (dash.data?.queue.queued ?? 0) + (dash.data?.queue.running ?? 0) > 0;
  useInterval(() => void reload(), working ? 5000 : 30000);
  // coming back to the window shows how things stand now, so there is no refresh button to press
  useEffect(() => {
    const again = (): void => void reload();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [reload]);
  const by = dash.data?.documents_by_status ?? {};
  const stages = stageCounts(by);
  const total = stages.reduce((n, s) => n + s.n, 0);
  const next = nextStep(by, can);
  const firstName = user.display_name.split(/\s+/)[0] ?? user.display_name;

  return (
    <div className="dash">
      <PageHeader
        title={`${greeting(new Date())}, ${firstName}`}
        sub={company ? company.name : 'All companies'}
        actions={
          // with nothing waiting, the card below has the same button
          can('upload') && next ? (
            <Button disabled={readOnly} onClick={() => navigate({ name: 'batches' })}>
              <Icon name="upload" size={16} /> Upload invoices
            </Button>
          ) : null
        }
      />
      <ErrorBox message={dash.error} onRetry={() => void reload()} />
      {!dash.data && dash.loading ? <Loading /> : null}
      {dash.data ? (
        <>
          <NextUp next={next} reading={stages[0]!.n} />
          {dash.data.onboarding ? <GettingStarted onboarding={dash.data.onboarding} main={!next && !total} /> : null}
          {total ? <Flow stages={stages} seconds={dash.data.average_processing_seconds} /> : null}
          {dash.data.recent_batches.length ? (
            <section className="card" aria-labelledby="rb-title">
              <div className="card-head">
                <h2 id="rb-title">Recent uploads</h2>
                <Button small variant="ghost" onClick={() => navigate({ name: 'batches' })}>
                  See all
                </Button>
              </div>
              <ul className="batch-list">
                {dash.data.recent_batches.map((b) => (
                  <li key={b.id}>
                    <button type="button" className="batch-row" onClick={() => navigate({ name: 'queue', batchId: b.id })}>
                      <span className="batch-name">{b.name}</span>
                      {b.status === 'paused' || b.status === 'cancelled' ? (
                        <span className={`pill pill-${b.status}`}>{BATCH_STATUS_LABEL[b.status]}</span>
                      ) : null}
                      <span className="batch-date small muted">{formatDateTime(b.created_at)}</span>
                      <Icon name="chevronRight" size={16} className="batch-go" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
