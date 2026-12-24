/**
 * The 74HC595 part on the sn74hc595 chip model (simulation/parts/ChipParts.ts).
 *
 * Each case runs a real Uno (avr8js behind AVRSimulator) on a sketch built
 * with the production toolchain, and the real '74hc595' part attached the way
 * DynamicComponent attaches it: its pins resolved by the wire walk over the
 * circuit stated here, and the bus fabric resolving the same circuit with
 * the app's own resolver. Nothing on the path from the guest's pins to the
 * chip's outputs is mocked; the LED cases end in a real ngspice solve.
 *
 * What stood here before (a handler that poked the DOM of a wokwi-led wired
 * straight to a Q pin) fails every case: it moved no net, had no cascade, and
 * left the outputs as they were when OE went high.
 *
 * Sketches:
 *   - fixtures/chips-spi-console: a serial console (`s DATA CLK HH` is
 *     shiftOut(DATA, CLK, MSBFIRST, HH), `h P` / `l P` drive a pin);
 *   - fixtures/shift595-setup: shiftOut() of 0x3C then 0xA5, and a latch
 *     pulse, as the first thing setup() does.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { chipRunsInWorker, registerChipBackedPart } from '../simulation/parts/CustomChipPart';
import '../simulation/parts/ChipParts';
import { CHIP_MODEL_WASM_B64 } from '../simulation/parts/chipModels/chipModelBytes.generated';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { busRegistry } from '../simulation/buses/registry';
import { createStoreNetResolver } from '../simulation/buses/storeResolver';
import { traceDetailed } from '../simulation/PinTrace';
import { createDefaultPinResolver } from '../simulation/PinResolver';
import { getChipDrivenPins } from '../simulation/customChips/chipPinDrives';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';
import { chipVirtualPin } from '../simulation/customChips/chipVirtualPin';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';

// ── Frame clock ──────────────────────────────────────────────────────────────
// The simulator runs its production loop off requestAnimationFrame; here every
// frame() is 1 ms of guest time.
const frameCallbacks = new Map<number, FrameRequestCallback>();
let frameId = 0;
let frameClockMs = 0;
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
  frameCallbacks.set(++frameId, cb);
  return frameId;
});
vi.stubGlobal('cancelAnimationFrame', (id: number) => {
  frameCallbacks.delete(id);
});
if (typeof (globalThis as { document?: unknown }).document === 'undefined') {
  vi.stubGlobal('document', { getElementById: () => null, activeElement: null });
}
function frame(): void {
  frameClockMs += 1;
  const due = [...frameCallbacks.values()];
  frameCallbacks.clear();
  for (const cb of due) cb(frameClockMs);
}
// The chip's "ready" line and the host's notes, kept off the test output.
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'info').mockImplementation(() => {});

// ── Fixtures ─────────────────────────────────────────────────────────────────
const fixture = (p: string) => fileURLToPath(new URL(`./board-buses/fixtures/${p}`, import.meta.url));
const CONSOLE_HEX = readFileSync(fixture('chips-spi-console/uno/spi-console.ino.hex'), 'utf-8');
const SETUP_HEX = readFileSync(fixture('shift595-setup/uno/shift595-setup.ino.hex'), 'utf-8');

class SketchConsole {
  private out = '';
  private readonly sim: AVRSimulator;
  constructor(sim: AVRSimulator) {
    this.sim = sim;
    sim.onSerialData = (ch: string) => {
      this.out += ch;
    };
  }

  get length(): number {
    return this.out.length;
  }

  waitFor(text: string, from = 0, maxFrames = 3000): void {
    const seen = () => this.out.indexOf(text, from) >= 0;
    for (let i = 0; i < maxFrames && !seen(); i++) frame();
    if (!seen()) throw new Error(`sketch never printed ${text}; got ${JSON.stringify(this.out.slice(from))}`);
  }

  /** Type one command line; returns the sketch's answer (the text after '='). */
  cmd(line: string, maxFrames = 400): string {
    const mark = this.out.length;
    this.sim.serialWrite(`${line}\n`);
    for (let i = 0; i < maxFrames; i++) {
      const m = /=([^\r\n]*)\r?\n/.exec(this.out.slice(mark));
      if (m) return m[1].trim();
      frame();
    }
    throw new Error(`no answer to "${line}"; got ${JSON.stringify(this.out.slice(mark))}`);
  }
}

