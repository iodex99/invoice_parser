import type { Health, User } from '@invoice-parser/shared-types';
import { useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, post, unwrap } from '../api';
import { BrandMark, Icon } from '../components/Icon';
import { Button, ErrorBox, Notice, TextField } from '../components/ui';
import { useSession } from '../state/session';

const PASSWORD_HINT = 'At least 10 characters, not containing the username.';

function Brand(): ReactNode {
  return (
    <div className="brand">
      <BrandMark size={40} />
      <div>
        <div className="brand-name">Invoice Parser</div>
        <div className="brand-by">by Off Manual</div>
      </div>
    </div>
  );
}

/** Decorative: a page being read, with a value found and checked. */
function ReadingPreview(): ReactNode {
  return (
    <div className="auth-preview" aria-hidden>
      <div className="ap-sheet">
        <div className="ap-title">TAX INVOICE</div>
        <div className="ap-row">
          <span className="ap-bar w40" />
          <span className="ap-bar w25 ap-found" />
        </div>
        <div className="ap-row">
          <span className="ap-bar w30" />
          <span className="ap-bar w20" />
        </div>
        <div className="ap-table">
          {[62, 48, 70, 40].map((w, i) => (
            <div key={i} className="ap-line">
              <span className="ap-bar" style={{ width: `${w}%` }} />
              <span className="ap-bar ap-amt" />
            </div>
          ))}
        </div>
        <div className="ap-total">
          <span className="ap-bar w30" />
          <span className="ap-bar w20 ap-found ap-found-2" />
        </div>
        <div className="ap-scan" />
      </div>
      <div className="ap-chip ap-chip-1">
        <Icon name="check" size={14} strokeWidth={2.5} /> GSTIN valid · check digit OK
      </div>
      <div className="ap-chip ap-chip-2">
        <Icon name="sparkle" size={14} /> Grand total matches the lines
      </div>
    </div>
  );
}

export function AuthLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="auth">
      <aside className="auth-art">
        <div className="auth-glow" aria-hidden />
        <div className="auth-art-inner">
          <Brand />
          <h2 className="auth-headline">
            Invoices in.
            <br />
            <span className="grad-text">Tally out.</span>
          </h2>
          <p className="auth-lede">
            Reads purchase and sales invoices (PDFs, scans and phone photos) on your firm&rsquo;s own server and
            prepares TallyPrime import files.
          </p>
          <ul className="auth-points">
            <li>
              <span className="ap-ico">
                <Icon name="server" size={18} />
              </span>
              <div>
                <strong>Stays on this server</strong>
                <span>Invoices are read and stored here. Only the licence check goes out.</span>
              </div>
            </li>
            <li>
              <span className="ap-ico">
                <Icon name="scan" size={18} />
              </span>
              <div>
                <strong>Every value shows its source</strong>
                <span>Click a field to see where on the page it was read.</span>
              </div>
            </li>
            <li>
              <span className="ap-ico">
                <Icon name="shieldCheck" size={18} />
              </span>
              <div>
                <strong>Flagged, never guessed</strong>
                <span>GST arithmetic and the Tally template rules are checked before anything is exported.</span>
              </div>
            </li>
          </ul>
        </div>
        <ReadingPreview />
      </aside>
      <main className="auth-main">{children}</main>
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
    <AuthLayout>
      <form className="auth-card" onSubmit={(e) => void submit(e)} aria-labelledby="setup-title">
        <div className="auth-eyebrow">Welcome</div>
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
        <Button type="submit" variant="primary" busy={busy} className="btn-lg btn-block">
          Create Firm Admin
        </Button>
      </form>
    </AuthLayout>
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
    <AuthLayout>
      {step === 'password' ? (
        <form className="auth-card" onSubmit={(e) => void submitPassword(e)} aria-labelledby="login-title">
          <div className="auth-eyebrow">Welcome back</div>
          <h1 id="login-title">Sign in</h1>
          <p className="muted">Use the sign-in your Firm Admin gave you.</p>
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
          <Button type="submit" variant="primary" busy={busy} className="btn-lg btn-block">
            Sign in <Icon name="arrowRight" size={16} />
          </Button>
          {health ? (
            <div className="auth-meta">
              <span className="live-dot" aria-hidden /> Connected to the server · version {health.version}
            </div>
          ) : null}
        </form>
      ) : (
        <form className="auth-card" onSubmit={(e) => void submitCode(e)} aria-labelledby="mfa-title">
          <div className="auth-eyebrow">One more step</div>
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
          <Button type="submit" variant="primary" busy={busy} className="btn-lg btn-block">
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
    </AuthLayout>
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
    <AuthLayout>
      <div className="auth-card">
        <div className="auth-eyebrow">Security</div>
        <h1>Choose a new password</h1>
        <ChangePasswordForm forced />
        <Button variant="ghost" small onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </AuthLayout>
  );
}
