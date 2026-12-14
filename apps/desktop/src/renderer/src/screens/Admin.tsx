import type { Company, Role, TotpSetup, User } from '@invoice-parser/shared-types';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, patch, post } from '../api';
import {
  Button,
  Empty,
  ErrorBox,
  IconButton,
  Loading,
  Modal,
  Notice,
  PageHeader,
  PromptDialog,
  SelectField,
  TextField,
} from '../components/ui';
import { MultiSelect } from '../components/MultiSelect';
import { Icon } from '../components/Icon';
import { useLoad } from '../hooks';
import { companiesSummary, type Named } from '../lib/access';
import { formatDateTime } from '../lib/format';
import {
  DEFAULT_FILTER,
  NO_COMPANY,
  SORTS,
  STATUS_FILTERS,
  ariaSort,
  filterUsers,
  isFiltered,
  sortFrom,
  sortValue,
  statusCounts,
  toggleSort,
  type RoleFilter,
  type SortColumn,
  type UserFilter,
  type UserSort,
} from '../lib/userList';
import { useSession } from '../state/session';
import { AuthLayout, ChangePasswordForm } from './Auth';
import { BulkUsers } from './BulkUsers';

// Staff do all the daily work; the Firm Admin also runs the installation. ("reviewer" accounts from before the
// roles were merged have the same permissions as User and are shown as User.)
const ROLES: { value: Role; label: string }[] = [
  { value: 'user', label: 'User — upload, review, approve, Tally export, companies' },
  { value: 'firm_admin', label: 'Firm Admin — also users, licence, backups, audit log' },
];
const roleName = (r: Role): string => (r === 'firm_admin' ? 'Firm Admin' : 'User');

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** The companies a User works on; a Firm Admin sees every company and needs no list. */
function CompanyTicks({
  role,
  companies,
  selected,
  onChange,
}: {
  role: Role;
  companies: Named[];
  selected: string[];
  onChange: (ids: string[]) => void;
}): ReactNode {
  if (role === 'firm_admin') return <p className="small muted">A Firm Admin sees every company.</p>;
  return (
    <MultiSelect
      label="Companies they work on"
      items={companies}
      selected={selected}
      onChange={onChange}
      noun="companies"
      placeholder="Choose one or more companies"
      hint="They see only these companies: their invoices, batches and exports. Firm Admins see every company."
      emptyText="No companies yet. Add one under Companies first."
    />
  );
}

