/** What the bar above a list shows (pure, unit-tested): the same rules for every list in the app. */

/** A list this short is read at a glance: no search, tabs or filters above it. */
export const SHORT_LIST = 8;

export interface Tab<T extends string> {
  value: T;
  label: string;
  n: number;
  title?: string;
  /** Stays in its place with nothing in it. */
  keep?: boolean;
}

/** Whether the bar is worth its space. A filter that is on keeps it, so it can be taken off again. */
export const showTools = (total: number, filtered: boolean): boolean => filtered || total > SHORT_LIST;

/** The tabs with something in them, plus the first, the chosen one and any that stay; none when only one is left. */
export function shownTabs<T extends string>(tabs: readonly Tab<T>[], chosen: T): Tab<T>[] {
  const out = tabs.filter((t, i) => i === 0 || t.keep || t.n > 0 || t.value === chosen);
  return out.length > 1 ? out : [];
}

/** How many of these choices are not at their usual value: the number on the Filters button. */
export const countOn = (...on: boolean[]): number => on.filter(Boolean).length;
