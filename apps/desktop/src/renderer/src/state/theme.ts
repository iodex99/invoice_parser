/** Light / dark theme: the user's choice, or the system setting. Stored on this computer only. */
import { useCallback, useEffect, useState } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'ip.theme';

export function readThemePref(): ThemePref {
  const v = window.localStorage.getItem(KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function resolveTheme(pref: ThemePref, systemDark: boolean): Theme {
  if (pref === 'system') return systemDark ? 'dark' : 'light';
  return pref;
}

function systemDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

export function applyTheme(pref: ThemePref = readThemePref()): Theme {
  const theme = resolveTheme(pref, systemDark());
  document.documentElement.dataset.theme = theme;
  return theme;
}

/** The stored preference, the theme in effect, and a setter; follows the system while the preference is "system". */
export function useTheme(): { pref: ThemePref; theme: Theme; setPref: (p: ThemePref) => void } {
  const [pref, setPrefState] = useState<ThemePref>(readThemePref);
  const [theme, setTheme] = useState<Theme>(() => resolveTheme(readThemePref(), systemDark()));

  useEffect(() => {
    setTheme(applyTheme(pref));
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq || pref !== 'system') return;
    const on = (): void => setTheme(applyTheme('system'));
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [pref]);

  const setPref = useCallback((p: ThemePref) => {
    if (p === 'system') window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, p);
    setPrefState(p);
    // other open screens (the shell and the palette) read the same preference
    window.dispatchEvent(new CustomEvent('ip-theme', { detail: p }));
  }, []);

  useEffect(() => {
    const on = (e: Event): void => setPrefState((e as CustomEvent<ThemePref>).detail);
    window.addEventListener('ip-theme', on);
    return () => window.removeEventListener('ip-theme', on);
  }, []);

  return { pref, theme, setPref };
}
