import { describe, expect, it } from 'vitest';
import type { Route } from './routes';
import { HISTORY_LIMIT, leave, pop, push, routeLabel, sameRoute, type Nav } from './history';

const start: Nav = { route: { name: 'dashboard' }, past: [] };
const go = (nav: Nav, ...routes: Route[]): Nav => routes.reduce((n, r) => push(n, r), nav);

describe('back navigation', () => {
  it('goes back the way it came', () => {
    let n = go(start, { name: 'queue' }, { name: 'exports' });
    n = pop(n);
    expect(n.route).toEqual({ name: 'queue' });
    n = pop(n);
    expect(n.route).toEqual({ name: 'dashboard' });
    expect(pop(n)).toBe(n); // nothing further back
  });

  it('adds nothing for the screen already shown', () => {
    const n = go(start, { name: 'queue' }, { name: 'queue' });
    expect(n.past).toEqual([{ name: 'dashboard' }]);
  });

  it('steps through invoices without filling the history', () => {
    const q: Route = { name: 'queue', status: ['needs_review'] };
    const n = go(
      start,
      q,
      { name: 'review', docId: 'a', queue: ['a', 'b', 'c'] },
      { name: 'review', docId: 'b', queue: ['a', 'b', 'c'] },
      { name: 'review', docId: 'c', queue: ['a', 'b', 'c'] },
    );
    expect(n.route).toMatchObject({ docId: 'c' });
    expect(pop(n).route).toEqual(q);
  });

  it('compares queue filters as sets', () => {
    expect(sameRoute({ name: 'queue', status: ['a', 'b'] }, { name: 'queue', status: ['b', 'a'] })).toBe(true);
    expect(sameRoute({ name: 'queue', batchId: 'x' }, { name: 'queue' })).toBe(false);
    expect(sameRoute({ name: 'companies', edit: 'c1' }, { name: 'companies' })).toBe(false);
  });

  it('closing a form returns to the list without leaving it on the way back', () => {
    let n = go(start, { name: 'companies' }, { name: 'companies', edit: 'c1' });
    n = leave(n, { name: 'companies' });
    expect(n).toEqual({ route: { name: 'companies' }, past: [{ name: 'dashboard' }] });
    // opened straight from elsewhere (a link): the form is replaced by the list
    n = go(start, { name: 'companies', edit: 'new' });
    n = leave(n, { name: 'companies' });
    expect(n).toEqual({ route: { name: 'companies' }, past: [{ name: 'dashboard' }] });
  });

  it('keeps a bounded history', () => {
    let n = start;
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) n = push(n, { name: i % 2 ? 'queue' : 'exports' });
    expect(n.past).toHaveLength(HISTORY_LIMIT);
  });

  it('names where Back goes', () => {
    expect(routeLabel({ name: 'queue' })).toBe('Document queue');
    expect(routeLabel({ name: 'queue', batchId: 'b' })).toBe('the batch');
    expect(routeLabel({ name: 'companies', edit: 'new' })).toBe('the new company');
  });
});
