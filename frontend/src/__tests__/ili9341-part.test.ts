/**
 * ILI9341 part: what the panel does with the bytes the bus hands it.
 *
 * The panel is a device of the board's SPI fabric (project
 * board-buses-2026-09, F3), so the rig here is the real one: a board and a
 * wired component in the store, the real part from PartSimulationRegistry,
 * and a controller port bound to the board's fabric that clocks frames the
 * way an engine adapter does. What stands in for the browser is only what
 * node lacks: window.setTimeout for the part's paint debounce, and a canvas
 * context that keeps the pixels so a test can read them back.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.stubGlobal('window', {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});

import { useSimulatorStore, getBoardSimulator, getBoardPinManager } from '../store/useSimulatorStore';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts';
import { traceDetailed } from '../simulation/PinTrace';
import { busRegistry } from '../simulation/buses';
import type {
  BoardPins,
  SpiControllerConfig,
  SpiControllerPort,
  SpiRouting,
} from '../simulation/buses';

// ── A controller port, as an engine adapter exposes one ─────────────────────

class TestPort implements SpiControllerPort {
  readonly bus = 'spi' as const;
  readonly unit = 0;
  readonly name = 'SPI';
  private handler: ((mosi: number, bits: number) => number) | null = null;
  private blockHandler: ((mosi: Uint8Array, miso: Uint8Array | null) => void) | null = null;
  setFrameHandler(h: ((mosi: number, bits: number) => number) | null): void {
    this.handler = h;
  }
  setBlockHandler(h: ((mosi: Uint8Array, miso: Uint8Array | null) => void) | null): void {
    this.blockHandler = h;
  }
  config(): SpiControllerConfig {
    return { enabled: true, mode: 0, bitOrder: 'msb', bits: 8 };
  }
  routing(): SpiRouting | 'static' {
    return 'static';
  }
  /** Clock one frame, as the engine does. */
  xfer(mosi: number): number {
    if (!this.handler) throw new Error('no frame handler bound');
    return this.handler(mosi, 8);
  }
  /** Clock a whole transaction in one call (DMA, a W buffer). */
  block(bytes: number[]): void {
    if (!this.blockHandler) throw new Error('no block handler bound');
    this.blockHandler(Uint8Array.from(bytes), null);
  }
}

// ── Rig ─────────────────────────────────────────────────────────────────────

interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const TFT_PINS: Record<string, number> = { SCK: 13, MOSI: 11, MISO: 12, CS: 10, 'D/C': 9 };
const CS = TFT_PINS.CS;
const DC = TFT_PINS['D/C'];

let seq = 0;
let live: Array<{ boardId: string; cleanup: () => void }> = [];

interface Rig {
  boardId: string;
  tftId: string;
  port: TestPort;
  /** The framebuffer the panel writes into (the last one it created). */
  framebuffer: () => Pixels | null;
  /** What the canvas was given, each time it was painted. */
  painted: Uint8ClampedArray[];
  /** Drive a board pin, as the sketch would. */
  write: (pin: number, level: boolean) => void;
  /** One CS-low transaction: a command byte then its data bytes. */
  send: (dc: boolean, ...bytes: number[]) => void;
}

