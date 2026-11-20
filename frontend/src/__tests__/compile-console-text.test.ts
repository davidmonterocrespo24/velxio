// @vitest-environment jsdom
/**
 * The Output console reads cleanly (velxio/velxio-prod#282 and #294).
 *
 * - #294: its lines broke inside any word ("pro / perties", "resista /
 *   nce"): the line style used word-break: break-all, which cuts a word even
 *   when it would fit whole on the next line. And the Circuit check group
 *   wore a BOARD tag, on a canvas with no board too.
 * - #282: "Compilation successful" was #66bb6a in both themes, 2.4:1 on the
 *   light theme's white (4.5:1 is the floor for text).
 * - #298: with the file explorer hidden, the account box (Sign in / Sign
 *   up) sits fixed in the bottom-left corner, over the start of the last
 *   lines. The console keeps that strip clear.
 * - #281: the filter jumped to Errors the moment an error came in, and hid
 *   the warnings next to it (practice 23.2: the pin 10 warning beside the
 *   pin 9 error) until the reader picked All.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CompilationConsole } from '../components/editor/CompilationConsole';
import * as logger from '../utils/compilationLogger';
import type { CompilationLog, CompileTarget } from '../utils/compilationLogger';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOARD: CompileTarget = { id: 'uno', label: 'Arduino Uno', kind: 'board' };
const line = (type: CompilationLog['type'], message: string, target?: CompileTarget): CompilationLog => ({
  timestamp: new Date(0),
  type,
  message,
  ...(target ? { target } : {}),
});

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const c = hex.replace('#', '');
  const ch = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
  const lin = ch.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the Output console text (#282, #294)', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = async (logs: CompilationLog[]) => {
    await act(async () =>
      root.render(createElement(CompilationConsole, { isOpen: true, onClose: () => {}, logs, onClear: () => {} })),
    );
  };
  /** The row of one log line: the parent of the span that holds its text. */
  const lineOf = (text: string) =>
    Array.from(host.querySelectorAll<HTMLElement>('span')).find((s) => s.textContent?.includes(text))
      ?.parentElement ?? undefined;

  it('breaks a line between words, and inside a word only when it does not fit', async () => {
    await render([line('warning', 'R1 dissipates 0.11 W; check its properties and resistance', BOARD)]);
    const el = lineOf('dissipates');
    expect(el, 'the log line').toBeDefined();
    expect(el!.style.wordBreak).not.toBe('break-all');
    expect(el!.style.overflowWrap).toBe('anywhere');
  });

  it('gives the Circuit check group no BOARD tag, and a board group keeps its own', async () => {
    const check = (logger as { CIRCUIT_CHECK_TARGET?: CompileTarget }).CIRCUIT_CHECK_TARGET;
    expect(check, 'the Circuit check target, exported next to its id').toBeDefined();
    await render([
      line('warning', 'LED D1 carries only 0.2 mA', check),
      line('success', '✓ Compilation successful', BOARD),
    ]);
    const checkHeader = Array.from(host.querySelectorAll('span')).find((s) => s.textContent === 'Circuit check')!.parentElement!;
    expect(checkHeader.textContent).not.toMatch(/board/i);
    const boardHeader = Array.from(host.querySelectorAll('span')).find((s) => s.textContent === BOARD.label)!.parentElement!;
    expect(boardHeader.textContent).toMatch(/board/);
  });

  it('colours a success line from a theme token that reads on white', async () => {
    await render([line('success', '✓ Compilation successful', BOARD)]);
    const msg = Array.from(host.querySelectorAll<HTMLElement>('span, div')).find(
      (e) => e.textContent === '✓ Compilation successful' && e.style.color,
    );
    expect(msg?.style.color).toBe('var(--color-console-success)');

    const css = readFileSync(resolve(__dirname, '../tokens/colors.css'), 'utf8');
    const values = [...css.matchAll(/--color-console-success:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1].toLowerCase());
    expect(values, 'a dark and a light value').toHaveLength(2);
    const [dark, light] = values;
    // The dark theme does not change; the light one clears 4.5:1 on its white.
    expect(dark).toBe('#66bb6a');
    expect(contrast(light, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps showing the warnings when an error comes in (#281)', async () => {
    await render([]);
    await render([
      line('error', 'Pin 9 drives 74 mA through R1', logger.CIRCUIT_CHECK_TARGET),
      line('warning', 'Pin 10 drives 31 mA, over its 20 mA recommendation', logger.CIRCUIT_CHECK_TARGET),
    ]);
    expect(lineOf('Pin 9 drives'), 'the error').toBeDefined();
    expect(lineOf('Pin 10 drives'), 'the warning beside it').toBeDefined();
    const select = host.querySelector('select');
    if (select) expect(select.value).toBe('all');
  });

  it('keeps its last lines clear of the account box in the corner (#298)', async () => {
    await act(async () =>
      root.render(
        createElement(CompilationConsole, {
          isOpen: true,
          onClose: () => {},
          logs: [line('warning', 'R1 dissipates 0.11 W', BOARD)],
          onClear: () => {},
          bottomInset: 48,
        } as Parameters<typeof CompilationConsole>[0]),
      ),
    );
    const out = lineOf('dissipates')!.closest<HTMLElement>('[data-console-output]');
    expect(out, 'the scrolling output').not.toBeNull();
    expect(out!.style.paddingBottom).toBe('52px');

    // Account controls now live in the activity bar outside the console column,
    // so EditorPage no longer renders a floating corner box over the console.
    const editor = readFileSync(resolve(__dirname, '../pages/EditorPage.tsx'), 'utf8');
    expect(editor).not.toContain('editor-account-corner');
  });
});
