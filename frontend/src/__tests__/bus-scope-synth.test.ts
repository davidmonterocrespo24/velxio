/**
 * The hardware-bus synthesizers of the oscilloscope (simulation/busScope.ts,
 * velxio/velxio-prod#160), driven by hand: the cases the firmware specs
 * (scope-hardware-i2c-spi.test.ts) do not reach.
 *
 *  - SPI modes 1 and 2 and LSB-first frames;
 *  - an engine whose bus completes at once (rp2040js): the steps are laid out
 *    one after the other from a bus-busy cursor, and once it is more than
 *    MAX_LEAD_MS ahead of the clock a transfer is left out whole;
 *  - an engine that tells of a step when it is over (stm32js);
 *  - a UART's frames, with its parity and stop bits;
 *  - nobody looking: nothing is built or handed over, and the levels are
 *    drawn in full when someone looks again.
 */
import { describe, it, expect } from 'vitest';
import {
  I2cScopeSynth,
  SpiScopeSynth,
  UartScopeSynth,
  MAX_LEAD_MS,
  MAX_LEAD_CHARACTERS,
  FLUSH_EDGES,
  CHUNK_SAMPLES,
  type ScopeRun,
  type ScopeSink,
} from '../simulation/busScope';
import type { SpiControllerConfig, SpiMode } from '../simulation/buses/types';

interface ScopeEdge {
  pin: number;
  state: boolean;
  timeMs: number;
}

/** A batch's runs as one edge list in time order (samples at one instant keep their order). */
function merged(runs: readonly ScopeRun[]): ScopeEdge[] {
  const out = runs.flatMap((r) => r.samples.map((x) => ({ pin: r.pin, state: x.state, timeMs: x.timeMs })));
  return out.sort((a, b) => a.timeMs - b.timeMs);
}

function sinkFor(pins: number[]) {
  const edges: ScopeEdge[] = [];
  const watched = new Set(pins);
  let batches = 0;
  const sink: ScopeSink = Object.assign(
    (pin: number, state: boolean, timeMs: number) => {
      edges.push({ pin, state, timeMs });
    },
    {
      wants: (pin: number) => watched.has(pin),
      runs: (runs: readonly ScopeRun[]) => {
        batches++;
        edges.push(...merged(runs));
      },
    },
  );
  return { sink, edges, watched, batches: () => batches };
}

const SCK = 1;
const MOSI = 2;
const MISO = 3;

function spi(cfg: SpiControllerConfig, clock: { now: number }, sink: ScopeSink) {
  return new SpiScopeSynth({
    sink: () => sink,
    sck: () => SCK,
    mosi: () => MOSI,
    miso: () => MISO,
    nowMs: () => clock.now,
    config: () => cfg,
  });
}

/** MOSI and MISO read on the sampling edge of `mode`, `bits` per frame. */
function readSpi(edges: ScopeEdge[], mode: SpiMode, bits: number, lsb = false) {
  const cpol = (mode & 2) !== 0;
  const cpha = (mode & 1) !== 0;
  let sck: boolean | null = null;
  let mosi = false;
  let miso = false;
  const got: Array<{ mosi: number; miso: number }> = [];
  let k = 0;
  let o = 0;
  let i = 0;
  for (const e of edges) {
    if (e.pin === MOSI) mosi = e.state;
    else if (e.pin === MISO) miso = e.state;
    else if (e.pin === SCK) {
      const was: boolean | null = sck;
      sck = e.state;
      if (was === null || was === sck) continue;
      const leading = sck !== cpol;
      if (leading !== !cpha) continue;
      const shift = lsb ? k : bits - 1 - k;
      o |= (mosi ? 1 : 0) << shift;
      i |= (miso ? 1 : 0) << shift;
      if (++k === bits) {
        got.push({ mosi: o, miso: i });
        k = 0;
        o = 0;
        i = 0;
      }
    }
  }
  return got;
}

