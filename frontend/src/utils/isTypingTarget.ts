/**
 * Whether a key event came from somewhere the user is typing text.
 *
 * Every window-level shortcut (R turns the selected part, Delete/Backspace
 * removes it, the digit keys recolour the selected wire, Ctrl+Z undoes a
 * circuit edit) must stand back when this is true, or the keystroke edits
 * the circuit instead of the text.
 *
 * The tag checks are not enough on their own: Monaco's focus sink on
 * Chromium is a plain <div class="native-edit-context"> (the EditContext
 * API), neither a form control nor contentEditable. With the tag-only guard
 * the code editor lost every "r" while a part was selected (issue #439), and
 * Backspace there deleted the selected part. So anything inside the editor
 * widget counts as typing too (`.inputarea` textarea on other browsers).
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
    return true;
  }
  return (
    typeof el.closest === 'function' &&
    el.closest('.monaco-editor, .dropdown-select, .dropdown-select-options') !== null
  );
}
