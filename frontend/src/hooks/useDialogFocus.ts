/**
 * Keyboard focus for a modal dialog: what `aria-modal="true"` promises and
 * the browser does not do by itself.
 *
 *  - On open, focus moves into the dialog (to the element itself, which
 *    carries tabIndex -1, so a screen reader starts at its labelled title).
 *  - Tab and Shift+Tab cycle inside it; nothing behind it is reachable.
 *  - On close, focus goes back to what had it before the dialog opened.
 *
 * Nested dialogs work: the inner one handles Tab on its own element and
 * stops the event there, so the outer dialog's handler never sees it.
 */
import { useEffect, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function useDialogFocus(ref: RefObject<HTMLElement | null>, active = true): void {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      // This dialog owns Tab: an outer dialog must not handle it too.
      e.stopPropagation();
      const list = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (element) => element.tabIndex >= 0,
      );
      if (list.length === 0) {
        e.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === el)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      }
    };
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('keydown', onKey);
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
  }, [ref, active]);
}