describe('SPI frames in every mode', () => {
  for (const mode of [0, 1, 2, 3] as const) {
    it(`mode ${mode}: SCK idles at CPOL and the data is read on the right edge`, () => {
      const { sink, edges } = sinkFor([SCK, MOSI, MISO]);
      const clock = { now: 0 };
      const synth = spi({ enabled: true, mode, bitOrder: 'msb', bits: 8, hz: 1_000_000 }, clock, sink);
      synth.frame(0xa5, 0x3c, 8);
      clock.now = 1;
      synth.frame(0x0f, 0xf0, 8);
      // Held until the engine's frame ends (or a batch's worth is drawn).
      expect(edges).toEqual([]);
      synth.flush();
      expect(readSpi(edges, mode, 8)).toEqual([
        { mosi: 0xa5, miso: 0x3c },
        { mosi: 0x0f, miso: 0xf0 },
      ]);
      // Between frames SCK is at its idle level.
      const sck = edges.filter((e) => e.pin === SCK);
      expect(sck.at(-1)!.state).toBe((mode & 2) !== 0);
      // One leading edge every 1 us within a frame.
      const cpol = (mode & 2) !== 0;
      const leading = sck.filter((e, i) => i > 0 && e.timeMs < 1 && e.state !== cpol);
      expect(leading).toHaveLength(8);
      for (let i = 1; i < 8; i++) {
        expect(leading[i]!.timeMs - leading[i - 1]!.timeMs).toBeCloseTo(0.001, 9);
      }
    });
  }

  it('an LSB-first frame and a 12-bit one', () => {
    const { sink, edges } = sinkFor([SCK, MOSI, MISO]);
    const cfg: SpiControllerConfig = { enabled: true, mode: 0, bitOrder: 'lsb', bits: 8, hz: 2_000_000 };
    const synth = spi(cfg, { now: 0 }, sink);
    synth.frame(0x01, 0x80, 8);
    synth.flush();
    expect(readSpi(edges, 0, 8, true)).toEqual([{ mosi: 0x01, miso: 0x80 }]);
    const twelve = sinkFor([SCK, MOSI, MISO]);
    const s12 = spi({ ...cfg, bitOrder: 'msb', bits: 12 }, { now: 0 }, twelve.sink);
    s12.frame(0xabc, 0x123, 12);
    s12.flush();
    expect(readSpi(twelve.edges, 0, 12)).toEqual([{ mosi: 0xabc, miso: 0x123 }]);
  });

  it('a frame the engine completes at once waits for the one before it on the wire', () => {
    const { sink, edges } = sinkFor([SCK, MOSI, MISO]);
    const clock = { now: 5 };
    const synth = spi({ enabled: true, mode: 0, bitOrder: 'msb', bits: 8, hz: 1_000_000 }, clock, sink);
    synth.frame(0xff, 0xff, 8);
    synth.frame(0x00, 0x00, 8); // same clock: queued behind the first
    synth.flush();
    const sck = edges.filter((e) => e.pin === SCK);
    for (let i = 1; i < sck.length; i++) expect(sck[i]!.timeMs).toBeGreaterThanOrEqual(sck[i - 1]!.timeMs);
    // Idle settle, two frames of 8 us: the last edge 16.5 us after the first.
    expect(sck.at(-1)!.timeMs - 5).toBeCloseTo(0.0165, 9);
  });
});

// ── I2C ─────────────────────────────────────────────────────────────────────

const SDA = 4;
const SCL = 5;

function i2c(clock: { now: number }, sink: ScopeSink, lowMs = 0.005, highMs = 0.005) {
  return new I2cScopeSynth({
    sink: () => sink,
    sda: () => SDA,
    scl: () => SCL,
    nowMs: () => clock.now,
    timing: () => ({ lowMs, highMs }),
  });
}

/** One write transaction of `n` data bytes: START, address, bytes, STOP. */
function writeTransaction(synth: I2cScopeSynth, n: number): void {
  synth.start();
  synth.address(0x3c, false, true);
  for (let k = 0; k < n; k++) synth.write(k & 0xff, true);
  synth.stop();
}

