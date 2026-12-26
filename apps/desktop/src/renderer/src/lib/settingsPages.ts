/** The pages behind Settings, in the order of its tabs. Only a Firm Admin has them. */
import type { Permission } from '@invoice-parser/shared-types';
import type { Route } from './routes';

export type SettingsPage = 'users' | 'license' | 'backups' | 'audit' | 'privacy';

export const SETTINGS_PAGES: readonly { route: SettingsPage; label: string; perm: Permission; keywords: string }[] = [
  { route: 'users', label: 'Users', perm: 'manage_users', keywords: 'settings team staff roles people' },
  { route: 'license', label: 'Licence & updates', perm: 'manage_settings', keywords: 'settings license subscription seats version update' },
  { route: 'backups', label: 'Backups', perm: 'backup', keywords: 'settings restore copy' },
  { route: 'audit', label: 'Audit log', perm: 'view_audit', keywords: 'settings history who changed' },
  { route: 'privacy', label: 'Privacy', perm: 'manage_settings', keywords: 'settings security retention network' },
];

export const settingsPages = (can: (p: Permission) => boolean): typeof SETTINGS_PAGES =>
  SETTINGS_PAGES.filter((p) => can(p.perm));

export const isSettings = (name: Route['name']): name is SettingsPage => SETTINGS_PAGES.some((p) => p.route === name);
