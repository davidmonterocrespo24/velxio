/**
 * How long things take on a Pico that waits.
 *
 * A guest waits in two ways: it spins on its timer (sleep_us, and the end of
 * every delayMicroseconds) or it sleeps (WFI, WFE). The simulator executes
 * neither; it moves the clock over the wait. This file holds that skip to what
 * the guest, a chip beside it and another board would measure:
 *
 *   - a wait ends when it should, however short, and a long one stays cheap;
 *   - a chip's timer fires on its cycle while the guest sleeps, and so does
 *     the next one it arms from inside the first;
 *   - a guest that sleeps with nothing armed still lives through the frame, so
 *     a level another board placed on its clock reaches it and wakes it;
 *   - a PIO edge in the middle of a skip wakes the guest there, and is
 *     reported on its own cycle.
 *
 * The programs are a few hand-assembled instructions at the flash base, with
 * their registers and peripherals set from here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';

const TIMERAWL = 0x40054028;
const SIO = 0xd0000000;
const GPIO_OE_SET = SIO + 0x24;
const IO_BANK0 = 0x40014000;
const PROC0_INTE1 = IO_BANK0 + 0x104;
const PADS_BANK0 = 0x4001c000;
const NVIC_ISER = 0xe000e100;
const NVIC_ICER = 0xe000e180;
const VTOR = 0xe000ed08;
const RAM = 0x20000000;
const PIO0 = 0x50200000;

const CYCLES_PER_US = 125;
const OUT = 11;
const IN = 10;

/** next: str r2,[r1,#0x1c] / ldr r3,[r0] / adds r3,r3,r5 / wait: ldr r4,[r0] / cmp r4,r3 / blo wait / b next */
const TOGGLE_AND_WAIT = [0x61ca, 0x6803, 0x195b, 0x6804, 0x429c, 0xd3fc, 0xe7f8];
/** next: str r2,[r1,#0x1c] / mov r3,r5 / count: subs r3,#1 / bne count / b next */
const TOGGLE_AND_COUNT = [0x61ca, 0x462b, 0x3b01, 0xd1fd, 0xe7fa];
/**
 * nap: wfi / b nap, and after them the one interrupt handler (wakeOn):
 * str r2,[r1,#0x1c] / str r5,[r0] / bx lr. It toggles GP11 and masks itself.
 */
const SLEEP = [0xbf30, 0xe7fd, 0x61ca, 0x6005, 0x4770];
const HANDLER = 0x10000004;

type Mcu = NonNullable<ReturnType<RP2040Simulator['getMCU']>>;
interface Edge {
  cycle: number;
  level: string;
}

/** A Pico running `ops` from the flash base: r0 = TIMERAWL, r1 = SIO, r2 = GP11's bit, r5 = `wait` in us. */
function pico(ops: number[], wait = 0): { sim: RP2040Simulator; mcu: Mcu; edges: Edge[] } {
  const sim = new RP2040Simulator(new PinManager());
  load(sim, ops);
  const mcu = sim.getMCU()!;
  mcu.core.registers[0] = TIMERAWL;
  mcu.core.registers[1] = SIO;
  mcu.core.registers[2] = 1 << OUT;
  mcu.core.registers[5] = wait;
  mcu.writeUint32(IO_BANK0 + 8 * OUT + 4, 5); // FUNCSEL SIO
  mcu.writeUint32(IO_BANK0 + 8 * IN + 4, 5);
  mcu.writeUint32(PADS_BANK0 + 4 + 4 * IN, 0x52); // input enabled, no pull
  mcu.writeUint32(GPIO_OE_SET, 1 << OUT);
  const edges: Edge[] = [];
  sim.pinManager.onPadChange(OUT, (pad) => {
    edges.push({ cycle: pad.cycle, level: pad.drive });
  });
  return { sim, mcu, edges };
}

/** `irq` wakes the guest of SLEEP, which toggles GP11 once. */
function wakeOn(mcu: Mcu, irq: number): void {
  mcu.core.registers[0] = NVIC_ICER;
  mcu.core.registers[5] = 1 << irq;
  mcu.core.registers[13] = RAM + 0x1000;
  mcu.writeUint32(RAM + 4 * (16 + irq), HANDLER | 1);
  mcu.writeUint32(VTOR, RAM);
  mcu.writeUint32(NVIC_ISER, 1 << irq);
}

function load(sim: RP2040Simulator, ops: number[]): void {
  sim.loadBinary(btoa(String.fromCharCode(...ops.flatMap((op) => [op & 0xff, op >> 8]))));
}