describe('I2C on an engine whose bus completes at once', () => {
  it('lays the steps out at the bus rate from the clock, one after the other', () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const clock = { now: 10 };
    const synth = i2c(clock, sink);
    writeTransaction(synth, 2);
    synth.flush();
    // START (1 period) + 3 packets of 9 + STOP (1), 10 us each: 290 us.
    const sdaLast = edges.filter((e) => e.pin === SDA).at(-1)!;
    expect(sdaLast.state).toBe(true); // the STOP leaves the bus idle
    expect(sdaLast.timeMs - 10).toBeCloseTo(0.29 - 0.005 + 0.0025, 9);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!.timeMs).toBeGreaterThanOrEqual(edges[i - 1]!.timeMs);
  });

  it(`leaves out, whole, a transaction that starts more than ${MAX_LEAD_MS} ms ahead of the clock`, () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const clock = { now: 0 };
    const synth = i2c(clock, sink);
    // A 100-byte transaction at 100 kHz is 911 SCL periods, 9.11 ms on the
    // wire; the clock does not move, as on an engine that completes it at once.
    for (let k = 0; k < 10; k++) writeTransaction(synth, 100);
    synth.flush();
    // The sixth starts 45.55 ms ahead and is drawn; the seventh would start
    // 54.66 ms ahead, and it and the three after it are left out.
    expect(synth.skippedTransactions).toBe(4);
    const starts = (list: ScopeEdge[]) => {
      let scl = true;
      let sda = true;
      let n = 0;
      for (const e of list) {
        if (e.pin === SCL) scl = e.state;
        else {
          if (sda && !e.state && scl) n++;
          sda = e.state;
        }
      }
      return n;
    };
    expect(starts(edges)).toBe(6);
    // The bus is idle at the end of what was drawn: nothing half-drawn.
    expect(edges.filter((e) => e.pin === SDA).at(-1)!.state).toBe(true);
    expect(edges.filter((e) => e.pin === SCL).at(-1)!.state).toBe(true);
    // Once the clock catches up, the next one is drawn again.
    clock.now = 60;
    const before = edges.length;
    writeTransaction(synth, 1);
    synth.flush();
    expect(edges.length).toBeGreaterThan(before);
    expect(edges[before]!.timeMs).toBeGreaterThanOrEqual(60);
  });
});

describe('an engine that tells of a step when it is over on the wire', () => {
  it('SPI: the frame ends at the clock, and the next one starts where it ended', () => {
    const { sink, edges } = sinkFor([SCK, MOSI, MISO]);
    const clock = { now: 1 };
    const synth = new SpiScopeSynth({
      sink: () => sink,
      sck: () => SCK,
      mosi: () => MOSI,
      miso: () => MISO,
      nowMs: () => clock.now,
      config: () => ({ enabled: true, mode: 0, hz: 1_000_000, bits: 8 }),
      toldAtEnd: true,
    });
    const rising = () =>
      edges.filter((e) => e.pin === SCK && e.state).map((e) => Math.round(e.timeMs * 1e6));
    synth.frame(0xa5, 0x3c, 8);
    clock.now += 0.008; // back to back, as a DMA stream sends them
    synth.frame(0x5a, 0xc3, 8);
    clock.now += 0.02; // and one after a pause of 12 us
    synth.frame(0xff, 0x00, 8);
    synth.release();
    // In nanoseconds: eight periods of 1 us that end at 1 ms, at 1.008 ms and at 1.028 ms.
    const byte = (end: number) => Array.from({ length: 8 }, (_, i) => end - 8000 + i * 1000 + 500);
    expect(rising()).toEqual([...byte(1_000_000), ...byte(1_008_000), ...byte(1_028_000)]);
    // Nothing is drawn after the moment the engine told of it.
    expect(Math.max(...edges.map((e) => e.timeMs))).toBeCloseTo(1.028, 9);
    expect(readSpi(edges, 0, 8)).toEqual([
      { mosi: 0xa5, miso: 0x3c },
      { mosi: 0x5a, miso: 0xc3 },
      { mosi: 0xff, miso: 0x00 },
    ]);
  });

  it('I2C: the address, the byte and the STOP each end at the clock', () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const clock = { now: 1 };
    const synth = new I2cScopeSynth({
      sink: () => sink,
      sda: () => SDA,
      scl: () => SCL,
      nowMs: () => clock.now,
      timing: () => ({ lowMs: 0.005, highMs: 0.005 }),
      toldAtEnd: true,
    });
    const T = 0.01; // 100 kHz
    clock.now = 1 + T;
    synth.start();
    clock.now += 9 * T;
    synth.address(0x3c, false, true);
    clock.now += 0.05 + 9 * T; // the program takes 50 us over the byte it sends next
    synth.write(0x81, true);
    clock.now += T;
    synth.stop();
    synth.release();
    const at = (ms: number) => Math.round(ms * 1e6);
    const rises = edges.filter((e) => e.pin === SCL && e.state).map((e) => at(e.timeMs));
    // START's own rise, nine clocks of the address from 1.01, nine of the byte from 1.15, STOP's.
    const nine = (from: number) => Array.from({ length: 9 }, (_, i) => at(from + i * T + T / 2));
    expect(rises).toEqual([
      at(1 + T / 4),
      ...nine(1 + T),
      ...nine(1 + 10 * T + 0.05),
      at(clock.now - T / 2),
    ]);
    expect(Math.max(...edges.map((e) => e.timeMs))).toBeLessThanOrEqual(clock.now);
  });
});

