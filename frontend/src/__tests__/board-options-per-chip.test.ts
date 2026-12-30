// @vitest-environment jsdom
/**
 * Board Options offers each chip only what the chip has (issue #437).
 *
 * The dialog listed 240 MHz and the two core selectors for every ESP32. An
 * ESP32-C3 (and a C6) is a single core that tops out at 160 MHz: the Arduino
 * IDE shows it neither, and the server builds it at 160 whatever it is sent.
 * What is protected here:
 *
 * - the CPU frequency list per chip: 240 only where the chip reaches it;
 * - the core selectors only on a chip with two cores;
 * - neither for an ESP32-S31, whose clock and cores the Arduino core sets;
 * - the options a C3 or C6 starts from never hold 240, so the select always
 *   has the value it shows;
 * - the dialog itself renders those lists.
 */
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { BoardOptionsModal } from '../components/simulator/BoardOptionsModal';
import { registerProBoards, type ProBoardDef } from '../lib/proBoardRegistry';
import type { BoardKind } from '../types/board';
import {
  CPU_FREQ_OPTIONS,
  boardHasCoreSelection,
  boardSupportsOpiPsram,
  boardSupportsPsram,
  cpuFreqOptionsFor,
  effectiveBoardOptions,
  getDefaultOptionsForKind,
  maxCpuFreqMHz,
  type ESP32BoardOptions,
} from '../types/boardOptions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C6_KIND = 'test-chip-list-c6';
const C5_KIND = 'test-chip-list-c5';
const P4_KIND = 'test-chip-list-p4';
const S31_KIND = 'test-chip-list-s31';

const overlay = (kind: string, esp32Family: ProBoardDef['esp32Family']) =>
  ({
    kind,
    label: kind,
    fqbn: 'esp32:esp32:esp32',
    description: 'test',
    tag: `velxio-${kind}`,
    size: { w: 10, h: 10 },
    esp32Family,
  }) as ProBoardDef;

const SINGLE_CORE_160: BoardKind[] = [
  'esp32-c3',
  'xiao-esp32-c3',
  'aitewinrobot-esp32c3-supermini',
  C6_KIND as BoardKind,
];
const DUAL_CORE_240: BoardKind[] = [
  'esp32',
  'esp32-devkit-c-v4',
  'esp32-cam',
  'wemos-lolin32-lite',
  'esp32-s3',
  'xiao-esp32-s3',
  'arduino-nano-esp32',
];

const freqs = (kind: BoardKind) => cpuFreqOptionsFor(kind).map((o) => o.value);

beforeEach(() => {
  registerProBoards([
    overlay(C6_KIND, 'esp32-c6'),
    overlay(C5_KIND, 'esp32-c5'),
    overlay(P4_KIND, 'esp32-p4'),
    overlay(S31_KIND, 'esp32-s31'),
  ]);
});

