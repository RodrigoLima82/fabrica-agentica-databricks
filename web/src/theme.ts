import { useEffect, useState } from 'react';

export type ThemePref = 'dark' | 'light' | 'system';
const KEY = 'fabrica.theme';

function effective(pref: ThemePref): 'dark' | 'light' {
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

type NativeBridge = { webkit?: { messageHandlers?: { fabrica?: { postMessage: (m: unknown) => void } } } };

function apply(pref: ThemePref): void {
  const t = effective(pref);
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'light' ? '#ffffff' : '#14161c');
  // App nativo do Mac: ajusta a barra de título da janela
  (window as unknown as NativeBridge).webkit?.messageHandlers?.fabrica?.postMessage({ theme: t });
}

export function initTheme(): void {
  apply((localStorage.getItem(KEY) as ThemePref) || 'dark');
}

export function useTheme(): [ThemePref, (p: ThemePref) => void] {
  const [pref, setPref] = useState<ThemePref>(() => (localStorage.getItem(KEY) as ThemePref) || 'dark');
  useEffect(() => {
    apply(pref);
    localStorage.setItem(KEY, pref);
    if (pref !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => apply('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [pref]);
  return [pref, setPref];
}
