/**
 * The chip timers when the host ticks them (a chip with no board clock: the
 * canvas hands tickTimers its own instant, CustomChipPart.ts). The cross-host
 * table (board-buses-abi-parity.test.ts) runs the tab on a guest clock, where
 * the clock's event queue fires the timers; this is the other path, the loop
 * in ChipInstance.tickTimers, on the same probe chip.
 *
 * Without a guest clock a callback reads the host's instant (the tick), not
 * its deadline, so a chain re-armed from a callback counts from the tick;
 * what must hold is the same as on a clock: the re-arm survives the callback,
 * and timers due in the same tick fire earliest deadline first, without the
 * one an earlier callback stopped.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PinManager } from '../../simulation/PinManager';
import { ChipInstance } from '../../simulation/customChips/ChipRuntime';
import { busRegistry } from '../../simulation/buses';

const fixture = (p: string) =>
  fileURLToPath(new URL(`./fixtures/chips-abi-parity/${p}`, import.meta.url));
const WASM = new Uint8Array(readFileSync(fixture('abi-probe.wasm')));

let chip: ChipInstance | null = null;

afterEach(() => {
  chip?.dispose();
  chip = null;
  busRegistry.clear();
});

async function probe(): Promise<{
  call: (fn: string, ...args: number[]) => number;
  trace: () => string[];
  tick: (ns: number) => void;
}> {
  chip = await ChipInstance.create({
    wasm: WASM,
    componentId: 'probe',
    pinManager: new PinManager(),
    wires: new Map(),
    attrs: new Map(),
    strAttrs: new Map(),
    clock: null,
    log: () => {},
  });
  chip.start();
  const c = chip;
  const e = c.exports as Record<string, (...a: number[]) => number>;
  return {
    call: (fn, ...args) => e[fn](...args),
    trace: () => {
      const n = e.trace_count();
      const ptr = e.trace_ptr();
      const dv = new DataView(c.memory!.buffer);
      const out: string[] = [];
      for (let i = 0; i < n; i++) {
        const at = ptr + i * 16;
        if (dv.getUint32(at, true) !== 11) continue; // timer records only
        const now = dv.getUint32(at + 8, true) * 4294967296 + dv.getUint32(at + 4, true);
        out.push(`${dv.getUint32(at + 12, true) === 1 ? 'timer2' : 'timer'} now=${now}`);
      }
      e.trace_clear();
      return out;
    },
    tick: (ns) => c.tickTimers(ns),
  };
}

describe('chip timers ticked by the host (no board clock)', () => {
  it('a one-shot re-armed from its own callback stays armed', async () => {
    const p = await probe();
    p.tick(7_000_000);
    p.call('timer_chain', 2, 300);
    p.call('timer_start', 100, 0);
    p.tick(8_000_000);
    expect(p.trace()).toEqual(['timer now=8000000']);
    p.tick(8_300_000);
    expect(p.trace()).toEqual(['timer now=8300000']);
    p.tick(9_000_000);
    expect(p.trace()).toEqual(['timer now=9000000']);
    p.tick(10_000_000);
    expect(p.trace()).toEqual([]);
  });

  it('timers due in the same tick fire earliest first, and a stopped one does not fire', async () => {
    const p = await probe();
    p.tick(10_000_000);
    p.call('timer_start', 100, 0); // the first timer, due at 10.1 ms
    p.call('timer2_start', 50); // the second, due at 10.05 ms; its callback stops the first
    p.tick(11_000_000);
    expect(p.trace()).toEqual(['timer2 now=11000000']);
    p.tick(12_000_000);
    expect(p.trace()).toEqual([]);
  });

  it('a periodic timer still fires once per period it missed', async () => {
    const p = await probe();
    p.tick(1_000_000);
    p.call('timer_start', 1000, 1);
    p.tick(4_500_000);
    expect(p.trace()).toEqual(['timer now=4500000', 'timer now=4500000', 'timer now=4500000']);
    p.call('timer_stop');
    p.tick(9_000_000);
    expect(p.trace()).toEqual([]);
  });
});