describe('a Pico that waits', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([5, 20, 100, 700, 5000])('ends a wait of %i us when it is over', (us) => {
    const { sim, edges } = pico(TOGGLE_AND_WAIT, us);
    const frames = Math.max(4, Math.ceil((us * 12) / 16_000));
    for (let i = 0; i < frames && edges.length < 12; i++) sim.runFrameForTime(16);
    const waits = edges.slice(1, 12).map((e, i) => (e.cycle - edges[i].cycle) / CYCLES_PER_US);
    expect(waits.length).toBeGreaterThanOrEqual(10);
    // The timer's own count is up to 1 us short; the loop and one slice of the
    // wait (1.6 % of it, 1 us at least) are what it can be late by.
    expect(Math.min(...waits)).toBeGreaterThan(us - 1);
    expect(Math.max(...waits)).toBeLessThan(us + 2 + us / 60);
  });

  it('takes few instructions over a long one', () => {
    const { sim, edges } = pico(TOGGLE_AND_WAIT, 1_000_000);
    let instructions = 0;
    for (let i = 0; i < 60; i++) instructions += sim.runFrameForTime(16).instructionsExecuted;
    expect(edges.length).toBe(1);
    expect(instructions).toBeLessThan(8_000);
  });

  it('runs a loop that counts turns, as busy_wait_at_least_cycles does, turn by turn', () => {
    const { sim, edges } = pico(TOGGLE_AND_COUNT, 5000);
    while (edges.length < 4) sim.runFrameForTime(1);
    // subs is 1 cycle and a taken bne 2.
    for (let i = 1; i < 4; i++) {
      expect(Math.abs(edges[i].cycle - edges[i - 1].cycle - 5000 * 3)).toBeLessThan(10);
    }
  });

  it('is fine-grained again in the short wait that follows a long one', () => {
    const { sim, mcu, edges } = pico(TOGGLE_AND_WAIT, 200_000);
    while (edges.length < 2) sim.runFrameForTime(16);
    mcu.core.registers[5] = 10;
    while (edges.length < 6) sim.runFrameForTime(1);
    const waits = edges.slice(3, 6).map((e, i) => (e.cycle - edges[i + 2].cycle) / CYCLES_PER_US);
    expect(Math.max(...waits)).toBeLessThan(13);
  });
});

describe('a chip beside a Pico that sleeps', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Arms a timer every 1 ms, each from the one before, and says when they came. */
  function everyMs(sim: RP2040Simulator, count: number): number[] {
    const clock = sim.getBusBinding().clock!;
    const at: number[] = [];
    const arm = (): void => {
      clock.at(clock.now() + 1000 * CYCLES_PER_US, () => {
        at.push(clock.now());
        if (at.length < count) arm();
      });
    };
    arm();
    return at;
  }

  it('has its timers on their cycle, one armed from the other', () => {
    const { sim } = pico(SLEEP);
    sim.runFrameForTime(1);
    const at = everyMs(sim, 40);
    for (let i = 0; i < 4; i++) sim.runFrameForTime(16.7);
    expect(at.length).toBe(40);
    expect(new Set(at.slice(1).map((t, i) => t - at[i]))).toEqual(new Set([1000 * CYCLES_PER_US]));
  });

  it('has them on their cycle after another program is loaded', () => {
    const { sim } = pico(SLEEP);
    for (let i = 0; i < 5; i++) sim.runFrameForTime(16);
    const before = sim.getCurrentCycles();
    load(sim, SLEEP);
    expect(sim.getCurrentCycles()).toBe(before);
    const at = everyMs(sim, 3);
    sim.runFrameForTime(16);
    expect(at).toEqual([1, 2, 3].map((n) => before + n * 1000 * CYCLES_PER_US));
  });

  it('has them on their cycle after a reset', () => {
    const { sim } = pico(SLEEP);
    for (let i = 0; i < 5; i++) sim.runFrameForTime(16);
    sim.reset();
    expect(sim.getCurrentCycles()).toBe(0);
    const at = everyMs(sim, 3);
    sim.runFrameForTime(16);
    expect(at).toEqual([1, 2, 3].map((n) => n * 1000 * CYCLES_PER_US));
  });
});