function EditUserDialog({
  user,
  isMe,
  companies,
  onClose,
  onSaved,
}: {
  user: User;
  isMe: boolean;
  companies: Named[];
  onClose: () => void;
  onSaved: () => void;
}): ReactNode {
  const { notify } = useSession();
  const [name, setName] = useState(user.display_name);
  const [role, setRole] = useState<Role>(user.role === 'reviewer' ? 'user' : user.role);
  const [active, setActive] = useState(user.active);
  const [totpRequired, setTotpRequired] = useState(user.totp_required);
  const [companyIds, setCompanyIds] = useState<string[]>(user.company_ids ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const change: Partial<Pick<User, 'role' | 'active' | 'display_name' | 'totp_required' | 'company_ids'>> = {};
    if (name.trim() !== user.display_name) change.display_name = name.trim();
    if (role !== (user.role === 'reviewer' ? 'user' : user.role)) change.role = role;
    if (active !== user.active) change.active = active;
    if (totpRequired !== user.totp_required) change.totp_required = totpRequired;
    if (role !== 'firm_admin' && !sameIds(companyIds, user.company_ids ?? [])) change.company_ids = companyIds;
    if (!Object.keys(change).length) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await patch<User>(`/api/users/${user.id}`, change);
      notify(`Saved ${user.username}.`, 'success');
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Edit ${user.username}`} onClose={onClose}>
      <form className="stack" onSubmit={(e) => void save(e)}>
        <TextField label="Full name" value={name} onChange={setName} required maxLength={128} />
        <SelectField<Role> label="Role" value={role} onChange={setRole} options={ROLES} />
        <CompanyTicks role={role} companies={companies} selected={companyIds} onChange={setCompanyIds} />
        <label className="check">
          <input type="checkbox" checked={active} disabled={isMe} onChange={(e) => setActive(e.target.checked)} /> Can
          sign in
        </label>
        {isMe ? <p className="small muted">You cannot switch off your own account.</p> : null}
        <label className="check">
          <input type="checkbox" checked={totpRequired} onChange={(e) => setTotpRequired(e.target.checked)} /> Require
          two-step sign-in
        </label>
        <p className="small muted">
          {totpRequired && !user.totp_enabled
            ? 'They will have to set it up before they can do anything else.'
            : 'When required, they cannot turn it off themselves.'}
        </p>
        <ErrorBox message={error} />
        <div className="row gap">
          <Button type="submit" variant="primary" busy={busy}>
            Save
          </Button>
          <Button onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Modal>
  );
}

function NewUserForm({ companies, onCreated }: { companies: Named[]; onCreated: () => void }): ReactNode {
  const { notify } = useSession();
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [password, setPassword] = useState('');
  const [totpRequired, setTotpRequired] = useState(false);
  const [companyIds, setCompanyIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post<User>('/api/users', {
        username: username.trim().toLowerCase(),
        display_name: name.trim(),
        role,
        password,
        totp_required: totpRequired,
        company_ids: role === 'firm_admin' ? [] : companyIds,
      });
      notify(
        `Created ${username}. They must change the password${totpRequired ? ' and set up two-step sign-in' : ''} at first sign-in.`,
        'success',
      );
      setUsername('');
      setName('');
      setPassword('');
      setTotpRequired(false);
      setCompanyIds([]);
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={(e) => void submit(e)} aria-label="New user">
      <h2>New user</h2>
      <div className="grid-4">
        <TextField label="Username" value={username} onChange={setUsername} required maxLength={64}
          hint="lowercase, 3–64 characters" />
        <TextField label="Full name" value={name} onChange={setName} required maxLength={128} />
        <SelectField<Role> label="Role" value={role} onChange={setRole} options={ROLES} />
        <TextField label="Temporary password" type="password" value={password} onChange={setPassword} required
          maxLength={256} autoComplete="new-password" hint="At least 10 characters. Tell the person in person." />
      </div>
      <CompanyTicks role={role} companies={companies} selected={companyIds} onChange={setCompanyIds} />
      <label className="check">
        <input type="checkbox" checked={totpRequired} onChange={(e) => setTotpRequired(e.target.checked)} /> Require
        two-step sign-in (set up at first sign-in)
      </label>
      <ErrorBox message={error} />
      <div className="form-actions">
        <Button type="submit" variant="primary" busy={busy}>
          Create user
        </Button>
      </div>
    </form>
  );
}

function SortHeading({
  label,
  by,
  sort,
  onSort,
}: {
  label: string;
  by: SortColumn;
  sort: UserSort;
  onSort: (by: SortColumn) => void;
}): ReactNode {
  const state = ariaSort(sort, by);
  return (
    <th aria-sort={state}>
      <button type="button" className="th-sort" onClick={() => onSort(by)} title={`Sort by ${label.toLowerCase()}`}>
        {label}
        <span className="th-sort-arrow" aria-hidden>
          {state === 'ascending' ? '↑' : state === 'descending' ? '↓' : '↕'}
        </span>
      </button>
    </th>
  );
}

/** Search, role, company and sort, with status chips that count within the other filters. */
function UserFilters({
  filter,
  onChange,
  users,
  companies,
  shown,
}: {
  filter: UserFilter;
  onChange: (f: UserFilter) => void;
  users: User[];
  companies: Named[];
  shown: number;
}): ReactNode {
  const counts = statusCounts(users, filter);
  const set = (part: Partial<UserFilter>): void => onChange({ ...filter, ...part });
  return (
    <>
      <div className="queue-tools user-tools">
        <div className="search">
          <label htmlFor="user-search" className="sr-only">
            Search people
          </label>
          <input
            id="user-search"
            className="input"
            type="search"
            placeholder="Search name or username"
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
          <select className="input" value={filter.role} onChange={(e) => set({ role: e.target.value as RoleFilter })}>
            <option value="all">All roles</option>
            <option value="user">User</option>
            <option value="firm_admin">Firm Admin</option>
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Company</span>
          <select
            className="input"
            value={filter.company}
            onChange={(e) => set({ company: e.target.value })}
            title="Who sees the company: the people ticked for it and every Firm Admin"
          >
            <option value="">All companies</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
            <option value={NO_COMPANY}>No companies yet</option>
          </select>
        </label>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select className="input" value={sortValue(filter.sort)} onChange={(e) => set({ sort: sortFrom(e.target.value) })}>
            {SORTS.find((o) => o.value === sortValue(filter.sort)) ? null : (
              <option value={sortValue(filter.sort)}>Column order</option>
            )}
            {SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="chips user-chips" role="group" aria-label="Filter by status">
        {STATUS_FILTERS.map((s) => {
          const on = filter.status === s.value;
          return (
            <button
              key={s.value}
              type="button"
              className={`chip${on ? ' chip-on' : ''}`}
              aria-pressed={on}
              onClick={() => set({ status: s.value })}
            >
              {s.label}
              <span className="chip-n">{counts[s.value]}</span>
            </button>
          );
        })}
        {isFiltered(filter) ? (
          <span className="user-shown muted small" role="status">
            Showing {shown} of {users.length}
            {' · '}
            <button type="button" className="link" onClick={() => onChange({ ...DEFAULT_FILTER, sort: filter.sort })}>
              Clear filters
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

export function UsersScreen(): ReactNode {
  const { user: me, setUser, readOnly, notify } = useSession();
  const list = useLoad(() => get<User[]>('/api/users'), []);
  const companyList = useLoad(() => get<Company[]>('/api/companies'), []);
  const companies: Named[] = (companyList.data ?? []).map((c) => ({ id: c.id, name: c.name }));
  const [error, setError] = useState<string | null>(null);
  const [requiring, setRequiring] = useState<string | null>(null);

  const setRequired = async (u: User, required: boolean): Promise<void> => {
    setRequiring(u.id);
    setError(null);
    try {
      const saved = await patch<User>(`/api/users/${u.id}`, { totp_required: required });
      notify(
        required
          ? saved.totp_enabled
            ? `Two-step sign-in is now required for ${u.username}; they cannot turn it off.`
            : `${u.username} must set up two-step sign-in before doing anything else.`
          : `Two-step sign-in is optional for ${u.username} again.`,
        'success',
      );
      if (u.id === me.id) setUser({ ...me, totp_required: saved.totp_required, totp_setup_required: saved.totp_setup_required });
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRequiring(null);
    }
  };
  const [resetFor, setResetFor] = useState<User | null>(null);
  const [totpFor, setTotpFor] = useState<User | null>(null);
  const [editing, setEditing] = useState<User | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [filter, setFilter] = useState<UserFilter>(DEFAULT_FILTER);
  const shown = useMemo(() => filterUsers(list.data ?? [], filter), [list.data, filter]);
  const sortBy = (by: SortColumn): void => setFilter((f) => ({ ...f, sort: toggleSort(f.sort, by) }));
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchingOff, setSwitchingOff] = useState<User | null>(null);

  const setActive = async (u: User, active: boolean): Promise<void> => {
    setSwitching(u.id);
    setError(null);
    try {
      await patch<User>(`/api/users/${u.id}`, { active });
      notify(
        active
          ? `${u.display_name} can sign in again.`
          : `${u.display_name} is switched off and was signed out. Their work stays as it is.`,
        'success',
      );
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSwitching(null);
    }
  };

  return (
    <div>
      <PageHeader
        title="Users"
        sub="People who can sign in to this server."
        actions={
          !readOnly ? (
            <>
              <Button
                onClick={() => {
                  setShowBulk((v) => !v);
                  setShowNew(false);
                }}
                aria-expanded={showBulk}
              >
                <Icon name="table" size={16} /> Add several users
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setShowNew((v) => !v);
                  setShowBulk(false);
                }}
                aria-expanded={showNew}
              >
                {showNew ? 'Close' : 'New user'}
              </Button>
            </>
          ) : null
        }
      />
      {showNew ? <NewUserForm companies={companies} onCreated={() => void list.reload()} /> : null}
      {showBulk ? (
        <BulkUsers companies={companies} onCreated={() => void list.reload()} onClose={() => setShowBulk(false)} />
      ) : null}
      {switchingOff ? (
        <PromptDialog
          title={`Switch off ${switchingOff.display_name}?`}
          confirmLabel="Switch off"
          danger
          onClose={() => setSwitchingOff(null)}
          onSubmit={async () => {
            const u = switchingOff;
            setSwitchingOff(null);
            await setActive(u, false);
          }}
        >
          <p>
            They are signed out now and cannot sign in until you switch them on again. Nothing they did is removed, and
            their companies stay as they are.
          </p>
        </PromptDialog>
      ) : null}
      <ErrorBox message={error ?? list.error} />
      {editing ? (
        <EditUserDialog
          user={editing}
          isMe={editing.id === me.id}
          companies={companies}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void list.reload();
          }}
        />
      ) : null}
      {deleting ? (
        <PromptDialog
          title={`Delete ${deleting.username}`}
          confirmLabel="Delete user"
          danger
          onClose={() => setDeleting(null)}
          onSubmit={async () => {
            setError(null);
            try {
              const r = await del<{ kept_for_history: boolean }>(`/api/users/${deleting.id}`);
              notify(
                r.kept_for_history
                  ? `${deleting.display_name} can no longer sign in. Their name stays on the work they did.`
                  : `${deleting.display_name} was deleted.`,
                'success',
              );
              setDeleting(null);
              await list.reload();
            } catch (e) {
              notify(errorMessage(e), 'error');
            }
          }}
        >
          <p>
            {deleting.display_name} will be signed out and will not be able to sign in again. Batches, exports and
            reviews they did keep their name. The username can be given to someone new.
          </p>
        </PromptDialog>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      {list.data?.length === 0 ? <Empty>No users.</Empty> : null}
      {list.data?.length ? (
        <UserFilters filter={filter} onChange={setFilter} users={list.data} companies={companies} shown={shown.length} />
      ) : null}
      {list.data?.length && !shown.length ? (
        <Empty>
          No one matches these filters.{' '}
          <button type="button" className="link" onClick={() => setFilter({ ...DEFAULT_FILTER, sort: filter.sort })}>
            Clear filters
          </button>
        </Empty>
      ) : null}
      {shown.length ? (
        <table className="table">
          <thead>
            <tr>
              <SortHeading label="User" by="name" sort={filter.sort} onSort={sortBy} />
              <SortHeading label="Role" by="role" sort={filter.sort} onSort={sortBy} />
              <th>Companies</th>
              <SortHeading label="Status" by="status" sort={filter.sort} onSort={sortBy} />
              <th>Two-step</th>
              <SortHeading label="Last sign-in" by="last" sort={filter.sort} onSort={sortBy} />
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id} className={u.active ? undefined : 'row-muted'}>
                <td>
                  {u.display_name} <span className="muted mono small">{u.username}</span>
                  {u.must_change_password ? <span className="badge">Must change password</span> : null}
                </td>
                <td>{roleName(u.role)}</td>
                <td className="access-cell">
                  {u.company_ids && !u.company_ids.length ? (
                    <span className="badge badge-warn" title="They see no company until one is ticked for them (Edit…)">
                      No companies yet
                    </span>
                  ) : (
                    companiesSummary(u.company_ids, companies)
                  )}
                </td>
                <td>
                  <label
                    className="switch"
                    title={u.id === me.id ? 'You cannot switch off your own account.' : undefined}
                  >
                    <input
                      type="checkbox"
                      role="switch"
                      checked={u.active}
                      aria-label={`${u.display_name} can sign in`}
                      disabled={readOnly || u.id === me.id || switching === u.id}
                      onChange={(e) => (e.target.checked ? void setActive(u, true) : setSwitchingOff(u))}
                    />
                    <span className="switch-track" aria-hidden />
                    <span>{u.active ? 'Active' : 'Switched off'}</span>
                  </label>
                </td>
                <td>
                  <div>
                    {u.totp_enabled
                      ? `On (${u.recovery_codes_left ?? 0} codes left)`
                      : u.totp_required
                        ? 'Not set up yet'
                        : 'Off'}
                  </div>
                  <label className="check small" title="Require two-step sign-in for this person">
                    <input
                      type="checkbox"
                      checked={u.totp_required}
                      disabled={readOnly || requiring === u.id}
                      onChange={(e) => void setRequired(u, e.target.checked)}
                    />{' '}
                    Required
                  </label>
                </td>
                <td>{formatDateTime(u.last_login_at)}</td>
                <td className="right nowrap">
                  <Button small disabled={readOnly} onClick={() => setResetFor(u)}>
                    Reset password…
                  </Button>
                  {u.totp_enabled ? (
                    <Button small disabled={readOnly} onClick={() => setTotpFor(u)}>
                      Reset two-step…
                    </Button>
                  ) : null}
                  <span className="row-icons">
                    <IconButton icon="edit" label={`Edit ${u.username}`} disabled={readOnly} onClick={() => setEditing(u)} />
                    {u.id !== me.id ? (
                      <IconButton icon="trash" danger label={`Delete ${u.username}`} disabled={readOnly}
                        onClick={() => setDeleting(u)} />
                    ) : null}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {resetFor ? (
        <PromptDialog
          title={`Reset password for ${resetFor.username}`}
          label="Temporary password (they must change it at next sign-in)"
          password
          requireText
          confirmLabel="Reset password"
          onClose={() => setResetFor(null)}
          onSubmit={async (pw) => {
            try {
              await post(`/api/users/${resetFor.id}/reset-password`, { new_password: pw });
              notify(`Password reset for ${resetFor.username}. Their sessions were signed out and the account unlocked.`, 'success');
              setResetFor(null);
              await list.reload();
            } catch (e) {
              notify(errorMessage(e), 'error');
            }
          }}
        />
      ) : null}
      {totpFor ? (
        <PromptDialog
          title={`Reset two-step sign-in for ${totpFor.username}`}
          confirmLabel="Turn off two-step sign-in"
          danger
          onClose={() => setTotpFor(null)}
          onSubmit={async () => {
            try {
              await post(`/api/users/${totpFor.id}/reset-totp`);
              notify(`Two-step sign-in turned off for ${totpFor.username}. Ask them to set it up again.`, 'success');
              setTotpFor(null);
              await list.reload();
            } catch (e) {
              notify(errorMessage(e), 'error');
            }
          }}
        >
          <p>Use this only when the person has lost both their authenticator and their recovery codes.</p>
        </PromptDialog>
      ) : null}
    </div>
  );
}

function TotpSection(): ReactNode {
  const { user, setUser, readOnly, notify } = useSession();
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      setSetup(await post<TotpSetup>('/api/auth/totp/setup'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const enable = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await post<{ recovery_codes: string[] }>('/api/auth/totp/enable', { code: code.trim() });
      setCodes(r.recovery_codes);
      setSetup(null);
      setCode('');
      setUser({ ...user, totp_enabled: true, recovery_codes_left: r.recovery_codes.length });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-labelledby="totp-h">
      <h2 id="totp-h">Two-step sign-in</h2>
      {codes ? (
        <Notice kind="success">
          <p>
            <strong>Two-step sign-in is on. Save these recovery codes now — they are shown only once.</strong> Each code
            works once if you lose your phone. Keep them on paper or in the firm’s password manager.
          </p>
          <ol className="codes mono">
            {codes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ol>
          <Button
            small
            onClick={() => {
              setCodes(null);
              if (user.totp_setup_required) setUser({ ...user, totp_setup_required: false });
            }}
          >
            I have saved them
          </Button>
        </Notice>
      ) : user.totp_enabled ? (
        <>
          <p>
            On. {user.recovery_codes_left ?? 0} recovery code(s) left.
          </p>
          {user.totp_required ? (
            <p className="small muted">Your Firm Admin requires two-step sign-in for your account.</p>
          ) : (
            <Button disabled={readOnly} onClick={() => setDisabling(true)}>
              Turn off…
            </Button>
          )}
        </>
      ) : setup ? (
        <form onSubmit={(e) => void enable(e)} className="stack">
          <p>
            In your authenticator app (Google Authenticator, Microsoft Authenticator, …) scan this code or add an
            account with the key below, then enter the 6-digit code it shows.
          </p>
          {setup.qr_png?.startsWith('data:image/png;base64,') ? (
            <img className="totp-qr" src={setup.qr_png} alt="QR code for two-step sign-in setup" width={220} height={220} />
          ) : null}
          <dl className="kv">
            <dt>Key</dt>
            <dd className="mono select-all">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</dd>
            <dt>Setup URI</dt>
            <dd className="mono select-all small break">{setup.uri}</dd>
          </dl>
          <TextField label="Code from the app" value={code} onChange={setCode} required autoFocus maxLength={10}
            autoComplete="one-time-code" />
          <div className="row gap">
            <Button type="submit" variant="primary" busy={busy}>
              Turn on
            </Button>
            <Button onClick={() => setSetup(null)}>Cancel</Button>
          </div>
        </form>
      ) : (
        <>
          <p>Off. Two-step sign-in asks for a code from your phone in addition to your password.</p>
          <Button variant="primary" busy={busy} disabled={readOnly && !user.totp_setup_required} onClick={() => void start()}>
            Set up two-step sign-in
          </Button>
        </>
      )}
      <ErrorBox message={error} />
      {disabling ? (
        <PromptDialog
          title="Turn off two-step sign-in"
          label="Your password"
          password
          requireText
          danger
          confirmLabel="Turn off"
          onClose={() => setDisabling(false)}
          onSubmit={async (pw) => {
            try {
              await post('/api/auth/totp/disable', { password: pw });
              setUser({ ...user, totp_enabled: false, recovery_codes_left: null });
              notify('Two-step sign-in turned off.', 'success');
              setDisabling(false);
            } catch (e) {
              notify(errorMessage(e), 'error');
            }
          }}
        />
      ) : null}
    </section>
  );
}

export function AccountScreen(): ReactNode {
  const { user } = useSession();
  const [changing, setChanging] = useState(false);
  return (
    <div>
      <PageHeader title="My account" />
      <section className="card" aria-labelledby="me-h">
        <h2 id="me-h">{user.display_name}</h2>
        <dl className="kv">
          <dt>Username</dt>
          <dd className="mono">{user.username}</dd>
          <dt>Role</dt>
          <dd>{roleName(user.role)}</dd>
          <dt>Permissions</dt>
          <dd className="small">{user.permissions.map((p) => p.replace('_', ' ')).join(', ')}</dd>
          <dt>Last sign-in</dt>
          <dd>{formatDateTime(user.last_login_at)}</dd>
        </dl>
      </section>
      <section className="card" aria-labelledby="pw-h">
        <h2 id="pw-h">Password</h2>
        {changing ? (
          <ChangePasswordForm onDone={() => setChanging(false)} />
        ) : (
          <Button onClick={() => setChanging(true)}>Change password…</Button>
        )}
      </section>
      <TotpSection />
    </div>
  );
}

/** Shown instead of the app when a Firm Admin requires two-step sign-in and it is not set up yet. */
export function ForcedTotpSetup(): ReactNode {
  const { signOut } = useSession();
  return (
    <AuthLayout>
      <div className="auth-card auth-card-wide">
        <div className="auth-eyebrow">Security</div>
        <h1>Set up two-step sign-in</h1>
        <p className="small muted">
          Your Firm Admin requires two-step sign-in for your account. Set it up to continue; you will need your phone.
        </p>
        <TotpSection />
        <Button variant="ghost" small onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </AuthLayout>
  );
}