// ── The circuit ──────────────────────────────────────────────────────────────
// One Uno and the parts below, as the store would hold them. The part's pins
// and the bus fabric both resolve through the wire walk over this state.
const BOARD = 'uno-595';
type Part = { id: string; metadataId: string; x: number; y: number; properties: Record<string, unknown> };
type Wire = { id: string; start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } };
let state: { components: Part[]; wires: Wire[]; boards: Array<{ id: string; boardKind: string }> } = {
  components: [],
  wires: [],
  boards: [],
};
busRegistry.setResolver(createStoreNetResolver(() => state as never));

const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  x: 0,
  y: 0,
  properties,
});

function circuit(parts: Part[], wires: Array<[string, string, string, string]>): void {
  state = {
    components: parts,
    wires: wires.map(([a, ap, b, bp], i) => ({
      id: `w${i}`,
      start: { componentId: a, pinName: ap },
      end: { componentId: b, pinName: bp },
    })),
    boards: [{ id: BOARD, boardKind: 'arduino-uno' }],
  };
  busRegistry.netlistChanged();
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* a part that throws on teardown must not hide the next test */
    }
  }
  frameCallbacks.clear();
  state = { components: [], wires: [], boards: [] };
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  useElectricalStore.getState().reset();
  busRegistry.clear();
  busRegistry.setResolver(createStoreNetResolver(() => state as never));
});

function uno(hex: string): { sim: AVRSimulator; con: SketchConsole } {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  busRegistry.bindBoard(BOARD, sim);
  cleanups.push(() => busRegistry.unbindBoard(BOARD));
  sim.loadHex(hex);
  const con = new SketchConsole(sim);
  cleanups.push(() => sim.stop());
  return { sim, con };
}

/** Press Run: the frame loop starts and setup() runs to its READY. */
function run(sim: AVRSimulator, con: SketchConsole): void {
  const mark = con.length;
  sim.start();
  con.waitFor('READY', mark);
}

/** Attach the '74hc595' part the way DynamicComponent does. Synchronous: no await. */
function attach595(sim: unknown, id: string): HTMLElement {
  const el = { id } as unknown as HTMLElement;
  const off = PartSimulationRegistry.get('74hc595')!.attachEvents!(
    el,
    sim as never,
    (pad) => traceDetailed(state as never, id, pad, 0).arduinoPin,
    id,
  );
  cleanups.push(off);
  return el;
}

const Q = ['Q0', 'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7'];

/** The byte a 595 drives on Q0..Q7 (bit i = Qi), from the chip's drives. */
function drivenByte(id: string): number {
  const v = new Map(getChipDrivenPins(id).map((d) => [d.pin, d.voltage]));
  let byte = 0;
  Q.forEach((q, i) => {
    if ((v.get(q) ?? 0) > 2.5) byte |= 1 << i;
  });
  return byte;
}

/** Q pins the chip drives at all (a released pin is no drive). */
const drivenQ = (id: string) =>
  getChipDrivenPins(id)
    .map((d) => d.pin)
    .filter((p) => Q.includes(p))
    .sort();

/** RCLK pulse on STCP. */
function latch(con: SketchConsole, stcp: number): void {
  con.cmd(`l ${stcp}`);
  con.cmd(`h ${stcp}`);
  con.cmd(`l ${stcp}`);
}

/** The LED's current, in amps, from a real solve of the circuit as it stands. */
async function ledCurrent(led: string): Promise<number> {
  const { netlist } = buildNetlist({
    components: state.components.map((c) => ({ id: c.id, metadataId: c.metadataId, properties: c.properties })),
    wires: state.wires,
    boards: [{ id: BOARD, vcc: 5, pins: {}, groundPinNames: ['GND.1', 'GND.2'], vccPinNames: ['5V'] }],
    analysis: { kind: 'op' },
  } as never);
  const solved = await runNetlist(netlist);
  return Math.abs(solved.dcValue(`i(v_${led}_sense)`));
}

