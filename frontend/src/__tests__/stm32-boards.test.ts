// @vitest-environment jsdom
/**
 * The STM32 boards as they are on the bench: every pad of their headers, the
 * supplies, the on-board LEDs and the buttons.
 *
 * The four boards drawn in the component showed a part of their pins, one LED
 * each and no button (velxio/velxio-prod #331 to #335).
 */
import { describe, it, expect, vi } from 'vitest';
import '../components/velxio-components/Stm32BluePillElement';
import { BOARD_ONBOARD_LEDS, type BoardKind, type BoardLedVisuals } from '../types/board';
import { boardPinToNumber } from '../utils/boardPinMapping';
import { boardSize } from '../utils/boardGeometry';
import { boardPinGroupFor } from '../simulation/spice/boardPinGroups';
import { stm32PinNameToLinear } from '../simulation/Stm32Bridge';

type Pin = { name: string; x: number; y: number; description?: string };
type Board = HTMLElement & { pinInfo: Pin[]; onboardLeds?: BoardLedVisuals; powered: boolean };

const KINDS = (Object.keys(BOARD_ONBOARD_LEDS) as BoardKind[]).filter((k) =>
  k.startsWith('stm32-'),
);

function mount(kind: string): Board {
  const el = document.createElement(`velxio-${kind}`) as Board;
  document.body.appendChild(el);
  return el;
}
const names = (kind: string) => mount(kind).pinInfo.map((p) => p.name);
const ports = (kind: string) => names(kind).filter((n) => /^P[A-I]\d+$/.test(n));
const led = (el: Board, id: string) => el.shadowRoot!.getElementById(`led-${id}`)!;
const button = (el: Board, title: RegExp) =>
  [...el.shadowRoot!.querySelectorAll<HTMLElement>('.btn')].find((b) => title.test(b.title))!;
function pointer(type: string): Event {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    button: 0,
    pointerId: 1,
  });
}

describe('the headers', () => {
  it('every pin has a number or is a supply or reset pad, and lies on the board', () => {
    expect(KINDS).toHaveLength(8);
    for (const kind of KINDS) {
      const { w, h } = boardSize(kind);
      for (const p of mount(kind).pinInfo) {
        const n = boardPinToNumber(kind, p.name);
        expect(n, `${kind} ${p.name}`).not.toBeNull();
        if (/^P[A-I]\d+$/.test(p.name)) expect(n).toBe(stm32PinNameToLinear(p.name));
        expect(p.x > 0 && p.x < w && p.y > 0 && p.y < h, `${kind} ${p.name}`).toBe(true);
      }
    }
  });

  it.each(['stm32-f4-discovery', 'stm32-olimex-h405', 'stm32-netduino2', 'stm32-netduino-plus2'])(
    '%s: no name twice and no two pads in one place',
    (kind) => {
      const pins = mount(kind).pinInfo;
      expect(new Set(pins.map((p) => p.name)).size).toBe(pins.length);
      expect(new Set(pins.map((p) => `${p.x}/${p.y}`)).size).toBe(pins.length);
    },
  );

  it('the Discovery has P1 and P2 whole: 100 pads, one of them empty', () => {
    const pins = mount('stm32-f4-discovery').pinInfo;
    expect(pins).toHaveLength(99);
    expect(ports('stm32-f4-discovery')).toHaveLength(80);
    // UM1472 table 5: pin 1 is the top left pad of each header, odd pins on the left
    const at = (name: string) => pins.find((p) => p.name === name)!;
    expect([at('PD12').y, at('PD13').y, at('PD14').y]).toEqual([
      at('PD11').y,
      at('PD14').y,
      at('PD13').y,
    ]);
    expect(at('PA1').x).toBeLessThan(at('PA0').x);
  });

  it('the Olimex has EXT1 and EXT2 whole: 52 pads, 41 of them I/O pins', () => {
    expect(names('stm32-olimex-h405')).toHaveLength(52);
    expect(ports('stm32-olimex-h405')).toHaveLength(41);
  });

  it('the Netduinos have D0 to D13 and A0 to A5 where the board has them', () => {
    const silk = new Map(
      mount('stm32-netduino-plus2').pinInfo.map((p) => [p.description?.split(' ')[0], p.name]),
    );
    const d = [
      'PC7',
      'PC6',
      'PA3',
      'PA2',
      'PB12',
      'PB8',
      'PB9',
      'PA1',
      'PA0',
      'PA6',
      'PB10',
      'PB15',
      'PB14',
      'PB13',
    ];
    d.forEach((pin, i) => expect(silk.get(`D${i}`), `D${i}`).toBe(pin));
  });

  it('keeps every name a saved project may be wired to', () => {
    const before: Record<string, string> = {
      'stm32-f4-discovery':
        '3V3 GND PA0 PA1 PA2 PA3 PA4 PA5 PA6 PA7 PB0 PB1 PB2 PE0 PE1 5V PD12 PD13 PD14 PD15 PC0 PC1 PC2 PC3 PB6 PB7 PB8 PB9 PE2',
      'stm32-olimex-h405':
        '3V3 GND PA0 PA1 PA2 PA3 PB6 PB7 PB8 PB9 PC0 PC1 5V PC12 PC10 PC11 PA4 PA5 PA6 PA7 PB0 PB1 PB10',
      'stm32-netduino-plus2':
        '3V3 GND PA0 PA1 PA2 PA3 PA4 PA5 PB6 PB7 PB8 PB9 5V PA10 PB11 PC0 PC1 PC2 PC3 PA6 PA7 PB0 PB1',
      'stm32-netduino2':
        '3V3 GND PA0 PA1 PA2 PA3 PA4 PA5 PB6 PB7 PB8 PB9 5V PA10 PB11 PC0 PC1 PC2 PC3 PA6 PA7 PB0 PB1',
    };
    for (const [kind, list] of Object.entries(before)) {
      const now = new Set(names(kind));
      expect(
        list.split(' ').filter((n) => !now.has(n)),
        kind,
      ).toEqual([]);
    }
  });
});

