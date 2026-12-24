/**
 * clk_sys of a Pico, and the PIO that runs on it.
 *
 * The core and the eight state machines of the PIO count the cycles of clk_sys,
 * which the guest sets through the PLL: 200 MHz in a program of arduino-pico.
 * What is outside the chip counts nanoseconds. This file holds the simulator
 * (simulation/rp2040Clock.ts, simulation/rp2040Pio.ts) to the datasheet:
 *
 *   - an instruction takes the time that its cycles have at that rate, and
 *     neither the time nor the board's cycle count jumps when the rate changes;
 *   - every state machine has ticks of its own, from its own divider, and loses
 *     or gains none, whatever the core does in the meantime;
 *   - a machine that waits goes on at its next tick, and costs nothing until
 *     then.
 *
 * The programs of the core and of the PIO are a few hand-assembled
 * instructions, with the registers set from here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';

const CLOCKS = 0x40008000;
const PLL_SYS = 0x40028000;
const IO_BANK0 = 0x40014000;
const PADS_BANK0 = 0x4001c000;
const SIO = 0xd0000000;
const SYST_CSR = 0xe000e010;
const SYST_RVR = 0xe000e014;
const SYST_CVR = 0xe000e018;

const PIO0 = 0x50200000;
const CTRL = PIO0;
const FSTAT = PIO0 + 0x04;
const IRQ = PIO0 + 0x30;
const TXF0 = PIO0 + 0x10;
const RXF0 = PIO0 + 0x20;
const INSTR_MEM0 = PIO0 + 0x48;
/** The registers of a state machine, and offsets into them. */
const SM = (n: number) => PIO0 + 0xc8 + 0x18 * n;
const CLKDIV = 0x00;
const EXECCTRL = 0x04;
const SHIFTCTRL = 0x08;
const ADDR = 0x0c;
const INSTR = 0x10;
const PINCTRL = 0x14;

// What the core does while the PIO runs.
const CORE = {
  waits: [0xbf00, 0xe7fd], // nop / b: the loop of a wait, which the simulator skips over
  sleeps: [0xbf30, 0xe7fd], // wfi / b
  works: [0x61ca, 0xe7fd], // str r2,[r1,#0x1c] / b: toggles GP11 for ever
};
const TOGGLED = 11;

// PIO instructions, each with a delay.
const jmp = (condition: keyof typeof JMP, to: number, delay = 0) =>
  (JMP[condition] << 5) | to | (delay << 8);
const JMP = { always: 0, '!x': 1, 'x--': 2, '!y': 3, 'y--': 4, 'x!=y': 5, pin: 6 };
const set = (to: 'pins' | 'x' | 'y', value: number, delay = 0) =>
  0xe000 | ({ pins: 0, x: 1, y: 2 }[to] << 5) | value | (delay << 8);
const wait = (level: 0 | 1, gpio: number) => 0x2000 | (level << 7) | gpio;
const WAIT_1_IRQ_0 = 0x20c0; // and takes it down
const IRQ_0 = 0xc000;
const NOP = 0xa042;
const IN_1_PIN = 0x4001;
const PULL_BLOCK = 0x80a0;
const PULL = 0x8080;
const PUSH = 0x8000;
const MOV_PINS_PINS = 0xa000;
const MOV_PINS_X = 0xa001;
const MOV_X_ISR = 0xa026;
const MOV_X_OSR = 0xa027;
const MOV_Y_X = 0xa041;
const MOV_Y_OSR = 0xa047;
const MOV_ISR_X = 0xa0c1;
const MOV_ISR_NULL = 0xa0c3;

type Mcu = NonNullable<ReturnType<RP2040Simulator['getMCU']>>;

/** clk_sys on the PLL: 12 MHz times `fbdiv`, through two dividers. */
function pll(mcu: Mcu, fbdiv: number, post1: number, post2: number): void {
  mcu.writeUint32(PLL_SYS + 0x0, 1);
  mcu.writeUint32(PLL_SYS + 0x8, fbdiv);
  mcu.writeUint32(PLL_SYS + 0xc, (post1 << 16) | (post2 << 12));
  mcu.writeUint32(CLOCKS + 0x3c, 1);
}