// ── UART ────────────────────────────────────────────────────────────────────

const TX = 7;

type UartLine = {
  baud: number;
  dataBits: number;
  parity: 'none' | 'even' | 'odd';
  stopBits: number;
};
const EIGHT_N_ONE: UartLine = { baud: 9600, dataBits: 8, parity: 'none', stopBits: 1 };

function uart(
  clock: { now: number },
  sink: ScopeSink,
  line: UartLine | null = EIGHT_N_ONE,
  toldAtEnd = false,
) {
  return new UartScopeSynth({
    sink: () => sink,
    tx: () => TX,
    nowMs: () => clock.now,
    line: () => line,
    toldAtEnd,
  });
}

/** What a receiver makes of a trace: it looks for a start bit, then samples the middle of each bit. */
function readUart(edges: ScopeEdge[], { baud, dataBits, parity, stopBits }: UartLine) {
  const T = 1000 / baud;
  const levelAt = (t: number) => edges.filter((e) => e.timeMs <= t).at(-1)?.state ?? false;
  const got: Array<{ at: number; value: number; parity: boolean | null; stop: boolean }> = [];
  let from = -Infinity;
  for (const e of edges) {
    if (e.state || e.timeMs < from) continue;
    const bit = (k: number) => levelAt(e.timeMs + (k + 0.5) * T);
    let value = 0;
    for (let i = 0; i < dataBits; i++) if (bit(1 + i)) value |= 1 << i;
    const beforeStop = 1 + dataBits + (parity === 'none' ? 0 : 1);
    got.push({
      at: e.timeMs,
      value,
      parity: parity === 'none' ? null : bit(1 + dataBits),
      stop: bit(beforeStop),
    });
    from = e.timeMs + (beforeStop + stopBits - 0.5) * T;
  }
  return got;
}

