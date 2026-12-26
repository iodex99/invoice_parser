import type { Company, Role, TotpSetup, User } from '@invoice-parser/shared-types';
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { del, errorMessage, get, patch, post } from '../api';
import {
  Button,
  Empty,
  ErrorBox,
  Loading,
  Modal,
  Notice,
  PageHeader,
  PromptDialog,
  rowOpens,
  SelectField,
  SortHeading,
  TextField,
} from '../components/ui';
import { ListTools, PickFilter, PickSort } from '../components/ListTools';
import { MenuButton } from '../components/Menu';
import { MultiSelect } from '../components/MultiSelect';
import { Icon } from '../components/Icon';
import { useLoad } from '../hooks';
import { companiesSummary, type Named } from '../lib/access';
import { formatDateTime } from '../lib/format';
import { countOn } from '../lib/listTools';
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
} from '../lib/userList';
import { useSession } from '../state/session';
import { AuthLayout, ChangePasswordForm } from './Auth';
import { BulkUsers } from './BulkUsers';

// Staff do all the daily work; the Firm Admin also runs the installation. ("reviewer" accounts from before the
// roles were merged have the same permissions as User and are shown as User.)
const ROLES: { value: Role; label: string }[] = [
  { value: 'user', label: 'User: does the daily work' },
  { value: 'firm_admin', label: 'Firm Admin: also manages users, licence and backups' },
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
      hint="They see only these companies: their invoices, uploads and exports. Firm Admins see every company."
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
  onSaved: (u: User) => void;
}): ReactNode {
  const { notify } = useSession();
  const formId = useId();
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
      const saved = await patch<User>(`/api/users/${user.id}`, change);
      notify(`Saved ${user.display_name}.`, 'success');
      onSaved(saved);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={`Edit ${user.display_name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" busy={busy}>
            Save
          </Button>
        </>
      }
    >
      <form id={formId} className="stack" onSubmit={(e) => void save(e)}>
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
      </form>
    </Modal>
  );
}

function NewUserDialog({
  companies,
  onCreated,
  onClose,
}: {
  companies: Named[];
  onCreated: () => void;
  onClose: () => void;
}): ReactNode {
  const { notify } = useSession();
  const formId = useId();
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
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New user"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" busy={busy}>
            Create user
          </Button>
        </>
      }
    >
    <form id={formId} className="stack" onSubmit={(e) => void submit(e)}>
      <div className="grid-2">
        <TextField label="Full name" value={name} onChange={setName} required maxLength={128} />
        <TextField label="Username" value={username} onChange={setUsername} required maxLength={64}
          hint="To sign in with. Small letters, at least 3." />
      </div>
      <div className="grid-2">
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
    </form>
    </Modal>
  );
}

export function UsersScreen(): ReactNode {
  // people and sign-in can be managed also when the licence has lapsed (the server allows it)
  const { user: me, setUser, notify } = useSession();
  const list = useLoad(() => get<User[]>('/api/users'), []);
  const companyList = useLoad(() => get<Company[]>('/api/companies'), []);
  const companies: Named[] = (companyList.data ?? []).map((c) => ({ id: c.id, name: c.name }));
  const [error, setError] = useState<string | null>(null);
  const [resetFor, setResetFor] = useState<User | null>(null);
  const [totpFor, setTotpFor] = useState<User | null>(null);
  const [editing, setEditing] = useState<User | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [filter, setFilter] = useState<UserFilter>(DEFAULT_FILTER);
  const shown = useMemo(() => filterUsers(list.data ?? [], filter), [list.data, filter]);
  const set = (part: Partial<UserFilter>): void => setFilter((f) => ({ ...f, ...part }));
  const counts = statusCounts(list.data ?? [], filter);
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
        actions={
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
                setShowNew(true);
                setShowBulk(false);
              }}
            >
              New user
            </Button>
          </>
        }
      />
      {showNew ? (
        <NewUserDialog
          companies={companies}
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            void list.reload();
          }}
        />
      ) : null}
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
          onSaved={(u) => {
            setEditing(null);
            if (u.id === me.id) {
              setUser({ ...me, display_name: u.display_name, totp_required: u.totp_required, totp_setup_required: u.totp_setup_required });
            }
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
            {deleting.display_name} will be signed out and will not be able to sign in again. Uploads, exports and
            approvals they did keep their name. The username can be given to someone new.
          </p>
        </PromptDialog>
      ) : null}
      {list.loading && !list.data ? <Loading /> : null}
      {list.data?.length === 0 ? <Empty>No users.</Empty> : null}
      {list.data?.length ? (
        <ListTools
          search={{ label: 'Search people', placeholder: 'Name or username', value: filter.q, onChange: (q) => set({ q }) }}
          tabs={{
            label: 'Status',
            value: filter.status,
            options: STATUS_FILTERS.map((x) => ({ ...x, n: counts[x.value] })),
            onChange: (status) => set({ status }),
          }}
          filters={
            <>
              <PickFilter
                label="Role"
                value={filter.role}
                options={[
                  { value: 'all' as RoleFilter, label: 'All roles' },
                  { value: 'user', label: 'User' },
                  { value: 'firm_admin', label: 'Firm Admin' },
                ]}
                onChange={(role) => set({ role })}
              />
              <PickFilter
                label="Company"
                value={filter.company}
                title="Who sees the company: the people ticked for it and every Firm Admin"
                options={[
                  { value: '', label: 'All companies' },
                  ...companies.map((c) => ({ value: c.id, label: c.name })),
                  { value: NO_COMPANY, label: 'No companies yet' },
                ]}
                onChange={(company) => set({ company })}
              />
              <PickSort value={sortValue(filter.sort)} options={SORTS} onChange={(v) => set({ sort: sortFrom(v) })} />
            </>
          }
          on={countOn(filter.role !== 'all', !!filter.company)}
          total={list.data.length}
          shown={shown.length}
          filtered={isFiltered(filter)}
          onClear={() => setFilter((f) => ({ ...DEFAULT_FILTER, sort: f.sort }))}
        />
      ) : null}
      {list.data?.length && !shown.length ? <Empty>No one matches.</Empty> : null}
      {shown.length ? (
        <table className="table">
          <thead>
            <tr>
              <SortHeading label="User" state={ariaSort(filter.sort, 'name')} onSort={() => sortBy('name')} />
              <SortHeading label="Role" state={ariaSort(filter.sort, 'role')} onSort={() => sortBy('role')} />
              <th>Companies</th>
              <SortHeading label="Status" state={ariaSort(filter.sort, 'status')} onSort={() => sortBy('status')} />
              <th>Two-step</th>
              <SortHeading label="Last sign-in" state={ariaSort(filter.sort, 'last')} onSort={() => sortBy('last')} />
              <th className="col-more">
                <span className="sr-only">More</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => {
              const row = rowOpens(() => setEditing(u));
              return (
              <tr key={u.id} {...row} className={`${row.className}${u.active ? '' : ' row-muted'}`}>
                <td>
                  <button type="button" className="link row-name" onClick={() => setEditing(u)}>
                    {u.display_name}
                  </button>
                  <span className="sub-line mono">{u.username}</span>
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
                      disabled={u.id === me.id || switching === u.id}
                      onChange={(e) => (e.target.checked ? void setActive(u, true) : setSwitchingOff(u))}
                    />
                    <span className="switch-track" aria-hidden />
                    <span>{u.active ? 'Active' : 'Switched off'}</span>
                  </label>
                </td>
                <td>
                  {u.totp_enabled ? 'On' : u.totp_required ? 'Not set up yet' : 'Off'}
                  {u.totp_required ? <span className="sub-line">Required</span> : null}
                  {u.totp_enabled && (u.recovery_codes_left ?? 0) < 3 ? (
                    <span className="sub-line">{u.recovery_codes_left ?? 0} recovery codes left</span>
                  ) : null}
                </td>
                <td>{formatDateTime(u.last_login_at)}</td>
                <td className="col-more">
                  <MenuButton
                    label={`More for ${u.display_name}`}
                    items={[
                      { label: 'Edit…', icon: 'edit', onSelect: () => setEditing(u) },
                      { label: 'Reset password…', icon: 'key', onSelect: () => setResetFor(u) },
                      u.totp_enabled && { label: 'Reset two-step sign-in…', icon: 'lock', onSelect: () => setTotpFor(u) },
                      u.id !== me.id && { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDeleting(u) },
                    ]}
                  />
                </td>
              </tr>
              );
            })}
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
  const { user, setUser, notify } = useSession();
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
            <Button onClick={() => setDisabling(true)}>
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
          <Button variant="primary" busy={busy} onClick={() => void start()}>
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