/** A Pico at 200 MHz (a cycle is 5 ns) whose core runs `ops`. */
function pico(ops: number[]): { sim: RP2040Simulator; mcu: Mcu } {
  const sim = new RP2040Simulator(new PinManager());
  sim.loadBinary(btoa(String.fromCharCode(...ops.flatMap((op) => [op & 0xff, op >> 8]))));
  const mcu = sim.getMCU()!;
  pll(mcu, 100, 3, 2);
  mcu.core.registers[1] = SIO;
  mcu.core.registers[2] = 1 << TOGGLED;
  mcu.writeUint32(IO_BANK0 + 8 * TOGGLED + 4, 5); // FUNCSEL SIO
  mcu.writeUint32(SIO + 0x24, 1 << TOGGLED);
  return { sim, mcu };
}

/** Puts a program on a state machine whose SET pin is `pin`, as pio_sm_init() does. It is off. */
function program(mcu: Mcu, sm: number, pin: number, ops: number[], int = 1, frac = 0): void {
  const at = 8 * sm;
  ops.forEach((op, i) => mcu.writeUint32(INSTR_MEM0 + 4 * (at + i), op + (op >> 13 ? 0 : at)));
  mcu.writeUint32(IO_BANK0 + 8 * pin + 4, 6); // FUNCSEL PIO0
  mcu.writeUint32(SM(sm) + CLKDIV, (int << 16) | (frac << 8));
  mcu.writeUint32(SM(sm) + EXECCTRL, ((at + ops.length - 1) << 12) | (at << 7)); // the wrap
  mcu.writeUint32(SM(sm) + PINCTRL, (1 << 26) | (pin << 5));
  mcu.writeUint32(SM(sm) + INSTR, 0xe081); // set pindirs, 1
  mcu.writeUint32(SM(sm) + INSTR, jmp('always', at));
}

/** Switches machines on, and starts their dividers together. */
const start = (mcu: Mcu, ...sms: number[]): void => {
  const bits = sms.reduce((mask, sm) => mask | (1 << sm), 0);
  mcu.writeUint32(CTRL, (bits << 8) | bits);
};

/** When `pin` moves, in cycles of 5 ns from now on. */
function edgesOf(sim: RP2040Simulator, pin: number): number[] {
  const from = sim.getCurrentNanos();
  const at: number[] = [];
  sim.pinManager.onPinChange(pin, () => at.push((sim.getCurrentNanos() - from) / 5));
  return at;
}

const run = (sim: RP2040Simulator, ms: number): number => {
  let instructions = 0;
  for (let left = ms; left > 0; left -= 10) {
    instructions += sim.runFrameForTime(Math.min(10, left)).instructionsExecuted;
  }
  return instructions;
};