/** A 595 on D2 (DS), D3 (SHCP), D4 (STCP), powered, with a red LED behind 220 ohms on Q0. */
function ledOnQ0(extra: Array<[string, string, string, string]> = []): void {
  circuit(
    [part('sr', '74hc595'), part('r1', 'resistor', { value: '220' }), part('led1', 'led', { color: 'red' })],
    [
      [BOARD, '2', 'sr', 'DS'],
      [BOARD, '3', 'sr', 'SHCP'],
      [BOARD, '4', 'sr', 'STCP'],
      [BOARD, '5V', 'sr', 'VCC'],
      [BOARD, 'GND.1', 'sr', 'GND'],
      ['sr', 'Q0', 'r1', '1'],
      ['r1', '2', 'led1', 'A'],
      ['led1', 'C', BOARD, 'GND.2'],
      ...extra,
    ],
  );
}

// ── The model ────────────────────────────────────────────────────────────────

describe('the 74HC595 model the bundle carries', () => {
  it('is the gallery template sn74hc595.c, compiled (the chips-spi fixture, whose manifest names that source)', () => {
    const wasm = readFileSync(fixture('chips-spi-chips/sn74hc595.wasm'));
    expect(Buffer.from(CHIP_MODEL_WASM_B64.sn74hc595, 'base64').equals(wasm)).toBe(true);
    const manifest = JSON.parse(readFileSync(fixture('chips-spi-chips/manifest.json'), 'utf-8'));
    const source = readFileSync(
      fileURLToPath(new URL('../components/customChips/examples/sn74hc595.c', import.meta.url)),
    );
    expect(manifest.sn74hc595.sourceSha256).toBe(createHash('sha256').update(source).digest('hex'));
  });
});

// ── Nets ─────────────────────────────────────────────────────────────────────

describe('a 74HC595 moves the nets its outputs are on', () => {
  it('an LED behind a resistor on Q0 lights after shiftOut() and a latch, and goes dark on the next byte', async () => {
    ledOnQ0();
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'sr');
    run(sim, con);

    con.cmd('s 2 3 01');
    latch(con, 4);
    // The digital side: the LED's walk crosses the resistor to Q0, and the
    // key it lands on is the one the chip drives.
    const key = traceDetailed(state as never, 'led1', 'A', 0).arduinoPin;
    expect(key).toBe(syntheticChipPin('sr', 'Q0'));
    expect(sim.pinManager.getPinState(key!)).toBe(true);
    // The analog side: Q0 is a 5 V source on its net, and the LED conducts.
    expect(drivenByte('sr')).toBe(0x01);
    expect(await ledCurrent('led1')).toBeGreaterThan(5e-3);

    con.cmd('s 2 3 00');
    latch(con, 4);
    expect(sim.pinManager.getPinState(key!)).toBe(false);
    expect(await ledCurrent('led1')).toBeLessThan(1e-6);
  });

  it('two 595s chained Q7S to DS: the first byte shifted ends up in the second chip', () => {
    circuit(
      [part('srA', '74hc595'), part('srB', '74hc595')],
      [
        [BOARD, '2', 'srA', 'DS'],
        [BOARD, '3', 'srA', 'SHCP'],
        [BOARD, '4', 'srA', 'STCP'],
        [BOARD, '3', 'srB', 'SHCP'],
        [BOARD, '4', 'srB', 'STCP'],
        ['srA', 'Q7S', 'srB', 'DS'],
      ],
    );
    // The chain is one net with one key at both ends.
    expect(traceDetailed(state as never, 'srA', 'Q7S', 0).arduinoPin).toBe(
      traceDetailed(state as never, 'srB', 'DS', 0).arduinoPin,
    );
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'srA');
    attach595(sim, 'srB');
    run(sim, con);

    con.cmd('s 2 3 3C');
    con.cmd('s 2 3 A5');
    latch(con, 4);
    expect({ a: drivenByte('srA'), b: drivenByte('srB') }).toEqual({ a: 0xa5, b: 0x3c });
  });

  it('OE high releases Q0-Q7 (the LED goes dark) and OE low drives the latched byte again', async () => {
    ledOnQ0([[BOARD, '5', 'sr', 'OE']]);
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'sr');
    run(sim, con);

    con.cmd('l 5');
    con.cmd('s 2 3 FF');
    latch(con, 4);
    expect(drivenByte('sr')).toBe(0xff);
    expect(await ledCurrent('led1')).toBeGreaterThan(5e-3);

    con.cmd('h 5');
    // Released, not driven low: no Q pin is a source any more.
    expect(drivenQ('sr')).toEqual([]);
    expect(await ledCurrent('led1')).toBeLessThan(1e-6);

    con.cmd('l 5');
    expect(drivenByte('sr')).toBe(0xff);
    expect(await ledCurrent('led1')).toBeGreaterThan(5e-3);
  });
});