describe('UART', () => {
  it('sends what it is given at once one frame after the other, and rests high', () => {
    const { sink, edges } = sinkFor([TX]);
    const clock = { now: 3 };
    const synth = uart(clock, sink);
    for (const c of 'Hi!') synth.frame(c.charCodeAt(0)); // as print() fills a FIFO: the clock stands
    synth.flush();
    const T = 1000 / 9600;
    const got = readUart(edges, EIGHT_N_ONE);
    expect(got.map((f) => String.fromCharCode(f.value)).join('')).toBe('Hi!');
    expect(got.every((f) => f.stop)).toBe(true);
    got.forEach((f, i) => expect(f.at).toBeCloseTo(3 + i * 10 * T, 9));
    expect(edges[0]).toMatchObject({ state: true }); // the rest level its first start bit falls from
    expect(edges.at(-1)!.state).toBe(true);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!.timeMs).toBeGreaterThanOrEqual(edges[i - 1]!.timeMs);
  });

  it.each([
    { baud: 9600, dataBits: 8, parity: 'even', stopBits: 1 },
    { baud: 9600, dataBits: 8, parity: 'odd', stopBits: 2 },
    { baud: 115200, dataBits: 7, parity: 'even', stopBits: 1 },
    { baud: 300, dataBits: 5, parity: 'none', stopBits: 2 },
  ] as const)('$dataBits data bits, $parity parity, $stopBits stop at $baud', (line) => {
    const { sink, edges } = sinkFor([TX]);
    const synth = uart({ now: 0 }, sink, line);
    const mask = (1 << line.dataBits) - 1;
    const sent = [0x55, 0x01, 0x00, 0x7f].map((v) => v & mask);
    for (const v of sent) synth.frame(v);
    synth.flush();
    const got = readUart(edges, line);
    expect(got.map((f) => f.value)).toEqual(sent);
    const ones = (v: number) => v.toString(2).replaceAll('0', '').length;
    if (line.parity !== 'none') {
      expect(got.map((f) => (ones(f.value) + (f.parity ? 1 : 0)) % 2)).toEqual(
        sent.map(() => (line.parity === 'even' ? 0 : 1)),
      );
    }
    const bits = 1 + line.dataBits + (line.parity === 'none' ? 0 : 1) + line.stopBits;
    expect(got[1]!.at - got[0]!.at).toBeCloseTo((bits * 1000) / line.baud, 9);
  });

  it('a frame told at its end ends at the clock, and nothing is drawn before the pad rose', () => {
    const { sink, edges } = sinkFor([TX]);
    const clock = { now: 5 };
    const synth = uart(clock, sink, EIGHT_N_ONE, true);
    const T = 1000 / 9600;
    // Serial.begin(): the transmitter puts the pad high, half a bit before the first frame starts.
    synth.padEdge(TX, 5);
    sink(TX, true, 5);
    clock.now = 5 + 10.5 * T;
    synth.frame(0x41);
    synth.release();
    const [f] = readUart(edges, EIGHT_N_ONE);
    expect(f!.value).toBe(0x41);
    expect(f!.at).toBeCloseTo(5 + 0.5 * T, 9);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!.timeMs).toBeGreaterThanOrEqual(edges[i - 1]!.timeMs);
    expect(edges.at(-1)!.timeMs).toBeLessThanOrEqual(clock.now);
  });

  it('draws a break, told as it ends, between the bytes around it', () => {
    const { sink, edges } = sinkFor([TX]);
    const clock = { now: 5 };
    const synth = uart(clock, sink, EIGHT_N_ONE, true);
    const T = 1000 / 9600;
    synth.frame(0x41);
    const sent = edges.length; // told ahead of its microtask, as release() below hands the rest over
    clock.now = 5 + 15 * T;
    synth.low(13 * T);
    clock.now = 5 + 26 * T;
    synth.frame(0x55);
    synth.release();
    expect(sent).toBeLessThanOrEqual(edges.length);
    const falls = edges.filter((e, i) => !e.state && edges[i - 1]?.state);
    const low = falls.find((e) => Math.abs(e.timeMs - (5 + 2 * T)) < 1e-9)!;
    const rise = edges.find((e) => e.state && e.timeMs > low.timeMs)!;
    expect(rise.timeMs - low.timeMs).toBeCloseTo(13 * T, 9);
    expect(readUart(edges, EIGHT_N_ONE).map((f) => [f.value, f.stop])).toEqual([
      [0x41, true],
      [0x00, false],
      [0x55, true],
    ]);
  });

  it('draws all that a full FIFO holds, and leaves out, whole, what comes on top of it', () => {
    const { sink, edges } = sinkFor([TX]);
    const synth = uart({ now: 0 }, sink);
    const values = Array.from({ length: MAX_LEAD_CHARACTERS }, (_, i) => i);
    for (const v of values) synth.frame(v);
    expect(synth.skippedFrames).toBe(0);
    for (let i = 0; i < 10; i++) synth.frame(0xff);
    expect(synth.skippedFrames).toBeGreaterThanOrEqual(8);
    expect(synth.release()).toBe(true); // what the clock has not reached waits
    synth.flush();
    expect(synth.release()).toBe(false);
    const got = readUart(edges, EIGHT_N_ONE).map((f) => f.value);
    expect(got.slice(0, values.length)).toEqual(values);
    expect(got).toHaveLength(values.length + 10 - synth.skippedFrames);
  });

  it('the sketch takes the pad back: what was still to be drawn gives way', () => {
    const { sink, edges } = sinkFor([TX]);
    const clock = { now: 0 };
    const synth = uart(clock, sink);
    synth.frame(0x00);
    synth.frame(0x00);
    clock.now = 0.5;
    synth.padEdge(TX, 0.5);
    sink(TX, true, 0.5);
    synth.flush();
    expect(edges.filter((e) => e.timeMs > 0.5)).toEqual([]);
    expect(edges.at(-1)).toEqual({ pin: TX, state: true, timeMs: 0.5 });
  });
});

