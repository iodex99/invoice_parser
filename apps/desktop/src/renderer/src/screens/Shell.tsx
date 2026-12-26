import type { Dashboard, DocumentSummary } from '@invoice-parser/shared-types';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { get } from '../api';
import { CommandPalette, type Command } from '../components/CommandPalette';
import { BrandMark, Icon, type IconName } from '../components/Icon';
import { Button, Empty, PageHeader } from '../components/ui';
import { useInterval } from '../hooks';
import { offerFiles } from '../lib/dropped';
import { formatCount } from '../lib/format';
import { findGuides } from '../lib/guides';
import { routeLabel } from '../lib/history';
import { licenceNotice } from '../lib/licence';
import { isSettings, SETTINGS_PAGES, settingsPages } from '../lib/settingsPages';
import { serverNewerThanApp } from '../lib/updates';
import { useTheme, type ThemePref } from '../state/theme';
import { useSession, type Route } from '../state/session';
import { AccountScreen, ForcedTotpSetup, UsersScreen } from './Admin';
import { ForcedPasswordChange } from './Auth';
import { BatchesScreen } from './Batches';
import { CompaniesScreen } from './Companies';
import { DashboardScreen } from './Dashboard';
import { HelpScreen } from './Help';
import { ExportsScreen } from './Exports';
import { QueueScreen } from './Queue';
import { ReviewScreen } from './Review';
import { AuditScreen, BackupsScreen, LicenseScreen, PrivacyScreen } from './System';

type Counts = Partial<Record<string, number>>;

interface NavItem {
  route: Route['name'];
  label: string;
  icon: IconName;
  keywords?: string;
  /** a number worth a glance, from the dashboard counts */
  count?: (c: Counts) => number;
  countTone?: 'accent' | 'warn';
}

/** The work, in the order it is done, then the companies it is done for. */
const WORK: NavItem[] = [
  { route: 'dashboard', label: 'Home', icon: 'dashboard', keywords: 'dashboard overview start' },
  {
    route: 'batches',
    label: 'Upload',
    icon: 'upload',
    keywords: 'batches files drop pdf scan photo phone',
    count: (c) => (c.queued ?? 0) + (c.processing ?? 0),
  },
  {
    route: 'queue',
    label: 'Invoices',
    icon: 'inbox',
    keywords: 'document queue review check approve',
    count: (c) => (c.needs_review ?? 0) + (c.blocked ?? 0),
    countTone: 'warn',
  },
  {
    route: 'exports',
    label: 'Export to Tally',
    icon: 'export',
    keywords: 'exports tallyprime xlsx excel download',
    count: (c) => c.approved ?? 0,
  },
  { route: 'companies', label: 'Companies', icon: 'building', keywords: 'client gstin ledger setup' },
];

const HELP: NavItem = { route: 'help', label: 'Help', icon: 'help', keywords: 'shortcuts how glossary' };

// Reviewer accounts (from before the roles were merged) have the same permissions as User
const ROLE_LABEL: Record<string, string> = { firm_admin: 'Firm Admin', reviewer: 'User', user: 'User' };
const COLLAPSE_KEY = 'ip.sidebar.collapsed';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? (parts[parts.length - 1]![0] ?? '') : '')).toUpperCase();
}

