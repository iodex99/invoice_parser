import type { Company, License, Permission, User } from '@invoice-parser/shared-types';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { get, onApiError } from '../api';
import { useInterval } from '../hooks';

export type Route =
  | { name: 'dashboard' }
  | { name: 'companies' }
  | { name: 'batches' }
  | { name: 'queue'; status?: string[]; batchId?: string }
  | { name: 'review'; docId: string; queue: string[] }
  | { name: 'exports' }
  | { name: 'users' }
  | { name: 'account' }
  | { name: 'audit' }
  | { name: 'backups' }
  | { name: 'license' }
  | { name: 'privacy' }
  | { name: 'help'; guide?: string };

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
}

interface SessionValue {
  user: User;
  setUser: (u: User) => void;
  can: (p: Permission) => boolean;
  license: License | null;
  readOnly: boolean;
  reloadLicense: () => Promise<void>;
  companies: Company[];
  reloadCompanies: () => Promise<void>;
  companyId: string | null;
  company: Company | null;
  setCompanyId: (id: string | null) => void;
  route: Route;
  navigate: (r: Route) => void;
  notify: (text: string, kind?: Toast['kind']) => void;
  signOut: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}

const COMPANY_KEY = 'ip.companyId';

export function SessionProvider({
  user: initialUser,
  onSignOut,
  children,
}: {
  user: User;
  onSignOut: () => Promise<void>;
  children: ReactNode;
}): ReactNode {
  const [user, setUser] = useState(initialUser);
  const [license, setLicense] = useState<License | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyIdState] = useState<string | null>(() => localStorage.getItem(COMPANY_KEY));
  const [route, setRoute] = useState<Route>({ name: 'dashboard' });
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);

  const notify = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 8000 : 4000);
  }, []);

  const reloadLicense = useCallback(async () => {
    try {
      setLicense(await get<License>('/api/license'));
    } catch {
      /* the banner simply stays as it was */
    }
  }, []);

  const reloadCompanies = useCallback(async () => {
    try {
      setCompanies(await get<Company[]>('/api/companies'));
    } catch {
      /* shown on the companies page */
    }
  }, []);

  const setCompanyId = useCallback((id: string | null) => {
    setCompanyIdState(id);
    if (id) localStorage.setItem(COMPANY_KEY, id);
    else localStorage.removeItem(COMPANY_KEY);
  }, []);

  // While a new password or two-step sign-in setup is pending, the server refuses everything else; load again
  // once it is done, or the company list stays empty until the next sign-in.
  const gated = user.must_change_password || !!user.totp_setup_required;
  useEffect(() => {
    if (gated) return;
    void reloadLicense();
    void reloadCompanies();
  }, [reloadLicense, reloadCompanies, gated]);

  // keep the selection valid when the list changes
  useEffect(() => {
    if (!companies.length) return;
    if (!companyId || !companies.some((c) => c.id === companyId)) setCompanyId(companies[0]!.id);
  }, [companies, companyId, setCompanyId]);

  useInterval(() => void reloadLicense(), 10 * 60_000);

  useEffect(
    () =>
      onApiError((e) => {
        if (e.code === 'read_only') void reloadLicense();
        if (e.code === 'password_change_required') setUser((u) => ({ ...u, must_change_password: true }));
        if (e.code === 'totp_setup_required') setUser((u) => ({ ...u, totp_setup_required: true }));
      }),
    [reloadLicense],
  );

  const value = useMemo<SessionValue>(
    () => ({
      user,
      setUser,
      can: (p) => user.permissions.includes(p),
      license,
      readOnly: !!license?.read_only,
      reloadLicense,
      companies,
      reloadCompanies,
      companyId,
      company: companies.find((c) => c.id === companyId) ?? null,
      setCompanyId,
      route,
      navigate: setRoute,
      notify,
      signOut: onSignOut,
    }),
    [user, license, reloadLicense, companies, reloadCompanies, companyId, setCompanyId, route, notify, onSignOut],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
            {t.text}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