describe('the supplies', () => {
  it('5V is 5 V and 3V3 is the logic rail, on every board', () => {
    for (const kind of KINDS) {
      const g = boardPinGroupFor(kind);
      expect(g.vcc).toBe(3.3);
      expect(g.vcc_pins, kind).not.toContain('5V');
      expect(g.aux, kind).toMatchObject({ volts: 5 });
      for (const n of names(kind)) {
        if (/^GND|^AGND/.test(n)) expect(g.gnd, `${kind} ${n}`).toContain(n);
        if (/^5V/.test(n)) expect(g.aux!.pins, `${kind} ${n}`).toContain(n);
        if (/^3V3|^VDDA/.test(n)) expect(g.vcc_pins, `${kind} ${n}`).toContain(n);
      }
    }
  });
});

describe('the on-board LEDs', () => {
  it('each LED of the table is drawn, and shows what it is given', () => {
    for (const kind of KINDS) {
      const el = mount(kind);
      const ids = BOARD_ONBOARD_LEDS[kind].map((l) => l.id);
      el.onboardLeds = Object.fromEntries(ids.map((id, i) => [id, i === 0]));
      ids.forEach((id, i) =>
        expect(led(el, id).style.opacity, `${kind} ${id}`).toBe(i === 0 ? '1' : '0'),
      );
      el.onboardLeds = undefined;
      ids.forEach((id) => expect(led(el, id).style.opacity).toBe('0'));
    }
  });

  it('a duty dims it', () => {
    const el = mount('stm32-f4-discovery');
    el.onboardLeds = { ld3: 0.25 };
    expect(Number(led(el, 'ld3').style.opacity)).toBeCloseTo(0.5);
  });

  it('the power LED is lit while the board runs', () => {
    const el = mount('stm32-bluepill');
    expect(led(el, 'power').style.opacity).toBe('0');
    el.powered = true;
    expect(led(el, 'power').style.opacity).toBe('1');
  });
});

describe('the on-board buttons', () => {
  it.each([
    ['stm32-blackpill', 0],
    ['stm32-blackpill-f401', 0],
    ['stm32-f4-discovery', 0],
    ['stm32-olimex-h405', 0],
    ['stm32-netduino2', 27],
    ['stm32-netduino-plus2', 27],
  ])('%s: the user button tells its pin, down and up', (kind, gpio) => {
    const el = mount(kind);
    const heard: Array<[string, unknown]> = [];
    for (const t of ['button-press', 'button-release', 'board-reset']) {
      el.addEventListener(t, (e) => heard.push([t, (e as CustomEvent).detail?.gpio]));
    }
    const b = button(el, gpio === 0 ? /PA0/ : /PB11/);
    b.dispatchEvent(pointer('pointerdown'));
    b.dispatchEvent(pointer('pointerup'));
    expect(heard).toEqual([
      ['button-press', gpio],
      ['button-release', gpio],
    ]);
  });

  it.each(['stm32-bluepill', 'stm32-blackpill', 'stm32-f4-discovery', 'stm32-olimex-h405'])(
    '%s: the reset button asks for a reset, and the board is not dragged by it',
    (kind) => {
      const el = mount(kind);
      const reset = vi.fn();
      const drag = vi.fn();
      el.addEventListener('board-reset', reset);
      el.addEventListener('pointerdown', drag);
      el.addEventListener('mousedown', drag);
      const b = button(el, /RESET|NRST/);
      b.dispatchEvent(new Event('mousedown', { bubbles: true, composed: true }));
      b.dispatchEvent(pointer('pointerdown'));
      b.dispatchEvent(pointer('pointerup'));
      expect(reset).toHaveBeenCalledTimes(1);
      expect(drag).not.toHaveBeenCalled();
    },
  );
});