describe('nobody looking', () => {
  it('builds and hands over nothing, and draws every level when someone looks again', () => {
    const { sink, edges, watched, batches } = sinkFor([]);
    const clock = { now: 0 };
    const synth = i2c(clock, sink);
    writeTransaction(synth, 3);
    expect(edges).toEqual([]);
    expect(batches()).toBe(0);
    // A channel on SCL appears mid-transaction: its first step draws SCL's
    // level outright, not only the changes from a level the scope never got.
    synth.start();
    synth.address(0x3c, false, true);
    watched.add(SCL);
    synth.write(0x55, true);
    synth.flush();
    const scl = edges.filter((e) => e.pin === SCL);
    expect(scl[0]).toMatchObject({ state: false });
    expect(scl.filter((e) => e.state)).toHaveLength(9);
    expect(edges.every((e) => e.pin === SCL)).toBe(true);
  });

  it('reads neither the SCL timing nor the SPI configuration for a step nobody watches', () => {
    // That lookup is all a Wire or SPI step costs a sketch whose bus is not
    // on the scope: every byte of a streaming display goes through here.
    const { sink } = sinkFor([]);
    let timingReads = 0;
    let configReads = 0;
    const synth = new I2cScopeSynth({
      sink: () => sink,
      sda: () => SDA,
      scl: () => SCL,
      nowMs: () => 0,
      timing: () => {
        timingReads++;
        return { lowMs: 0.005, highMs: 0.005 };
      },
    });
    writeTransaction(synth, 10);
    const spiSynth = new SpiScopeSynth({
      sink: () => sink,
      sck: () => SCK,
      mosi: () => MOSI,
      miso: () => MISO,
      nowMs: () => 0,
      config: () => {
        configReads++;
        return { enabled: true, mode: 0, bitOrder: 'msb', bits: 8, hz: 1_000_000 };
      },
    });
    for (let k = 0; k < 10; k++) spiSynth.frame(k, 0xff, 8);
    expect([timingReads, configReads]).toEqual([0, 0]);
  });

  it('a callback without wants watches nothing: a part in the scope slot costs no drawing', () => {
    // The RP2040 servo part puts a plain callback in its board's scope slot
    // (ComplexParts.ts) to time its own pulses. It never says which pins it
    // wants, so drawing for it drew every Wire and SPI transfer for nobody:
    // pico-oled-4pin-i2c with a servo cost 30 % more CPU, scope closed.
    const got: ScopeEdge[] = [];
    let reads = 0;
    const plain = ((pin: number, state: boolean, timeMs: number) => {
      got.push({ pin, state, timeMs });
    }) as ScopeSink;
    const synth = new I2cScopeSynth({
      sink: () => plain,
      sda: () => SDA,
      scl: () => SCL,
      nowMs: () => 0,
      timing: () => {
        reads++;
        return { lowMs: 0.005, highMs: 0.005 };
      },
    });
    writeTransaction(synth, 3);
    synth.flush();
    const spiSynth = new SpiScopeSynth({
      sink: () => plain,
      sck: () => SCK,
      mosi: () => MOSI,
      miso: () => MISO,
      nowMs: () => 0,
      config: () => {
        reads++;
        return { enabled: true, mode: 0, bitOrder: 'msb', bits: 8, hz: 1_000_000 };
      },
    });
    for (let k = 0; k < 3; k++) spiSynth.frame(k, 0xff, 8);
    spiSynth.flush();
    expect(got).toEqual([]);
    expect(reads).toBe(0);
  });

  it('a callback with wants and no runs gets every edge one by one, in time order', () => {
    const got: ScopeEdge[] = [];
    const sink: ScopeSink = Object.assign(
      (pin: number, state: boolean, timeMs: number) => {
        got.push({ pin, state, timeMs });
      },
      { wants: (pin: number) => pin === SDA || pin === SCL },
    );
    const synth = i2c({ now: 0 }, sink);
    writeTransaction(synth, 1);
    synth.flush();
    expect(got.filter((e) => e.pin === SCL && e.state)).toHaveLength(1 + 18 + 1);
    for (let i = 1; i < got.length; i++) expect(got[i]!.timeMs).toBeGreaterThanOrEqual(got[i - 1]!.timeMs);
  });
});

