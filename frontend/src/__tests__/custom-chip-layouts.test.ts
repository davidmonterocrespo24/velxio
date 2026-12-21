// @vitest-environment jsdom
/**
 * <velxio-custom-chip>'s two layouts.
 *
 * Classic (no layout, as in every project saved before the breakout layout):
 * its size and pin positions are what saved wires, their corners and
 * breadboard seats were laid to, so they must never move. Only the drawing
 * changed: the pins were 6 px squares centred on the svg's edge, clipped to
 * 3 px slivers, on a body the colour of the canvas.
 *
 * Breakout (what a chip placed now gets): pads on the 0.1 in pitch of the
 * boards' headers, a wire landing on a pad's centre.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import '../velxio-elements/custom-chip-element';
import metadata from '../../public/components-metadata.json';
import { savedPartDefaults } from '../utils/savedPartDefaults';
import type { ComponentMetadata } from '../types/component-metadata';

type Chip = HTMLElement & {
  chipJson: string;
  chipName: string;
  image: string;
  layout: string;
  pinInfo: Array<{ name: string; x: number; y: number }>;
};

function mount(json: object, name: string, opts: { layout?: string; image?: string } = {}): Chip {
  const el = document.createElement('velxio-custom-chip') as Chip;
  el.chipName = name;
  el.chipJson = JSON.stringify(json);
  if (opts.image) el.image = opts.image;
  if (opts.layout !== undefined) el.layout = opts.layout;
  document.body.appendChild(el);
  return el;
}

const size = (el: Chip) => [parseFloat(el.style.width), parseFloat(el.style.height)];
const pins = (el: Chip) => el.pinInfo.map((p) => [p.name, p.x, p.y]);

const CHIPS: Record<string, { name: string; json: object; image?: string }> = {
  default: { name: 'Custom Chip', json: { name: 'Custom Chip', pins: ['IN', 'OUT', 'GND', 'VCC'] } },
  eeprom: { name: '24C01 EEPROM', json: { pins: ['A0', 'A1', 'A2', 'GND', 'VCC', 'WP', 'SCL', 'SDA'] } },
  'long-labels': { name: 'Custom Chip', json: { pins: ['TEMPERATURE_IN', 'HUMIDITY_IN', 'GND', 'MEASUREMENT_OUT', 'ALARM_OUT', 'VCC'] } },
  gaps: { name: 'Wokwi Doc', json: { pins: ['VCC', 'GND', 'RST', '', 'SCL', 'SDA'] } },
  explicit: { name: 'Explicit', json: { pins: [{ name: 'A', x: 0, y: 20 }, { name: 'B', x: 100, y: 40 }, 'C', 'D'] } },
  display: { name: 'OLED', json: { pins: ['SCL', 'SDA', 'VCC', 'GND'], display: { width: 128, height: 64 } } },
  image: { name: 'CO2 Sensor', json: { pins: ['VCC', 'GND', 'OUT'] }, image: 'data:image/png;base64,iVBORw0KGgo=' },
  'long-name': { name: 'An Extremely Verbose Chip Name Indeed', json: { pins: ['IN', 'OUT'] } },
  many: { name: 'Big', json: { pins: Array.from({ length: 32 }, (_, i) => `P${i}`) } },
  'legacy-sides': { name: 'Sides', json: { pins: { left: ['A', 'B'], right: ['C'] } } },
  empty: { name: 'Empty', json: { pins: [] } },
  gamepad: {
    name: 'Gamepad Pmod (Verilog)',
    json: { pins: ['UP', 'DOWN', 'LEFT', 'RIGHT', 'SELECT', 'START', 'GND', 'LATCH', 'CLK', 'DATA', 'VCC', 'L', 'R', 'Y', 'X', 'B', 'A'] },
  },
  odd: { name: 'Odd', json: { pins: ['A', 'B', 'C'] } },
};

/** What the element drew for these chips before the redesign (2026-12-20,
 *  OSS c7115af5): [width, height, [name, x, y] per pin]. */
