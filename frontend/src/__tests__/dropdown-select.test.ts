// @vitest-environment jsdom
/**
 * Popover-path tests for DropdownSelect.
 *
 * jsdom does not implement the HTML Popover API (`showPopover` / `hidePopover`
 * / `:popover-open`), so without a polyfill every test in the suite only hits
 * the native `<select>` fallback. This file polyfills the Popover API on
 * `HTMLElement.prototype` and exercises the custom popover path directly:
 * keyboard isolation, unrelated-scroll resilience, wheel isolation over the
 * canvas, typeahead accumulation, viewport flip-above, and screen-reader value
 * exposure.
 */
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropdownSelect } from '../components/ui/DropdownSelect';
import { useButtonKeyBindings } from '../hooks/useButtonKeyBindings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const openPopovers = new Set<HTMLElement>();

function makeToggleEvent(type: 'beforetoggle' | 'toggle', oldState: 'open' | 'closed', newState: 'open' | 'closed'): Event {
  const event = new Event(type, { bubbles: false, cancelable: type === 'beforetoggle' });
  Object.defineProperties(event, {
    oldState: { value: oldState },
    newState: { value: newState },
  });
  return event;
}

const origMatches = Element.prototype.matches;
let host: HTMLDivElement;
let root: Root;

function installPopoverPolyfill() {
  openPopovers.clear();
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      if (openPopovers.has(this)) return;
      const before = makeToggleEvent('beforetoggle', 'closed', 'open');
      this.dispatchEvent(before);
      if (before.defaultPrevented) return;
      openPopovers.add(this);
      this.dispatchEvent(makeToggleEvent('toggle', 'closed', 'open'));
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      if (!openPopovers.has(this)) return;
      this.dispatchEvent(makeToggleEvent('beforetoggle', 'open', 'closed'));
      openPopovers.delete(this);
      this.dispatchEvent(makeToggleEvent('toggle', 'open', 'closed'));
    },
  });
  Element.prototype.matches = function (this: Element, selector: string) {
    if (selector === ':popover-open') return openPopovers.has(this as HTMLElement);
    return origMatches.call(this, selector);
  };
}

function uninstallPopoverPolyfill() {
  openPopovers.clear();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).showPopover;
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).hidePopover;
  Element.prototype.matches = origMatches;
}

function invokePopoverTrigger(button: HTMLButtonElement) {
  act(() => {
    button.click();
    const targetId = button.getAttribute('popovertarget');
    const target = targetId ? document.getElementById(targetId) : null;
    if (!target) return;
    if (openPopovers.has(target)) target.hidePopover();
    else target.showPopover();
  });
}

function pressKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  let event!: KeyboardEvent;
  act(() => {
    event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
  });
  return event;
}

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

beforeEach(() => {
  installPopoverPolyfill();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  uninstallPopoverPolyfill();
});

