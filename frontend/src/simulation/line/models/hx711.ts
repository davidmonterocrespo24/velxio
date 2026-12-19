/**
 * HX711 — the 24-bit converter behind a load cell, read over two wires.
 *
 * It converts on its own, ten times a second, and pulls DOUT low when a word
 * is ready. Each rising edge of SCK then puts one bit on DOUT, the highest
 * first, and the 25th takes DOUT back high until the next conversion is done.
 * How many pulses there were chooses the input of that one: 25 is channel A at
 * a gain of 128, 26 channel B at 32, 27 channel A at 64. SCK held high for
 * 60 us powers the chip down, and it starts over when SCK falls: channel A at
 * 128, and four conversions before the first word, as at power-on.
 *
 * The bits answer an edge of the guest's within 0.1 us, so the model has to
 * run where the guest's clock is, like every other one here. Its record is
 * keyed by DOUT: several cells may share one SCK.
 */

import type { HostEdge, HostEdgeFrame } from '../LineTimeline';
import { numberField, registerLineModel, type LineModel } from '../lineModels';

/** The RATE pin of the usual modules is tied low: 10 conversions a second. */
export const HX711_PERIOD_US = 100_000;
/** From power-on, or from a power-down, to the first word. */
export const HX711_SETTLE_US = 400_000;
/** SCK high for this long powers the chip down. */
export const HX711_POWER_DOWN_US = 60;
/** SCK rising to the bit on DOUT. */
const BIT_DELAY_US = 0.1;

/**
 * Counts of a kilogram on channel A at a gain of 128, by the cell the part
 * draws: a bar cell gives about 1 mV/V at its full load, 420 counts a gram on
 * the 5 kg one (the same the Grove HX711 starts from).
 */
const COUNTS_PER_KG: Readonly<Record<string, number>> = {
  '50kg': 42_000,
  '5kg': 420_000,
  gauge: 420_000,
};

/** The word the converter makes of a load, as the 24 bits on the wire. */
export function hx711Word(loadKg: number, cell: string, pulses = 25): number {
  // Channel B, the second bridge, has nothing on it.
  const gain = pulses === 26 ? 0 : pulses === 27 ? 0.5 : 1;
  const counts = Math.round(loadKg * (COUNTS_PER_KG[cell] ?? COUNTS_PER_KG['50kg']) * gain);
  return Math.max(-0x80_0000, Math.min(0x7f_ffff, counts)) & 0xff_ffff;
}

registerLineModel('hx711', (rec) => {
  const dout = rec.pin;
  const sck = numberField(rec.sck_pin, NaN);
  let load = numberField(rec.load, 0);
  let cell = String(rec.type ?? '');

  /** Cycle the word on offer was, or will be, ready at. NaN: the guest has not touched SCK since the boot. */
  let ready = NaN;
  let pulses = 0;
  /** Pulses the word before this one took: what it chose for this one. */
  let chosen = 25;
  let word = 0;
  let sckHigh = false;
  let roseAt = 0;
  let out = true;

  const restart = () => {
    ready = NaN;
    pulses = 0;
    chosen = 25;
    sckHigh = false;
    out = true;
  };
  const frame = (edges: HostEdge[]): HostEdgeFrame => {
    out = edges[edges.length - 1].level;
    return { pin: dout, edges };
  };

  const model: LineModel = {
    listens: Number.isFinite(sck) ? [sck] : [],
    drives: [dout],
    rest: () => [{ pin: dout, level: true, driven: true }],
    onPad(e, clock) {
      const now = clock.now();
      const at = now + Math.max(1, clock.us(BIT_DELAY_US));
      const rose = e.level && !sckHigh;
      const fell = !e.level && sckHigh;
      sckHigh = e.level;
      if (rose) roseAt = now;
      if (Number.isNaN(ready)) {
        // The first the guest is heard of: the chip has been converting since power-on.
        ready = Math.max(at, clock.us(HX711_SETTLE_US));
        return frame([{ level: false, atCycle: ready }]);
      }
      if (fell && now - roseAt >= clock.us(HX711_POWER_DOWN_US)) {
        const edges = [{ level: true, atCycle: at }];
        // A word promised before the power-down does not come.
        if (pulses >= 25 && ready >= at) edges.push({ level: true, atCycle: ready + 1 });
        ready = now + clock.us(HX711_SETTLE_US);
        pulses = 0;
        chosen = 25;
        edges.push({ level: false, atCycle: ready });
        return frame(edges);
      }
      if (!rose) return null;
      if (pulses >= 25 && now >= ready) {
        chosen = Math.min(pulses, 27);
        pulses = 0;
      }
      if (pulses === 0 && now < ready) return null; // no word is waiting
      pulses++;
      if (pulses === 1) word = hx711Word(load, cell, chosen);
      if (pulses <= 24) {
        const bit = ((word >> (24 - pulses)) & 1) === 1;
        return bit === out ? null : frame([{ level: bit, atCycle: at }]);
      }
      if (pulses > 25) return null;
      const period = clock.us(HX711_PERIOD_US);
      ready += (Math.floor((at - ready) / period) + 1) * period;
      return frame([
        { level: true, atCycle: at },
        { level: false, atCycle: ready },
      ]);
    },
    update(props) {
      if ('load' in props) load = numberField(props.load, load);
      if ('type' in props) cell = String(props.type ?? '');
    },
    reset: restart,
  };
  return model;
});