const CLASSIC: Record<string, [number, number, Array<[string, number, number]>]> = {
  default: [91, 61, [['IN', 0, 14], ['OUT', 0, 34], ['GND', 91, 14], ['VCC', 91, 34]]],
  eeprom: [98, 101, [['A0', 0, 14], ['A1', 0, 34], ['A2', 0, 54], ['GND', 0, 74], ['VCC', 98, 14], ['WP', 98, 34], ['SCL', 98, 54], ['SDA', 98, 74]]],
  'long-labels': [189, 81, [['TEMPERATURE_IN', 0, 14], ['HUMIDITY_IN', 0, 34], ['GND', 0, 54], ['MEASUREMENT_OUT', 189, 14], ['ALARM_OUT', 189, 34], ['VCC', 189, 54]]],
  gaps: [84, 81, [['VCC', 0, 14], ['GND', 0, 34], ['RST', 0, 54], ['SCL', 84, 34], ['SDA', 84, 54]]],
  explicit: [108, 60, [['C', 0, 14], ['D', 108, 14], ['A', 0, 20], ['B', 100, 40]]],
  display: [144, 94, [['SCL', 0, 14], ['SDA', 0, 34], ['VCC', 144, 14], ['GND', 144, 34]]],
  image: [84, 60, [['VCC', 0, 14], ['GND', 0, 34], ['OUT', 84, 14]]],
  'long-name': [180, 60, [['IN', 0, 14], ['OUT', 180, 14]]],
  many: [84, 341, Array.from({ length: 32 }, (_, i): [string, number, number] => [`P${i}`, i < 16 ? 0 : 84, 14 + (i % 16) * 20])],
  'legacy-sides': [84, 61, [['A', 0, 14], ['B', 0, 34], ['C', 84, 14]]],
  empty: [84, 60, []],
  gamepad: [166, 201, [
    ['UP', 0, 14], ['DOWN', 0, 34], ['LEFT', 0, 54], ['RIGHT', 0, 74], ['SELECT', 0, 94], ['START', 0, 114], ['GND', 0, 134], ['LATCH', 0, 154], ['CLK', 0, 174],
    ['DATA', 166, 14], ['VCC', 166, 34], ['L', 166, 54], ['R', 166, 74], ['Y', 166, 94], ['X', 166, 114], ['B', 166, 134], ['A', 166, 154],
  ]],
  odd: [84, 61, [['A', 0, 14], ['B', 0, 34], ['C', 84, 14]]],
};