describe('the option lists per chip', () => {
  it('a C3 or C6 is offered 160 MHz at most, in the order of the full list', () => {
    for (const kind of SINGLE_CORE_160) {
      expect(freqs(kind), kind).toEqual([160, 80, 40, 20, 10]);
      expect(maxCpuFreqMHz(kind), kind).toBe(160);
    }
  });

  it('a classic ESP32 or an S3 keeps the whole list, 240 MHz first', () => {
    for (const kind of DUAL_CORE_240) {
      expect(freqs(kind), kind).toEqual(CPU_FREQ_OPTIONS.map((o) => o.value));
      expect(freqs(kind)[0], kind).toBe(240);
    }
  });

  it('only a chip with two cores has core selectors', () => {
    for (const kind of DUAL_CORE_240) expect(boardHasCoreSelection(kind), kind).toBe(true);
    expect(boardHasCoreSelection(P4_KIND as BoardKind)).toBe(true);
    for (const kind of SINGLE_CORE_160) expect(boardHasCoreSelection(kind), kind).toBe(false);
    expect(boardHasCoreSelection(C5_KIND as BoardKind)).toBe(false);
    expect(boardHasCoreSelection('arduino-uno' as BoardKind)).toBe(false);
  });

  it('an ESP32-S31 has neither list, and octal PSRAM as an S3', () => {
    const kind = S31_KIND as BoardKind;
    expect(freqs(kind)).toEqual([]);
    expect(boardHasCoreSelection(kind)).toBe(false);
    for (const [k, octal] of [[kind, true], ['esp32-s3', true], [P4_KIND, false], ['esp32', false]] as const) {
      expect(boardSupportsPsram(k as BoardKind), k).toBe(true);
      expect(boardSupportsOpiPsram(k as BoardKind), k).toBe(octal);
      const { psram } = effectiveBoardOptions(k as BoardKind, { psram: 'opi' } as ESP32BoardOptions);
      expect(psram, k).toBe(octal ? 'opi' : 'enabled');
    }
  });

  it('the options a chip starts from are always on its own list', () => {
    for (const kind of [...SINGLE_CORE_160, ...DUAL_CORE_240, C5_KIND as BoardKind, P4_KIND as BoardKind]) {
      const offered = freqs(kind);
      expect(offered, kind).toContain(getDefaultOptionsForKind(kind).cpuFreqMHz);
      expect(offered, kind).toContain(effectiveBoardOptions(kind, undefined).cpuFreqMHz);
      // A project saved with 240 before the list was per chip.
      const stale = { cpuFreqMHz: 240 } as ESP32BoardOptions;
      expect(offered, kind).toContain(effectiveBoardOptions(kind, stale).cpuFreqMHz);
    }
    expect(getDefaultOptionsForKind('esp32-c3').cpuFreqMHz).toBe(160);
    expect(getDefaultOptionsForKind('esp32').cpuFreqMHz).toBe(240);
  });
});

describe('the Board Options dialog', () => {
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

  const open = (boardKind: BoardKind, currentOptions?: ESP32BoardOptions) => {
    const onApply = vi.fn();
    act(() => {
      root.render(
        createElement(BoardOptionsModal, {
          isOpen: true,
          boardId: 'b1',
          boardKind,
          currentOptions,
          spiffsFiles: [],
          onClose: () => {},
          onApply,
          onSpiffsChange: () => {},
        }),
      );
    });
    return onApply;
  };

  const rowOf = (label: string) =>
    [...document.querySelectorAll('.bom-row')].find(
      (row) => row.querySelector('.bom-label')?.textContent === label,
    );
  const valuesOf = (label: string) =>
    [...(rowOf(label)?.querySelectorAll('option') ?? [])].map((o) => o.value);

  it('shows a C3 no 240 MHz and no core selectors', () => {
    open('esp32-c3', { ...effectiveBoardOptions('esp32-c3', undefined), cpuFreqMHz: 240 });
    expect(valuesOf('editor.boardOptions.cpuFrequency')).toEqual(['160', '80', '40', '20', '10']);
    const select = rowOf('editor.boardOptions.cpuFrequency')!.querySelector('select')!;
    expect(select.value).toBe('160');
    expect(rowOf('editor.boardOptions.eventsCore')).toBeUndefined();
    expect(rowOf('editor.boardOptions.arduinoCore')).toBeUndefined();
    expect(document.body.textContent).not.toContain('editor.boardOptions.concurrency');
  });

  it('shows an ESP32-S31 no clock to choose, and the rest of its settings', () => {
    open(S31_KIND as BoardKind);
    expect(rowOf('editor.boardOptions.cpuFrequency')).toBeUndefined();
    expect(rowOf('editor.boardOptions.eventsCore')).toBeUndefined();
    expect(valuesOf('editor.boardOptions.flashFrequency').length).toBeGreaterThan(0);
  });

  it('shows a classic ESP32 all of them', () => {
    open('esp32');
    expect(valuesOf('editor.boardOptions.cpuFrequency')).toEqual(['240', '160', '80', '40', '20', '10']);
    expect(valuesOf('editor.boardOptions.eventsCore')).toEqual(['0', '1']);
    expect(valuesOf('editor.boardOptions.arduinoCore')).toEqual(['0', '1']);
  });
});
