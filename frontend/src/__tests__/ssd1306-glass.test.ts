/**
 * The SSD1306 glass (SSD1306Glass, ssd1306PartLogic): a module that shows a
 * window of the controller's 128 x 64 array. An overlay registers a 128x32,
 * 72x40 or 64x48 module on the same core as the ssd1306 parts, with an
 * element the size of its glass. The window follows U8g2's display info for
 * each panel (72x40: x offset 28, multiplex ratio 0x27; 64x48: x offset 32,
 * 0x2F), and the rows a multiplex ratio leaves unscanned stay dark. The two
 * ssd1306 parts keep their 128x64 glass exactly as before: every row, whatever
 * the multiplex ratio.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { busRegistry } from '../simulation/buses';
import type { I2cTransactionHandler } from '../simulation/buses';
import {
  SSD1306_GLASS_128X64,
  ssd1306GlassOf,
  ssd1306PartLogic,
  ssd1306RamRowOf,
  type SSD1306Glass,
  type SSD1306Scan,
} from '../simulation/parts/ProtocolParts';

afterEach(() => busRegistry.clear());

beforeAll(() => {
  if (typeof globalThis.ImageData === 'undefined') {
    class ImageDataPolyfill {
      readonly width: number;
      readonly height: number;
      readonly data: Uint8ClampedArray;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    }
    (globalThis as unknown as { ImageData: unknown }).ImageData = ImageDataPolyfill;
  }
});

// ─── The row a COM line shows (pure) ─────────────────────────────────────────

const scan = (
  muxRows: number,
  comRemap: boolean,
  displayOffset = 0,
  startLine = 0,
): SSD1306Scan => ({
  muxRows,
  comRemap,
  displayOffset,
  startLine,
});
const rowsOf = (rows: number, s: SSD1306Scan) =>
  Array.from({ length: rows }, (_, y) => ssd1306RamRowOf(y, rows, s));
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

describe('ssd1306RamRowOf', () => {
  it('on the 128x64 glass at 64MUX, is the mapping the panel always had', () => {
    expect(rowsOf(64, scan(64, true))).toEqual(range(0, 64));
    expect(rowsOf(64, scan(64, false))).toEqual(range(0, 64).reverse());
    // The formula syncElement had before the glass, for every register value.
    const before = (y: number, remap: boolean, offset: number, start: number) =>
      ((((remap ? 63 - (63 - y) : 63 - y) + offset) & 63) + start) & 63;
    for (const remap of [true, false]) {
      for (let offset = 0; offset < 64; offset += 7) {
        for (let start = 0; start < 64; start += 5) {
          const want = range(0, 64).map((y) => before(y, remap, offset, start));
          expect(rowsOf(64, scan(64, remap, offset, start)), `${remap} ${offset} ${start}`).toEqual(
            want,
          );
        }
      }
    }
  });

  it('a glass of N rows at N MUX shows RAM rows 0 to N-1, upright scanning down', () => {
    for (const n of [32, 40, 48]) {
      expect(rowsOf(n, scan(n, true)), `${n}`).toEqual(range(0, n));
      expect(rowsOf(n, scan(n, false)), `${n}`).toEqual(range(0, n).reverse());
    }
  });

  it('48MUX with offset 8, scanning up: COM0-39 rows 8-47, COM40-55 dark, COM56-63 rows 0-7 (Table 10-1)', () => {
    // On a 64-row glass, glass row y is COM(63 - y).
    const byCom = rowsOf(64, scan(48, false, 8)).reverse();
    expect(byCom.slice(0, 40)).toEqual(range(8, 40));
    expect(byCom.slice(40, 56)).toEqual(new Array(16).fill(null));
    expect(byCom.slice(56)).toEqual(range(0, 8));
  });

  it('a 128x64 driver on the 64x48 glass shows its rows 16-63', () => {
    expect(rowsOf(48, scan(64, true))).toEqual(range(16, 48));
  });
});

describe('ssd1306GlassOf', () => {
  it('keeps a glass inside the 128 x 64 array, honouring the multiplex ratio by default', () => {
    expect(ssd1306GlassOf({ columns: 72, rows: 40, columnOrigin: 28 })).toEqual({
      columns: 72,
      rows: 40,
      columnOrigin: 28,
      honoursMux: true,
    });
    expect(ssd1306GlassOf({ columns: 200, rows: 0, columnOrigin: 9 })).toEqual({
      columns: 128,
      rows: 1,
      columnOrigin: 0,
      honoursMux: true,
    });
    expect(ssd1306GlassOf({ columns: 72, rows: 40, columnOrigin: 90 }).columnOrigin).toBe(56);
    expect(ssd1306GlassOf(SSD1306_GLASS_128X64).honoursMux).toBe(false);
  });
});

// ─── A module on the bus ─────────────────────────────────────────────────────

/** An Uno with its TWI on the panel's DATA / CLK, and the master's side of
 *  the wire (ssd1306-render.test.ts, makeSim). */
