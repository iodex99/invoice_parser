import type { Permission } from '@invoice-parser/shared-types';
import { useEffect, useId, type ReactNode } from 'react';
import { Button } from '../components/ui';
import { formatDate } from '../lib/format';
import { useSession, type Route } from '../state/session';
import { AccountScreen, UsersScreen } from './Admin';
import { ForcedPasswordChange } from './Auth';
import { BatchesScreen } from './Batches';
import { CompaniesScreen } from './Companies';
import { DashboardScreen } from './Dashboard';
import { HelpScreen } from './Help';
import { ExportsScreen } from './Exports';
import { QueueScreen } from './Queue';
import { ReviewScreen } from './Review';
import { AuditScreen, BackupsScreen, LicenseScreen, PrivacyScreen } from './System';

interface NavItem {
  route: Route['name'];
  label: string;
  perm?: Permission;
}

const NAV: { section: string; items: NavItem[] }[] = [
  {
    section: 'Work',
    items: [
      { route: 'dashboard', label: 'Dashboard' },
      { route: 'batches', label: 'Batches & upload' },
      { route: 'queue', label: 'Document queue' },
      { route: 'exports', label: 'Tally exports' },
    ],
  },
  {
    section: 'Setup',
    items: [
      { route: 'companies', label: 'Companies' },
      { route: 'users', label: 'Users', perm: 'manage_users' },
      { route: 'audit', label: 'Audit log', perm: 'view_audit' },
      { route: 'backups', label: 'Backups', perm: 'backup' },
      { route: 'license', label: 'Licence' },
      { route: 'privacy', label: 'Privacy & security' },
    ],
  },
  {
    section: 'Support',
    items: [{ route: 'help', label: 'Help & glossary' }],
  },
];

const ROLE_LABEL: Record<string, string> = { firm_admin: 'Firm Admin', reviewer: 'Reviewer', user: 'User' };

function LicenseBanner(): ReactNode {
  const { license, navigate } = useSession();
  if (!license) return null;
  const { state } = license;
  if (state === 'active') return null;
  const grace = state === 'grace';
  const text = grace
    ? `Licence renewal is overdue. Working normally until ${formatDate(license.grace_until)}; after that the app becomes read-only.`
    : `Read-only: ${(license.message || `the licence is ${state.replace(/_/g, ' ')}`).replace(/\.\s*$/, '')}. You can view data but not change it.`;
  return (
    <div className={`banner ${grace ? 'banner-warning' : 'banner-error'}`} role="status">
      <span>{text}</span>
      <Button small onClick={() => navigate({ name: 'license' })}>
        Licence details
      </Button>
    </div>
  );
}

function CompanySwitcher(): ReactNode {
  const { companies, companyId, setCompanyId, navigate } = useSession();
  const id = useId();
  if (!companies.length) {
    return (
      <Button small onClick={() => navigate({ name: 'companies' })}>
        Add a company
      </Button>
    );
  }
  return (
    <div className="company-switcher">
      <label htmlFor={id}>Company</label>
      <select id={id} className="input" value={companyId ?? ''} onChange={(e) => setCompanyId(e.target.value)}>
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function Content(): ReactNode {
  const { route } = useSession();
  switch (route.name) {
    case 'dashboard':
      return <DashboardScreen />;
    case 'companies':
      return <CompaniesScreen />;
    case 'batches':
      return <BatchesScreen />;
    case 'queue':
      return <QueueScreen key={`${route.status?.join(',')}|${route.batchId ?? ''}`} initial={route} />;
    case 'review':
      return <ReviewScreen key={route.docId} docId={route.docId} queue={route.queue} />;
    case 'exports':
      return <ExportsScreen />;
    case 'users':
      return <UsersScreen />;
    case 'account':
      return <AccountScreen />;
    case 'audit':
      return <AuditScreen />;
    case 'backups':
      return <BackupsScreen />;
    case 'license':
      return <LicenseScreen />;
    case 'privacy':
      return <PrivacyScreen />;
    case 'help':
      return <HelpScreen />;
  }
}

export function Shell(): ReactNode {
  const { user, can, route, navigate, signOut } = useSession();
  // each screen opens at the top, not at the previous screen's scroll position
  useEffect(() => {
    const el = document.getElementById('content');
    if (el) el.scrollTop = 0;
  }, [route]);
  if (user.must_change_password) return <ForcedPasswordChange />;
  const active = route.name === 'review' ? 'queue' : route.name;
  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand brand-small">
          <div className="brand-name">Invoice Parser</div>
          <div className="brand-by">by Off Manual</div>
        </div>
        {NAV.map((s) => (
          <div key={s.section} className="nav-section">
            <div className="nav-title">{s.section}</div>
            <ul>
              {s.items
                .filter((i) => !i.perm || can(i.perm))
                .map((i) => (
                  <li key={i.route}>
                    <button
                      type="button"
                      className={`nav-link${active === i.route ? ' active' : ''}`}
                      aria-current={active === i.route ? 'page' : undefined}
                      onClick={() => navigate({ name: i.route } as Route)}
                    >
                      {i.label}
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="main">
        <header className="topbar">
          <CompanySwitcher />
          <div className="spacer" />
          <button type="button" className="user-chip" onClick={() => navigate({ name: 'account' })} title="My account">
            <span className="user-name">{user.display_name}</span>
            <span className="user-role">{ROLE_LABEL[user.role] ?? user.role}</span>
          </button>
          <Button small variant="ghost" onClick={() => void signOut()}>
            Sign out
          </Button>
        </header>
        <LicenseBanner />
        <main className="content" id="content">
          <Content />
        </main>
      </div>
    </div>
  );
}
