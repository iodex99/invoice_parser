import type { Health, User } from '@invoice-parser/shared-types';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { errorMessage, unwrap } from './api';
import { BrandMark, Icon } from './components/Icon';
import { Button } from './components/ui';
import { LoginScreen, SetupScreen } from './screens/Auth';
import { Shell } from './screens/Shell';
import { SessionProvider } from './state/session';

type Phase =
  | { k: 'boot' }
  | { k: 'unreachable'; message: string }
  | { k: 'setup'; health: Health }
  | { k: 'login'; health: Health | null; notice?: string }
  | { k: 'app'; user: User };

export function App(): ReactNode {
  const [phase, setPhase] = useState<Phase>({ k: 'boot' });

  const boot = useCallback(async (notice?: string) => {
    setPhase({ k: 'boot' });
    try {
      const health = unwrap(await window.ip.health()) as Health;
      setPhase(health.setup_required ? { k: 'setup', health } : { k: 'login', health, notice });
    } catch (e) {
      setPhase({ k: 'unreachable', message: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  // any 401 from the server (idle timeout, revoked session) returns to the sign-in screen
  useEffect(
    () =>
      window.ip.onSessionExpired(() => {
        setPhase((p) =>
          p.k === 'app' ? { k: 'login', health: null, notice: 'Your session ended. Sign in again to continue.' } : p,
        );
      }),
    [],
  );

  const signOut = useCallback(async () => {
    await window.ip.logout();
    void boot('You have signed out.');
  }, [boot]);

  switch (phase.k) {
    case 'boot':
      return (
        <div className="center-screen splash" role="status">
          <BrandMark size={56} />
          <div className="splash-text">Connecting to the Invoice Parser service…</div>
          <div className="splash-bar" aria-hidden />
        </div>
      );
    case 'unreachable':
      return (
        <div className="center-screen">
          <div className="card state-card" role="alert">
            <span className="state-icon state-icon-err">
              <Icon name="server" size={26} />
            </span>
            <h1>Service not reachable</h1>
            <p className="muted">{phase.message}</p>
            <Button variant="primary" autoFocus onClick={() => void boot()} className="btn-lg">
              <Icon name="refresh" size={16} /> Try again
            </Button>
          </div>
        </div>
      );
    case 'setup':
      return <SetupScreen onDone={(user) => setPhase({ k: 'app', user })} />;
    case 'login':
      return (
        <LoginScreen
          health={phase.health}
          notice={phase.notice}
          onDone={(user) => setPhase({ k: 'app', user })}
        />
      );
    case 'app':
      return (
        <SessionProvider key={phase.user.id} user={phase.user} onSignOut={signOut}>
          <Shell />
        </SessionProvider>
      );
  }
}