/** How many instructions a machine runs from now on. */
function countSteps(mcu: Mcu, sm: number): () => number {
  const machine = mcu.pio[0].machines[sm];
  const { executeInstruction } = machine;
  let steps = 0;
  machine.executeInstruction = (opcode) => {
    steps++;
    executeInstruction.call(machine, opcode);
  };
  return () => steps;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('clk_sys of a Pico', () => {
  /** next: subs r3,#1 / bne next / then for ever: b . */
  const COUNT = [0x3b01, 0xd1fd, 0xe7fe];

  it.each([
    [125, 125, 6, 2],
    [200, 100, 3, 2],
    [240, 120, 6, 1],
  ])('runs the core at the %i MHz that the guest set its PLL to', (mhz, fbdiv, post1, post2) => {
    const { sim, mcu } = pico(COUNT);
    pll(mcu, fbdiv, post1, post2);
    mcu.core.registers[3] = 0x7fffffff;
    run(sim, 1);
    // subs is 1 cycle and a taken bne 2.
    const turns = 0x7fffffff - mcu.core.registers[3];
    expect(Math.abs(turns - (mhz * 1000) / 3)).toBeLessThan(2);
  });

  it('takes as many cycles for a program as the SysTick counts', () => {
    const { sim, mcu } = pico(COUNT);
    mcu.writeUint32(SYST_RVR, 0xffffff);
    mcu.writeUint32(SYST_CVR, 0);
    mcu.writeUint32(SYST_CSR, 5);
    mcu.core.registers[3] = 10_100;
    while (mcu.core.registers[3] > 10_000) sim.step();
    const before = mcu.readUint32(SYST_CVR);
    while (mcu.core.registers[3] > 0) sim.step();
    expect(Math.abs(before - mcu.readUint32(SYST_CVR) - 30_000)).toBeLessThan(4);
  });

  it('moves neither the time nor the cycle count when it changes', () => {
    const { sim, mcu } = pico(CORE.works);
    const seen: Array<[cycles: number, ms: number]> = [];
    for (const [fbdiv, post1, post2] of [
      [100, 3, 2],
      [133, 6, 2],
      [125, 6, 2],
      [100, 3, 2],
    ]) {
      const [cycles, ms] = [sim.getCurrentCycles(), sim.scopeClockMs()];
      pll(mcu, fbdiv, post1, post2);
      expect([sim.getCurrentCycles(), sim.scopeClockMs()]).toEqual([cycles, ms]);
      expect(sim.getClockHz()).toBe(125_000_000);
      run(sim, 1);
      seen.push([sim.getCurrentCycles() - cycles, sim.scopeClockMs() - ms]);
    }
    for (const [cycles, ms] of seen) {
      expect(cycles / 125_000).toBeCloseTo(1, 4);
      expect(ms).toBeCloseTo(1, 4);
    }
  });

  it('has the levels placed on its pins in time, wherever in a cycle or a count they fall', () => {
    const { sim } = pico(CORE.sleeps);
    const from = sim.getCurrentCycles();
    const edges = edgesOf(sim, 10);
    // In counts of 8 ns, where the chip's cycles are 5.
    const placed = range(40).map((i) => 1000 * (i + 1) + i / 40);
    placed.forEach((at, i) => sim.schedulePinChange(10, i % 2 === 0, from + at));
    run(sim, 1);
    const late = edges.map((at, i) => at * 5 - placed[i] * 8);
    expect(late.length).toBe(40);
    expect(Math.min(...late)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...late)).toBeLessThan(8 + 5);
  });
});

describe('the ticks of a state machine', () => {
  const WAVE = [set('pins', 1), set('pins', 0)];

  it.each(['waits', 'sleeps', 'works'] as const)(
    'come at its divider, with its fraction, while the core %s',
    (core) => {
      const { sim, mcu } = pico(CORE[core]);
      program(mcu, 0, 2, WAVE, 1000, 77);
      const edges = edgesOf(sim, 2);
      start(mcu, 0);
      run(sim, 5);
      // A hold stops the guest between two of its instructions, and the PIO with it.
      const release = sim.holdGuest();
      const held = edges.length;
      run(sim, 5);
      expect(edges.length).toBe(held);
      release();
      run(sim, 5);
      expect(edges.length).toBe(Math.floor(2_000_000 / (1000 + 77 / 256)));
      expect(edges).toEqual(edges.map((_, i) => Math.floor((i + 1) * (1000 + 77 / 256))));
    },
  );

  it('are its own, and a machine that is off has none', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    const pins = [2, 3, 4, 5];
    program(mcu, 0, 2, WAVE, 70);
    program(mcu, 1, 3, WAVE, 333, 128);
    program(mcu, 2, 4, WAVE, 0); // 0 is 65536
    program(mcu, 3, 5, WAVE, 70);
    const edges = pins.map((pin) => edgesOf(sim, pin));
    start(mcu, 0, 1, 2);
    run(sim, 5);
    [70, 333.5, 65536].forEach((divider, sm) => {
      expect(edges[sm].length).toBe(Math.floor(1_000_000 / divider));
      expect(edges[sm]).toEqual(edges[sm].map((_, i) => Math.floor((i + 1) * divider)));
    });
    expect(edges[3]).toEqual([]);
  });

  it('follow clk_sys when that changes in the middle of a wave', () => {
    const { sim, mcu } = pico(CORE.waits);
    program(mcu, 0, 2, WAVE, 1000);
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    run(sim, 1);
    pll(mcu, 125, 6, 2); // 8 ns a cycle, 1.6 of ours
    run(sim, 1);
    const halves = edges.slice(1).map((at, i) => at - edges[i]);
    expect(halves.slice(0, 199)).toEqual(range(199).map(() => 1000));
    expect(halves[199]).toBeGreaterThanOrEqual(1000);
    expect(halves[199]).toBeLessThanOrEqual(1600);
    expect(halves.slice(200)).toEqual(range(124).map(() => 1600));
  });

  it('lose nothing where a cycle is no whole number of nanoseconds', () => {
    const { sim, mcu } = pico(CORE.works);
    pll(mcu, 133, 6, 2);
    program(mcu, 0, 2, WAVE, 133);
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    run(sim, 20);
    // An edge every microsecond.
    expect(edges.length).toBeGreaterThanOrEqual(19_999);
    expect(Math.max(...edges.map((at, i) => Math.abs(at / 200 - (i + 1))))).toBeLessThan(1e-6);
  });
});