/** The box a pin's pad occupies, from the shapes in its <g>. */
function padBox(g: Element): [number, number, number, number] {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of g.querySelectorAll('rect, circle, path')) {
    if (s.tagName === 'rect') {
      const x = Number(s.getAttribute('x'));
      const y = Number(s.getAttribute('y'));
      xs.push(x, x + Number(s.getAttribute('width')));
      ys.push(y, y + Number(s.getAttribute('height')));
    } else if (s.tagName === 'circle') {
      const cx = Number(s.getAttribute('cx'));
      const cy = Number(s.getAttribute('cy'));
      const r = Number(s.getAttribute('r'));
      xs.push(cx - r, cx + r);
      ys.push(cy - r, cy + r);
    } else {
      // M x y1 A r r 0 0 sweep x y2 Z: a half disc of radius r off the edge
      // at x, inward (sweep 1 on the left side, 0 on the right).
      const n = (s.getAttribute('d') ?? '').match(/-?\d+(\.\d+)?/g)!.map(Number);
      const [x, y1, r, sweep] = [n[0], n[1], n[2], n[6]];
      xs.push(sweep ? x : x - r, sweep ? x + r : x);
      ys.push(y1, n[8]);
    }
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const MONO_EM = 0.61;

/** The horizontal span a text takes, at the widest monospace advance. */
function span(t: Element, font: number): [number, number] {
  const x = Number(t.getAttribute('x'));
  const w = (t.textContent ?? '').length * MONO_EM * font;
  const anchor = t.getAttribute('text-anchor');
  return anchor === 'start' ? [x, x + w] : anchor === 'end' ? [x - w, x] : [x - w / 2, x + w / 2];
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('classic: a saved chip keeps its size and every pin where its wires are', () => {
  for (const layout of [undefined, 'classic', 'dip-from-the-future']) {
    it(`layout ${layout === undefined ? 'absent' : `'${layout}'`}: the size and pins drawn before the redesign`, () => {
      for (const [id, chip] of Object.entries(CHIPS)) {
        const el = mount(chip.json, chip.name, { layout, image: chip.image });
        const [w, h, expected] = CLASSIC[id];
        expect([id, ...size(el)]).toEqual([id, w, h]);
        expect([id, pins(el)]).toEqual([id, expected]);
        el.remove();
      }
    });
  }

  it('draws each pin whole inside the chip, its pad on the point a wire lands on', () => {
    for (const [id, chip] of Object.entries(CHIPS)) {
      const el = mount(chip.json, chip.name, { image: chip.image });
      const [w, h] = size(el);
      const groups = [...el.querySelectorAll('svg > g')];
      expect([id, groups.length]).toEqual([id, el.pinInfo.length]);
      el.pinInfo.forEach((p, i) => {
        const [x0, y0, x1, y1] = padBox(groups[i]);
        // The old 6x6 square centred on x = 0 started at x = -3: half of it
        // was outside the svg and never drawn.
        expect([id, p.name, x0 >= 0, x1 <= w, y0 >= 0, y1 <= h]).toEqual([id, p.name, true, true, true, true]);
        expect([id, p.name, x0 <= p.x && p.x <= x1 && y0 <= p.y && p.y <= y1]).toEqual([id, p.name, true]);
        // At least 6 px of pad either way, against the 3 px sliver it was.
        expect([id, p.name, x1 - x0 >= 5.7, y1 - y0 >= 5.7]).toEqual([id, p.name, true, true]);
      });
      el.remove();
    }
  });

  it('prints every name in silkscreen white on a board that is not the canvas colour', () => {
    const el = mount(CHIPS.eeprom.json, CHIPS.eeprom.name);
    const board = el.querySelector('svg > rect')!;
    expect(board.getAttribute('fill')).not.toBe('#1a1a1a');
    for (const t of el.querySelectorAll('svg text')) expect(t.getAttribute('fill')).toBe('#f2f5f9');
  });
});

describe('breakout: pads on the 0.1 in pitch of the boards', () => {
  const PITCH = 9.6;

  it('puts a pad every 0.1 in down each side, the columns a whole number of 0.1 in apart', () => {
    for (const [id, chip] of Object.entries(CHIPS)) {
      if (id === 'explicit') continue;
      const el = mount(chip.json, chip.name, { layout: 'breakout', image: chip.image });
      const [w] = size(el);
      expect([id, Math.abs((w / PITCH) - Math.round(w / PITCH)) < 1e-6]).toEqual([id, true]);
      for (const p of el.pinInfo) {
        expect([id, p.name, p.x === 4.8 || Math.abs(p.x - (w - 4.8)) < 1e-6]).toEqual([id, p.name, true]);
        const row = (p.y - 3.84 - 4.8) / PITCH;
        expect([id, p.name, Math.abs(row - Math.round(row)) < 1e-6]).toEqual([id, p.name, true]);
      }
      el.remove();
    }
  });

  it('lands each wire on the centre of its pad, and pin 1 has the square one', () => {
    const el = mount(CHIPS.eeprom.json, CHIPS.eeprom.name, { layout: 'breakout' });
    const groups = [...el.querySelectorAll('svg > g')];
    el.pinInfo.forEach((p, i) => {
      const [x0, y0, x1, y1] = padBox(groups[i]);
      expect([p.name, (x0 + x1) / 2, (y0 + y1) / 2]).toEqual([p.name, p.x, p.y]);
      expect([p.name, groups[i].querySelector('rect') !== null]).toEqual([p.name, i === 0]);
    });
  });

  it('runs each side top to bottom, as the classic layout does, and an empty slot keeps its row', () => {
    const el = mount(CHIPS.gaps.json, CHIPS.gaps.name, { layout: 'breakout' });
    const row = (name: string) => Math.round((el.pinInfo.find((p) => p.name === name)!.y - 8.64) / PITCH);
    expect(['VCC', 'GND', 'RST', 'SCL', 'SDA'].map(row)).toEqual([0, 1, 2, 1, 2]);
  });

  it('never lets a pin name meet the chip name or the names across', () => {
    for (const id of ['default', 'eeprom', 'long-labels', 'gamepad', 'gaps', 'many']) {
      const chip = CHIPS[id];
      const el = mount(chip.json, chip.name, { layout: 'breakout' });
      const labels = [...el.querySelectorAll('svg > g > text')];
      const leftEnd = Math.max(...labels.filter((t) => t.getAttribute('text-anchor') === 'start').map((t) => span(t, 6.8)[1]));
      const rightStart = Math.min(...labels.filter((t) => t.getAttribute('text-anchor') === 'end').map((t) => span(t, 6.8)[0]));
      const name = el.querySelector('svg > text')!;
      const lines = [...name.querySelectorAll('tspan')].map((s) => {
        s.setAttribute('text-anchor', 'middle');
        return span(s, 8.6);
      });
      expect([id, Math.min(...lines.map((l) => l[0])) - leftEnd >= 5]).toEqual([id, true]);
      expect([id, rightStart - Math.max(...lines.map((l) => l[1])) >= 5]).toEqual([id, true]);
      el.remove();
    }
  });

  it('wraps a long name on a tall chip and cuts it on a short one, the full name in the title', () => {
    const tall = mount(CHIPS.gamepad.json, CHIPS.gamepad.name, { layout: 'breakout' });
    expect([...tall.querySelectorAll('svg > text tspan')].map((s) => s.textContent)).toEqual(['Gamepad Pmod', '(Verilog)']);
    const short = mount(CHIPS['long-name'].json, CHIPS['long-name'].name, { layout: 'breakout' });
    const line = [...short.querySelectorAll('svg > text tspan')].map((s) => s.textContent);
    expect(line).toHaveLength(1);
    expect(line[0]!.endsWith('…')).toBe(true);
    expect(short.querySelector('svg > title')!.textContent).toBe('An Extremely Verbose Chip Name Indeed');
  });

  it('cuts an over-long pin name and keeps it whole on hover', () => {
    const el = mount({ pins: ['THE_UNREASONABLY_LONG_PIN_NAME', 'OUT'] }, 'X', { layout: 'breakout' });
    const g = [...el.querySelectorAll('svg > g')].find((x) => x.querySelector('title'))!;
    expect(g.querySelector('title')!.textContent).toBe('THE_UNREASONABLY_LONG_PIN_NAME');
    expect(g.querySelector('text')!.textContent).toBe('THE_UNREASO…');
  });

  it('covers the board with a face image without moving a pin', () => {
    const bare = pins(mount(CHIPS.image.json, CHIPS.image.name, { layout: 'breakout' }));
    const el = mount(CHIPS.image.json, CHIPS.image.name, { layout: 'breakout', image: CHIPS.image.image });
    expect(el.querySelector('image')).toBeTruthy();
    expect(el.querySelector('svg > text')).toBeNull();
    expect(el.querySelector('svg > title')!.textContent).toBe('CO2 Sensor');
    expect(pins(el)).toEqual(bare);
  });

  it('sets a display under the name, between the two columns of pin names', () => {
    const el = mount(CHIPS.display.json, CHIPS.display.name, { layout: 'breakout' });
    const canvas = el.querySelector('canvas[data-display="1"]')!;
    expect([canvas.getAttribute('width'), canvas.getAttribute('height')]).toEqual(['128', '64']);
    const fo = el.querySelector('foreignObject')!;
    const x = Number(fo.getAttribute('x'));
    const y = Number(fo.getAttribute('y'));
    const labels = [...el.querySelectorAll('svg > g > text')];
    const leftEnd = Math.max(...labels.filter((t) => t.getAttribute('text-anchor') === 'start').map((t) => span(t, 6.8)[1]));
    const rightStart = Math.min(...labels.filter((t) => t.getAttribute('text-anchor') === 'end').map((t) => span(t, 6.8)[0]));
    expect(x - leftEnd).toBeGreaterThanOrEqual(5);
    expect(rightStart - (x + 128)).toBeGreaterThanOrEqual(5);
    const nameY = Number(el.querySelector('svg > text tspan')!.getAttribute('y'));
    expect(y).toBeGreaterThan(nameY);
    expect(y + 64).toBeLessThanOrEqual(size(el)[1]);
  });

  it('keeps the pins chip.json places itself where it puts them', () => {
    const el = mount(CHIPS.explicit.json, CHIPS.explicit.name, { layout: 'breakout' });
    expect(pins(el).filter(([n]) => n === 'A' || n === 'B')).toEqual([['A', 0, 20], ['B', 100, 40]]);
  });

  it('grows the board to hold a pin chip.json places past its edge', () => {
    const json = { pins: ['IN', 'GND', { name: 'FAR', x: 300, y: 20 }, { name: 'LOW', x: 20, y: 200 }] };
    const el = mount(json, 'Far', { layout: 'breakout' });
    const [w, h] = size(el);
    expect(pins(el).filter(([n]) => n === 'FAR' || n === 'LOW')).toEqual([['FAR', 300, 20], ['LOW', 20, 200]]);
    // The pad is drawn whole inside the board, which stays a whole number of
    // 0.1 in across.
    expect(w).toBeGreaterThanOrEqual(308);
    expect(h).toBeGreaterThanOrEqual(208);
    expect(Math.abs(w / 9.6 - Math.round(w / 9.6))).toBeLessThan(1e-6);
  });
});

describe('switching the layout', () => {
  it('moves the pins and says so once; a render that moves nothing says nothing', () => {
    const el = mount(CHIPS.eeprom.json, CHIPS.eeprom.name);
    const before = pins(el);
    const heard = vi.fn();
    el.addEventListener('pininfo-change', heard);
    el.chipJson = JSON.stringify(CHIPS.eeprom.json);
    el.layout = '';
    expect(heard).not.toHaveBeenCalled();
    el.layout = 'breakout';
    expect(heard).toHaveBeenCalledTimes(1);
    expect(pins(el)).not.toEqual(before);
    el.layout = 'classic';
    expect(heard).toHaveBeenCalledTimes(2);
    expect(pins(el)).toEqual(before);
  });
});

describe('which chips are breakouts', () => {
  let meta: ComponentMetadata;
  beforeAll(async () => {
    // The registry loads the catalogue as its module is imported, and adds
    // the custom chip once that fetch answers: serve it the real file first.
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => structuredClone(metadata) }));
    const registry = (await import('../services/ComponentRegistry')).default;
    await registry.load();
    meta = registry.getById('custom-chip')!;
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('a chip placed now gets the breakout layout; one saved without a layout is classic', () => {
    expect(meta.defaultValues.layout).toBe('breakout');
    const field = meta.properties.find((p) => p.name === 'layout')!;
    expect(field.defaultValue).toBe('classic');
    expect(field.options).toEqual(['breakout', 'classic']);
  });

  it("fills a saved chip's gaps with a saved chip's defaults, not a new one's", () => {
    const filled = savedPartDefaults(meta);
    expect(filled.layout).toBeUndefined();
    expect(filled.chipJson).toBe(meta.defaultValues.chipJson);
    const el = document.createElement('velxio-custom-chip') as Chip;
    for (const [k, v] of Object.entries({ ...filled, chipJson: JSON.stringify(CHIPS.eeprom.json), chipName: CHIPS.eeprom.name })) {
      (el as unknown as Record<string, unknown>)[k] = v;
    }
    document.body.appendChild(el);
    expect(pins(el)).toEqual(CLASSIC.eeprom[2]);
  });
});