function bench() {
  let bus: I2cTransactionHandler | null = null;
  busRegistry.setResolver({
    resolve: (ref) =>
      ref.kind === 'board'
        ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
        : ref.pinName === 'DATA'
          ? { kind: 'board', boardId: 'uno', pin: 18 }
          : ref.pinName === 'CLK'
            ? { kind: 'board', boardId: 'uno', pin: 19 }
            : { kind: 'floating' },
    boardKind: () => 'arduino-uno',
    boards: () => ['uno'],
  });
  busRegistry.bindEngine('uno', {
    pins: { onPinChange: () => () => {}, peekPinState: () => undefined },
    spi: [],
    i2c: [
      {
        bus: 'i2c',
        unit: 0,
        name: 'TWI',
        setTransactionHandler: (h) => {
          bus = h;
        },
        routing: () => ({ sda: 18, scl: 19 }),
      },
    ],
  });
  let open = false;
  const send = (control: number, bytes: number[]) => {
    for (const b of [control, ...bytes]) {
      if (!open) open = bus!.start(0x3c, false);
      bus!.write(b);
    }
    open = false;
    bus!.stop();
  };
  return {
    commands: (bytes: number[]) => send(0x00, bytes),
    data: (bytes: number[]) => send(0x40, bytes),
  };
}

let parts = 0;
/** A part on the SSD1306 core with this glass (or the registered part
 *  `glass` names), attached with an element whose ImageData is `size` big. */
function oledModule(glass: SSD1306Glass | string, size: [number, number]) {
  let id = glass as string;
  if (typeof glass !== 'string') {
    id = `test-oled-${parts++}`;
    PartSimulationRegistry.register(id, ssd1306PartLogic({ protocol: 'i2c', glass }));
  }
  const el = {
    imageData: new ImageData(size[0], size[1]),
    redraw: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLElement & { imageData: ImageData };
  const wire = bench();
  PartSimulationRegistry.get(id)!.attachEvents!(el, {} as never, () => null, 'oled');
  const lit = () => {
    const { width, height, data } = el.imageData;
    const on: string[] = [];
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) if (data[(y * width + x) * 4] !== 0) on.push(`${x},${y}`);
    return on;
  };
  return { el, wire, lit };
}

/** U8g2's tile write (u8x8_d_ssd1306 DRAW_TILE): column = tile x * 8 + the
 *  panel's x offset, set as two nibbles, then the page, then 8 bytes a tile. */
function u8g2Tile(
  wire: ReturnType<typeof bench>,
  xOffset: number,
  tileX: number,
  page: number,
  bytes: number[],
) {
  const col = tileX * 8 + xOffset;
  wire.commands([0x10 | (col >> 4), col & 15, 0xb0 | page]);
  wire.data(bytes);
}

/** U8g2's init for a panel (u8x8_d_ssd1306_72x40.c, _64x48.c) and its
 *  power-save off. */
// prettier-ignore
const u8g2Init = (mux: number, iref = false) => [
  0xae, 0xd5, 0x80, 0xa8, mux, 0xd3, 0x00, 0x40, 0x8d, 0x14, 0x20, 0x00, 0xa1, 0xc8,
  0xda, 0x12, 0x81, 0xcf, 0xd9, 0xf1, 0xdb, 0x40, ...(iref ? [0xad, 0x30] : []),
  0x2e, 0xa4, 0xa6, 0xaf,
];

/** Adafruit_SSD1306 begin(): 128x64 sends 0x3F and COM pins 0x12, 128x32
 *  0x1F and 0x02. */
// prettier-ignore
const adafruitInit = (height: 64 | 32) => [
  0xae, 0xd5, 0x80, 0xa8, height - 1, 0xd3, 0x00, 0x40, 0x8d, 0x14, 0x20, 0x00, 0xa1, 0xc8,
  0xda, height === 64 ? 0x12 : 0x02, 0x81, 0xcf, 0xd9, 0xf1, 0xdb, 0x40, 0xa4, 0xa6, 0x2e, 0xaf,
];

/** A tile whose first column lights its top pixel and last its bottom one. */
const CORNERS = [0x01, 0, 0, 0, 0, 0, 0, 0x80];

