/**
 * Back navigation: the screens visited in this session, newest last.
 *
 * Moving between invoices in Review (Next, Previous) replaces the entry instead of adding one, so Back leaves the
 * invoices for the list they were opened from rather than stepping through every invoice seen. Opening the screen
 * already shown adds nothing.
 */
import type { Route } from './routes';

export const HISTORY_LIMIT = 40;

export interface Nav {
  route: Route;
  past: Route[];
}

/** Two routes show the same thing (a queue's filters compared as sets, a review by its document). */
export function sameRoute(a: Route, b: Route): boolean {
  if (a.name !== b.name) return false;
  switch (a.name) {
    case 'queue': {
      const o = b as typeof a;
      const sa = [...(a.status ?? [])].sort().join(',');
      const sb = [...(o.status ?? [])].sort().join(',');
      return sa === sb && (a.batchId ?? '') === (o.batchId ?? '');
    }
    case 'review':
      return a.docId === (b as typeof a).docId;
    case 'companies':
      return (a.edit ?? '') === ((b as typeof a).edit ?? '');
    case 'help':
      return (a.guide ?? '') === ((b as typeof a).guide ?? '');
    default:
      return true;
  }
}

export function push(nav: Nav, to: Route, replace = false): Nav {
  if (sameRoute(nav.route, to)) return { ...nav, route: to };
  if (replace || (nav.route.name === 'review' && to.name === 'review')) return { ...nav, route: to };
  return { route: to, past: [...nav.past, nav.route].slice(-HISTORY_LIMIT) };
}

export function pop(nav: Nav): Nav {
  const prev = nav.past[nav.past.length - 1];
  return prev ? { route: prev, past: nav.past.slice(0, -1) } : nav;
}

/** Leave a sub-view (an open form, a filtered list) for ``to``: step back when that is where we came from, so Back
 * afterwards does not reopen the sub-view; otherwise go there in place of it. */
export function leave(nav: Nav, to: Route): Nav {
  const prev = nav.past[nav.past.length - 1];
  return prev && sameRoute(prev, to) ? pop(nav) : push(nav, to, true);
}

const LABEL: Record<Route['name'], string> = {
  dashboard: 'Dashboard',
  companies: 'Companies',
  batches: 'Batches & upload',
  queue: 'Document queue',
  review: 'the invoice',
  exports: 'Tally exports',
  users: 'Users',
  account: 'My account',
  audit: 'Audit log',
  backups: 'Backups',
  license: 'Licence',
  privacy: 'Privacy & security',
  help: 'Help',
};

/** What a Back button says it returns to. */
export function routeLabel(r: Route): string {
  if (r.name === 'companies' && r.edit) return r.edit === 'new' ? 'the new company' : 'the company';
  if (r.name === 'queue' && r.batchId) return 'the batch';
  if (r.name === 'help' && r.guide) return 'the how-to';
  return LABEL[r.name];
}