// ── SPI.transfer() ───────────────────────────────────────────────────────────

describe('a byte of the hardware SPI', () => {
  it('reaches the chip by the names of its pads, and the latch puts that byte on Q0-Q7', () => {
    circuit(
      [part('sr', '74hc595')],
      [
        [BOARD, '11', 'sr', 'DS'],
        [BOARD, '13', 'sr', 'SHCP'],
        [BOARD, '9', 'sr', 'STCP'],
      ],
    );
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'sr');
    run(sim, con);

    con.cmd('t A5');
    expect(drivenByte('sr')).toBe(0x00);
    latch(con, 9);
    expect(drivenByte('sr')).toBe(0xa5);
    con.cmd('t 3C');
    expect(drivenByte('sr')).toBe(0xa5);
    latch(con, 9);
    expect(drivenByte('sr')).toBe(0x3c);
  });
});

// ── setup() ──────────────────────────────────────────────────────────────────

describe('the first shiftOut() in setup()', () => {
  it('lands: the part is on its pins the moment it attaches, before the guest runs', () => {
    circuit(
      [part('srA', '74hc595'), part('srB', '74hc595')],
      [
        [BOARD, '2', 'srA', 'DS'],
        [BOARD, '3', 'srA', 'SHCP'],
        [BOARD, '4', 'srA', 'STCP'],
        [BOARD, '3', 'srB', 'SHCP'],
        [BOARD, '4', 'srB', 'STCP'],
        ['srA', 'Q7S', 'srB', 'DS'],
      ],
    );
    const { sim, con } = uno(SETUP_HEX);
    attach595(sim, 'srA');
    attach595(sim, 'srB');
    // No await anywhere between the attach and the run: the chips set up
    // inside attachEvents (their outputs already registered, LOW). Soft, so
    // a chip that is not there yet also shows what it costs: the bytes below.
    expect.soft(drivenQ('srA')).toEqual(Q);
    run(sim, con);
    expect({ a: drivenByte('srA'), b: drivenByte('srB') }).toEqual({ a: 0xa5, b: 0x3c });
  });
});

describe('when the browser refuses the synchronous compile', () => {
  it('the part still starts, late, and says so as an error naming it', async () => {
    const PART = 'test-595-refused-sync';
    registerChipBackedPart(PART, {
      wasmBase64: CHIP_MODEL_WASM_B64.sn74hc595,
      pins: ['SER', 'SRCLK', 'RCLK', 'SRCLR', 'OE', 'QH', ...Q, 'GND', 'VCC'],
      outputs: Q,
    });
    useSimulatorStore.setState({ components: [part('late', PART)], wires: [] } as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A browser that refuses `new WebAssembly.Module` on its main thread. A
    // subclass, so `instanceof WebAssembly.Module` still holds for the module
    // the async compile makes.
    const RealModule = WebAssembly.Module;
    class RefusingModule extends RealModule {
      constructor(bytes: BufferSource) {
        if (bytes) throw new RangeError('synchronous compile refused (test)');
        super(bytes);
      }
    }
    (WebAssembly as { Module: typeof WebAssembly.Module }).Module = RefusingModule;
    let off: () => void;
    try {
      off = PartSimulationRegistry.get(PART)!.attachEvents!(
        { id: 'late' } as unknown as HTMLElement,
        { pinManager: new PinManager() } as never,
        () => null,
        'late',
      );
    } finally {
      (WebAssembly as { Module: typeof WebAssembly.Module }).Module = RealModule;
    }
    cleanups.push(off);
    try {
      // Nothing on its pins yet: the instance waits for the async compile.
      expect(drivenQ('late')).toEqual([]);
      const said = error.mock.calls.map((c) => String(c[0]));
      expect(said.some((m) => m.includes(`[${PART}:late]`) && m.includes('could not be compiled synchronously'))).toBe(true);
      // ...and it does start.
      for (let i = 0; i < 50 && drivenQ('late').length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(drivenQ('late')).toEqual(Q);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });
});

// ── The element ──────────────────────────────────────────────────────────────

describe("the element's output dots", () => {
  it('follow Q0-Q7', () => {
    ledOnQ0();
    const { sim, con } = uno(CONSOLE_HEX);
    const el = attach595(sim, 'sr') as unknown as { values?: number[] };
    run(sim, con);
    con.cmd('s 2 3 81');
    latch(con, 4);
    expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 1]);
  });
});

// ── A 7-segment display on Q0-Q7 ─────────────────────────────────────────────
//
// The display is attached the way DynamicComponent attaches it: a resolver for
// EVERY pin (createDefaultPinResolver over the wire walk), wired or not, and
// the walk itself as the pin helper. A mock resolver that answers null for an
// unwired pin hides what the app does: the real one reads an open COM as
// FLOATING and a COM on a rail as LOW, and both used to switch the digit off.

const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];