describe('a module with its own glass', () => {
  it('0.42 inch 72x40 under U8g2: the window is columns 28-99, 40 rows', () => {
    const { el, wire, lit } = oledModule({ columns: 72, rows: 40, columnOrigin: 28 }, [72, 40]);
    wire.commands(u8g2Init(0x27, true));
    u8g2Tile(wire, 28, 0, 0, CORNERS); // pixels (0,0) and (7,7)
    u8g2Tile(wire, 28, 8, 4, CORNERS); // pixels (64,32) and (71,39)
    expect([el.imageData.width, el.imageData.height]).toEqual([72, 40]);
    expect(lit()).toEqual(['0,0', '7,7', '64,32', '71,39']);
    // Outside the window: written to RAM, never on the glass.
    wire.commands([0x10 | (27 >> 4), 27 & 15, 0xb0]);
    wire.data([0xff]);
    wire.commands([0x10 | (100 >> 4), 100 & 15, 0xb0]);
    wire.data([0xff]);
    expect(lit()).toEqual(['0,0', '7,7', '64,32', '71,39']);
  });

  it('0.66 inch 64x48 under U8g2: the window is columns 32-95, 48 rows', () => {
    const { wire, lit } = oledModule({ columns: 64, rows: 48, columnOrigin: 32 }, [64, 48]);
    wire.commands(u8g2Init(0x2f));
    u8g2Tile(wire, 32, 0, 0, CORNERS);
    u8g2Tile(wire, 32, 7, 5, CORNERS);
    expect(lit()).toEqual(['0,0', '7,7', '56,40', '63,47']);
  });

  it('0.66 inch 64x48 under a 128x64 driver: shows the 128x64 picture from (32, 16)', () => {
    const { wire, lit } = oledModule({ columns: 64, rows: 48, columnOrigin: 32 }, [64, 48]);
    wire.commands(adafruitInit(64));
    wire.commands([0x21, 32, 95, 0x22, 2, 7]);
    // Column 32 of page 2 (RAM row 16), then column 95 of page 7 (row 63).
    const frame = new Array(64 * 6).fill(0);
    frame[0] = 0x01;
    frame[64 * 6 - 1] = 0x80;
    wire.data(frame);
    expect(lit()).toEqual(['0,0', '63,47']);
  });

  it('0.91 inch 128x32 under Adafruit_SSD1306(128, 32): RAM rows 0-31 on its 32 rows', () => {
    const { el, wire, lit } = oledModule({ columns: 128, rows: 32, columnOrigin: 0 }, [128, 32]);
    wire.commands(adafruitInit(32));
    wire.commands([0x21, 0, 127, 0x22, 0, 3]);
    const frame = new Array(128 * 4).fill(0);
    frame[0] = 0x01;
    frame[128 * 4 - 1] = 0x80;
    wire.data(frame);
    expect([el.imageData.width, el.imageData.height]).toEqual([128, 32]);
    expect(lit()).toEqual(['0,0', '127,31']);
  });

  it('rows the multiplex ratio does not scan stay dark, even with entire display on', () => {
    const { wire, lit } = oledModule({ columns: 72, rows: 40, columnOrigin: 28 }, [72, 40]);
    // 32MUX on 40 rows: COM32-39, the top 8 rows of the glass, are not scanned.
    wire.commands([...u8g2Init(0x1f), 0xa5]);
    const on = lit();
    expect(on.length).toBe(72 * 32);
    expect(on[0]).toBe('0,8');
    // An invalid ratio (0 to 14) leaves the register as it was.
    wire.commands([0xa8, 0x0e]);
    expect(lit().length).toBe(72 * 32);
  });
});

describe('the 128x64 glass of the ssd1306 parts is unchanged', () => {
  for (const [what, part] of [
    ['the ssd1306 part', 'ssd1306'],
    ['a part built with no glass', 'none'],
  ] as const) {
    it(`${what}: a 128x32 driver still draws in the top half of the 128x64 panel`, () => {
      if (part === 'none')
        PartSimulationRegistry.register('test-oled-default', ssd1306PartLogic({ protocol: 'i2c' }));
      const { el, wire, lit } = oledModule(part === 'none' ? 'test-oled-default' : part, [128, 64]);
      wire.commands(adafruitInit(32));
      wire.commands([0x21, 0, 127, 0x22, 0, 3]);
      const frame = new Array(128 * 4).fill(0);
      frame[0] = 0x01;
      frame[128 * 4 - 1] = 0x80;
      wire.data(frame);
      expect([el.imageData.width, el.imageData.height]).toEqual([128, 64]);
      expect(lit()).toEqual(['0,0', '127,31']);
    });
  }
});
