import type {
  AuditEntry,
  AuditVerify,
  BackupInfo,
  BackupList,
  License,
  LicenseSeats,
  LicenseState,
  Privacy,
  UpdatesInfo,
} from '@invoice-parser/shared-types';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, get, post } from '../api';
import { DateField } from '../components/DateField';
import {
  Button,
  Empty,
  ErrorBox,
  Loading,
  Notice,
  PageHeader,
  PromptDialog,
  SortHeading,
  TextField,
} from '../components/ui';
import { ACTION_GROUPS, actionLabel, describeDetails } from '../lib/audit';
import {
  BACKUP_SORTS,
  CREATED_FILTERS,
  DEFAULT_BACKUP_FILTER,
  KIND_FILTERS,
  KIND_LABEL,
  backupSortFrom,
  backupSortValue,
  filterBackups,
  isBackupFiltered,
  kindCounts,
  kindOf,
  toggleBackupSort,
  type BackupFilter,
  type BackupSortColumn,
  type CreatedFilter,
} from '../lib/backupList';
import {
  AUDIT_ORDERS,
  AUDIT_PERIODS,
  DEFAULT_AUDIT_FILTER,
  auditQuery,
  isAuditFiltered,
  type AuditFilter,
  type AuditOrder,
  type AuditPeriod,
} from '../lib/auditFilter';
import { useLoad } from '../hooks';
import { formatBytes, formatDateTime } from '../lib/format';
import {
  DEFAULT_SEAT_FILTER,
  SEAT_FILTERS,
  SEAT_LABEL,
  SEAT_SORTS,
  clientName,
  filterSeats,
  isSeatFiltered,
  roleName,
  seatCounts,
  seatSortFrom,
  seatSortValue,
  toggleSeatSort,
  type SeatFilter,
  type SeatRole,
  type SeatSortColumn,
} from '../lib/seatList';
import {
  MAX_LICENCE_FILE_BYTES,
  authenticodeText,
  formatDateIST,
  licenceEndText,
  licenceFromFileText,
  updatesUntilText,
  updateView,
} from '../lib/updates';
import { ariaSort } from '../lib/userList';
import { useSession } from '../state/session';

// ------------------------------------------------------------------------------------------ audit
const AUDIT_PAGE = 100;

