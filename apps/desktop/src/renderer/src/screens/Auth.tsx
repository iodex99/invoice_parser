import type { Health, User } from '@invoice-parser/shared-types';
import { useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, post, unwrap } from '../api';
import { Button, ErrorBox, Notice, TextField } from '../components/ui';
import { useSession } from '../state/session';

const PASSWORD_HINT = 'At least 10 characters, not containing the username.';

function Brand(): ReactNode {
  return (
    <div className="brand">
      <div className="brand-name">Invoice Parser</div>
      <div className="brand-by">by Off Manual</div>
    </div>
  );
}

export function SetupScreen({ onDone }: { onDone: (u: User) => void }): ReactNode {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone(unwrap(await window.ip.setup(username.trim().toLowerCase(), displayName.trim(), password)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center-screen">
      <form className="card auth-card" onSubmit={(e) => void submit(e)} aria-labelledby="setup-title">
        <Brand />
        <h1 id="setup-title">First-time setup</h1>
        <p className="muted">Create the Firm Admin account. This person manages users, companies and the licence.</p>
        <TextField label="Username" value={username} onChange={setUsername} required autoFocus maxLength={64}
          hint="Lowercase letters, digits, dot, dash or underscore (3–64)." autoComplete="username" />
        <TextField label="Full name" value={displayName} onChange={setDisplayName} required maxLength={128} />
        <TextField label="Password" type="password" value={password} onChange={setPassword} required maxLength={256}
          hint={PASSWORD_HINT} autoComplete="new-password" />
        <TextField label="Confirm password" type="password" value={confirm} onChange={setConfirm} required
          maxLength={256} autoComplete="new-password" />
        <ErrorBox message={error} />
        <Button type="submit" variant="primary" busy={busy}>
          Create Firm Admin
        </Button>
      </form>
    </div>
  );
}

export function LoginScreen({
  health,
  notice,
  onDone,
}: {
  health: Health | null;
  notice?: string;
  onDone: (u: User) => void;
}): ReactNode {
  const [step, setStep] = useState<'password' | 'mfa'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submitPassword = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = unwrap(await window.ip.login(username.trim(), password));
      setPassword('');
      if (r.mfaRequired) setStep('mfa');
      else onDone(r.user);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onDone(unwrap(await window.ip.loginMfa(code.trim())));
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      if (/sign in again/i.test(msg)) {
        setStep('password');
        setCode('');
      }
    } finally {
      setBusy(false);
    }
  };

  const lic = health?.license;
  return (
    <div className="center-screen">
      {step === 'password' ? (
        <form className="card auth-card" onSubmit={(e) => void submitPassword(e)} aria-labelledby="login-title">
          <Brand />
          <h1 id="login-title">Sign in</h1>
          {notice ? <Notice>{notice}</Notice> : null}
          {lic?.read_only ? (
            <Notice kind="warning">
              The licence is not active ({lic.state.replace(/_/g, ' ')}). You can sign in and view data, but changes are
              blocked until a Firm Admin renews it.
            </Notice>
          ) : null}
          <TextField label="Username" value={username} onChange={setUsername} required autoFocus maxLength={64}
            autoComplete="username" />
          <TextField label="Password" type="password" value={password} onChange={setPassword} required
            maxLength={256} autoComplete="current-password" />
          <ErrorBox message={error} />
          <Button type="submit" variant="primary" busy={busy}>
            Sign in
          </Button>
          {health ? <div className="muted small">Server version {health.version}</div> : null}
        </form>
      ) : (
        <form className="card auth-card" onSubmit={(e) => void submitCode(e)} aria-labelledby="mfa-title">
          <Brand />
          <h1 id="mfa-title">Two-step sign-in</h1>
          <p className="muted">
            {useRecovery
              ? 'Enter one of your unused recovery codes. Each code works once.'
              : 'Enter the 6-digit code from your authenticator app.'}
          </p>
          <TextField
            label={useRecovery ? 'Recovery code' : 'Authenticator code'}
            value={code}
            onChange={setCode}
            required
            autoFocus
            maxLength={32}
            autoComplete="one-time-code"
          />
          <ErrorBox message={error} />
          <Button type="submit" variant="primary" busy={busy}>
            Verify
          </Button>
          <div className="row gap">
            <Button variant="ghost" small onClick={() => setUseRecovery((v) => !v)}>
              {useRecovery ? 'Use authenticator code' : 'Use a recovery code'}
            </Button>
            <Button
              variant="ghost"
              small
              onClick={() => {
                setStep('password');
                setCode('');
                setError(null);
              }}
            >
              Back
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Change password: forced after an admin reset / first sign-in, or voluntary from My account. */
export function ChangePasswordForm({ forced, onDone }: { forced?: boolean; onDone?: () => void }): ReactNode {
  const { user, setUser, notify } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (next !== confirm) {
      setError('The two new passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post('/api/auth/change-password', { current_password: current, new_password: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      setUser({ ...user, must_change_password: false });
      notify('Password changed. Your other sessions were signed out.', 'success');
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="stack" aria-label="Change password">
      {forced ? <Notice kind="warning">You must choose a new password before continuing.</Notice> : null}
      <TextField label="Current password" type="password" value={current} onChange={setCurrent} required
        autoFocus={forced} maxLength={256} autoComplete="current-password" />
      <TextField label="New password" type="password" value={next} onChange={setNext} required maxLength={256}
        hint={PASSWORD_HINT} autoComplete="new-password" />
      <TextField label="Confirm new password" type="password" value={confirm} onChange={setConfirm} required
        maxLength={256} autoComplete="new-password" />
      <ErrorBox message={error} />
      <div>
        <Button type="submit" variant="primary" busy={busy}>
          Change password
        </Button>
      </div>
    </form>
  );
}

export function ForcedPasswordChange(): ReactNode {
  const { signOut } = useSession();
  return (
    <div className="center-screen">
      <div className="card auth-card">
        <Brand />
        <h1>Choose a new password</h1>
        <ChangePasswordForm forced />
        <Button variant="ghost" small onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </div>
  );
}