describe('DropdownSelect popover path', () => {
  it('keeps keys typed in an open list and on the trigger from reaching window shortcuts', () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        createElement(DropdownSelect, {
          id: 'led-color',
          value: 'green',
          onValueChange: onChange,
          children: [
            createElement('option', { key: 'green', value: 'green' }, 'Green'),
            createElement('option', { key: 'red', value: 'red' }, 'Red'),
            createElement('option', { key: 'blue', value: 'blue' }, 'Blue'),
          ],
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('#led-color')!;
    const list = host.querySelector<HTMLDivElement>('#led-color-options')!;
    const windowKeys: string[] = [];
    const onWindowKey = (e: KeyboardEvent) => windowKeys.push(e.key);
    window.addEventListener('keydown', onWindowKey);

    try {
      // Opening via ArrowDown on the closed trigger does not bubble to window.
      trigger.focus();
      pressKey(trigger, 'ArrowDown');
      expect(windowKeys).toEqual([]);

      invokePopoverTrigger(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      // Typing 'r', navigation keys, Backspace, Delete, and Escape stay inside the list.
      for (const key of ['r', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Backspace', 'Delete', 'Escape']) {
        pressKey(document.activeElement ?? list, key);
      }
      expect(windowKeys).toEqual([]);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
  });

  it('skips pushbutton key bindings while focused on the trigger or an open option', () => {
    const buttonHost = document.createElement('div');
    buttonHost.dataset.componentId = 'btn-1';
    buttonHost.innerHTML = '<div class="web-component-container"><button></button></div>';
    document.body.appendChild(buttonHost);
    const wokwiEl = buttonHost.querySelector('button')!;
    const pressed = vi.fn();
    wokwiEl.addEventListener('button-press', pressed);

    function Harness() {
      useButtonKeyBindings([
        { id: 'btn-1', metadataId: 'pushbutton', properties: { key: 'ArrowDown' } },
        { id: 'btn-1', metadataId: 'pushbutton', properties: { key: 'r' } },
      ]);
      return createElement(DropdownSelect, {
        id: 'color',
        value: 'green',
        onValueChange: () => {},
        children: [
          createElement('option', { key: 'green', value: 'green' }, 'Green'),
          createElement('option', { key: 'red', value: 'red' }, 'Red'),
        ],
      });
    }

    try {
      act(() => root.render(createElement(Harness)));
      const trigger = host.querySelector<HTMLButtonElement>('#color')!;
      const option = host.querySelector<HTMLButtonElement>('#color-options button')!;

      // Right after a pick, focus is back on the closed trigger: keys must not fire bound buttons.
      trigger.focus();
      pressKey(trigger, 'r');
      pressKey(trigger, 'ArrowDown');
      expect(pressed).not.toHaveBeenCalled();

      // Inside an open option list, keys must not fire bound buttons either.
      invokePopoverTrigger(trigger);
      option.focus();
      pressKey(option, 'r');
      pressKey(option, 'ArrowDown');
      expect(pressed).not.toHaveBeenCalled();
    } finally {
      buttonHost.remove();
    }
  });

  it('ignores scrolls in unrelated containers, and closes only on ancestor scroll or resize', () => {
    const serialLog = document.createElement('div');
    document.body.appendChild(serialLog);

    try {
      act(() => {
        root.render(
          createElement(
            'div',
            { className: 'ancestor-scroller' },
            createElement(DropdownSelect, {
              id: 'line-end',
              value: 'nl',
              onValueChange: () => {},
              children: [
                createElement('option', { key: 'none', value: 'none' }, 'No line ending'),
                createElement('option', { key: 'nl', value: 'nl' }, 'Newline'),
                createElement('option', { key: 'cr', value: 'cr' }, 'Carriage return'),
              ],
            }),
          ),
        );
      });

      const trigger = host.querySelector<HTMLButtonElement>('#line-end')!;
      const list = host.querySelector<HTMLDivElement>('#line-end-options')!;
      const ancestor = host.querySelector<HTMLDivElement>('.ancestor-scroller')!;

      invokePopoverTrigger(trigger);
      expect(openPopovers.has(list)).toBe(true);

      // Unrelated container scroll (e.g. serial monitor autoscroll) keeps list open.
      act(() => {
        serialLog.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(openPopovers.has(list)).toBe(true);

      // Scrolling inside the options list itself keeps it open.
      act(() => {
        list.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(openPopovers.has(list)).toBe(true);

      // Scrolling an ancestor that moves the trigger closes the list.
      act(() => {
        ancestor.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(openPopovers.has(list)).toBe(false);

      // Re-open and confirm window resize also closes it.
      invokePopoverTrigger(trigger);
      expect(openPopovers.has(list)).toBe(true);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(openPopovers.has(list)).toBe(false);
    } finally {
      serialLog.remove();
    }
  });

  it('keeps wheel events inside the open list from reaching a parent canvas zoom handler', () => {
    const onCanvasWheel = vi.fn();
    host.className = 'canvas-content';
    host.addEventListener('wheel', onCanvasWheel);

    act(() => {
      root.render(
        createElement(DropdownSelect, {
          id: 'keypad-key',
          value: '0',
          onValueChange: () => {},
          children: Array.from({ length: 12 }, (_, i) =>
            createElement('option', { key: i, value: String(i) }, `Key ${i}`),
          ),
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('#keypad-key')!;
    const list = host.querySelector<HTMLDivElement>('#keypad-key-options')!;
    invokePopoverTrigger(trigger);

    const option = list.querySelector<HTMLButtonElement>('button')!;
    const plainWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
    act(() => {
      option.dispatchEvent(plainWheel);
    });
    expect(onCanvasWheel).not.toHaveBeenCalled();
    expect(plainWheel.defaultPrevented).toBe(false);

    const pinchWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -40 });
    act(() => {
      option.dispatchEvent(pinchWheel);
    });
    expect(onCanvasWheel).not.toHaveBeenCalled();
    expect(pinchWheel.defaultPrevented).toBe(true);
  });

  it('accumulates typeahead letters instead of jumping to the next match on every character', () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        createElement(DropdownSelect, {
          id: 'board-filter',
          value: 'all',
          onValueChange: onChange,
          children: [
            createElement('option', { key: 'all', value: 'all' }, 'All boards'),
            createElement('option', { key: 'uno', value: 'uno' }, 'Arduino Uno'),
            createElement('option', { key: 'esp32', value: 'esp32' }, 'ESP32'),
            createElement('option', { key: 'esp32-c3', value: 'esp32-c3' }, 'ESP32-C3'),
            createElement('option', { key: 'esp32-c6', value: 'esp32-c6' }, 'ESP32-C6'),
            createElement('option', { key: 'esp32-s2', value: 'esp32-s2' }, 'ESP32-S2'),
            createElement('option', { key: 'esp32-s3', value: 'esp32-s3' }, 'ESP32-S3'),
          ],
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('#board-filter')!;
    const list = host.querySelector<HTMLDivElement>('#board-filter-options')!;
    invokePopoverTrigger(trigger);

    for (const ch of 'esp32') {
      pressKey(document.activeElement ?? list, ch);
    }
    expect(document.activeElement?.textContent).toBe('ESP32');

    // Continuing the prefix jumps to the specific variant.
    for (const ch of '-s3') {
      pressKey(document.activeElement ?? list, ch);
    }
    expect(document.activeElement?.textContent).toBe('ESP32-S3');

    // Pressing the same initial letter repeatedly cycles through matches.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    pressKey(document.activeElement ?? list, 'e');
    expect(document.activeElement?.textContent).toBe('ESP32');
    pressKey(document.activeElement ?? list, 'e');
    expect(document.activeElement?.textContent).toBe('ESP32-C3');
  });

  it('flips the list above the trigger when space below is too small for the rows', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(700);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1000);

    act(() => {
      root.render(
        createElement(DropdownSelect, {
          id: 'bottom-select',
          value: 'a',
          onValueChange: () => {},
          children: [
            createElement('option', { key: 'a', value: 'a' }, 'Alpha'),
            createElement('option', { key: 'b', value: 'b' }, 'Beta'),
            createElement('option', { key: 'c', value: 'c' }, 'Gamma'),
            createElement('option', { key: 'd', value: 'd' }, 'Delta'),
          ],
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('#bottom-select')!;
    const list = host.querySelector<HTMLDivElement>('#bottom-select-options')!;

    // 60px below (1 row), 600px above -> should flip above instead of opening a 1-row slit.
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(rect(100, 610, 140, 30));
    invokePopoverTrigger(trigger);
    expect(list.style.top).toBe('auto');
    expect(list.style.bottom).toBe('94px');

    // Close, move trigger near top -> should open below.
    invokePopoverTrigger(trigger);
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(rect(100, 100, 140, 30));
    invokePopoverTrigger(trigger);
    expect(list.style.top).toBe('134px');
    expect(list.style.bottom).toBe('auto');
  });

  it('exposes the selected value via aria-describedby when labelled by aria-label or <label>', () => {
    function Demo() {
      const [val, setVal] = useState('red');
      return createElement(
        'div',
        null,
        createElement('label', { htmlFor: 'labeled-select' }, 'LED Color'),
        createElement(DropdownSelect, {
          id: 'labeled-select',
          value: val,
          onValueChange: setVal,
          children: [
            createElement('option', { key: 'red', value: 'red' }, 'Red'),
            createElement('option', { key: 'green', value: 'green' }, 'Green'),
          ],
        }),
        createElement(DropdownSelect, {
          id: 'aria-labeled-select',
          'aria-label': 'Board',
          value: 'esp32',
          onValueChange: () => {},
          children: createElement('option', { value: 'esp32' }, 'ESP32'),
        }),
        createElement(DropdownSelect, {
          id: 'unlabeled-select',
          value: 'nl',
          onValueChange: () => {},
          children: createElement('option', { value: 'nl' }, 'Newline'),
        }),
      );
    }

    act(() => root.render(createElement(Demo)));

    const labeledTrigger = host.querySelector<HTMLButtonElement>('#labeled-select')!;
    expect(labeledTrigger.getAttribute('aria-describedby')).toBe('labeled-select-value');
    expect(host.querySelector('#labeled-select-value')?.textContent).toBe('Red');

    const ariaTrigger = host.querySelector<HTMLButtonElement>('#aria-labeled-select')!;
    expect(ariaTrigger.getAttribute('aria-label')).toBe('Board');
    expect(ariaTrigger.getAttribute('aria-describedby')).toBe('aria-labeled-select-value');
    expect(host.querySelector('#aria-labeled-select-value')?.textContent).toBe('ESP32');

    // Unlabelled trigger already exposes its value as its accessible name — no redundant describedby.
    const unlabeledTrigger = host.querySelector<HTMLButtonElement>('#unlabeled-select')!;
    expect(unlabeledTrigger.getAttribute('aria-describedby')).toBeNull();
  });
});
