// Relógio compartilhado para os rótulos "há X": atualiza a cada 15 s (só com a aba visível).
import { useEffect, useState } from 'react';

const listeners = new Set<() => void>();
let timer: number | undefined;
let now = Date.now();

export function useNow(): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((x) => x + 1);
    listeners.add(l);
    timer ??= window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      now = Date.now();
      for (const fn of listeners) fn();
    }, 15_000);
    return () => {
      listeners.delete(l);
      if (!listeners.size && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  }, []);
  return Math.max(now, Date.now() - 15_000);
}
