// @vitest-environment jsdom
/**
 * A press on the circuit canvas focuses the canvas (so Edit > Undo acts on
 * the circuit), unless what was pressed takes focus itself.
 *
 * #422 focused the canvas on every mousedown whose target was not a form
 * control. The Pro Cardputer ADV focuses itself on pointerdown to read the
 * PC keyboard and releases every key on blur; its shadow host is the
 * retargeted target, so the canvas took focus from it and its keyboard died.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { canvasMayTakeFocus } from '../utils/canvasFocus';

let canvas: HTMLDivElement;

function pathOf(target: Element): EventTarget[] {
  let path: EventTarget[] = [];
  canvas.addEventListener('mousedown', (e) => (path = e.composedPath()), { once: true });
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
  return path;
}

function setup(): void {
  canvas = document.createElement('div');
  canvas.tabIndex = 0;
  document.body.appendChild(canvas);
}
afterEach(() => canvas.remove());

describe('canvasMayTakeFocus', () => {
  it('takes focus for a press on the canvas or on a plain part', () => {
    setup();
    const part = document.createElement('div');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    part.appendChild(svg);
    canvas.appendChild(part);
    expect(canvasMayTakeFocus(pathOf(canvas), canvas, document.body)).toBe(true);
    expect(canvasMayTakeFocus(pathOf(svg), canvas, document.body)).toBe(true);
  });

  it('leaves a form control or editable text alone', () => {
    setup();
    for (const html of ['<button>b</button>', '<input>', '<select></select>', '<span contenteditable="true">t</span>']) {
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      canvas.appendChild(wrap);
      expect(canvasMayTakeFocus(pathOf(wrap.firstElementChild!), canvas, document.body)).toBe(false);
    }
  });

  it('leaves a part with its own tab stop alone, pressed inside its shadow root', () => {
    setup();
    // Like <velxio-cardputer-adv>: tabIndex 0 on the host, a screen inside an open shadow root.
    const host = document.createElement('div');
    host.tabIndex = 0;
    const screen = document.createElement('canvas');
    host.attachShadow({ mode: 'open' }).appendChild(screen);
    canvas.appendChild(host);
    host.focus(); // its pointerdown handler
    expect(canvasMayTakeFocus(pathOf(screen), canvas, document.activeElement)).toBe(false);
  });

  it('leaves a part alone that already holds focus without a tab stop of its own', () => {
    setup();
    const host = document.createElement('div');
    host.setAttribute('tabindex', '-1');
    const inner = document.createElement('div');
    host.attachShadow({ mode: 'closed' }).appendChild(inner);
    canvas.appendChild(host);
    host.focus();
    expect(document.activeElement).toBe(host);
    expect(canvasMayTakeFocus(pathOf(inner), canvas, document.activeElement)).toBe(false);
    // The same part, not focused: the canvas takes focus.
    host.blur();
    expect(canvasMayTakeFocus(pathOf(inner), canvas, document.activeElement)).toBe(true);
  });
});