describe('handing the edges over', () => {
  it('I2C transactions reach the scope together when the engine\'s frame ends', () => {
    const { sink, edges, batches } = sinkFor([SDA, SCL]);
    const synth = i2c({ now: 0 }, sink);
    for (let k = 0; k < 3; k++) writeTransaction(synth, 1);
    expect(batches()).toBe(0);
    synth.flush();
    expect(batches()).toBe(1);
    expect(edges.length).toBeGreaterThan(3 * 40);
  });

  it(`a long burst goes over every ${FLUSH_EDGES} edges or so, not byte by byte`, () => {
    const { sink, edges, batches } = sinkFor([SDA, SCL]);
    const synth = i2c({ now: 0 }, sink);
    synth.start();
    synth.address(0x3c, false, true);
    for (let k = 0; k < 200; k++) synth.write(k & 0xff, true);
    synth.stop();
    synth.flush();
    expect(edges.length).toBeGreaterThan(200 * 18);
    expect(batches()).toBeLessThanOrEqual(Math.ceil(edges.length / FLUSH_EDGES) + 1);
    expect(batches()).toBeLessThan(20);
  });

  it('a drawing ahead of the clock still goes over a batch at a time, not at every byte', () => {
    // An RP2040 queues an SSD1306 frame almost at once: at 400 kHz the
    // drawing runs ahead of the clock, which moves a microsecond a byte, and
    // what waits for it stays above a batch for the whole frame.
    const { sink, edges, batches } = sinkFor([SDA, SCL]);
    const clock = { now: 0 };
    const synth = i2c(clock, sink, 0.00125, 0.00125);
    synth.start();
    synth.address(0x3c, false, true);
    for (let k = 0; k < 1024; k++) {
      synth.write(k & 0xff, true);
      clock.now += 0.001;
    }
    synth.stop();
    synth.flush();
    expect(edges.length).toBeGreaterThan(1024 * 18);
    expect(batches()).toBeLessThanOrEqual(Math.ceil(edges.length / FLUSH_EDGES) + 1);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!.timeMs).toBeGreaterThanOrEqual(edges[i - 1]!.timeMs);
  });

  it(`what waits for the clock goes over in runs of at most ${CHUNK_SAMPLES} samples`, () => {
    // A frame's drawing handed over as one run grew the scope's buffer for the
    // channel by tens of thousands of samples at once, and the array it
    // waited in as long: copies and garbage the engine paid for.
    const runs: number[] = [];
    const sink: ScopeSink = Object.assign(() => {}, {
      wants: (pin: number) => pin === SDA || pin === SCL,
      runs: (rs: readonly ScopeRun[]) => {
        for (const r of rs) runs.push(r.samples.length);
      },
    });
    const clock = { now: 0 };
    const synth = i2c(clock, sink, 0.00125, 0.00125);
    synth.start();
    synth.address(0x3c, false, true);
    for (let k = 0; k < 1024; k++) {
      synth.write(k & 0xff, true);
      clock.now += 0.001;
    }
    synth.stop();
    clock.now = 30; // a frame ends after the drawing, 23 ms on the wire
    synth.release();
    expect(runs.reduce((a, b) => a + b, 0)).toBeGreaterThan(1024 * 18);
    expect(Math.max(...runs)).toBeLessThanOrEqual(CHUNK_SAMPLES);
  });
});

