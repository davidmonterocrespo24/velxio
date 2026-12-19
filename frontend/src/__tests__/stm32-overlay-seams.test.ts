/**
 * The seams a private overlay uses to add STM32 boards of its own.
 *
 * An overlay board is a runtime string, never a member of the BoardKind union,
 * so every table keyed by the union (BOARD_ONBOARD_LEDS, ADC_PIN_MAP, the New
 * project list) misses it. Each seam below lets a registered ProBoardDef say
 * what the table would have said, and changes nothing for the open boards.
 * Kinds named here are made up for the test; the open-source build registers
 * none of them.
 *
 * The element and the canvas seams need a DOM: stm32-overlay-seams-dom.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import { onboardLedsFor, BOARD_ONBOARD_LEDS, type OnboardLed } from '../types/board';
import { registerProBoards, type ProBoardDef } from '../lib/proBoardRegistry';
import { attachOnboardLeds, type OnboardLedSources } from '../simulation/onboardLeds';
import { stm32PinNameToLinear } from '../simulation/Stm32Bridge';
import { boardPinToNumber } from '../utils/boardPinMapping';
import { adcPinsFor } from '../simulation/spice/connectAnalogInputsToMcu';
import { buildStarterSections } from '../components/editor/NewProjectDialog';
import { STM32_CONFIG } from '../desktop/Stm32QemuPrompt';
import type { BoardKind } from '../types/board';

const def = (kind: string, extra: Partial<ProBoardDef> = {}): ProBoardDef => ({
  kind,
  label: `Test ${kind}`,
  description: `blurb of ${kind}`,
  fqbn: null,
  tag: `velxio-${kind}`,
  size: { w: 100, h: 100 },
  ...extra,
});

/** A PinManager stand-in: one pad driven, levels pushed by the test. */
function pads() {
  const listeners = new Map<number, Array<(pin: number, state: boolean) => void>>();
  const levels = new Map<number, boolean>();
  const src: OnboardLedSources = {
    onPinChange: (pin, cb) => {
      listeners.set(pin, [...(listeners.get(pin) ?? []), cb]);
      return () => {};
    },
    getPinState: (pin) => levels.get(pin) ?? false,
    getOutputPins: () => new Set(levels.keys()),
    onPinConfigChange: () => () => {},
    observeWs2812: () => () => {},
  };
  const drive = (pin: number, state: boolean) => {
    levels.set(pin, state);
    for (const cb of listeners.get(pin) ?? []) cb(pin, state);
  };
  return { src, drive };
}

describe('C1: an overlay board declares its on-board LEDs', () => {
  const LEDS: readonly OnboardLed[] = [
    { id: 'status', kind: 'gpio', pin: 19, activeLow: false },
    { id: 'fault', kind: 'gpio', pin: 20, activeLow: true },
    { id: 'rgb', kind: 'ws2812', pin: 21 },
  ];
  registerProBoards([def('stm32-seam-leds', { onboardLeds: LEDS }), def('seam-plain')]);

  it('onboardLedsFor answers the def, and nothing for a kind nobody declared', () => {
    expect(onboardLedsFor('stm32-seam-leds')).toBe(LEDS);
    expect(onboardLedsFor('seam-plain')).toEqual([]);
    expect(onboardLedsFor('stm32-seam-never-registered')).toEqual([]);
    expect(onboardLedsFor('stm32-bluepill')).toBe(BOARD_ONBOARD_LEDS['stm32-bluepill']);
  });

  it('the canvas lights them as it lights an open board, polarity included', () => {
    const { src, drive } = pads();
    const setLed = vi.fn();
    attachOnboardLeds('stm32-seam-leds', src, setLed);
    drive(19, true);
    drive(20, false);
    expect(setLed).toHaveBeenCalledWith('status', true);
    expect(setLed).toHaveBeenCalledWith('fault', true);
    drive(20, true);
    expect(setLed).toHaveBeenLastCalledWith('fault', false);
  });
});

