import { useCallback, useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';
const KEY = 'so-mind.theme';

/** Stored choice, else the OS preference. */
function initial(): Theme {
  const saved = (localStorage.getItem(KEY) ?? localStorage.getItem('so-memory.theme'));
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

// One source of truth for every component: the sidebar toggle and the settings page
// both read and write it, so they cannot drift apart.
let current: Theme = initial();
const listeners = new Set<() => void>();

function apply(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}
apply(current);

function setTheme(next: Theme): void {
  if (next === current) return;
  current = next;
  localStorage.setItem(KEY, next);
  apply(next);
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** `[theme, toggle, set]`. The CSS tokens react to `data-theme` on <html>. */
export function useTheme(): [Theme, () => void, (t: Theme) => void] {
  const theme = useSyncExternalStore(subscribe, () => current);
  const toggle = useCallback(() => setTheme(current === 'dark' ? 'light' : 'dark'), []);
  return [theme, toggle, setTheme];
}