/** A 595 on D2/D3/D4 with Q0..Q7 on A..DP of a single-digit display, its COM.1 on board pin `com` (or open). */
function sevenSegOn595(com: string | null): void {
  circuit(
    [part('sr', '74hc595'), part('seg', '7segment')],
    [
      [BOARD, '2', 'sr', 'DS'],
      [BOARD, '3', 'sr', 'SHCP'],
      [BOARD, '4', 'sr', 'STCP'],
      [BOARD, '5V', 'sr', 'VCC'],
      [BOARD, 'GND.1', 'sr', 'GND'],
      ...Q.map((q, i): [string, string, string, string] => ['sr', q, 'seg', SEGMENTS[i]]),
      ...(com ? [['seg', 'COM.1', BOARD, com] as [string, string, string, string]] : []),
    ],
  );
}

/** Attach the '7segment' part as DynamicComponent does, resolver included. */
function attach7seg(sim: AVRSimulator, id: string, common?: 'anode'): { values: number[] } {
  const el = { id, values: new Array(8).fill(0), digits: 1, ...(common ? { common } : {}) };
  // DynamicComponent's getArduinoPin: one argument from a part, two from the resolver.
  const tracer = (idOrPin: string, maybePin?: string): number | null =>
    traceDetailed(state as never, maybePin !== undefined ? idOrPin : id, maybePin ?? idOrPin, 0).arduinoPin;
  const getPinResolver = (pinName: string) =>
    createDefaultPinResolver(
      id,
      pinName,
      {
        components: state.components as never,
        boards: state.boards as never,
        wires: state.wires as never,
        ownerBoard: null,
        ownerBoardVcc: 5,
        subscribeArduinoPin: (pin, cb) => sim.pinManager.onPinChange(pin, cb),
        readArduinoPin: (pin) => sim.pinManager.getPinState(pin),
      },
      tracer,
    );
  const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
    el as unknown as HTMLElement,
    sim as never,
    (pad) => tracer(pad),
    id,
    getPinResolver,
  );
  cleanups.push(off);
  return el;
}

/**
 * On a board with a guest clock the display shows what a window of 25 ms of
 * guest time integrates (persistence of vision). A level that just changed
 * shows alone once a whole window has passed after the one it changed in,
 * and a digit no longer selected holds through one window more and is dark
 * once two have passed: run 90 ms of guest time, then let the display's
 * wall-clock poll close the windows, and the write (at most one every 8 ms)
 * land.
 */
async function persist(): Promise<void> {
  for (let i = 0; i < 90; i++) frame();
  await new Promise((r) => setTimeout(r, 60));
}