describe('C4: a pad repeated on a second header is its pin', () => {
  it('stm32PinNameToLinear', () => {
    expect(stm32PinNameToLinear('PA5.1')).toBe(5);
    expect(stm32PinNameToLinear('PB9.2')).toBe(25);
    expect(stm32PinNameToLinear('PA5')).toBe(5);
    expect(stm32PinNameToLinear('PH1')).toBe(113);
    for (const name of ['PA16', 'PA5.x', 'PA5.', 'GND.1', 'D0.1', '3V3.1']) {
      expect(stm32PinNameToLinear(name), name).toBe(-1);
    }
  });

  it('the pin map of an STM32 kind agrees', () => {
    for (const kind of ['stm32-f4-discovery', 'stm32-seam-not-registered']) {
      expect(boardPinToNumber(kind, 'PA5.1')).toBe(5);
      expect(boardPinToNumber(kind, 'PE4.1')).toBe(68);
      expect(boardPinToNumber(kind, 'PH1')).toBe(113);
      expect(boardPinToNumber(kind, 'GND.1')).toBe(-1);
      expect(boardPinToNumber(kind, 'PA16')).toBeNull();
      expect(boardPinToNumber(kind, 'PA5.x')).toBeNull();
    }
  });
});

describe('C5: an overlay STM32 board lists its own ADC pads', () => {
  const ADC = [
    { pinName: 'PA0', channel: 0 },
    { pinName: 'PA0.1', channel: 0 },
  ];
  registerProBoards([
    def('stm32-seam-adc', { adcPins: ADC }),
    def('stm32-seam-no-adc'),
    def('seam-other-adc', { adcPins: [{ pinName: 'GP26', channel: 0 }] }),
  ]);

  it('its list wins over the STM32 default', () => {
    expect(adcPinsFor('stm32-seam-adc' as BoardKind)).toBe(ADC);
  });

  it('an STM32 board that lists none, and every open STM32 board, keep the default', () => {
    const stm32 = adcPinsFor('stm32-bluepill');
    expect(stm32).toHaveLength(16);
    expect(stm32).toContainEqual({ pinName: 'PA0', channel: 0 });
    expect(stm32).toContainEqual({ pinName: 'PB1', channel: 9 });
    expect(stm32).toContainEqual({ pinName: 'PC5', channel: 15 });
    expect(adcPinsFor('stm32-seam-no-adc' as BoardKind)).toBe(stm32);
    expect(adcPinsFor('stm32-f4-discovery')).toBe(stm32);
  });

  it('other boards answer as before', () => {
    expect(adcPinsFor('seam-other-adc' as BoardKind)).toEqual([{ pinName: 'GP26', channel: 0 }]);
    expect(adcPinsFor('seam-unknown' as BoardKind)).toBeUndefined();
    expect(adcPinsFor('arduino-uno')).toBeDefined();
  });
});

describe('C6: New project lists the overlay STM32 boards after the open ones', () => {
  it('an stm32- def joins the STM32 section; another def does not', () => {
    const sections = buildStarterSections([
      def('stm32-seam-board', { description: 'Cortex-M4 test board' }),
      def('seam-not-stm32'),
    ]);
    const stm32 = sections.find((s) => s.title === 'STM32')!;
    const kinds = stm32.entries.map((e) => e.kind);
    const open = buildStarterSections([]).find((s) => s.title === 'STM32')!.entries;
    expect(kinds.slice(0, 8)).toEqual(open.map((e) => e.kind));
    expect(kinds.slice(8)).toEqual(['stm32-seam-board']);
    expect(stm32.entries[8].blurb).toBe('Cortex-M4 test board');
    expect(sections.flatMap((s) => s.entries).map((e) => e.kind)).not.toContain('seam-not-stm32');
  });

  it('with no overlay the section is the eight open boards', () => {
    const stm32 = buildStarterSections([]).find((s) => s.title === 'STM32')!;
    expect(stm32.entries).toHaveLength(8);
    expect(stm32.entries.every((e) => e.kind.startsWith('stm32-'))).toBe(true);
  });
});

describe('C12: the desktop QEMU download is offered for known STM32 kinds only', () => {
  it('an stm32- kind this build does not know does not match', () => {
    expect(STM32_CONFIG.matchKind('stm32-seam-browser-only' as BoardKind)).toBe(false);
    expect(STM32_CONFIG.matchKind('stm32-bluepill')).toBe(true);
    expect(STM32_CONFIG.matchKind('stm32-f4-discovery')).toBe(true);
    expect(STM32_CONFIG.matchKind('arduino-uno')).toBe(false);
    registerProBoards([def('stm32-seam-registered')]);
    expect(STM32_CONFIG.matchKind('stm32-seam-registered' as BoardKind)).toBe(true);
  });
});