/** Shown to everyone when payment is due or overdue, or the app is read-only; only the admin gets the button. */
function LicenseBanner(): ReactNode {
  const { license, navigate, can } = useSession();
  const admin = can('manage_settings');
  const notice = licenceNotice(license, admin);
  if (!notice) return null;
  return (
    <div className={`banner ${notice.tone === 'warning' ? 'banner-warning' : 'banner-error'}`} role="status">
      <Icon name="alert" size={18} />
      <span>{notice.text}</span>
      {admin ? (
        <Button small onClick={() => navigate({ name: 'license' })}>
          Licence details
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Shown when the server was updated while this app was open (by a colleague, or before this app was restarted):
 * the new version of the app is installed next to this one, and Restart opens it.
 */
function AppUpdatedBanner(): ReactNode {
  const [app, setApp] = useState<{ version: string; packaged: boolean } | null>(null);
  const [newer, setNewer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void window.ip.appInfo().then(setApp, () => undefined);
  }, []);
  const check = useCallback(() => {
    if (!app?.packaged) return;
    void window.ip.health().then((r) => {
      if (r.ok) setNewer(serverNewerThanApp(app, (r.data as { version?: unknown } | null)?.version));
    });
  }, [app]);
  useEffect(() => {
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [check]);
  useInterval(check, 60_000);
  if (!newer) return null;
  const restart = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const r = await window.ip.restartUpdated(newer);
    if (!r.ok) {
      setError(r.error.message);
      setBusy(false);
    }
  };
  return (
    <div className="banner banner-warning" role="status">
      <Icon name="alert" size={18} />
      <span>
        Invoice Parser was updated to version {newer} on the server. Save your work and restart the app to use it;
        you will be asked to sign in again.
        {error ? <span className="hint-error"> {error}</span> : null}
      </span>
      <Button small variant="primary" busy={busy} onClick={() => void restart()}>
        Restart now
      </Button>
    </div>
  );
}

function CompanySwitcher(): ReactNode {
  const { companies, companyId, setCompanyId, navigate, reloadCompanies } = useSession();
  const id = useId();
  if (!companies.length) {
    return (
      <Button small variant="primary" onClick={() => navigate({ name: 'companies', edit: 'new' })}>
        <Icon name="plus" size={15} /> Add a company
      </Button>
    );
  }
  const current = companies.find((c) => c.id === companyId);
  return (
    <div className="company-switcher">
      <span className="company-avatar" aria-hidden>
        {initials(current?.name ?? '?')}
      </span>
      <div className="company-select">
        <label htmlFor={id}>Company</label>
        <select
          id={id}
          value={companyId ?? ''}
          onChange={(e) => setCompanyId(e.target.value)}
          // opening the list loads it again, so a company a colleague just added is there
          onFocus={() => void reloadCompanies()}
          onMouseDown={() => void reloadCompanies()}
        >
          {companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <Icon name="chevronDown" size={15} className="company-caret" />
    </div>
  );
}

const THEME_OPTIONS: { value: ThemePref; label: string; icon: IconName }[] = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'system', label: 'System', icon: 'monitor' },
];

function UserMenu(): ReactNode {
  const { user, navigate, signOut } = useSession();
  const { pref, setPref } = useTheme();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <div
      className="user-menu"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
          ref.current?.querySelector<HTMLButtonElement>('.user-chip')?.focus();
        }
      }}
    >
      <button
        type="button"
        className="user-chip"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="avatar" aria-hidden>
          {initials(user.display_name)}
        </span>
        <span className="user-text">
          <span className="user-name">{user.display_name}</span>
          <span className="user-role">{ROLE_LABEL[user.role] ?? user.role}</span>
        </span>
        <Icon name="chevronDown" size={15} />
      </button>
      {open ? (
        <div className="menu" id={menuId} role="menu">
          <div className="menu-head">
            <span className="avatar avatar-lg" aria-hidden>
              {initials(user.display_name)}
            </span>
            <div>
              <div className="user-name">{user.display_name}</div>
              <div className="user-role">
                {user.username} · {ROLE_LABEL[user.role] ?? user.role}
              </div>
            </div>
          </div>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              setOpen(false);
              navigate({ name: 'account' });
            }}
          >
            <Icon name="user" size={16} /> My account
          </button>
          <div className="menu-label">Appearance</div>
          <div className="segmented" role="group" aria-label="Appearance">
            {THEME_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={pref === o.value ? 'on' : ''}
                aria-pressed={pref === o.value}
                onClick={() => setPref(o.value)}
              >
                <Icon name={o.icon} size={15} /> {o.label}
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-item menu-danger" onClick={() => void signOut()}>
            <Icon name="logout" size={16} /> Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The tabs across the Settings pages. */
function SettingsTabs({ page }: { page: Route['name'] }): ReactNode {
  const { can, navigate } = useSession();
  return (
    <nav className="set-tabs" aria-label="Settings">
      {settingsPages(can).map((p) => (
        <button
          key={p.route}
          type="button"
          className={`set-tab${p.route === page ? ' on' : ''}`}
          aria-current={p.route === page ? 'page' : undefined}
          onClick={() => navigate({ name: p.route }, { replace: true })}
        >
          {p.label}
        </button>
      ))}
    </nav>
  );
}

function Content(): ReactNode {
  const { route, can } = useSession();
  // staff reach a settings page only by an old link or a typed route; say so plainly
  const needs = SETTINGS_PAGES.find((p) => p.route === route.name)?.perm;
  if (needs && !can(needs)) {
    return (
      <div>
        <PageHeader title="Firm Admin only" />
        <Empty>This page is for the firm’s administrator.</Empty>
      </div>
    );
  }
  switch (route.name) {
    case 'dashboard':
      return <DashboardScreen />;
    case 'companies':
      return <CompaniesScreen />;
    case 'batches':
      return <BatchesScreen />;
    case 'queue':
      return <QueueScreen route={route} />;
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
      return <HelpScreen guide={route.guide} />;
  }
}

/** Counts for the sidebar badges; refreshed every half minute (sooner while files are read) and with the screen. */
function useNavCounts(): Counts {
  const { companyId, route } = useSession();
  const [counts, setCounts] = useState<Counts>({});
  const load = useCallback(() => {
    get<Dashboard>('/api/dashboard', companyId ? { company_id: companyId } : undefined)
      .then((d) => setCounts(d.documents_by_status))
      .catch(() => undefined);
  }, [companyId]);
  useEffect(load, [load, route.name]);
  const reading = (counts.queued ?? 0) + (counts.processing ?? 0) > 0;
  useInterval(load, reading || route.name === 'batches' ? 5_000 : 30_000);
  return counts;
}

export function Shell(): ReactNode {
  const { user, can, route, navigate, signOut, companyId, company, readOnly, previous, back } = useSession();
  const { pref, setPref } = useTheme();
  const [collapsed, setCollapsed] = useState(() => window.localStorage.getItem(COLLAPSE_KEY) === '1');
  const [palette, setPalette] = useState(false);
  const counts = useNavCounts();

  // each screen opens at the top, not at the previous screen's scroll position (a new filter or search on the
  // same screen keeps its place)
  const page =
    route.name === 'review'
      ? `review:${route.docId}`
      : route.name === 'companies'
        ? `companies:${route.edit ?? ''}`
        : route.name === 'help'
          ? `help:${route.guide ?? ''}`
          : route.name === 'queue'
            ? `queue:${route.batchId ?? ''}`
            : route.name;
  useEffect(() => {
    const el = document.getElementById('content');
    if (el) el.scrollTop = 0;
  }, [page]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Back as in a browser: Alt + Left, or the mouse's back button. Not while a dialog is open.
  useEffect(() => {
    const dialogOpen = (): boolean => !!document.querySelector('.modal, .palette');
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowLeft' && !dialogOpen()) {
        e.preventDefault();
        back();
      }
    };
    const onMouse = (e: MouseEvent): void => {
      if (e.button === 3 && !dialogOpen()) {
        e.preventDefault();
        back();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseup', onMouse);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseup', onMouse);
    };
  }, [back]);

  const toggleCollapsed = (): void => {
    setCollapsed((c) => {
      window.localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1');
      return !c;
    });
  };

  const settings = useMemo(() => settingsPages(can), [can]);
  const foot: NavItem[] = settings.length
    ? [{ route: settings[0]!.route, label: 'Settings', icon: 'settings' }, HELP]
    : [HELP];

  // files can be dropped on any screen: they are taken to Upload, for the company chosen at the top
  const [dragging, setDragging] = useState(false);
  const canDrop = can('upload') && !readOnly && !!companyId;
  const takesDrop = (e: DragEvent): boolean =>
    canDrop && Array.from(e.dataTransfer?.types ?? []).includes('Files') && !document.querySelector('.modal, .palette');
  const onDrop = (e: DragEvent): void => {
    if (!takesDrop(e)) return;
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (navigate({ name: 'batches' })) offerFiles(files);
  };

  const commands = useMemo<Command[]>(() => {
    const out: Command[] = [];
    const toReview = (counts.needs_review ?? 0) + (counts.blocked ?? 0);
    if (can('review') && toReview)
      out.push({
        id: 'act-review',
        group: 'Suggested',
        label: 'Check invoices',
        hint: `${formatCount(toReview)} waiting`,
        icon: 'eye',
        keywords: 'next review queue start',
        run: () => navigate({ name: 'queue', status: ['needs_review', 'blocked'] }),
      });
    if (can('upload') && !readOnly)
      out.push({
        id: 'act-upload',
        group: 'Suggested',
        label: 'Upload invoices',
        hint: 'PDFs, scans, photos',
        icon: 'upload',
        keywords: 'add files batch drop',
        run: () => navigate({ name: 'batches' }),
      });
    if (can('export') && (counts.approved ?? 0) > 0)
      out.push({
        id: 'act-export',
        group: 'Suggested',
        label: 'Export approved invoices to Tally',
        hint: `${formatCount(counts.approved ?? 0)} approved`,
        icon: 'export',
        keywords: 'tallyprime excel download',
        run: () => navigate({ name: 'exports' }),
      });
    for (const i of [...WORK, ...settings.map((p) => ({ ...p, icon: 'settings' as const })), HELP])
      out.push({ id: `go-${i.route}`, group: 'Go to', label: i.label, icon: i.icon, keywords: i.keywords, run: () => navigate({ name: i.route } as Route) });
    for (const g of findGuides('', can))
      out.push({
        id: `guide-${g.id}`,
        group: 'How to',
        label: g.title,
        icon: 'help',
        keywords: `how guide ${g.keywords}`,
        run: () => navigate({ name: 'help', guide: g.id }),
      });
    out.push({
      id: 'go-account',
      group: 'Go to',
      label: 'My account',
      icon: 'user',
      keywords: 'password two-step totp',
      run: () => navigate({ name: 'account' }),
    });
    for (const o of THEME_OPTIONS)
      out.push({
        id: `theme-${o.value}`,
        group: 'Appearance',
        label: `${o.label} theme`,
        hint: pref === o.value ? 'current' : undefined,
        icon: o.icon,
        keywords: 'dark light mode colour color',
        run: () => setPref(o.value),
      });
    out.push({
      id: 'sidebar',
      group: 'Appearance',
      label: collapsed ? 'Expand the sidebar' : 'Collapse the sidebar',
      icon: 'panelLeft',
      keywords: 'menu narrow',
      run: toggleCollapsed,
    });
    out.push({ id: 'signout', group: 'Account', label: 'Sign out', icon: 'logout', run: () => void signOut() });
    return out;
  }, [can, counts, settings, navigate, pref, setPref, collapsed, signOut, readOnly]);

  const openDocument = (doc: DocumentSummary, all: DocumentSummary[]): void =>
    void navigate({ name: 'review', docId: doc.id, queue: all.map((d) => d.id) });

  if (user.must_change_password) return <ForcedPasswordChange />;
  if (user.totp_setup_required) return <ForcedTotpSetup />;
  const active = route.name === 'review' ? 'queue' : isSettings(route.name) ? settings[0]?.route : route.name;
  const link = (i: NavItem): ReactNode => {
    const n = i.count?.(counts) ?? 0;
    return (
      <li key={i.route}>
        <button
          type="button"
          className={`nav-link${active === i.route ? ' active' : ''}`}
          aria-current={active === i.route ? 'page' : undefined}
          title={collapsed ? i.label : undefined}
          onClick={() => navigate({ name: i.route } as Route)}
        >
          <Icon name={i.icon} size={18} />
          <span className="nav-label">{i.label}</span>
          {n > 0 ? (
            <span className={`nav-count${i.countTone ? ` nav-count-${i.countTone}` : ''}`}>
              {n > 999 ? '999+' : n}
              <span className="sr-only"> waiting</span>
            </span>
          ) : null}
        </button>
      </li>
    );
  };
  return (
    <div
      className={`shell${collapsed ? ' shell-collapsed' : ''}`}
      onDragOver={(e) => {
        if (!takesDrop(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <nav className="sidebar" aria-label="Main">
        <div className="sb-brand">
          <BrandMark size={32} />
          <div className="sb-brand-text">
            <div className="brand-name">Invoice Parser</div>
            <div className="brand-by">by Off Manual</div>
          </div>
        </div>
        <div className="sb-scroll">
          <ul>{WORK.map(link)}</ul>
          <ul className="nav-foot">{foot.map(link)}</ul>
        </div>
        <div className="sb-foot">
          <div className="sb-local" title="Invoices are read and stored on this firm's server. Only the licence check goes out.">
            <span className="live-dot" aria-hidden />
            <span className="sb-local-text">Invoices stay on this server</span>
          </div>
          <button
            type="button"
            className="sb-collapse"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
            title={collapsed ? 'Expand' : 'Collapse'}
          >
            <Icon name={collapsed ? 'chevronRight' : 'chevronLeft'} size={16} />
          </button>
        </div>
      </nav>
      <div className="main">
        <header className="topbar">
          <button
            type="button"
            className="icon-round topbar-back"
            onClick={back}
            style={previous ? undefined : { visibility: 'hidden' }}
            aria-label={previous ? `Back to ${routeLabel(previous)} (Alt + Left)` : 'Back'}
            title={previous ? `Back to ${routeLabel(previous)} (Alt + ←)` : undefined}
          >
            <Icon name="arrowLeft" size={18} />
          </button>
          <CompanySwitcher />
          <button type="button" className="topbar-search" onClick={() => setPalette(true)} aria-label="Search and commands (Ctrl+K)">
            <Icon name="search" size={16} />
            <span>Find an invoice or a page…</span>
            <kbd className="kbd">Ctrl K</kbd>
          </button>
          <div className="spacer" />
          <UserMenu />
        </header>
        <AppUpdatedBanner />
        <LicenseBanner />
        <main className="content" id="content">
          <div className="screen" key={route.name === 'review' ? `review-${route.docId}` : route.name}>
            {isSettings(route.name) && settings.length ? <SettingsTabs page={route.name} /> : null}
            <Content />
          </div>
        </main>
      </div>
      {dragging ? (
        <div className="drop-over" aria-hidden>
          <div className="drop-card">
            <Icon name="upload" size={34} />
            <strong>Drop to upload</strong>
            <span>for {company?.name}</span>
          </div>
        </div>
      ) : null}
      {palette ? (
        <CommandPalette commands={commands} companyId={companyId} onOpenDocument={openDocument} onClose={() => setPalette(false)} />
      ) : null}
    </div>
  );
}
