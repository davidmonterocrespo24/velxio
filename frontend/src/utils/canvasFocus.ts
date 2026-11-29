/**
 * Whether a mousedown on the circuit canvas may move keyboard focus to the
 * canvas itself, which makes the circuit the pane Edit > Undo acts on and
 * takes focus out of the code editor.
 *
 * It may not when what was pressed takes focus on its own: a form control,
 * a link, editable text, or any element with its own tab stop. A board that
 * reads the PC keyboard is one: the Pro Cardputer ADV focuses itself on
 * pointerdown, which comes before mousedown, and releases every key on
 * blur, so moving focus to the canvas killed its keyboard. The press is
 * read along the event's composed path, so an element inside a part's
 * shadow root counts too, and so does the part that already holds focus
 * (a closed shadow root shows only its host).
 */
const TAKES_FOCUS = 'button, input, textarea, select, a[href], [contenteditable]:not([contenteditable="false"])';

export function canvasMayTakeFocus(
  path: readonly EventTarget[],
  canvas: Element,
  active: Element | null,
): boolean {
  for (const node of path) {
    if (node === canvas) break;
    if (!(node instanceof Element)) continue;
    if (node === active) return false;
    if (node.matches(TAKES_FOCUS)) return false;
    const tabIndex = (node as Element & { tabIndex?: number }).tabIndex;
    if (node.hasAttribute('tabindex') && typeof tabIndex === 'number' && tabIndex >= 0) return false;
  }
  return true;
}
