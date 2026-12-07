import type { Role, TotpSetup, User } from '@invoice-parser/shared-types';
import { useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, get, patch, post } from '../api';
import {
  Button,
  Empty,
  ErrorBox,
  Loading,
  Notice,
  PageHeader,
  PromptDialog,
  SelectField,
  TextField,
} from '../components/ui';
import { useLoad } from '../hooks';
import { formatDateTime } from '../lib/format';
import { useSession } from '../state/session';
import { ChangePasswordForm } from './Auth';

const ROLES: { value: Role; label: string }[] = [
  { value: 'user', label: 'User — upload and review' },
  { value: 'reviewer', label: 'Reviewer — also approve, export, companies' },
  { value: 'firm_admin', label: 'Firm Admin — everything' },
];

function NewUserForm({ onCreated }: { onCreated: () => void }): ReactNode {
  const { notify } = useSession();
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [password, setPassword] = useState('');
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
      });
      notify(`Created ${username}. They must change the password at first sign-in.`, 'success');
      setUsername('');
      setName('');
      setPassword('');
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
      <ErrorBox message={error} />
      <Button type="submit" variant="primary" busy={busy}>
        Create user
      </Button>
    </form>
  );
}

export function UsersScreen(): ReactNode {
  const { user: me, readOnly, notify } = useSession();
  const list = useLoad(() => get<User[]>('/api/users'), []);
  const [error, setError] = useState<string | null>(null);
  const [resetFor, setResetFor] = useState<User | null>(null);
  const [totpFor, setTotpFor] = useState<User | null>(null);
  const [showNew, setShowNew] = useState(false);

  const update = async (u: User, change: Partial<Pick<User, 'role' | 'active' | 'display_name'>>): Promise<void> => {
    setError(null);
    try {
      await patch<User>(`/api/users/${u.id}`, change);
      await list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div>
      <PageHeader
        title="Users"
        sub="People who can sign in to this server."
        actions={
          !readOnly ? (
            <Button variant="primary" onClick={() => setShowNew((v) => !v)} aria-expanded={showNew}>
              {showNew ? 'Close' : 'New user'}
            </Button>
          ) : null
        }
      />
      {showNew ? <NewUserForm onCreated={() => void list.reload()} /> : null}
      <ErrorBox message={error ?? list.error} />
      {list.loading && !list.data ? <Loading /> : null}
      {list.data?.length === 0 ? <Empty>No users.</Empty> : null}
      {list.data?.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>User</th>
              <th>Role</th>
              <th>Active</th>
              <th>Two-step</th>
              <th>Last sign-in</th>
              <th className="right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((u) => (
              <tr key={u.id} className={u.active ? undefined : 'row-muted'}>
                <td>
                  {u.display_name} <span className="muted mono small">{u.username}</span>
                  {u.must_change_password ? <span className="badge">Must change password</span> : null}
                </td>
                <td>
                  <select
                    className="input input-inline"
                    aria-label={`Role of ${u.username}`}
                    value={u.role}
                    disabled={readOnly}
                    onChange={(e) => void update(u, { role: e.target.value as Role })}
                  >
                    {ROLES.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label.split(' — ')[0]}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={u.active}
                      disabled={readOnly || u.id === me.id}
                      onChange={(e) => void update(u, { active: e.target.checked })}
                    />{' '}
                    {u.active ? 'Active' : 'Disabled'}
                  </label>
                </td>
                <td>{u.totp_enabled ? `On (${u.recovery_codes_left ?? 0} codes left)` : 'Off'}</td>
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
          <Button small onClick={() => setCodes(null)}>
            I have saved them
          </Button>
        </Notice>
      ) : user.totp_enabled ? (
        <>
          <p>
            On. {user.recovery_codes_left ?? 0} recovery code(s) left.
          </p>
          <Button disabled={readOnly} onClick={() => setDisabling(true)}>
            Turn off…
          </Button>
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
          <Button variant="primary" busy={busy} disabled={readOnly} onClick={() => void start()}>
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
          <dd className="cap">{user.role.replace('_', ' ')}</dd>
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

