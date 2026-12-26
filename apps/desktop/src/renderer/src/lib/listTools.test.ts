import { describe, expect, it } from 'vitest';
import { countOn, SHORT_LIST, shownTabs, showTools } from './listTools';

describe('the bar above a list', () => {
  it('is left out for a short list, unless a filter has to be taken off', () => {
    expect(showTools(SHORT_LIST, false)).toBe(false);
    expect(showTools(SHORT_LIST + 1, false)).toBe(true);
    expect(showTools(0, true)).toBe(true);
  });

  it('shows only tabs with something in them, the first and the chosen one', () => {
    const tabs = [
      { value: 'all', label: 'All', n: 3 },
      { value: 'a', label: 'A', n: 0 },
      { value: 'b', label: 'B', n: 3 },
      { value: 'c', label: 'C', n: 0 },
    ];
    expect(shownTabs(tabs, 'all').map((t) => t.value)).toEqual(['all', 'b']);
    expect(shownTabs(tabs, 'c').map((t) => t.value)).toEqual(['all', 'b', 'c']);
    expect(shownTabs([tabs[0]!, { ...tabs[1]!, keep: true }], 'all').map((t) => t.value)).toEqual(['all', 'a']);
    // one tab alone chooses nothing
    expect(shownTabs(tabs.slice(0, 2), 'all')).toEqual([]);
  });

  it('counts the filters in use', () => {
    expect(countOn(true, false, true)).toBe(2);
  });
});