describe('a Pico asleep with nothing armed', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** GP10 rising raises the IO_IRQ_BANK0 interrupt. */
  function wakeOnInput(mcu: Mcu): void {
    mcu.writeUint32(PROC0_INTE1, 1 << (4 * (IN - 8) + 3));
    wakeOn(mcu, 13);
  }

  it('lives through the frame', () => {
    const { sim } = pico(SLEEP);
    const before = sim.getCurrentCycles();
    const { instructionsExecuted } = sim.runFrameForTime(16);
    expect(sim.getCurrentCycles() - before).toBe(16_000 * CYCLES_PER_US);
    expect(instructionsExecuted).toBeLessThan(8);
  });

  it('wakes on the cycle a level was placed on its pin for', () => {
    const { sim, mcu, edges } = pico(SLEEP);
    wakeOnInput(mcu);
    sim.runFrameForTime(1);
    const at = sim.getCurrentCycles() + 20_000 * CYCLES_PER_US;
    sim.schedulePinChange(IN, true, at);
    for (let i = 0; i < 4; i++) sim.runFrameForTime(16);
    expect(edges.map((e) => e.level)).toEqual(['high']);
    expect(edges[0].cycle - at).toBeGreaterThanOrEqual(0);
    expect(edges[0].cycle - at).toBeLessThan(CYCLES_PER_US);
  });

  it('wakes at once for a level that is already due', () => {
    const { sim, mcu, edges } = pico(SLEEP);
    wakeOnInput(mcu);
    sim.runFrameForTime(1);
    const now = sim.getCurrentCycles();
    sim.schedulePinChange(IN, true, now);
    sim.runFrameForTime(16);
    expect(edges[0]?.cycle - now).toBeLessThan(CYCLES_PER_US);
  });

  it('wakes at once for a level a chip puts on its pin in a timer due now', () => {
    const { sim, mcu, edges } = pico(SLEEP);
    wakeOnInput(mcu);
    sim.runFrameForTime(1);
    const clock = sim.getBusBinding().clock!;
    const now = clock.now();
    clock.at(now, () => sim.setPinState(IN, true));
    sim.runFrameForTime(16);
    expect(edges[0]?.cycle - now).toBeLessThan(CYCLES_PER_US);
  });
});

describe('a PIO beside a Pico that sleeps', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const PIO_PIN = 3;
  /** Ticks of the PIO's clock (2 cycles each) until GP3 goes high; its interrupt is the next one. */
  const PIO_TICKS = 2 + 32 * 34 + 1;
  function pioEdge(mcu: Mcu): void {
    const pio0 = mcu.pio[0];
    const program = [
      0xe081, // set pindirs, 1
      0xe05f, // set y, 31
      0xe03f, // set x, 31
      0x0043, // jmp x-- to itself
      0x0082, // jmp y-- to set x
      0xe001, // set pins, 1
      0xc000, // irq set 0
      0x0007, // jmp to itself
    ];
    program.forEach((op, i) => pio0.writeUint32(0x48 + 4 * i, op));
    pio0.writeUint32(0xdc, (PIO_PIN << 5) | (1 << 26)); // SM0: SET_BASE 3, SET_COUNT 1
    for (const pinctrl of [0xf4, 0x10c, 0x124]) pio0.writeUint32(pinctrl, 0);
    pio0.writeUint32(0xcc, 31 << 12); // SM0: wrap at the end of the memory
    pio0.writeUint32(0xc8, 2 << 16); // SM0: clkdiv 2
    mcu.writeUint32(IO_BANK0 + 8 * PIO_PIN + 4, 6); // FUNCSEL PIO0
    mcu.writeUint32(PIO0 + 0x12c, 1 << 8); // IRQ0_INTE: SM0
    wakeOn(mcu, 7); // PIO0_IRQ_0
    pio0.writeUint32(0x00, 1);
  }

  it('wakes it on the cycle of the interrupt, and reports its edges on theirs', () => {
    const { sim, mcu, edges } = pico(SLEEP);
    sim.runFrameForTime(1);
    const start = sim.getCurrentCycles();
    const pioEdges: number[] = [];
    sim.pinManager.onPadChange(PIO_PIN, (pad) => {
      if (pad.drive === 'high') pioEdges.push(pad.cycle);
    });
    pioEdge(mcu);
    sim.runFrameForTime(16);
    expect(pioEdges.length).toBe(1);
    expect(Math.abs(pioEdges[0] - start - 2 * PIO_TICKS)).toBeLessThanOrEqual(2);
    expect(edges.length).toBe(1);
    expect(edges[0].cycle - pioEdges[0]).toBeGreaterThan(0);
    expect(edges[0].cycle - pioEdges[0]).toBeLessThan(20);
  });
});