/** Search, area, person, period and order. The service filters the whole log, not only the entries shown. */
function AuditFilters({
  filter,
  onChange,
  people,
  dateError,
}: {
  filter: AuditFilter;
  onChange: (f: AuditFilter) => void;
  people: string[];
  dateError: string | null;
}): ReactNode {
  const set = (part: Partial<AuditFilter>): void => onChange({ ...filter, ...part });
  return (
    <>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="audit-search" className="sr-only">
            Search the audit log
          </label>
          <input
            id="audit-search"
            className="input"
            type="search"
            placeholder="Search names, reasons, actions or ids"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
        <label className="sort">
          <span className="muted small">Area</span>
          <select className="input" value={filter.area} onChange={(e) => set({ area: e.target.value })}>
            {ACTION_GROUPS.map((g) => (
              <option key={g.prefix} value={g.prefix}>
                {g.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Person</span>
          <select className="input" value={filter.user} onChange={(e) => set({ user: e.target.value })}>
            <option value="">Anyone</option>
            {people.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">When</span>
          <select className="input" value={filter.period} onChange={(e) => set({ period: e.target.value as AuditPeriod })}>
            {AUDIT_PERIODS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={filter.order} onChange={(e) => set({ order: e.target.value as AuditOrder })}>
            {AUDIT_ORDERS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {filter.period === 'dates' ? (
        <div className="row gap end wrap audit-dates">
          <DateField label="From" value={filter.from} onChange={(v) => set({ from: v })} />
          <DateField label="To" value={filter.to} onChange={(v) => set({ to: v })} />
        </div>
      ) : null}
      <ErrorBox message={dateError} />
      {isAuditFiltered(filter) ? (
        <p className="small muted" role="status">
          Showing entries that match these filters ·{' '}
          <button type="button" className="link" onClick={() => onChange({ ...DEFAULT_AUDIT_FILTER, order: filter.order })}>
            Clear filters
          </button>
        </p>
      ) : null}
    </>
  );
}

export function AuditScreen(): ReactNode {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [filter, setFilter] = useState<AuditFilter>(DEFAULT_AUDIT_FILTER);
  // typing waits a moment before asking the service; the other filters apply at once
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setQ(filter.q), 300);
    return () => window.clearTimeout(t);
  }, [filter.q]);
  const asked = useMemo(() => auditQuery({ ...filter, q }), [filter, q]);
  const query = 'query' in asked ? asked.query : null;
  const key = JSON.stringify(query);
  const [more, setMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [verify, setVerify] = useState<AuditVerify | null>(null);
  const [verifying, setVerifying] = useState(false);
  const people = useLoad(() => get<string[]>('/api/audit/people'), []);
  const latest = useRef(0);

  const load = async (cursor: number | null): Promise<void> => {
    if (!query) return;
    const ask = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const page = await get<AuditEntry[]>('/api/audit', {
        limit: AUDIT_PAGE,
        ...query,
        ...(cursor ? (query.order === 'oldest' ? { after_id: cursor } : { before_id: cursor }) : {}),
      });
      if (ask !== latest.current) return; // a newer filter has been asked for since
      setRows((r) => (cursor ? [...r, ...page] : page));
      setMore(page.length === AUDIT_PAGE);
    } catch (e) {
      if (ask === latest.current) setError(errorMessage(e));
    } finally {
      if (ask === latest.current) setLoading(false);
    }
  };

  // ``key`` stands for the query: a new filter starts again from the first page
  useEffect(() => void load(null), [key]);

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

  const oldest = filter.order === 'oldest';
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
      <AuditFilters
        filter={filter}
        onChange={setFilter}
        people={people.data ?? []}
        dateError={'error' in asked ? asked.error : null}
      />
      <ErrorBox message={error} />
      {rows.length === 0 && loading ? <Loading /> : null}
      {rows.length === 0 && !loading && query ? (
        isAuditFiltered(filter) ? (
          <Empty>
            No entries match these filters.{' '}
            <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_AUDIT_FILTER, order: filter.order })}>
              Clear filters
            </button>
          </Empty>
        ) : (
          <Empty>No entries.</Empty>
        )
      ) : null}
      {rows.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <SortHeading
                label="When"
                state={oldest ? 'ascending' : 'descending'}
                onSort={() => setFilter((f) => ({ ...f, order: oldest ? 'newest' : 'oldest' }))}
              />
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
        <Button busy={loading} onClick={() => void load(rows[rows.length - 1]!.id)}>
          {oldest ? 'Load later entries' : 'Load older entries'}
        </Button>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ backups
/** Search, how it was made, when and sort, with chips that count within the other filters. */
function BackupFilters({
  filter,
  onChange,
  backups,
  shown,
}: {
  filter: BackupFilter;
  onChange: (f: BackupFilter) => void;
  backups: BackupInfo[];
  shown: number;
}): ReactNode {
  const counts = kindCounts(backups, filter);
  const set = (part: Partial<BackupFilter>): void => onChange({ ...filter, ...part });
  const current = backupSortValue(filter.sort);
  return (
    <>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="backup-search" className="sr-only">
            Search backups
          </label>
          <input
            id="backup-search"
            className="input"
            type="search"
            placeholder="Search name or date, e.g. 14-12-2026"
            value={filter.q}
            maxLength={100}
            onChange={(e) => set({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') set({ q: '' });
            }}
          />
        </div>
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
          <select className="input" value={current} onChange={(e) => set({ sort: backupSortFrom(e.target.value) })}>
            {BACKUP_SORTS.find((o) => o.value === current) ? null : <option value={current}>Column order</option>}
            {BACKUP_SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips user-chips" role="group" aria-label="Filter by how the backup was made">
        {KIND_FILTERS.map((k) => {
          const on = filter.kind === k.value;
          return (
            <button
              key={k.value}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              title={k.title}
              onClick={() => set({ kind: k.value })}
            >
              {k.label}
              <span className="chip-n">{counts[k.value]}</span>
            </button>
          );
        })}
        {isBackupFiltered(filter) ? (
          <span className="user-shown muted small" role="status">
            Showing {shown} of {backups.length}
            {' · '}
            <button type="button" className="link" onClick={() => onChange({ ...DEFAULT_BACKUP_FILTER, sort: filter.sort })}>
              Clear filters
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

export function BackupsScreen(): ReactNode {
  const { readOnly, notify } = useSession();
  const list = useLoad(() => get<BackupList>('/api/backups'), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<BackupFilter>(DEFAULT_BACKUP_FILTER);
  const shown = useMemo(() => filterBackups(list.data?.backups ?? [], filter), [list.data, filter]);
  const heading = (label: string, by: BackupSortColumn, className?: string): ReactNode => (
    <SortHeading
      label={label}
      className={className}
      state={ariaSort(filter.sort, by)}
      onSort={() => setFilter((f) => ({ ...f, sort: toggleBackupSort(f.sort, by) }))}
    />
  );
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
          {d.backups.length === 0 ? <Empty>No backups yet.</Empty> : null}
          {d.backups.length > 0 ? (
            <BackupFilters filter={filter} onChange={setFilter} backups={d.backups} shown={shown.length} />
          ) : null}
          {d.backups.length > 0 && shown.length === 0 ? (
            <Empty>
              No backup matches these filters.{' '}
              <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_BACKUP_FILTER, sort: filter.sort })}>
                Clear filters
              </button>
            </Empty>
          ) : null}
          {shown.length > 0 ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Made</th>
                  {heading('Created', 'created')}
                  {heading('Size', 'size', 'right')}
                  {heading('Files', 'files', 'right')}
                  <th>Schema</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((b) => (
                  <tr key={b.name}>
                    <td className="mono small">{b.name}</td>
                    <td>{KIND_LABEL[kindOf(b.name)]}</td>
                    <td>{formatDateTime(b.created_at)}</td>
                    <td className="right">{formatBytes(b.size_bytes)}</td>
                    <td className="right">{b.files}</td>
                    <td className="mono small">{b.schema_revision ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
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

/** Who holds a licensed seat now: the same rule sign-in enforces when the seats run out. Firm Admin only. */
function SeatList({ seats: licensed }: { seats: number | null | undefined }): ReactNode {
  const data = useLoad(() => get<LicenseSeats>('/api/license/seats'), []);
  const [filter, setFilter] = useState<SeatFilter>(DEFAULT_SEAT_FILTER);
  const set = (part: Partial<SeatFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const people = data.data?.people ?? [];
  const shown = useMemo(() => filterSeats(people, filter), [people, filter]);
  const counts = seatCounts(people, filter);
  const current = seatSortValue(filter.sort);
  const limit = data.data?.seats ?? licensed ?? null;
  const heading = (label: string, by: SeatSortColumn, className?: string): ReactNode => (
    <SortHeading
      label={label}
      className={className}
      state={ariaSort(filter.sort, by)}
      onSort={() => set({ sort: toggleSeatSort(filter.sort, by) })}
    />
  );
  return (
    <section className="card" aria-labelledby="seats-h">
      <div className="row gap between wrap">
        <h2 id="seats-h">Who is using the seats</h2>
        <Button small busy={data.loading && !!data.data} onClick={() => void data.reload()}>
          Refresh
        </Button>
      </div>
      {data.data ? (
        <p className="small muted">
          <strong className="seat-count">
            {limit != null ? `${data.data.in_use} of ${limit} seats in use` : `${data.data.in_use} in use; this licence has no seat limit`}
          </strong>
          . A seat is held by anyone who used the app in the last {data.data.idle_minutes} minutes. Someone idle longer
          holds none until they are active again; signing out frees a seat at once.
        </p>
      ) : null}
      <ErrorBox message={data.error} onRetry={() => void data.reload()} />
      {!data.data && data.loading ? <Loading /> : null}
      {people.length ? (
        <>
          <div className="queue-tools user-tools">
            <div className="search">
              <label htmlFor="seat-search" className="sr-only">
                Search people
              </label>
              <input
                id="seat-search"
                className="input"
                type="search"
                placeholder="Search name, username or device"
                value={filter.q}
                maxLength={100}
                onChange={(e) => set({ q: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') set({ q: '' });
                }}
              />
            </div>
            <label className="sort">
              <span className="muted small">Role</span>
              <select className="input" value={filter.role} onChange={(e) => set({ role: e.target.value as SeatRole })}>
                <option value="all">Everyone</option>
                <option value="user">Users</option>
                <option value="firm_admin">Firm Admins</option>
              </select>
            </label>
            <label className="sort">
              <span className="muted small">Sort</span>
              <select className="input" value={current} onChange={(e) => set({ sort: seatSortFrom(e.target.value) })}>
                {SEAT_SORTS.find((o) => o.value === current) ? null : <option value={current}>Column order</option>}
                {SEAT_SORTS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="chips user-chips" role="group" aria-label="Seat">
            {SEAT_FILTERS.map((c) => {
              const on = filter.seat === c.value;
              return (
                <button
                  key={c.value}
                  type="button"
                  className={`chip${on ? ' chip-on' : ''}`}
                  aria-pressed={on}
                  title={c.title}
                  onClick={() => set({ seat: c.value })}
                >
                  {c.label}
                  <span className="chip-n">{counts[c.value]}</span>
                </button>
              );
            })}
            {isSeatFiltered(filter) ? (
              <span className="user-shown muted small" role="status">
                Showing {shown.length} of {people.length}
                {' · '}
                <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_SEAT_FILTER, sort: filter.sort })}>
                  Clear filters
                </button>
              </span>
            ) : null}
          </div>
        </>
      ) : null}
      {people.length && !shown.length ? (
        <Empty>
          Nobody matches these filters.{' '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_SEAT_FILTER, sort: filter.sort })}>
            Clear filters
          </button>
        </Empty>
      ) : null}
      {shown.length ? (
        <table className="table">
          <thead>
            <tr>
              {heading('Name', 'name')}
              {heading('Role', 'role')}
              {heading('Seat', 'seat')}
              {heading('Last active', 'active')}
              {heading('Signed in since', 'since')}
              <th>Where</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id} className={p.active ? undefined : 'row-muted'}>
                <td>
                  {p.display_name} <span className="muted small">{p.username}</span>
                </td>
                <td>{roleName(p.role)}</td>
                <td>
                  <span className={`badge seat-${p.seat}`}>{SEAT_LABEL[p.seat]}</span>
                  {!p.active ? <span className="badge">Switched off</span> : null}
                </td>
                <td className="nowrap">{p.last_active_at ? formatDateTime(p.last_active_at) : 'Never'}</td>
                <td className="nowrap">{p.signed_in_at ? formatDateTime(p.signed_in_at) : '—'}</td>
                <td className="small">
                  {p.clients.length ? p.clients.map(clientName).join(', ') : '—'}
                  {p.sign_ins > 1 ? <span className="muted"> ({p.sign_ins} sign-ins)</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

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
  const [confirmInstall, setConfirmInstall] = useState<string | null>(null);
  // the version being installed, and the task's report as it was before (an earlier attempt's result is not this one's)
  const [installing, setInstalling] = useState<{ version: string; before: string } | null>(null);
  const tokenId = useId();
  const fileId = useId();
  const fileRef = useRef<HTMLInputElement>(null);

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

  /** Offline activation from a licence file (.ipl): read here, sent as text through the same import as pasting. */
  const importFile = async (file: File | undefined): Promise<void> => {
    if (fileRef.current) fileRef.current.value = ''; // choosing the same file again still triggers a change
    if (!file) return;
    if (file.size > MAX_LICENCE_FILE_BYTES) {
      setError('This file is too large to be a licence file.');
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setError('The licence file could not be read.');
      return;
    }
    const got = licenceFromFileText(text);
    if ('error' in got) {
      setError(got.error);
      return;
    }
    setToken(got.token);
    await act('import', () => post<License>('/api/license/import', { token: got.token }), 'Licence file imported.');
  };

  const install = async (version: string): Promise<void> => {
    setError(null);
    try {
      const r = await post<UpdatesInfo>('/api/updates/install', { version });
      updates.setData(r);
      setInstalling({ version, before: JSON.stringify(r.apply ?? null) });
      notify(`Installing version ${version}. The server's services restart when it is done.`, 'success');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setConfirmInstall(null);
    }
  };

  // While the update task works (and the service restarts), check its report every few seconds. Errors are expected
  // while the service is down and are not shown.
  const setUpdates = updates.setData;
  const applied = updates.data?.apply ?? null;
  const appliedKey = JSON.stringify(applied);
  const finished =
    !!installing &&
    appliedKey !== installing.before &&
    applied?.version === installing.version &&
    (applied.status === 'installed' || applied.status === 'failed');
  useEffect(() => {
    if (!installing) return undefined;
    if (finished) {
      setInstalling(null);
      return undefined;
    }
    const t = window.setInterval(() => {
      get<UpdatesInfo>('/api/updates').then(setUpdates, () => undefined);
    }, 5000);
    return () => window.clearInterval(t);
  }, [installing, finished, setUpdates]);

  const l = lic.data;
  const st = l ? STATE_TEXT[l.state] ?? { label: l.state, kind: 'warning' as const } : null;
  const licensed = !!l && l.state !== 'unlicensed' && l.state !== 'invalid';
  const uv = updateView(updates.data);
  const rel = updates.data?.update ?? null;
  const sig = authenticodeText(rel?.authenticode);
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
            <dd>{licenceEndText(l.valid_until, licensed)}</dd>
            {l.valid_until ? (
              <>
                <dt>Grace until</dt>
                <dd>{formatDateIST(l.grace_until)}</dd>
              </>
            ) : null}
            {l.updates_until !== undefined && licensed ? (
              <>
                <dt>Updates</dt>
                <dd>{updatesUntilText(l.updates_until) ?? 'All updates included'}</dd>
              </>
            ) : null}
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
      {manage && l ? <SeatList seats={l.seats} /> : null}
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
                  For a server without internet: choose the licence file (.ipl) you received from Off Manual, or paste
                  its text (quote the installation
                  ID{l?.installation_id ? <> <span className="mono select-all">{l.installation_id}</span></> : ' above'} when
                  requesting it).
                </p>
                <div>
                  <label className="label" htmlFor={fileId}>
                    Licence file
                  </label>
                  <input
                    ref={fileRef}
                    id={fileId}
                    className="input"
                    type="file"
                    accept=".ipl,.txt,text/plain"
                    disabled={busy === 'import'}
                    onChange={(e) => void importFile(e.target.files?.[0])}
                  />
                </div>
                <label className="label" htmlFor={tokenId}>
                  Or paste the licence file contents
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
            The server's agent downloads updates and checks them against Off Manual's signature. Installing one runs on
            the server, never in this app.
          </p>
          {uv.required && uv.requiredText ? <Notice kind="error">{uv.requiredText}</Notice> : null}
          {uv.notIncluded ? (
            <Notice kind="warning">
              Not included in your licence: ask Off Manual to renew updates.
              {rel?.updates_until ? ` ${updatesUntilText(rel.updates_until)}.` : ''}
            </Notice>
          ) : null}
          {uv.apply ? <Notice kind={uv.apply.tone}>{uv.apply.text}</Notice> : null}
          {uv.blockedText ? <Notice kind="error">{uv.blockedText}</Notice> : null}
          {updates.data ? (
            <dl className="kv">
              <dt>Current version</dt>
              <dd>{updates.data.current_version}</dd>
              <dt>Available</dt>
              <dd>
                {uv.available ?? 'None (up to date)'}
                {uv.available && rel?.released_at ? <span className="muted"> · released {formatDateIST(rel.released_at)}</span> : null}
              </dd>
              {uv.available && rel?.notes ? (
                <>
                  <dt>Release notes</dt>
                  <dd className="pre-wrap">{rel.notes}</dd>
                </>
              ) : null}
              {uv.rollbackTo ? (
                <>
                  <dt>Recommended version</dt>
                  <dd>{uv.rollbackTo} (the release this server runs was withdrawn)</dd>
                </>
              ) : null}
              {uv.available && !uv.notIncluded ? (
                <>
                  <dt>Download</dt>
                  <dd>{uv.downloaded ? 'Downloaded to the server and checked against the signed release' : 'Not downloaded yet'}</dd>
                </>
              ) : null}
              {uv.available && sig ? (
                <>
                  <dt>Installer signature</dt>
                  <dd className={sig.tone === 'error' ? 'hint-error' : undefined}>{sig.text}</dd>
                </>
              ) : null}
              <dt>Last check</dt>
              <dd>
                {formatDateTime(updates.data.last_check_at)}
                {updates.data.last_error ? <span className="hint-error"> — {updates.data.last_error}</span> : null}
              </dd>
            </dl>
          ) : (
            <ErrorBox message={updates.error} />
          )}
          <div className="row gap wrap">
            <Button busy={busy === 'updates'} onClick={() => void act('updates', () => post<UpdatesInfo>('/api/updates/check'), 'Update check finished.')}>
              Check for updates
            </Button>
            {uv.canInstall && uv.available ? (
              <Button variant="primary" busy={!!installing} onClick={() => setConfirmInstall(uv.available)}>
                Install update
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
      {confirmInstall ? (
        <PromptDialog
          title={`Install version ${confirmInstall}?`}
          confirmLabel="Install update"
          onClose={() => setConfirmInstall(null)}
          onSubmit={() => install(confirmInstall)}
        >
          <p>
            The server installs the update itself. It takes a backup first, then stops and restarts the Invoice Parser
            services, so everyone is disconnected for a few minutes. Ask colleagues to finish what they are doing.
          </p>
          <p className="small muted">
            The previous version's installer and the backup are kept so the update can be rolled back.
          </p>
        </PromptDialog>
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