describe('the clock and the pads', () => {
  // The scope stores a line's samples in the order they arrive, and a pad's
  // own edges (the GPIO path, the circuit) arrive at the board clock. A drawn
  // edge is therefore handed over once the clock has reached it, and a pad
  // edge on a line the drawing is on makes the drawing give way (review of
  // book-r, note 1).

  it('release() hands over only what the clock has reached; the rest waits for it', () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const clock = { now: 0 };
    const synth = i2c(clock, sink);
    writeTransaction(synth, 2); // 290 us on the wire, drawn at once
    clock.now = 0.1;
    synth.release();
    expect(edges.length).toBeGreaterThan(10);
    expect(edges.every((e) => e.timeMs <= 0.1)).toBe(true);
    const n = edges.length;
    clock.now = 1;
    synth.release();
    expect(edges.length).toBeGreaterThan(n);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!.timeMs).toBeGreaterThanOrEqual(edges[i - 1]!.timeMs);
  });

  it('a pad edge inside the drawing: what was drawn up to it is handed over, the rest never is', () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const clock = { now: 0 };
    const synth = i2c(clock, sink);
    writeTransaction(synth, 2);
    // 52 us: in the fifth bit of the address, SCL LOW since 50 us.
    const t = 0.052;
    synth.padEdge(SDA, t);
    expect(edges.length).toBeGreaterThan(5);
    expect(edges.every((e) => e.timeMs <= t)).toBe(true);
    // SCL, which the pad edge did not move, is back at the idle HIGH a
    // pad nothing drives rests at, so SDA's own edge next reads right.
    expect(edges.filter((e) => e.pin === SCL).at(-1)).toEqual({ pin: SCL, state: true, timeMs: t });
    const n = edges.length;
    synth.flush(); // even at a stop, nothing drawn after the pad edge comes
    expect(edges.length).toBe(n);
    // The next transaction starts at the clock, not where the one cut short
    // would have ended.
    clock.now = 0.06;
    writeTransaction(synth, 1);
    synth.flush();
    expect(edges[n]!.timeMs).toBeGreaterThanOrEqual(0.06);
    expect(edges[n]!.timeMs).toBeLessThan(0.07);
  });

  it('a pad that goes LOW where the drawing had its line LOW makes an edge all the same', () => {
    const { sink, edges } = sinkFor([SDA, SCL]);
    const synth = i2c({ now: 0 }, sink);
    writeTransaction(synth, 2);
    // 14 us: in the first bit of the address, a 0, with SCL LOW.
    synth.padEdge(SDA, 0.014);
    for (const pin of [SDA, SCL]) {
      const [before, last] = edges.filter((e) => e.pin === pin).slice(-2);
      expect(before!.state).toBe(false);
      expect(last).toEqual({ pin, state: true, timeMs: 0.014 });
    }
  });

  it('a pad edge after the drawing ended hands it over first and takes nothing back', () => {
    const { sink, edges, batches } = sinkFor([SDA, SCL]);
    const synth = i2c({ now: 0 }, sink);
    writeTransaction(synth, 1); // 200 us
    synth.padEdge(SCL, 0.5);
    expect(batches()).toBe(1);
    const n = edges.length;
    expect(edges.filter((e) => e.pin === SCL && e.state)).toHaveLength(1 + 18 + 1);
    synth.flush();
    expect(edges.length).toBe(n);
  });

  it('a pad edge on a pin the synthesizer never drew on changes nothing', () => {
    const { sink, edges, batches } = sinkFor([SDA, SCL]);
    const synth = i2c({ now: 0 }, sink);
    writeTransaction(synth, 1);
    synth.padEdge(7, 0.05);
    expect(batches()).toBe(0);
    synth.flush();
    expect(edges.filter((e) => e.pin === SCL && e.state)).toHaveLength(1 + 18 + 1);
  });

  it('a reset takes back what the clock had not reached, and nothing after it is drawn before it', () => {
    const { sink, edges } = sinkFor([SDA, SCL, SCK, MOSI, MISO, TX]);
    const clock = { now: 1 };
    const wire = i2c(clock, sink);
    const bus = spi({ enabled: true, mode: 0, bitOrder: 'msb', bits: 8, hz: 1_000_000 }, clock, sink);
    const line = uart(clock, sink);
    const send = () => {
      writeTransaction(wire, 2);
      for (const byte of [0xa5, 0x0f]) bus.frame(byte, 0x3c, 8);
      line.frame(0x55);
    };
    send();
    const t = 1.006;
    clock.now = t;
    for (const synth of [wire, bus, line]) synth.reset(t);
    const before = edges.splice(0);
    expect(new Set(before.map((e) => e.pin))).toEqual(new Set([SDA, SCL, SCK, MOSI, MISO, TX]));
    expect(before.every((e) => e.timeMs <= t)).toBe(true);
    send();
    for (const synth of [wire, bus, line]) synth.flush();
    expect(Math.min(...edges.map((e) => e.timeMs))).toBe(t);
    // At the clock, not where the ones cut short would have ended.
    expect(edges.find((e) => e.pin === SCK && e.state)!.timeMs).toBeLessThan(t + 0.002);
    expect(edges.filter((e) => e.pin === SCL && e.state)).toHaveLength(1 + 27 + 1);
  });

  it('SPI: frames drawn ahead give way to a pad edge on MOSI', () => {
    const { sink, edges } = sinkFor([SCK, MOSI, MISO]);
    const clock = { now: 0 };
    const synth = spi({ enabled: true, mode: 0, bitOrder: 'msb', bits: 8, hz: 1_000_000 }, clock, sink);
    synth.frame(0xa5, 0x3c, 8);
    synth.frame(0x0f, 0xf0, 8); // 16.5 us
    synth.padEdge(MOSI, 0.004);
    synth.flush();
    expect(edges.length).toBeGreaterThan(5);
    expect(edges.every((e) => e.timeMs <= 0.004)).toBe(true);
    const n = edges.length;
    clock.now = 0.01;
    synth.frame(0x55, 0x00, 8);
    synth.flush();
    expect(edges.length).toBeGreaterThan(n);
    expect(Math.min(...edges.slice(n).map((e) => e.timeMs))).toBeGreaterThanOrEqual(0.01);
  });
});
