import type {
  AuditEntry,
  AuditVerify,
  BackupList,
  License,
  LicenseState,
  Privacy,
  UpdatesInfo,
} from '@invoice-parser/shared-types';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { Button, Empty, ErrorBox, Loading, Notice, PageHeader, SelectField, TextField } from '../components/ui';
import { ACTION_GROUPS, actionLabel, describeDetails } from '../lib/audit';
import { useLoad } from '../hooks';
import { formatBytes, formatDate, formatDateTime } from '../lib/format';
import { useSession } from '../state/session';

// ------------------------------------------------------------------------------------------ audit
const AUDIT_PAGE = 100;

export function AuditScreen(): ReactNode {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [action, setAction] = useState('');
  const [applied, setApplied] = useState('');
  const [more, setMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [verify, setVerify] = useState<AuditVerify | null>(null);
  const [verifying, setVerifying] = useState(false);

  const load = async (before: number | null, filter: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const page = await get<AuditEntry[]>('/api/audit', {
        limit: AUDIT_PAGE,
        ...(before ? { before_id: before } : {}),
        ...(filter ? { action: filter } : {}),
      });
      setRows((r) => (before ? [...r, ...page] : page));
      setMore(page.length === AUDIT_PAGE);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useLoad(() => load(null, applied), [applied]);

  const runVerify = async (): Promise<void> => {
    setVerifying(true);
    try {
      setVerify(await get<AuditVerify>('/api/audit/verify'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Audit log"
        sub="Every sign-in, change, decision and export, chained so that tampering is detectable."
        actions={
          <Button busy={verifying} onClick={() => void runVerify()}>
            Verify chain
          </Button>
        }
      />
      {verify ? (
        verify.intact ? (
          <Notice kind="success">The audit chain is intact: no entry has been changed or removed.</Notice>
        ) : (
          <Notice kind="error">
            The audit chain is broken at entry #{verify.first_broken_id}. Entries from there on may have been altered.
            Report this to the Firm Admin.
          </Notice>
        )
      ) : null}
      <div className="row gap end">
        <SelectField
          label="Show"
          value={ACTION_GROUPS.some((g) => g.prefix === applied) ? applied : ''}
          onChange={(v) => {
            setAction(v);
            setApplied(v);
          }}
          options={ACTION_GROUPS.map((g) => ({ value: g.prefix, label: g.label }))}
        />
        <form
          className="row gap end"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(action.trim());
          }}
        >
          <TextField label="Or action code starts with" value={action} onChange={setAction} placeholder="e.g. document.approved"
            maxLength={64} />
          <Button type="submit">Filter</Button>
        </form>
      </div>
      <ErrorBox message={error} />
      {rows.length === 0 && loading ? <Loading /> : null}
      {rows.length === 0 && !loading ? <Empty>No entries.</Empty> : null}
      {rows.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>When</th>
              <th>User</th>
              <th>Action</th>
              <th>Entity</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="muted">{r.id}</td>
                <td className="nowrap">{formatDateTime(r.ts)}</td>
                <td>{r.user ?? '—'}</td>
                <td title={r.action}>{actionLabel(r.action)}</td>
                <td className="small">
                  {r.entity ?? ''} {r.entity_id ? <span className="mono muted">{r.entity_id.slice(0, 8)}</span> : null}
                </td>
                <td className="small break" title={r.details ? JSON.stringify(r.details) : undefined}>
                  {describeDetails(r.details)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {more && rows.length ? (
        <Button busy={loading} onClick={() => void load(rows[rows.length - 1]!.id, applied)}>
          Load older entries
        </Button>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ backups
export function BackupsScreen(): ReactNode {
  const { readOnly, notify } = useSession();
  const list = useLoad(() => get<BackupList>('/api/backups'), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await post('/api/backups');
      notify('Backup created.', 'success');
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const d = list.data;
  return (
    <div>
      <PageHeader
        title="Backups"
        actions={
          <Button variant="primary" busy={busy} disabled={readOnly} onClick={() => void create()}>
            Back up now
          </Button>
        }
      />
      <ErrorBox message={error ?? list.error} />
      {!d && list.loading ? <Loading /> : null}
      {d ? (
        <>
          <section className="card">
            <dl className="kv">
              <dt>Folder on the server</dt>
              <dd className="mono break">{d.folder}</dd>
              <dt>Automatic backups</dt>
              <dd>
                {d.automatic_every_hours > 0
                  ? `Every ${d.automatic_every_hours} hours, keeping the last ${d.keep_automatic}`
                  : 'Off'}
              </dd>
            </dl>
            <p className="small muted">
              Copy this folder to an external drive or another machine regularly; a backup on the same disk does not
              protect against disk failure.
            </p>
          </section>
          {d.backups.length === 0 ? (
            <Empty>No backups yet.</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Created</th>
                  <th className="right">Size</th>
                  <th className="right">Files</th>
                  <th>Schema</th>
                </tr>
              </thead>
              <tbody>
                {d.backups.map((b) => (
                  <tr key={b.name}>
                    <td className="mono small">{b.name}</td>
                    <td>{formatDateTime(b.created_at)}</td>
                    <td className="right">{formatBytes(b.size_bytes)}</td>
                    <td className="right">{b.files}</td>
                    <td className="mono small">{b.schema_revision ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ licence
const STATE_TEXT: Record<LicenseState, { label: string; kind: 'success' | 'warning' | 'error' }> = {
  active: { label: 'Active', kind: 'success' },
  grace: { label: 'Grace period', kind: 'warning' },
  expired: { label: 'Expired', kind: 'error' },
  suspended: { label: 'Suspended', kind: 'error' },
  unlicensed: { label: 'Not activated', kind: 'error' },
  invalid: { label: 'Invalid', kind: 'error' },
  clock_error: { label: 'Clock problem', kind: 'error' },
  not_yet_valid: { label: 'Not yet valid', kind: 'error' },
};

export function LicenseScreen(): ReactNode {
  const { can, reloadLicense, notify } = useSession();
  const lic = useLoad(() => get<License>('/api/license'), []);
  const manage = can('manage_settings');
  const updates = useLoad(() => get<UpdatesInfo>('/api/updates'), [], manage);
  const [key, setKey] = useState('');
  const [token, setToken] = useState('');
  const [how, setHow] = useState<'online' | 'offline'>('online');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tokenId = useId();

  const act = async (what: string, fn: () => Promise<License | UpdatesInfo>, done: string): Promise<void> => {
    setBusy(what);
    setError(null);
    try {
      const r = await fn();
      if ('state' in r) lic.setData(r);
      else updates.setData(r);
      notify(done, 'success');
      await reloadLicense();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const l = lic.data;
  const st = l ? STATE_TEXT[l.state] ?? { label: l.state, kind: 'warning' as const } : null;
  return (
    <div>
      <PageHeader title="Licence" />
      <ErrorBox message={error ?? lic.error} />
      {!l && lic.loading ? <Loading /> : null}
      {l && st ? (
        <section className="card">
          <Notice kind={st.kind}>
            <strong>{st.label}.</strong> {l.message ?? ''} {l.read_only ? 'The app is read-only until this is fixed.' : ''}
          </Notice>
          {l.state === 'clock_error' ? (
            <p className="small">The server’s date and time look wrong. Correct the Windows clock on the server, then refresh.</p>
          ) : null}
          <dl className="kv">
            <dt>Firm</dt>
            <dd>{l.firm_name ?? '—'}</dd>
            <dt>Plan</dt>
            <dd>{l.plan ?? '—'}</dd>
            <dt>Seats</dt>
            <dd>{l.seats ?? '—'}</dd>
            <dt>Valid until</dt>
            <dd>{formatDate(l.valid_until)}</dd>
            <dt>Grace until</dt>
            <dd>{formatDate(l.grace_until)}</dd>
            <dt>Last renewal check</dt>
            <dd>
              {formatDateTime(l.last_refresh_at)}
              {l.last_refresh_error ? <span className="hint-error"> — {l.last_refresh_error}</span> : null}
            </dd>
            <dt>Installation ID</dt>
            <dd className="mono select-all">{l.installation_id ?? '—'}</dd>
          </dl>
          {manage ? (
            <Button busy={busy === 'refresh'} onClick={() => void act('refresh', () => post<License>('/api/license/refresh'), 'Licence checked.')}>
              Check renewal now
            </Button>
          ) : (
            <p className="small muted">Only a Firm Admin can activate or renew the licence.</p>
          )}
        </section>
      ) : null}
      {manage ? (
        <details className="card lm-fold licence-activate" open={!l || l.state !== 'active'}>
          <summary>
            <span className="lm-fold-title">
              {l?.state === 'active' ? 'Change or renew the licence' : 'Activate the licence'}
            </span>
          </summary>
          <div className="lm-fold-body stack">
            <div className="segmented" role="group" aria-label="How to activate">
              <button type="button" className={how === 'online' ? 'on' : ''} aria-pressed={how === 'online'}
                onClick={() => setHow('online')}>
                With internet (licence key)
              </button>
              <button type="button" className={how === 'offline' ? 'on' : ''} aria-pressed={how === 'offline'}
                onClick={() => setHow('offline')}>
                Without internet (licence file)
              </button>
            </div>
            {how === 'online' ? (
              <form
                className="stack"
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  void act('activate', () => post<License>('/api/license/activate', { license_key: key.trim() }), 'Licence activated.');
                }}
              >
                <p className="small muted">
                  Sends only the licence key, the random installation ID, the app version and the seat count in use.
                </p>
                <TextField label="Licence key" value={key} onChange={(v) => setKey(v.toUpperCase())} required maxLength={64}
                  autoComplete="off" placeholder="XXXX-XXXX-XXXX-XXXX" />
                <div>
                  <Button type="submit" variant="primary" busy={busy === 'activate'} disabled={key.trim().length < 10}>
                    Activate
                  </Button>
                </div>
              </form>
            ) : (
              <form
                className="stack"
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  void act('import', () => post<License>('/api/license/import', { token: token.trim() }), 'Licence file imported.');
                }}
              >
                <p className="small muted">
                  For a server without internet: paste the licence file text you received from Off Manual (quote the
                  installation ID{l?.installation_id ? <> <span className="mono select-all">{l.installation_id}</span></> : ' above'} when
                  requesting it).
                </p>
                <label className="label" htmlFor={tokenId}>
                  Licence file contents
                </label>
                <textarea id={tokenId} className="input mono" rows={6} value={token} spellCheck={false}
                  onChange={(e) => setToken(e.target.value)} />
                <div>
                  <Button type="submit" variant="primary" busy={busy === 'import'} disabled={token.trim().length < 20}>
                    Import
                  </Button>
                </div>
              </form>
            )}
          </div>
        </details>
      ) : null}
      {manage ? (
        <section className="card" aria-labelledby="upd-h">
          <h2 id="upd-h">Updates</h2>
          <p className="small muted">
            Updates are downloaded, verified and installed by the server agent, never by this app.
          </p>
          {updates.data ? (
            <dl className="kv">
              <dt>Current version</dt>
              <dd>{updates.data.current_version}</dd>
              <dt>Available</dt>
              <dd>{updates.data.update?.version ? String(updates.data.update.version) : 'None'}</dd>
              <dt>Last check</dt>
              <dd>
                {formatDateTime(updates.data.last_check_at)}
                {updates.data.last_error ? <span className="hint-error"> — {updates.data.last_error}</span> : null}
              </dd>
            </dl>
          ) : (
            <ErrorBox message={updates.error} />
          )}
          <Button busy={busy === 'updates'} onClick={() => void act('updates', () => post<UpdatesInfo>('/api/updates/check'), 'Update check finished.')}>
            Check for updates
          </Button>
        </section>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ privacy
export function PrivacyScreen(): ReactNode {
  const p = useLoad(() => get<Privacy>('/api/privacy'), []);
  const d = p.data;
  return (
    <div>
      <PageHeader title="Privacy & security" sub="What this installation keeps, and what (if anything) leaves it." />
      <ErrorBox message={p.error} onRetry={() => void p.reload()} />
      {!d && p.loading ? <Loading /> : null}
      {d ? (
        <>
          <div className="grid-3">
            <section className="card stat-card">
              <h2>Telemetry</h2>
              <p>{d.telemetry}</p>
            </section>
            <section className="card stat-card">
              <h2>Cloud AI / OCR</h2>
              <p>{d.ai_services}</p>
            </section>
            <section className="card stat-card">
              <h2>Processing</h2>
              <p>{d.processing}</p>
            </section>
          </div>
          <section className="card">
            <h2>Where your data is</h2>
            <dl className="kv">
              <dt>Data folder</dt>
              <dd className="mono break">{d.data_location}</dd>
              <dt>Database</dt>
              <dd>{d.database}</dd>
              <dt>Service address</dt>
              <dd className="mono">{d.api_bind_address} (this computer only)</dd>
              <dt>This desktop app</dt>
              <dd>Talks only to the local service. No update, crash or usage reports are sent from the app.</dd>
            </dl>
          </section>
          <section className="card">
            <h2>Retention and deletion</h2>
            <dl className="kv">
              <dt>Policy</dt>
              <dd>{d.retention.policy}</dd>
              <dt>Backups</dt>
              <dd>{d.retention.backups}</dd>
              <dt>Deleting one document</dt>
              <dd>A Firm Admin can delete any document from the review screen, with a reason. It is recorded in the audit log without its contents.</dd>
            </dl>
          </section>
          <section className="card">
            <h2>Outbound connections ({d.outbound_endpoints.length})</h2>
            {d.outbound_endpoints.map((e) => (
              <div key={e.purpose} className="endpoint">
                <h3>{e.purpose}</h3>
                <div className="mono small">{e.url ?? 'Not configured (nothing is sent)'}</div>
                <div className="grid-2">
                  <div>
                    <strong className="small">Sends</strong>
                    <ul className="compact-list small">
                      {e.sends.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                  </div>
                  <div>
                    <strong className="small">Never sends</strong>
                    <ul className="compact-list small">
                      {e.never_sends.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            ))}
          </section>
        </>
      ) : null}
    </div>
  );
}