describe('a state machine that waits', () => {
  it('sits out delays and loops of jumps to the cycle, and works them out in one go', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    program(mcu, 0, 2, [
      PULL_BLOCK,
      MOV_X_OSR,
      set('pins', 1, 7),
      jmp('x--', 3, 3), // to itself
      set('pins', 0),
    ]);
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    const steps = countSteps(mcu, 0);
    for (const n of [0, 1, 900_000]) mcu.writeUint32(TXF0, n);
    run(sim, 30);
    const pulses = [0, 2, 4].map((i) => edges[i + 1] - edges[i]);
    expect(pulses).toEqual([0, 1, 900_000].map((n) => 8 + 4 * (n + 1)));
    expect(steps()).toBeLessThan(25);
  });

  it('counts two registers down side by side, as the pulse of a servo does', () => {
    const { sim, mcu } = pico(CORE.waits);
    // The pin goes up when Y has come down to X, by a jump with a side-set.
    const SIDE_1 = 0x18 << 8;
    program(mcu, 0, 2, [
      set('pins', 0),
      MOV_Y_OSR,
      jmp('x!=y', 4),
      jmp('always', 5) | SIDE_1,
      NOP,
      jmp('y--', 2),
    ]);
    mcu.writeUint32(SM(0) + EXECCTRL, (1 << 30) | (5 << 12)); // the side-set is optional
    mcu.writeUint32(SM(0) + PINCTRL, (2 << 29) | (1 << 26) | (2 << 10) | (2 << 5));
    // X = 15,000 and the OSR = 200,000, through instructions of the CPU.
    for (const [word, op] of [
      [15_000, MOV_X_OSR],
      [200_000, NOP],
    ]) {
      mcu.writeUint32(TXF0, word);
      mcu.writeUint32(SM(0) + INSTR, PULL);
      mcu.writeUint32(SM(0) + INSTR, op);
    }
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    const steps = countSteps(mcu, 0);
    run(sim, 14);
    const period = 2 + 3 * 200_001;
    expect(edges.length).toBe(8);
    expect(range(4).map((i) => edges[2 * i + 1] - edges[2 * i])).toEqual(
      range(4).map(() => 3 * 15_001 - 1),
    );
    expect(range(3).map((i) => edges[2 * i + 2] - edges[2 * i])).toEqual([period, period, period]);
    expect(steps()).toBeLessThan(80);
  });

  it('goes on from a stall at its next tick, not when the word comes', () => {
    const { sim, mcu } = pico(CORE.waits);
    program(mcu, 0, 2, [PULL_BLOCK, set('pins', 1), set('pins', 0)], 1000);
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    const from = sim.getCurrentNanos();
    const sent: number[] = [];
    for (let i = 0; i < 3; i++) {
      run(sim, 0.0371);
      sent.push((sim.getCurrentNanos() - from) / 5);
      mcu.writeUint32(TXF0, 0);
    }
    run(sim, 1);
    // One tick takes the word, and the next one sets the pin.
    const up = sent.map((at) => (Math.floor(at / 1000) + 2) * 1000);
    expect(edges).toEqual(up.flatMap((at) => [at, at + 1000]));
  });

  it('sees a level where it changes, stalled on the pin or in a loop that looks at it', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    const IN = 10;
    mcu.writeUint32(PADS_BANK0 + 4 + 4 * IN, 0x52); // input enabled, no pull
    program(mcu, 0, 2, [wait(1, IN), set('pins', 1), wait(0, IN), set('pins', 0)]);
    // Counts X down, two cycles a turn, for as long as the pin is high.
    program(mcu, 1, 3, [
      wait(1, IN),
      0xa02b, // mov x, ~null
      jmp('x--', 3),
      jmp('pin', 2),
      MOV_ISR_X,
      PUSH,
    ]);
    mcu.writeUint32(SM(1) + EXECCTRL, (IN << 24) | (13 << 12) | (8 << 7));
    const edges = edgesOf(sim, 2);
    const steps = countSteps(mcu, 1);
    start(mcu, 0, 1);
    const from = sim.getCurrentCycles();
    // In counts of 8 ns.
    const moves = [1000, 1010, 200_000, 1_200_000];
    moves.forEach((at, i) => sim.schedulePinChange(IN, i % 2 === 0, from + at));
    run(sim, 12);
    const late = edges.map((at, i) => at - moves[i] * 1.6);
    expect(edges.length).toBe(4);
    expect(Math.min(...late)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...late)).toBeLessThanOrEqual(4);
    for (const ns of [10 * 8, 1_000_000 * 8]) {
      const turns = 0xffffffff - (mcu.readUint32(RXF0 + 4) >>> 0);
      expect(Math.abs(turns * 2 - ns / 5)).toBeLessThanOrEqual(6);
    }
    expect(steps()).toBeLessThan(40);
  });

  /** A machine whose `in pins`, `mov pins` and `jmp pin` are all about one pin that it reads and one that it drives. */
  function poll(mcu: Mcu, sm: number, from: number, to: number, ops: number[]): void {
    mcu.writeUint32(PADS_BANK0 + 4 + 4 * from, 0x52); // input enabled, no pull
    program(mcu, sm, to, ops);
    const at = 8 * sm;
    mcu.writeUint32(SM(sm) + EXECCTRL, (from << 24) | ((at + ops.length - 1) << 12) | (at << 7));
    mcu.writeUint32(SM(sm) + SHIFTCTRL, 1 << 19); // IN shifts to the left
    mcu.writeUint32(SM(sm) + PINCTRL, (1 << 26) | (1 << 20) | (from << 15) | (to << 5) | to);
  }

  it('polls at no cost while nothing moves, and is no later for it', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    const IN = 10;
    // Copies the pin every 34 cycles.
    poll(mcu, 0, IN, 2, [MOV_PINS_PINS, set('x', 31), jmp('x--', 2)]);
    // Compares it with what it was, as the reader of an encoder does.
    poll(mcu, 1, IN, 3, [
      MOV_ISR_NULL,
      IN_1_PIN,
      MOV_X_ISR,
      jmp('x!=y', 5),
      jmp('always', 0),
      MOV_Y_X,
      MOV_PINS_X,
    ]);
    mcu.writeUint32(SM(1) + INSTR, set('y', 0));
    // Asks its FIFO, which gives it X while there is nothing in it.
    poll(mcu, 2, IN, 4, [PULL, MOV_X_OSR, MOV_PINS_X, jmp('always', 0)]);
    mcu.writeUint32(SM(2) + INSTR, set('x', 0));
    const edges = [2, 3, 4].map((pin) => edgesOf(sim, pin));
    const steps = [0, 1, 2].map((sm) => countSteps(mcu, sm));
    start(mcu, 0, 1, 2);
    const from = [sim.getCurrentCycles(), sim.getCurrentNanos()];
    // In counts of 8 ns, none of them where a cycle starts.
    const moves = [1003, 1021, 200_004, 1_200_007];
    moves.forEach((at, i) => sim.schedulePinChange(IN, i % 2 === 0, from[0] + at));
    const words: number[] = [];
    for (let i = 0; i < 4; i++) {
      run(sim, 2.5001);
      words.push((sim.getCurrentNanos() - from[1]) / 5);
      mcu.writeUint32(TXF0 + 8, 1 - (i % 2));
    }
    run(sim, 0.1);

    // The first of its looks, one a turn, that is not before a time.
    const look = (at: number, first: number, turn: number) =>
      first + Math.max(0, Math.ceil((at - first) / turn)) * turn;
    const times = moves.map((at) => at * 1.6);
    expect(edges[0]).toEqual(times.map((at) => look(at, 1, 34)));
    let next = 2;
    expect(edges[1]).toEqual(
      times.map((at) => {
        const seen = look(at, next, 5);
        next = seen + 6;
        return seen + 4;
      }),
    );
    expect(edges[2]).toEqual(words.map((at) => look(Math.floor(at) + 1, 1, 4) + 2));
    // Every edge of a pad has them look again, those of their own pins too.
    const looks = steps.map((count) => count());
    for (const count of looks) expect(count).toBeLessThan(300);
    run(sim, 10);
    expect(steps.map((count) => count())).toEqual(looks);
  });

  it('sees a level that the override of its pin turns over', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    const IN = 10;
    poll(mcu, 0, IN, 2, [wait(1, IN), set('pins', 1), wait(0, IN), set('pins', 0)]);
    poll(mcu, 1, IN, 3, [
      jmp('pin', 2),
      jmp('always', 0),
      set('pins', 1),
      jmp('pin', 3),
      set('pins', 0),
    ]);
    poll(mcu, 2, IN, 4, [MOV_PINS_PINS]);
    const edges = [2, 3, 4].map((pin) => edgesOf(sim, pin));
    start(mcu, 0, 1, 2);
    const from = sim.getCurrentNanos();
    const turned: number[] = [];
    for (const override of [1, 0]) {
      run(sim, 0.1);
      turned.push((sim.getCurrentNanos() - from) / 5);
      mcu.writeUint32(IO_BANK0 + 8 * IN + 4, (override << 16) | 5); // INOVER, inverted or not
    }
    run(sim, 0.1);
    for (const at of edges) {
      expect(at.length).toBe(2);
      at.forEach((edge, i) => {
        expect(edge).toBeGreaterThan(turned[i]);
        expect(edge).toBeLessThan(turned[i] + 5);
      });
    }
  });

  it('takes a flag down at every turn, whatever else its turns leave as it was', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    program(mcu, 0, 2, [set('x', 31), IRQ_0, jmp('x--', 1), jmp('always', 3)]);
    program(mcu, 1, 3, [WAIT_1_IRQ_0, NOP]);
    start(mcu, 0, 1);
    run(sim, 0.01);
    expect(mcu.readUint32(IRQ) & 1).toBe(0);
  });

  it('shows its registers as they are at that moment', () => {
    const { sim, mcu } = pico(CORE.waits);
    program(mcu, 0, 2, [0xa02b, set('y', 31), jmp('x--', 2), set('pins', 1)], 4);
    start(mcu, 0);
    const from = sim.getCurrentNanos();
    for (let i = 0; i < 3; i++) {
      run(sim, 0.3);
      const ticks = Math.floor((sim.getCurrentNanos() - from) / 5 / 4);
      expect(mcu.readUint32(SM(0) + ADDR)).toBe(2);
      mcu.writeUint32(SM(0) + INSTR, MOV_ISR_X);
      mcu.writeUint32(SM(0) + INSTR, PUSH);
      expect(0xffffffff - (mcu.readUint32(RXF0) >>> 0)).toBe(ticks - 2);
    }
  });

  /** When a program that sets one pin moves it, tick by tick, and where its registers are then. */
  function byHand(ops: number[], x: number, y: number, ticks: number) {
    const at: number[] = [];
    let [pc, pins, tick] = [0, 0, 1];
    for (; tick <= ticks; tick++) {
      const op = ops[pc];
      const [kind, value] = [(op >> 5) & 7, op & 0x1f];
      let taken = false;
      if (op >> 13 === 0) {
        taken = [true, x === 0, x !== 0, y === 0, y !== 0, x !== y][kind];
        if (kind === 2) x = (x - 1) >>> 0;
        if (kind === 4) y = (y - 1) >>> 0;
      } else if (op !== NOP && op >> 13 === 7) {
        if (kind === 1) x = value;
        else if (kind === 2) y = value;
        else if (value !== pins) {
          pins = value;
          at.push(tick);
        }
      }
      pc = taken ? value : (pc + 1) % ops.length;
      tick += (op >> 8) & 0x1f; // sits out its delay
    }
    return { at, pc, x, y };
  }

  it('comes to the same in any loop as one that is run tick by tick', () => {
    let seed = 1;
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const kinds = ['always', '!x', 'x--', '!y', 'y--', 'x!=y'] as const;
    let moved = 0;
    for (let n = 0; n < 150; n++) {
      const ops = range(8).map(() => {
        const delay = random(4) ? 0 : random(6);
        if (random(4)) return jmp(kinds[random(6)], random(8), delay);
        return random(3) ? set(random(2) ? 'x' : 'y', random(32), delay) : set('pins', random(2));
      });
      const [x, y] = [random(3000), random(3000)];
      const { sim, mcu } = pico(CORE.sleeps);
      program(mcu, 0, 2, ops);
      [MOV_X_OSR, MOV_Y_OSR].forEach((op, i) => {
        mcu.writeUint32(TXF0, [x, y][i]);
        mcu.writeUint32(SM(0) + INSTR, PULL);
        mcu.writeUint32(SM(0) + INSTR, op);
      });
      const edges = edgesOf(sim, 2);
      start(mcu, 0);
      const from = sim.getCurrentNanos();
      for (let look = 0; look < 3; look++) {
        run(sim, (1 + random(200)) / 1000);
        const now = Math.round((sim.getCurrentNanos() - from) / 5);
        const pc = mcu.readUint32(SM(0) + ADDR); // and X and Y are where they belong
        const machine = mcu.pio[0].machines[0];
        expect({ ops, now, at: edges, pc, x: machine.x >>> 0, y: machine.y >>> 0 }).toEqual({
          ops,
          now,
          ...byHand(ops, x, y, now),
        });
      }
      moved += edges.length;
    }
    expect(moved).toBeGreaterThan(1000);
  });
});