function rig(): Rig {
  const boardId = `uno-tft${++seq}`;
  const tftId = `${boardId}-tft`;
  const st = useSimulatorStore.getState();
  st.addBoard('arduino-uno', 0, 0, boardId);
  let wireSeq = 0;
  for (const [pinName, boardPin] of Object.entries(TFT_PINS)) {
    useSimulatorStore.getState().addWire({
      id: `${tftId}-w${++wireSeq}`,
      start: { componentId: tftId, pinName, x: 0, y: 0 },
      end: { componentId: boardId, pinName: String(boardPin), x: 0, y: 0 },
      waypoints: [],
      color: '#0a0',
    } as never);
  }
  useSimulatorStore.setState((s) => ({
    components: [...s.components, { id: tftId, metadataId: 'ili9341', x: 0, y: 0, properties: {} }],
  }) as never);

  const created: Pixels[] = [];
  const painted: Uint8ClampedArray[] = [];
  const ctx = {
    createImageData: (w: number, h: number): Pixels => {
      const d = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      created.push(d);
      return d;
    },
    putImageData: (image: Pixels) => {
      painted.push(image.data.slice());
    },
    clearRect: () => {},
  };
  const el = {
    id: tftId,
    canvas: { getContext: () => ctx },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  // The engine's side: this board's own pins, and one controller port. The
  // real simulator stays where it is; only the binding is ours, so a frame
  // is clocked exactly when the test says so.
  const pm = getBoardPinManager(boardId)!;
  const pins: BoardPins = {
    onPinChange: (pin, cb) => pm.onPinChange(pin, cb),
    peekPinState: (pin) => pm.peekPinState(pin),
  };
  const port = new TestPort();
  busRegistry.bindEngine(boardId, { pins, spi: [port] });

  const sim = getBoardSimulator(boardId)!;
  const getPin = (name: string) =>
    traceDetailed(useSimulatorStore.getState(), tftId, name, 0).arduinoPin;
  const cleanup = PartSimulationRegistry.get('ili9341')!.attachEvents!(
    el as never,
    sim as never,
    getPin,
    tftId,
  );
  live.push({ boardId, cleanup });

  const write = (pin: number, level: boolean) => pm.setPinState(pin, level);
  return {
    boardId,
    tftId,
    port,
    framebuffer: () => created[created.length - 1] ?? null,
    painted,
    write,
    send: (dc: boolean, ...bytes: number[]) => {
      write(DC, dc);
      write(CS, false);
      for (const b of bytes) port.xfer(b);
      write(CS, true);
    },
  };
}

beforeEach(() => {
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});
afterEach(() => {
  for (const l of live) {
    l.cleanup();
    useSimulatorStore.getState().removeBoard(l.boardId);
  }
  live = [];
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});

// ── Helpers ─────────────────────────────────────────────────────────────────

const CASET = 0x2a;
const PASET = 0x2b;
const RAMWR = 0x2c;

/** Set a window, in the panel's own coordinates. */
function window16(r: Rig, x0: number, x1: number, y0: number, y1: number): void {
  r.send(false, CASET);
  r.send(true, x0 >> 8, x0 & 0xff, x1 >> 8, x1 & 0xff);
  r.send(false, PASET);
  r.send(true, y0 >> 8, y0 & 0xff, y1 >> 8, y1 & 0xff);
}

/** RGB565 -> the RGBA the part writes. */
const rgba = (color: number): number[] => [
  ((color >> 11) & 0x1f) * 8,
  ((color >> 5) & 0x3f) * 4,
  (color & 0x1f) * 8,
  255,
];

function pixel(fb: Pixels | null, x: number, y: number): number[] {
  if (!fb) return [];
  const i = (y * fb.width + x) * 4;
  return [fb.data[i], fb.data[i + 1], fb.data[i + 2], fb.data[i + 3]];
}

/** Fill the current window with `color`, as a driver's fillRect does. */
function fill(r: Rig, color: number, pixels: number): void {
  r.send(false, RAMWR);
  const bytes: number[] = [];
  for (let i = 0; i < pixels; i++) bytes.push(color >> 8, color & 0xff);
  r.send(true, ...bytes);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('ILI9341: RAMWR rewinds the address cursor', () => {
  it('a first fill of a window lands where CASET/PASET put it', () => {
    const r = rig();
    window16(r, 2, 3, 5, 6);
    fill(r, 0xf800, 4);
    const fb = r.framebuffer();
    expect(pixel(fb, 2, 5)).toEqual(rgba(0xf800));
    expect(pixel(fb, 3, 6)).toEqual(rgba(0xf800));
  });

  it('a SECOND RAMWR into the same window draws again, without a new CASET/PASET', () => {
    // The chip puts the frame-memory pointer back on (SC, SP) at every RAMWR
    // (datasheet 8.2.22). Before the fix the cursor only moved on CASET/PASET,
    // so a driver that keeps its window - a second fillScreen of the same
    // area - wrote past rowEnd and the panel showed nothing.
    const r = rig();
    window16(r, 2, 3, 5, 6);
    fill(r, 0xf800, 4);
    fill(r, 0x001f, 4);
    const fb = r.framebuffer();
    expect(pixel(fb, 2, 5)).toEqual(rgba(0x001f));
    expect(pixel(fb, 3, 5)).toEqual(rgba(0x001f));
    expect(pixel(fb, 2, 6)).toEqual(rgba(0x001f));
    expect(pixel(fb, 3, 6)).toEqual(rgba(0x001f));
  });

  it('RAMWR does not disturb the window itself: the third fill lands there too', () => {
    const r = rig();
    window16(r, 10, 11, 20, 21);
    fill(r, 0xf800, 4);
    fill(r, 0x07e0, 4);
    fill(r, 0x001f, 4);
    const fb = r.framebuffer();
    expect(pixel(fb, 10, 20)).toEqual(rgba(0x001f));
    expect(pixel(fb, 11, 21)).toEqual(rgba(0x001f));
    // And nothing outside it.
    expect(pixel(fb, 12, 20)).toEqual([0, 0, 0, 0]);
  });
});

describe('ILI9341: the fabric gates on the panel own chip select', () => {
  it('bytes clocked while CS is high never reach the panel', () => {
    const r = rig();
    window16(r, 0, 1, 0, 1);
    r.send(false, RAMWR);
    // Somebody else's transaction on the same bus: a card read, say.
    r.write(DC, true);
    r.write(CS, true);
    for (const b of [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) r.port.xfer(b);
    // Now the panel's own pixels, which must still start at (0, 0).
    r.send(true, 0xf8, 0x00, 0xf8, 0x00);
    const fb = r.framebuffer();
    expect(pixel(fb, 0, 0)).toEqual(rgba(0xf800));
    expect(pixel(fb, 1, 0)).toEqual(rgba(0xf800));
    expect(pixel(fb, 0, 1)).toEqual([0, 0, 0, 0]);
  });

  it('the panel never drives MISO: a frame it hears reads back as the idle line', () => {
    const r = rig();
    r.write(CS, false);
    expect(r.port.xfer(0x2c)).toBe(0xff);
    r.write(CS, true);
  });

  it('a block transfer decodes byte for byte, exactly as the per-frame path does', () => {
    const r = rig();
    window16(r, 4, 5, 8, 9);
    r.write(DC, false);
    r.write(CS, false);
    r.port.block([RAMWR]);
    r.write(DC, true);
    r.port.block([0x07, 0xe0, 0x07, 0xe0, 0x07, 0xe0, 0x07, 0xe0]);
    r.write(CS, true);
    const fb = r.framebuffer();
    expect(pixel(fb, 4, 8)).toEqual(rgba(0x07e0));
    expect(pixel(fb, 5, 9)).toEqual(rgba(0x07e0));
  });

  it('disposing the part takes it off the bus: a later frame paints nothing', () => {
    const r = rig();
    window16(r, 0, 0, 0, 0);
    const l = live.find((x) => x.boardId === r.boardId)!;
    l.cleanup();
    l.cleanup = () => {};
    r.send(false, RAMWR);
    r.send(true, 0xf8, 0x00);
    expect(r.framebuffer(), 'the panel never even made a framebuffer').toBeNull();
  });
});

// ── Blocks ──────────────────────────────────────────────────────────────────

const MADCTL = 0x36;

/** Small whole numbers in a fixed order. */
function dice(seed: number): (sides: number) => number {
  let s = seed;
  return (sides) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((s / 0x80000000) * sides);
  };
}

/** A command and its parameters, as a driver sends them. */
function command(r: Rig, cmd: number, ...params: number[]): void {
  r.write(DC, false);
  r.port.block([cmd]);
  if (params.length === 0) return;
  r.write(DC, true);
  r.port.block(params);
}
const span = (a: number, b: number) => [a >> 8, a & 0xff, b >> 8, b & 0xff];
const memory = ({ data }: Pixels) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

describe('ILI9341: a block is its bytes', () => {
  /**
   * Two panels, one that is given every byte by itself and one that is given
   * the same bytes in blocks, through the same programs: windows of every
   * shape, on the glass and beyond it, every rotation, pixels that are cut in
   * two by the end of a block, by a chip select and by a command, a window
   * that changes in the middle of a write, a reset. Their memories have to be
   * the same after every step, and so has whatever a later write shows of
   * where the cursor and the held byte were.
   */
  it('writes the memory that they write one by one, whatever the panel is in the middle of', () => {
    const bytewise = rig();
    const blockwise = rig();
    const both = [bytewise, blockwise];
    const roll = dice(11);
    let blocks = 0;
    let halves = 0;
    let shown = 0;
    let held = 0;
    let inPixels = false;

    const send = (dc: boolean, bytes: number[]) => {
      for (const r of both) r.write(DC, dc);
      for (const b of bytes) bytewise.port.xfer(b);
      if (bytes.length || roll(2)) blockwise.port.block(bytes);
      if (!dc) {
        inPixels = bytes.at(-1) === RAMWR;
        held = 0;
      } else if (inPixels) {
        if (held) halves++;
        held = (held + bytes.length) & 1;
      }
      blocks++;
    };
    const place = (size: number): [number, number] => {
      const a = roll(4) === 0 ? 0 : roll(size + 40);
      // One pixel wide, a few, up to all of it, beyond it, or nothing at all.
      const b = [a, a + roll(9), a + roll(size), size - 1, a - 1 - roll(3)][roll(5)];
      return [a, Math.max(0, b)];
    };

    const data = () => {
      const n = [roll(4), roll(80), 64, roll(1500)][roll(4)];
      return Array.from({ length: n }, () => roll(256));
    };

    for (const r of both) r.write(CS, false);
    for (let step = 0; step < 6000; step++) {
      switch (roll(12)) {
        case 0:
          send(false, [CASET]);
          send(true, span(...place(roll(2) ? 240 : 320)).slice(0, roll(8) ? 4 : 2));
          break;
        case 1:
          send(false, [PASET]);
          send(true, span(...place(roll(2) ? 240 : 320)).slice(0, roll(8) ? 4 : 2));
          break;
        case 2:
          send(false, [MADCTL]);
          send(true, [roll(8) << 5 | (roll(2) << 3)]);
          break;
        case 3:
          // A command in the middle of a write: NOP, DISPON, sometimes a reset.
          send(false, [[0x00, 0x29, 0x3a, 0x01][roll(20) ? roll(3) : 3]]);
          break;
        case 4:
          for (const r of both) r.write(CS, true);
          for (const r of both) r.write(CS, false);
          break;
        case 5:
        case 6:
          send(false, roll(6) ? [RAMWR] : [0x00, RAMWR]);
          for (let n = roll(4); n > 0; n--) send(true, data());
          break;
        default:
          send(true, data());
      }
      const a = bytewise.framebuffer();
      const b = blockwise.framebuffer();
      expect(!!a, `step ${step}`).toBe(!!b);
      if (!a || !b) continue;
      if (memory(a).compare(memory(b)) !== 0) throw new Error(`step ${step}: another memory`);
      shown++;
    }
    // The programs did what they are for.
    expect(blocks).toBeGreaterThan(5000);
    expect(halves).toBeGreaterThan(300);
    expect(shown).toBeGreaterThan(5000);
    const pixels = blockwise.framebuffer()!.data;
    expect(pixels.some((v, i) => i % 4 !== 3 && v !== 0)).toBe(true);
  });

  it('costs much less than they do', () => {
    // A picture in 64-byte blocks, as an ESP32 clocks it, against its bytes
    // through the same panel. Read as a ratio, best of a few turns each: how
    // fast the machine is, and what else it does, is in both.
    const r = rig();
    r.write(CS, false);
    command(r, MADCTL, 0x28);
    command(r, CASET, ...span(0, 319));
    command(r, PASET, ...span(0, 239));
    const block = Uint8Array.from({ length: 64 }, (_, i) => i * 37);
    const handlers = r.port as unknown as {
      handler: (mosi: number, bits: number) => number;
      blockHandler: (mosi: Uint8Array, miso: Uint8Array | null) => void;
    };
    const turn = (send: () => void): number => {
      command(r, RAMWR);
      r.write(DC, true);
      const t0 = performance.now();
      for (let sent = 0; sent < 2 * 320 * 240; sent += 64) send();
      return performance.now() - t0;
    };
    let bytes = Infinity;
    let blocks = Infinity;
    for (let k = 0; k < 12; k++) {
      bytes = Math.min(bytes, turn(() => {
        for (let i = 0; i < 64; i++) handlers.handler(block[i], 8);
      }));
      blocks = Math.min(blocks, turn(() => handlers.blockHandler(block, null)));
    }
    expect(blocks / bytes).toBeLessThan(0.3);
  });
});

// ── What is seen ────────────────────────────────────────────────────────────

describe('ILI9341: what the canvas shows', () => {
  const FULL = 240 * 320;
  /** A picture of one colour in 64-byte blocks: the whole window. */
  const fillBlocks = (r: Rig, color: number, pixels: number) => {
    command(r, RAMWR);
    r.write(DC, true);
    for (let left = pixels * 2; left > 0; left -= 64) {
      r.port.block(Array.from({ length: Math.min(64, left) }, (_, i) => (i & 1 ? color & 0xff : color >> 8)));
    }
  };
  /** The colours of a painted canvas, and how many pixels each has. */
  const colours = (data: Uint8ClampedArray) => {
    const n = new Map<string, number>();
    for (let i = 0; i < data.length; i += 4) {
      const c = `${data[i]},${data[i + 1]},${data[i + 2]}`;
      n.set(c, (n.get(c) ?? 0) + 1);
    }
    return Object.fromEntries(n);
  };
  const RED = 0xf800;
  const BLUE = 0x001f;

  it('is every picture of a program that sends one after the other, and each of them whole', () => {
    const r = rig();
    r.write(CS, false);
    for (const colour of [RED, BLUE, RED]) fillBlocks(r, colour, FULL);
    expect(r.painted, 'the third is not over before the next begins').toHaveLength(2);
    command(r, RAMWR);
    expect(r.painted.map(colours)).toEqual([
      { '248,0,0': FULL },
      { '0,0,248': FULL },
      { '248,0,0': FULL },
    ]);
  });

  it('is the same with a controller that clocks one byte at a time', () => {
    const r = rig();
    r.write(CS, false);
    const fill = (color: number) => {
      r.write(DC, false);
      r.port.xfer(RAMWR);
      r.write(DC, true);
      for (let i = 0; i < FULL; i++) {
        r.port.xfer(color >> 8);
        r.port.xfer(color & 0xff);
      }
    };
    fill(RED);
    fill(BLUE);
    r.write(DC, false);
    r.port.xfer(RAMWR);
    expect(r.painted.map(colours)).toEqual([{ '248,0,0': FULL }, { '0,0,248': FULL }]);
  });

  it('is what is drawn on a glass that is wiped for it, and never the empty glass', () => {
    // loop() { fillScreen(BLUE); fillRect(100, 140, 40, 40, RED); }
    const r = rig();
    r.write(CS, false);
    for (let k = 0; k < 4; k++) {
      command(r, CASET, ...span(0, 239));
      command(r, PASET, ...span(0, 319));
      fillBlocks(r, BLUE, FULL);
      command(r, CASET, ...span(100, 139));
      command(r, PASET, ...span(140, 179));
      fillBlocks(r, RED, 1600);
    }
    expect(r.painted.map(colours)).toEqual(Array(3).fill({ '0,0,248': FULL - 1600, '248,0,0': 1600 }));
  });

  it('is the picture of a window that goes past the glass, too: its last pixel is on none', () => {
    // 256 columns of a glass of 240, as a sketch for a wider panel sets them.
    const past = (r: Rig, send: (pair: number[]) => void) => {
      r.write(CS, false);
      command(r, CASET, ...span(0, 255));
      command(r, PASET, ...span(0, 319));
      command(r, RAMWR);
      r.write(DC, true);
      for (let i = 0; i < 256 * 320; i++) send([RED >> 8, RED & 0xff]);
      command(r, RAMWR);
      return r.painted.map(colours);
    };
    const bytewise = rig();
    const blockwise = rig();
    expect(past(bytewise, (pair) => pair.forEach((b) => bytewise.port.xfer(b)))).toEqual([{ '248,0,0': FULL }]);
    expect(past(blockwise, (pair) => blockwise.port.block(pair))).toEqual([{ '248,0,0': FULL }]);
  });

  it('is whole pictures of a game that draws column by column', () => {
    const r = rig();
    r.write(CS, false);
    command(r, MADCTL, 0x28); // landscape: 320 columns
    const frame = (color: number) => {
      for (let x = 0; x < 320; x++) {
        command(r, CASET, ...span(x, x));
        command(r, PASET, ...span(0, 199));
        fillBlocks(r, color, 200);
      }
    };
    for (const colour of [RED, BLUE, RED, BLUE]) frame(colour);
    // The fourth has not been written over yet, and nothing has gone quiet.
    const black = { '0,0,0': 320 * 40 };
    expect(r.painted.map(colours)).toEqual([
      { ...black, '248,0,0': 320 * 200 },
      { ...black, '0,0,248': 320 * 200 },
      { ...black, '248,0,0': 320 * 200 },
    ]);
  });

  it('is not a picture without the thing that is just being drawn again', async () => {
    const r = rig();
    r.write(CS, false);
    window16(r, 10, 41, 10, 41);
    r.write(CS, false);
    for (let k = 0; k < 5; k++) {
      fillBlocks(r, BLUE, 32 * 32); // wiped
      fillBlocks(r, RED, 32 * 32); // and drawn
    }
    expect(r.painted, 'painted in the middle of it').toHaveLength(0);
    await vi.waitFor(() => expect(r.painted).toHaveLength(1), { timeout: 2000 });
    expect(colours(r.painted[0])).toEqual({ '248,0,0': 1024, '0,0,0': FULL - 1024 });
  });

  it('is what has arrived when a program stops in the middle of a picture', async () => {
    const r = rig();
    r.write(CS, false);
    fillBlocks(r, RED, 1000);
    expect(r.painted).toHaveLength(0);
    await vi.waitFor(() => expect(r.painted).toHaveLength(1), { timeout: 2000 });
    expect(colours(r.painted[0])).toEqual({ '248,0,0': 1000, '0,0,0': FULL - 1000 });
  });

  it('is nothing of a memory that a reset cleared', () => {
    vi.useFakeTimers();
    try {
      const r = rig();
      r.write(CS, false);
      fillBlocks(r, RED, 1000);
      command(r, 0x01);
      vi.advanceTimersByTime(150);
      expect(r.painted).toHaveLength(0);
      // Nor does what is drawn next inherit how long the old picture waited.
      command(r, CASET, ...span(0, 239));
      command(r, PASET, ...span(0, 319));
      fillBlocks(r, BLUE, 1000);
      vi.advanceTimersByTime(8);
      expect(r.painted).toHaveLength(0);
      vi.advanceTimersByTime(12);
      expect(r.painted.map(colours)).toEqual([{ '0,0,248': 1000, '0,0,0': FULL - 1000 }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
