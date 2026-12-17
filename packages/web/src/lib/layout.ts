import { useEffect, useState } from 'react';

/** Tracks a CSS media query, e.g. "(min-width: 1280px)". */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** A boolean remembered in localStorage (per browser), e.g. whether a sidebar is open. */
export function usePersistedFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [value, setValue] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : raw === '1';
    } catch {
      return initial;
    }
  });
  const set = (v: boolean) => {
    setValue(v);
    try {
      localStorage.setItem(key, v ? '1' : '0');
    } catch {
      // ignore
    }
  };
  return [value, set];
}

/** A number remembered in localStorage; null when never set (use the default layout). */
export function usePersistedNumber(
  key: string,
): [number | null, (v: number | null, persist?: boolean) => void] {
  const [value, setValue] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(key);
      const n = raw === null ? NaN : Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  });
  const set = (v: number | null, persist = true) => {
    setValue(v);
    if (!persist) return;
    try {
      if (v === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(Math.round(v)));
    } catch {
      // ignore
    }
  };
  return [value, set];
}
