/**
 * What a test of the oscilloscope reads off the wires: a scope feed as the
 * store builds it, and the decoders of the edges it is given (UART, I2C by
 * NXP UM10204, SPI on the edge its mode samples).
 */

export interface Edge {
  pin: number;
  state: boolean;
  timeMs: number;
}

/**
 * The board's scope feed as the store builds it: one edge at a time, `wants`
 * for the pins on the scope, `runs` for many at once (a run per pin). Records
 * what arrives as one edge list, a batch's runs merged in time order.
 */
export function scopeFeed(pins: number[]) {
  const edges: Edge[] = [];
  const watched = new Set(pins);
  const feed = Object.assign(
    (pin: number, state: boolean, timeMs: number) => {
      if (watched.has(pin)) edges.push({ pin, state, timeMs });
    },
    {
      wants: (pin: number) => watched.has(pin),
      runs: (
        runs: ReadonlyArray<{
          pin: number;
          samples: ReadonlyArray<{ timeMs: number; state: boolean }>;
        }>,
      ) => {
        const batch = runs
          .filter((r) => watched.has(r.pin))
          .flatMap((r) => r.samples.map((x) => ({ pin: r.pin, state: x.state, timeMs: x.timeMs })));
        // Stable: samples at one instant keep the order they were drawn in.
        batch.sort((a, b) => a.timeMs - b.timeMs);
        edges.push(...batch);
      },
    },
  );
  return { feed, edges };
}

/** The edges of one pin, with the times they arrived at. */
export const on = (edges: Edge[], pin: number) => edges.filter((e) => e.pin === pin);

/**
 * How many of a pin's samples arrived after one later than them: the scope
 * stores a channel's samples in the order they arrive, and draws each such
 * sample as a stroke backwards.
 */
export function late(edges: Edge[]): number {
  let latest = -Infinity;
  let n = 0;
  for (const e of edges) {
    if (e.timeMs < latest) n++;
    else latest = e.timeMs;
  }
  return n;
}

/** The text on a UART's TX at 8N1: the line falls for a start bit, then the middle of each bit. */
export function decodeUart(tx: Edge[], baud: number): string {
  const T = 1000 / baud;
  let text = '';
  let busyUntil = -Infinity;
  for (const [n, e] of tx.entries()) {
    if (e.state || !tx[n - 1]?.state || e.timeMs < busyUntil) continue;
    let value = 0;
    for (let i = 0; i < 8; i++) {
      const at = e.timeMs + (1.5 + i) * T;
      if (tx.filter((x) => x.timeMs <= at).at(-1)!.state) value |= 1 << i;
    }
    text += String.fromCharCode(value);
    busyUntil = e.timeMs + 9.5 * T;
  }
  return text;
}

export type I2cEvent =
  | { kind: 'S' | 'Sr' | 'P'; t: number }
  | { kind: 'byte'; value: number; ack: boolean; t: number };

/**
 * Decode SDA and SCL as a probe on the wire would (UM10204 3.1.4 to 3.1.6):
 * both idle HIGH; SDA falling while SCL is HIGH is a START (a repeated START
 * inside a transaction), rising is a STOP; otherwise SDA only changes while
 * SCL is LOW, and every SCL rising edge reads one bit, nine to a byte.
 */
export function decodeI2c(edges: Edge[], sda: number, scl: number) {
  const events: I2cEvent[] = [];
  const sclRises: number[] = [];
  const problems: string[] = [];
  let sdaLevel = true;
  let sclLevel = true;
  let open = false;
  let bits: boolean[] = [];
  let lastT = -Infinity;
  for (const e of edges) {
    if (e.pin !== sda && e.pin !== scl) continue;
    if (e.timeMs < lastT) problems.push(`edge at ${e.timeMs} before ${lastT}`);
    lastT = e.timeMs;
    if (e.pin === sda) {
      if (e.state === sdaLevel) continue;
      sdaLevel = e.state;
      if (sclLevel) {
        // The clock a repeated START or a STOP raises SCL with reads as one
        // bit; a condition any later inside a byte breaks the protocol.
        if (bits.length > 1) problems.push(`SDA moved with SCL HIGH after ${bits.length} bits`);
        if (!sdaLevel) {
          events.push({ kind: open ? 'Sr' : 'S', t: e.timeMs });
          open = true;
        } else {
          events.push({ kind: 'P', t: e.timeMs });
          open = false;
        }
        bits = [];
      }
    } else {
      if (e.state === sclLevel) continue;
      sclLevel = e.state;
      if (!sclLevel || !open) continue;
      sclRises.push(e.timeMs);
      bits.push(sdaLevel);
      if (bits.length === 9) {
        let value = 0;
        for (let i = 0; i < 8; i++) value = (value << 1) | (bits[i] ? 1 : 0);
        events.push({ kind: 'byte', value, ack: !bits[8], t: e.timeMs });
        bits = [];
      }
    }
  }
  return { events, sclRises, problems };
}

/** A transaction written as text: "S EC+ D0+ Sr ED+ 58- P" (+ ACK, - NACK). */
export function asText(events: I2cEvent[]): string {
  return events
    .map((e) =>
      e.kind === 'byte'
        ? `${e.value.toString(16).toUpperCase().padStart(2, '0')}${e.ack ? '+' : '-'}`
        : e.kind,
    )
    .join(' ');
}

/**
 * Decode SPI frames: the data is read on the sampling edge, the leading one
 * (away from CPOL) with CPHA 0, the trailing one with CPHA 1, MSB first.
 * A frame is `bits` sampling edges; `periods` are the times between leading
 * edges inside a frame.
 */
export function decodeSpi(
  edges: Edge[],
  pins: { sck: number; mosi: number; miso: number },
  mode: 0 | 1 | 2 | 3,
  bits = 8,
  /** MOSI and MISO before the first edge given (they hold between frames). */
  start: { mosi: boolean; miso: boolean } = { mosi: false, miso: false },
) {
  const cpol = (mode & 2) !== 0;
  const cpha = (mode & 1) !== 0;
  let sck = cpol;
  let mosi = start.mosi;
  let miso = start.miso;
  const out: Array<{ mosi: number; miso: number; t: number }> = [];
  const periods: number[] = [];
  let lastLeading: number | null = null;
  let n = 0;
  let vo = 0;
  let vi = 0;
  for (const e of edges) {
    if (e.pin === pins.mosi) mosi = e.state;
    else if (e.pin === pins.miso) miso = e.state;
    else if (e.pin === pins.sck) {
      if (e.state === sck) continue;
      sck = e.state;
      const leading = sck !== cpol;
      if (leading) {
        if (lastLeading !== null && n > 0) periods.push(e.timeMs - lastLeading);
        lastLeading = e.timeMs;
      }
      if (leading === !cpha) {
        vo = (vo << 1) | (mosi ? 1 : 0);
        vi = (vi << 1) | (miso ? 1 : 0);
        if (++n === bits) {
          out.push({ mosi: vo, miso: vi, t: e.timeMs });
          n = 0;
          vo = 0;
          vi = 0;
          lastLeading = null;
        }
      }
    }
  }
  return { frames: out, periods };
}
