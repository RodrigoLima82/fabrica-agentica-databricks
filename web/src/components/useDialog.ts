// Comportamento de diálogo modal: Esc fecha e o Tab fica preso dentro do diálogo.
import { useEffect, type RefObject } from 'react';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useDialog(ref: RefObject<HTMLElement | null>, onEscape: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el) return;
      // Só o diálogo de cima reage (o seletor de pastas abre por cima do Novo agente).
      const dialogs = [...document.querySelectorAll('[aria-modal="true"]')];
      if (dialogs[dialogs.length - 1] !== el) return;
      if (e.key === 'Escape') {
        // Os diálogos escutam no document: sem isto, o de baixo também fecharia no mesmo Esc.
        e.stopImmediatePropagation();
        onEscape();
      } else if (e.key === 'Tab') {
        const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        } else if (!el.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [ref, onEscape, enabled]);
}
