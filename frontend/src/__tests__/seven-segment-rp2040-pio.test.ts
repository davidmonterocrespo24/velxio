/**
 * A 2-digit 7-segment display multiplexed by an RP2040's PIO while the CPU
 * idles (simulation/parts/ChipParts.ts, simulation/parts/sevenSegPersistence.ts).
 *
 * State machine 0 of PIO0 sets A, B, DIG1, DIG2 on GPIO 2..5 (digit 1 shows
 * segment A, digit 2 segment B) while the CPU sits in delay() (the
 * rp2040-blink fixture). While the CPU idles, RP2040Simulator steps the PIO
 * through the whole skip and moves the board's clock (totalCycles) only after
 * it, so the PIO edges of one skip read the cycle the skip started at.
 *
 * Two displays hear the same pins: one bound to the board as DynamicComponent
 * binds it, and a control bound to the same board with a clock that reads the
 * clock the PIO steps on (nanos / 8 ns). Both show each digit its own
 * segment.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ChipParts';
import { useSimulatorStore } from '../store/useSimulatorStore';

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'info').mockImplementation(() => {});

const PIN_OF: Record<string, number> = { A: 2, B: 3, DIG1: 4, DIG2: 5 };
const INSTR_MEM0 = 0x48;
const CTRL = 0x00;
const SM0_CLKDIV = 0xc8;
const SM0_EXECCTRL = 0xcc;
const SM0_PINCTRL = 0xdc;
const set = (dest: 'pins' | 'pindirs', value: number) => 0xe000 | ((dest === 'pindirs' ? 4 : 0) << 5) | (value & 0x1f);
const S1 = set('pins', 0b1001); // A on, DIG1 selected (LOW), DIG2 HIGH
const S2 = set('pins', 0b0110); // B on, DIG1 HIGH, DIG2 selected (LOW)
const WANT = '10000000 01000000';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useSimulatorStore.setState({ boards: [], components: [] } as never);
});

/** Runs `loop` (after a SET pindirs) on PIO0 SM0 at `clkdiv`; returns what each display showed, read every 6 frames. */
function run(loop: number[], clkdiv: number): { real: string[]; control: string[] } {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  useSimulatorStore.setState({ boards: [{ id: 'pico', boardKind: 'raspberry-pi-pico' }] } as never);
  const sim = new RP2040Simulator(new PinManager());
  const bin = readFileSync(fileURLToPath(new URL('./fixtures/rp2040-blink/rp2040-blink.ino.bin', import.meta.url)));
  sim.loadBinary(bin.toString('base64'));
  sim.start();
  // Boot into loop()'s delay(500).
  for (let i = 0; i < 40; i++) sim.runFrameForTime(16);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mcu = sim.getMCU() as any;
  const pio0 = mcu.pio[0];
  const program = [set('pindirs', 0b1111), ...loop];
  program.forEach((op, i) => pio0.writeUint32(INSTR_MEM0 + 4 * i, op));
  pio0.writeUint32(SM0_PINCTRL, (2 << 5) | (4 << 26)); // SET_BASE 2, SET_COUNT 4
  // rp2040js steps the disabled state machines too (from PC 0, same program):
  // give them no SET pins so they cannot touch GPIO 2..5.
  for (const pinctrl of [0xf4, 0x10c, 0x124]) pio0.writeUint32(pinctrl, 0);
  pio0.writeUint32(SM0_EXECCTRL, ((program.length - 1) << 12) | (1 << 7)); // wrap last -> 1
  pio0.writeUint32(SM0_CLKDIV, clkdiv << 16);
  for (const pin of [2, 3, 4, 5]) mcu.gpio[pin].ctrl = 6; // FUNCSEL PIO0

  const accurate = {
    now: () => Math.round(mcu.clock.nanos / 8),
    clockHz: () => 125_000_000,
    scheduleEdge: () => {},
    at: () => {},
  };
  const control = new Proxy(sim, {
    get: (t, k) => {
      if (k === 'getBusBinding') return () => ({ ...t.getBusBinding(), clock: accurate });
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const attach = (host: unknown, id: string) => {
    const el = { values: [] as number[], digits: 2, common: 'cathode' };
    const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
      el as unknown as HTMLElement,
      host as never,
      (pin: string) => PIN_OF[pin] ?? null,
      id,
    );
    return { el, off };
  };
  const real = attach(sim, 'seg-real');
  const ctl = attach(control, 'seg-control');
  pio0.writeUint32(CTRL, 0x01);

  const out = { real: [] as string[], control: [] as string[] };
  const show = (v: number[]) => (v.length ? [v.slice(0, 8), v.slice(8, 16)].map((d) => d.join('')).join(' ') : '-');
  try {
    for (let f = 0; f < 60; f++) {
      sim.runFrameForTime(16);
      vi.advanceTimersByTime(16);
      if (f % 6 === 5) {
        vi.advanceTimersByTime(60);
        out.real.push(show(real.el.values));
        out.control.push(show(ctl.el.values));
      }
    }
  } finally {
    real.off();
    ctl.off();
    sim.stop();
  }
  return out;
}

describe('a PIO-multiplexed display on a Pico whose CPU idles', () => {
  it('50:50 at 4 kHz: both displays show A on digit 1 and B on digit 2', () => {
    const r = run([S1, S2], 15_625);
    expect(r.control).toEqual(new Array(r.control.length).fill(WANT));
    expect(r.real).toEqual(new Array(r.real.length).fill(WANT));
  });

  it('7:1 at 1 kHz (digit 2 lit 12.5%, above the 10% relative floor): the board-bound display agrees with the control', () => {
    const r = run([S1, S1, S1, S1, S1, S1, S1, S2], 15_625);
    expect(r.control).toEqual(new Array(r.control.length).fill(WANT));
    expect(r.real).toEqual(r.control);
  });
});