describe('what the core writes to a state machine', () => {
  it('shows on a pin at once, with the machine off', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    program(mcu, 0, 2, [NOP]);
    const edges = edgesOf(sim, 2);
    mcu.writeUint32(SM(0) + INSTR, set('pins', 1)); // pio_sm_set_pins()
    expect(edges).toEqual([0]);
  });

  it('runs in place of the stall, and leaves the program where it was', () => {
    const { sim, mcu } = pico(CORE.sleeps);
    program(mcu, 0, 2, [NOP, PULL_BLOCK, set('pins', 1), jmp('always', 3)]);
    const edges = edgesOf(sim, 2);
    start(mcu, 0);
    run(sim, 0.1);
    for (const op of [set('y', 5), PULL_BLOCK, set('x', 7)]) {
      mcu.writeUint32(SM(0) + INSTR, op);
      expect(mcu.readUint32(SM(0) + ADDR)).toBe(1);
      run(sim, 0.1);
      expect(mcu.readUint32(SM(0) + ADDR)).toBe(1);
    }
    mcu.writeUint32(TXF0, 0);
    run(sim, 0.1);
    expect(edges.length).toBe(1);
  });

  it('joins its FIFOs into one of eight words, and empties them', () => {
    const { mcu } = pico(CORE.sleeps);
    program(mcu, 0, 2, [NOP]);
    const [TX_FULL, TX_EMPTY] = [1 << 16, 1 << 24];
    const fits = (): number => {
      for (let n = 0; ; n++) {
        if (mcu.readUint32(FSTAT) & TX_FULL) return n;
        mcu.writeUint32(TXF0, n);
      }
    };
    const FJOIN_TX = 1 << 30;
    expect(fits()).toBe(4);
    mcu.writeUint32(SM(0) + SHIFTCTRL, FJOIN_TX);
    expect(mcu.readUint32(FSTAT) & TX_EMPTY).toBe(TX_EMPTY);
    expect(fits()).toBe(8);
    // pio_sm_clear_fifos() turns the bit over twice.
    mcu.writeUint32(SM(0) + SHIFTCTRL, 0);
    mcu.writeUint32(SM(0) + SHIFTCTRL, FJOIN_TX);
    expect(mcu.readUint32(FSTAT) & TX_EMPTY).toBe(TX_EMPTY);
    expect(fits()).toBe(8);
  });
});
