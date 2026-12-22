// @vitest-environment jsdom
/**
 * The STM32 boards as they are on the bench: every pad of their headers, the
 * supplies, the on-board LEDs and the buttons.
 *
 * The four boards drawn in the component showed a part of their pins, one LED
 * each and no button (velxio/velxio-prod #331 to #335). They are pictures of
 * the real boards now, drawn in mm, with their pins on the real pads.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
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

  it('the Olimex has EXT1 and EXT2 whole, 52 pads with 41 I/O pins, and the JTAG box', () => {
    const pins = mount('stm32-olimex-h405').pinInfo;
    const on = (header: string) => pins.filter((p) => p.description?.startsWith(`${header} pin `));
    const io = (list: Pin[]) => list.filter((p) => /^P[A-I]\d+$/.test(p.name));
    expect([
      on('EXT1').length + on('EXT2').length,
      io([...on('EXT1'), ...on('EXT2')]).length,
    ]).toEqual([52, 41]);
    // 20 pins, of which 11, 17 and 19 only reach resistors.
    expect(on('JTAG')).toHaveLength(17);
    expect(io(on('JTAG')).map((p) => p.name)).toEqual(['PB4', 'PA15', 'PA13', 'PA14', 'PB3']);
    expect(pins).toHaveLength(69);
  });

  it('the Netduinos have D0 to D13 and A0 to A5 where the board has them', () => {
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
    for (const kind of ['stm32-netduino2', 'stm32-netduino-plus2']) {
      const pins = mount(kind).pinInfo;
      const silk = new Map(pins.map((p) => [p.description?.split(' ')[0], p]));
      d.forEach((pin, i) => expect(silk.get(`D${i}`)?.name, `${kind} D${i}`).toBe(pin));
      ['PC0', 'PC1', 'PC2', 'PC3', 'PC4', 'PC5'].forEach((pin, i) =>
        expect(silk.get(`A${i}`)?.name, `${kind} A${i}`).toBe(pin),
      );
      // One row along the top edge, one along the bottom, 2.54 mm a pad.
      const top = d.map((_, i) => silk.get(`D${i}`)!);
      expect(new Set(top.map((p) => p.y)).size).toBe(1);
      expect(silk.get('D0')!.x - silk.get('D1')!.x).toBeCloseTo(12.7, 1);
      expect(silk.get('A0')!.y).toBeGreaterThan(top[0].y);
    }
  });
});

describe('the names', () => {
  // Every name the four boards had when the component drew them (two headers
  // of pads), which holds the names of the first drawing too: saved projects
  // are wired to these.
  const BEFORE: Record<string, string> = {
    'stm32-f4-discovery':
      'GND GND.1 3V3 3V3.1 GND.2 NRST PC1 PC0 PC3 PC2 PA1 PA0 PA3 PA2 PA5 PA4 PA7 PA6 ' +
      'PC5 PC4 PB1 PB0 GND.3 PB2 PE7 PE8 PE9 PE10 PE11 PE12 PE13 PE14 PE15 PB10 PB11 ' +
      'PB12 PB13 PB14 PB15 PD8 PD9 PD10 PD11 PD12 PD13 PD14 PD15 GND.4 GND.5 GND.6 ' +
      'GND.7 5V 5V.1 3V3.2 3V3.3 PH0 PH1 PC14 PC15 PE6 PC13 PE4 PE5 PE2 PE3 PE0 PE1 PB8 ' +
      'PB9 BOOT0 3V3.4 PB6 PB7 PB4 PB5 PD7 PB3 PD5 PD6 PD3 PD4 PD1 PD2 PC12 PD0 PC10 ' +
      'PC11 PA14 PA15 PA10 PA13 PA8 PA9 PC8 PC9 PC6 PC7 GND.8 GND.9',
    'stm32-olimex-h405':
      'PA11 PA8 PA12 PA9 3V3 GND PA10 PC10 PC11 PC12 PD2 PB5 PB6 PA6 PB7 PB8 PB9 PA5 ' +
      'PC0 PC1 PB0 PA7 VBAT PC13 NRST PB1 VDDA PC2 AGND PA0 3V3.1 GND.1 PA2 PA1 PC3 PA3 ' +
      'PA4 PC4 PC5 PB10 PB11 PB13 PB12 PB14 PB15 PC6 PC7 PC8 5V PC9 GND.2 VIN',
    'stm32-netduino-plus2':
      'NRST 3V3 5V GND GND.1 VIN PC0 PC1 PC2 PC3 PC4 PC5 PA4 PA5 PA7 PB0 PB1 PA10 PB11 ' +
      'PB6 PB7 GND.2 PB13 PB14 PB15 PB10 PA6 PA0 PA1 PB9 PB8 PB12 PA2 PA3 PC6 PC7',
    'stm32-netduino2':
      'NRST 3V3 5V GND GND.1 VIN PC0 PC1 PC2 PC3 PC4 PC5 PA4 PA5 PA7 PB0 PB1 PA10 PB11 ' +
      'PB6 PB7 GND.2 PB13 PB14 PB15 PB10 PA6 PA0 PA1 PB9 PB8 PB12 PA2 PA3 PC6 PC7',
  };
  const before = (kind: string) => BEFORE[kind].split(' ');

  it.each(Object.keys(BEFORE))('%s keeps every name a saved project may be wired to', (kind) => {
    const now = new Set(names(kind));
    expect(before(kind).filter((n) => !now.has(n))).toEqual([]);
  });

  it.each(Object.keys(BEFORE))(
    '%s keeps them first and in their order, which numbers a repeated name',
    (kind) => {
      expect(names(kind).slice(0, before(kind).length)).toEqual(before(kind));
    },
  );

  it('adds only pads the real boards have besides', () => {
    const added = (kind: string) => names(kind).filter((n) => !before(kind).includes(n));
    expect(added('stm32-f4-discovery')).toEqual([]);
    // The Olimex's JTAG box.
    expect(added('stm32-olimex-h405')).toEqual([
      '3V3.2',
      '3V3.3',
      'PB4',
      'GND.3',
      'PA15',
      'GND.4',
      'PA13',
      'GND.5',
      'PA14',
      'GND.6',
      'GND.7',
      'PB3',
      'GND.8',
      'NRST.1',
      'GND.9',
      'GND.10',
      'GND.11',
    ]);
    // The second pad of the Netduinos' power header.
    expect(added('stm32-netduino2')).toEqual(['IOREF']);
    expect(added('stm32-netduino-plus2')).toEqual(['IOREF']);
  });
});

describe('the pictures', () => {
  const PUBLIC = join(__dirname, '../../public');

  it.each(KINDS)('%s is drawn at 5 px per mm, at the size the canvas gives it', (kind) => {
    const img = mount(kind).shadowRoot!.querySelector('img')!;
    const { w, h } = boardSize(kind);
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual([`${w}`, `${h}`]);
    const svg = readFileSync(join(PUBLIC, img.getAttribute('src')!), 'utf-8');
    const mm = (attr: string) =>
      Number(new RegExp(`<svg[^>]*\\s${attr}="([\\d.]+)mm"`).exec(svg)![1]);
    expect(Math.abs(mm('width') * 5 - w)).toBeLessThan(1);
    expect(Math.abs(mm('height') * 5 - h)).toBeLessThan(1);
  });

  it.each(KINDS)('%s: its LEDs and buttons are on the board', (kind) => {
    const el = mount(kind);
    const { w, h } = boardSize(kind);
    const parts = [...el.shadowRoot!.querySelectorAll<HTMLElement>('.led, .btn')];
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      const [x, y] = [parseFloat(p.style.left), parseFloat(p.style.top)];
      const [pw, ph] = [parseFloat(p.style.width) || 8, parseFloat(p.style.height) || 8];
      expect(x >= 0 && y >= 0 && x + pw <= w && y + ph <= h, `${kind} ${p.title || p.id}`).toBe(
        true,
      );
    }
  });

  it.each(['stm32-f4-discovery', 'stm32-olimex-h405', 'stm32-netduino2', 'stm32-netduino-plus2'])(
    '%s: the picture draws its buttons whole, and ours only lights them',
    (kind) => {
      const buttons = [...mount(kind).shadowRoot!.querySelectorAll<HTMLElement>('.btn')];
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) {
        expect(b.classList.contains('lid'), b.title).toBe(true);
        expect(b.querySelector<HTMLElement>('.cap')!.style.background, b.title).toBe('');
      }
    },
  );
});

describe('the supplies', () => {
  it('5V is 5 V and 3V3 is the logic rail, on every board', () => {
    for (const kind of KINDS) {
      const g = boardPinGroupFor(kind);
      // UM1472 7.4: 3.0 V, behind a diode, on the Discovery
      expect(g.vcc, kind).toBe(kind === 'stm32-f4-discovery' ? 3 : 3.3);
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

  it("the Discovery's LD1 COM is red while the board runs, on its drawn LED", () => {
    const el = mount('stm32-f4-discovery');
    const com = led(el, 'com');
    expect(com.style.opacity).toBe('0');
    el.onboardLeds = { ld3: true };
    expect(com.style.opacity).toBe('0');
    el.powered = true;
    expect(com.style.opacity).toBe('1');
    expect(com.style.backgroundColor).toBe('rgb(255, 59, 48)');
    // the lens of LD1 in the picture, at (16.35, 9.08) mm: the dot is 8 px
    expect([parseFloat(com.style.left) + 4, parseFloat(com.style.top) + 4]).toEqual([81.75, 45.4]);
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