describe('a single-digit 7-segment display on the outputs, with the real pin resolver', () => {
  const cases: Array<{ name: string; com: string | null; common?: 'anode'; byte: string }> = [
    // Common cathode: a segment lights while its Q is HIGH, so 0x01 lights A.
    { name: 'common cathode, COM on GND', com: 'GND.2', byte: '01' },
    { name: 'common cathode, COM left open', com: null, byte: '01' },
    // Common anode: a segment lights while its Q is LOW, so 0xFE lights A.
    { name: 'common anode, COM on the 5 V rail', com: '5V', common: 'anode', byte: 'FE' },
    { name: 'common anode, COM left open', com: null, common: 'anode', byte: 'FE' },
  ];
  for (const c of cases) {
    it(`${c.name}: segment A alone lights after shiftOut() and a latch`, async () => {
      sevenSegOn595(c.com);
      const { sim, con } = uno(CONSOLE_HEX);
      attach595(sim, 'sr');
      const seg = attach7seg(sim, 'seg', c.common);
      run(sim, con);

      con.cmd(`s 2 3 ${c.byte}`);
      latch(con, 4);
      await persist();
      expect({ case: c.name, values: seg.values }).toEqual({ case: c.name, values: [1, 0, 0, 0, 0, 0, 0, 0] });
    });
  }

  it('a COM driven by a board pin selects a common cathode while it is LOW (the multiplex wiring)', async () => {
    sevenSegOn595('6');
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'sr');
    const seg = attach7seg(sim, 'seg');
    run(sim, con);

    con.cmd('h 6');
    con.cmd('s 2 3 01');
    latch(con, 4);
    await persist();
    // A lit on its segment pin, but a cathode at 5 V sinks nothing.
    expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    con.cmd('l 6');
    await persist();
    expect(seg.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    con.cmd('h 6');
    await persist();
    expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('a COM driven by a board pin selects a common anode while it is HIGH', async () => {
    sevenSegOn595('6');
    const { sim, con } = uno(CONSOLE_HEX);
    attach595(sim, 'sr');
    const seg = attach7seg(sim, 'seg', 'anode');
    run(sim, con);

    con.cmd('l 6');
    con.cmd('s 2 3 FE');
    latch(con, 4);
    await persist();
    // A sunk by Q0, but an anode at 0 V sources nothing.
    expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    con.cmd('h 6');
    await persist();
    expect(seg.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    con.cmd('l 6');
    await persist();
    expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });
});

// ── Boards whose chips run in a worker ───────────────────────────────────────
//
// On a QEMU ESP32 board (the OSS bridge has no hostsCustomChips(), so it hosts
// chips) and on an STM32 board (whose shim answers true), a custom chip runs in
// the board's worker. A pin a chip writes there reaches only the board's GPIOs
// and the other chips in that worker, never the tab: a 74HC595 sent there lit
// no LED and no 7-segment on its outputs, and its state dots never moved. It
// stays in the tab on those boards, and takes the worker only when a part's
// spec asks for it (hostInWorker).

/** The surface of the ESP32 / STM32 bridge shims a chip host looks at. */
function workerBoardShim(hostsCustomChips?: () => boolean) {
  return {
    sendPinEvent: vi.fn(),
    setPinState: vi.fn(),
    registerSensor: vi.fn(),
    unregisterSensor: vi.fn(),
    updateSensor: vi.fn(),
    pinManager: new PinManager(),
    ...(hostsCustomChips ? { hostsCustomChips } : {}),
  };
}

describe('on a board whose worker hosts chips (QEMU ESP32, STM32)', () => {
  const boards: Array<[string, (() => boolean) | undefined]> = [
    ['the OSS QEMU ESP32 bridge (no opinion: hosts chips)', undefined],
    ['the STM32 shim (hosts chips)', () => true],
  ];
  for (const [name, hosts] of boards) {
    it(`${name}: the 74HC595 runs in this tab and its outputs reach the canvas`, () => {
      useSimulatorStore.setState({ components: [part('sr', '74hc595')], wires: [] } as never);
      const sim = workerBoardShim(hosts);
      const gpio: Record<string, number> = { DS: 23, SHCP: 18, STCP: 5 };
      const el = { id: 'sr' } as unknown as HTMLElement & { values?: number[] };
      const off = PartSimulationRegistry.get('74hc595')!.attachEvents!(
        el,
        sim as never,
        (pad) => gpio[pad] ?? null,
        'sr',
      );
      cleanups.push(off);
      expect(sim.registerSensor).not.toHaveBeenCalled();

      // The guest's GPIO edges, as the bridge reports them: shiftOut(0x81), then a latch.
      const pin = (p: number, high: boolean) => sim.pinManager.triggerPinChange(p, high, 'mcu');
      for (let bit = 7; bit >= 0; bit--) {
        pin(23, ((0x81 >> bit) & 1) === 1);
        pin(18, true);
        pin(18, false);
      }
      pin(5, true);
      pin(5, false);

      // The nets: Q0's key is HIGH for whatever is wired to it (an LED, a segment).
      expect(sim.pinManager.getPinState(syntheticChipPin('sr', 'Q0'))).toBe(true);
      expect(sim.pinManager.getPinState(syntheticChipPin('sr', 'Q1'))).toBe(false);
      expect(drivenByte('sr')).toBe(0x81);
      // The element's state dots (onOutput, a tab-only hook).
      expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 1]);
    });
  }

  it("a part whose spec opts in (hostInWorker) is shipped to the worker under the chip's pin names, the chain included", () => {
    const WORKER_PART = 'test-595-in-worker';
    registerChipBackedPart(WORKER_PART, {
      wasmBase64: CHIP_MODEL_WASM_B64.sn74hc595,
      pins: ['SER', 'SRCLK', 'RCLK', 'SRCLR', 'OE', 'QH', ...Q, 'GND', 'VCC'],
      pinRename: { SER: 'DS', SRCLK: 'SHCP', RCLK: 'STCP', SRCLR: 'MR', QH: 'Q7S' },
      outputs: [...Q, 'Q7S'],
      hostInWorker: true,
    });
    // The chain's net goes to the worker from the store's circuit.
    useSimulatorStore.setState({
      components: [part('srA', WORKER_PART), part('srB', WORKER_PART)],
      wires: [
        { id: 'w0', start: { componentId: 'srA', pinName: 'Q7S' }, end: { componentId: 'srB', pinName: 'DS' } },
      ],
    } as never);
    const sim = workerBoardShim();
    const gpio: Record<string, number> = { DS: 23, SHCP: 18, STCP: 5 };
    const off = PartSimulationRegistry.get(WORKER_PART)!.attachEvents!(
      { id: 'srB' } as unknown as HTMLElement,
      sim as never,
      (pad) => gpio[pad] ?? null,
      'srB',
    );
    try {
      expect(sim.registerSensor).toHaveBeenCalledTimes(1);
      const [type, slot, record] = sim.registerSensor.mock.calls[0];
      expect(type).toBe('custom-chip');
      expect(slot).toBe(chipVirtualPin('srB'));
      expect(record.wasm_b64).toBe(CHIP_MODEL_WASM_B64.sn74hc595);
      expect(record.component_id).toBe('srB');
      expect(record.pin_map).toEqual({ SER: 23, SRCLK: 18, RCLK: 5 });
      // The worker reads pad voltages and nets by the chip's own pin names.
      expect(Object.keys(record.pad_volts).sort()).toEqual(
        ['GND', 'OE', 'QH', 'RCLK', 'SER', 'SRCLK', 'SRCLR', 'VCC', ...Q].sort(),
      );
      expect(record.nets).toEqual([{ pin: 'SER', net: 'srA::Q7S', remote: false }]);
    } finally {
      off();
    }
    expect(sim.unregisterSensor).toHaveBeenCalledWith(chipVirtualPin('srB'));
  });
});

describe('chipRunsInWorker: which chips a worker board takes', () => {
  const qemu = workerBoardShim();
  const stm32 = workerBoardShim(() => true);
  const inBrowserEsp32 = workerBoardShim(() => false);
  const avr = { usart: {}, i2cBus: {}, registerSensor: () => {}, pinManager: new PinManager() };

  it('the custom chip goes to the worker of a board that hosts chips, and nowhere else', () => {
    const chip = { metadataId: 'custom-chip' };
    expect(chipRunsInWorker(qemu, chip)).toBe(true);
    expect(chipRunsInWorker(stm32, chip)).toBe(true);
    expect(chipRunsInWorker(inBrowserEsp32, chip)).toBe(false);
    expect(chipRunsInWorker(avr, chip)).toBe(false);
  });

  it('a chip-backed part stays in this tab unless its spec opts in', () => {
    expect(chipRunsInWorker(qemu, { metadataId: '74hc595' })).toBe(false);
    expect(chipRunsInWorker(stm32, { metadataId: '74hc595', hostInWorker: false })).toBe(false);
    expect(chipRunsInWorker(qemu, { metadataId: 'some-i2c-part', hostInWorker: true })).toBe(true);
    expect(chipRunsInWorker(inBrowserEsp32, { metadataId: 'some-i2c-part', hostInWorker: true })).toBe(false);
  });
});
