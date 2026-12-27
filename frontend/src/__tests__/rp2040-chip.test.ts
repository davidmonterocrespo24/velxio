/**
 * What the app puts right in rp2040js 1.4.4, by the registers: the PWM
 * (velxio/velxio-prod#692), the pacing timers of the DMA (#691), the alarms of
 * the TIMER and the sleep of the core (#359). Every expected number is worked
 * out from the RP2040's datasheet (4.5, 2.5.7 and 4.6), at a clk_sys of 125 MHz:
 * 8 ns a cycle.
 */
import { describe, expect, it } from 'vitest';
import type { RP2040 } from 'rp2040js';
import { createRp2040, sleeps } from '../simulation/rp2040Chip';

const CYCLE = 8;

/** Lets `nanos` go by on the chip's clock. */
const pass = (chip: RP2040, nanos: number) =>
  (chip.clock as unknown as { tick(nanos: number): void }).tick(nanos);

const PWM = 0x40050000;
const CSR = 0x00;
const DIV = 0x04;
const CTR = 0x08;
const CC = 0x0c;
const TOP = 0x10;
const PWM_EN = PWM + 0xa0;
const PWM_INTR = PWM + 0xa4;
const PWM_INTE = PWM + 0xa8;

const EN = 1 << 0;
const PH_CORRECT = 1 << 1;
const A_INV = 1 << 2;
const B_INV = 1 << 3;
const B_HIGH = 1 << 4;
const B_RISING = 2 << 4;
const B_FALLING = 3 << 4;
const PH_RET = 1 << 6;
const PH_ADV = 1 << 7;

const FUNC_PWM = 4;
const PWM_WRAP_IRQ = 4;

/** A chip whose first pads are the PWM's, and the edges they make. */
function bench(pads = 32) {
  const chip = createRp2040();
  const edges: [pad: number, level: number, cycle: number][] = [];
  const from = chip.clock.nanos;
  const pwmReg = (slice: number, register: number) => PWM + 0x14 * slice + register;
  for (let pad = 0; pad < Math.min(pads, 30); pad++) {
    // As gpio_set_function() does it: the pad's input on, and its function
    chip.writeUint32(0x4001c004 + 4 * pad, 0x56);
    chip.writeUint32(0x40014004 + 8 * pad, FUNC_PWM);
    chip.gpio[pad].addListener((state) => {
      edges.push([pad, state, Math.round((chip.clock.nanos - from) / CYCLE)]);
    });
  }
  return {
    chip,
    edges,
    /** The edges of a pad, as [level, cycle]. */
    of: (pad: number) => edges.filter(([p]) => p === pad).map(([, level, cycle]) => [level, cycle]),
    set: (slice: number, register: number, value: number) =>
      chip.writeUint32(pwmReg(slice, register), value),
    get: (slice: number, register: number) => chip.readUint32(pwmReg(slice, register)),
    run: (cycles: number) => pass(chip, cycles * CYCLE),
    /** `n` pulses on a pad, high for `high` cycles and low for `low`. */
    pulse: (pad: number, n: number, high = 5, low = 5) => {
      for (let i = 0; i < n; i++) {
        chip.gpio[pad].setInputValue(true);
        pass(chip, high * CYCLE);
        chip.gpio[pad].setInputValue(false);
        pass(chip, low * CYCLE);
      }
    },
  };
}

describe('the PWM of the Pico', () => {
  it('has output A high for CC.A counts of each TOP + 1, and B for CC.B', () => {
    const b = bench();
    b.set(1, DIV, 10 << 4);
    b.set(1, TOP, 99);
    b.set(1, CC, (75 << 16) | 25);
    b.set(1, CSR, EN);
    b.run(2000);
    // prettier-ignore
    expect(b.of(2)).toEqual([[1, 0], [0, 250], [1, 1000], [0, 1250], [1, 2000]]);
    // prettier-ignore
    expect(b.of(3)).toEqual([[1, 0], [0, 750], [1, 1000], [0, 1750], [1, 2000]]);
    expect(b.of(18)).toEqual(b.of(2));
    expect(b.of(19)).toEqual(b.of(3));
  });

  it('has the pulse of a phase-correct slice in the middle, with half the frequency', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, 25);
    b.set(0, CSR, EN | PH_CORRECT);
    b.run(500);
    // up to 99, which stands for two counts, and back: high while it is under 25
    // prettier-ignore
    expect(b.of(0)).toEqual([[1, 0], [0, 25], [1, 175], [0, 225], [1, 375], [0, 425]]);
  });

  it('counts there and back in the phase-correct mode', () => {
    const b = bench();
    b.set(0, TOP, 3);
    b.set(0, CSR, EN | PH_CORRECT);
    const seen = Array.from({ length: 10 }, () => {
      const count = b.get(0, CTR);
      b.run(1);
      return count;
    });
    expect(seen).toEqual([0, 1, 2, 3, 3, 2, 1, 0, 0, 1]);
  });

  it('has a level that stands still for a compare value of 0, and for one above TOP', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, 100 << 16);
    b.set(0, CSR, EN);
    b.run(1000);
    expect(b.of(0)).toEqual([]);
    expect(b.of(1)).toEqual([[1, 0]]);
  });

  it('turns an output over', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, (40 << 16) | 25);
    b.set(0, CSR, A_INV | B_INV);
    b.set(0, CSR, EN | A_INV);
    b.run(100);
    // prettier-ignore
    expect(b.of(0)).toEqual([[1, 0], [0, 0], [1, 25], [0, 100]]);
    // prettier-ignore
    expect(b.of(1)).toEqual([[1, 0], [0, 40], [1, 100]]);
  });

  it('takes a new compare value and a new TOP over at the wrap', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, 50);
    b.set(0, CSR, EN);
    b.run(20);
    b.set(0, CC, 10);
    b.set(0, TOP, 49);
    b.run(130);
    // prettier-ignore
    expect(b.of(0)).toEqual([[1, 0], [0, 50], [1, 100], [0, 110], [1, 150]]);
  });

  it('has a divider with a fraction', () => {
    const b = bench();
    b.set(0, DIV, (2 << 4) | 8); // 2.5
    b.set(0, TOP, 1);
    b.set(0, CC, 1);
    b.set(0, CSR, EN);
    b.run(100);
    const rises = b.of(0).filter(([level]) => level === 1);
    expect(rises.map(([, cycle]) => cycle)).toEqual(Array.from({ length: 21 }, (_, i) => 5 * i));
  });

  it('is not started by a divider, and stops where it is', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, 50);
    b.set(0, DIV, 4 << 4);
    b.run(1000);
    expect(b.get(0, CTR)).toBe(0);
    b.set(0, CSR, EN);
    b.run(100);
    b.set(0, CSR, 0);
    b.run(1000);
    expect(b.get(0, CTR)).toBe(25);
    expect(b.of(0)).toEqual([[1, 1000]]);
  });

  it('starts several slices in one cycle, and tells which are on', () => {
    const b = bench();
    for (const slice of [0, 3, 7]) {
      b.set(slice, TOP, 99);
      b.set(slice, CC, 50);
    }
    b.chip.writeUint32(PWM_EN, (1 << 0) | (1 << 3) | (1 << 7));
    expect(b.chip.readUint32(PWM_EN)).toBe(0x89);
    b.run(130);
    expect(b.of(6)).toEqual(b.of(0));
    expect(b.of(14)).toEqual(b.of(0));
    expect(b.of(0)).toHaveLength(3);
    b.set(3, CSR, 0);
    expect(b.chip.readUint32(PWM_EN)).toBe(0x81);
  });

  it('moves the phase by a count', () => {
    const b = bench();
    b.set(0, DIV, 10 << 4);
    b.set(0, TOP, 99);
    b.set(0, CSR, EN);
    b.set(1, DIV, 10 << 4);
    b.set(1, TOP, 99);
    b.set(1, CSR, EN);
    b.run(200);
    b.set(1, CSR, EN | PH_ADV);
    b.run(5);
    expect([b.get(0, CTR), b.get(1, CTR), b.get(1, CSR)]).toEqual([20, 21, EN]);
    b.set(1, CSR, EN | PH_RET);
    b.run(200);
    expect([b.get(0, CTR), b.get(1, CTR)]).toEqual([40, 40]);
  });

  it.each([
    ['rising', B_RISING, 1],
    ['falling', B_FALLING, 0],
  ])('counts the %s edges of the B input', (_, mode, atFirst) => {
    const b = bench();
    b.set(3, CSR, EN | mode);
    b.chip.gpio[7].setInputValue(true);
    expect(b.get(3, CTR)).toBe(atFirst);
    b.chip.gpio[7].setInputValue(false);
    b.pulse(7, 41);
    expect(b.get(3, CTR)).toBe(42);
    b.pulse(23, 8); // the slice's other pads
    expect(b.get(3, CTR)).toBe(50);
    b.set(3, DIV, 10 << 4);
    b.set(3, CTR, 0);
    b.pulse(7, 35);
    expect(b.get(3, CTR)).toBe(3);
  });

  it('counts the clock while the B input is high', () => {
    const b = bench();
    b.set(3, CSR, EN | B_HIGH);
    b.pulse(7, 10, 25, 75);
    expect(b.get(3, CTR)).toBe(250);
  });

  it('does not hear a pad that is not the PWM’s', () => {
    const b = bench(0);
    b.set(3, CSR, EN | B_RISING);
    b.pulse(7, 10);
    expect(b.get(3, CTR)).toBe(0);
  });

  it('raises its interrupt at each wrap', () => {
    const b = bench();
    const pending = () => (b.chip.core.pendingInterrupts >> PWM_WRAP_IRQ) & 1;
    b.set(2, TOP, 99);
    b.set(2, CSR, EN);
    b.chip.writeUint32(PWM_INTE, 1 << 2);
    b.run(99);
    expect([b.chip.readUint32(PWM_INTR), pending()]).toEqual([0, 0]);
    b.run(1);
    expect([b.chip.readUint32(PWM_INTR), pending()]).toEqual([4, 1]);
    b.chip.writeUint32(PWM_INTR, 4);
    expect([b.chip.readUint32(PWM_INTR), pending()]).toEqual([0, 0]);
    b.run(100);
    expect(pending()).toBe(1);
  });

  it('goes by clk_sys, also when that changes on its way', () => {
    const b = bench();
    b.set(0, TOP, 999);
    b.set(0, CC, 500);
    b.set(0, CSR, EN);
    b.run(250);
    setClkSys(b.chip, 62.5e6);
    b.run(2 * 1750);
    // prettier-ignore
    expect(b.of(0)).toEqual([[1, 0], [0, 250 + 500], [1, 250 + 1500], [0, 250 + 2500], [1, 250 + 3500]]);
  });

  it('is off after a reset of the chip', () => {
    const b = bench();
    b.set(0, TOP, 99);
    b.set(0, CC, 50);
    b.set(0, CSR, EN);
    b.chip.reset();
    expect([b.get(0, CSR), b.get(0, DIV), b.get(0, TOP), b.get(0, CC)]).toEqual([0, 16, 0xffff, 0]);
    b.run(1000);
    expect(b.chip.readUint32(PWM_EN)).toBe(0);
  });
});

/** What the clock registers would come to: the chip tells its listeners. */
function setClkSys(chip: RP2040, hz: number) {
  const { clkSys } = chip;
  chip.clkSys = hz;
  (
    chip as unknown as { clockListeners: Set<(hz: number, before: number) => void> }
  ).clockListeners.forEach((listener) => listener(hz, clkSys));
}

describe('the DMA of the Pico', () => {
  const DMA = 0x50000000;
  const [READ_ADDR, WRITE_ADDR, TRANS_COUNT, CTRL_TRIG] = [0x00, 0x04, 0x08, 0x0c];
  const SRAM = 0x20000000;
  const [CH_EN, SIZE_WORD, INCR_WRITE, BUSY] = [1 << 0, 2 << 2, 1 << 5, 1 << 24];

  /** Starts channel 0 with `count` transfers at the pace of `treq`, and gives the cycles that they take. */
  function paced(chip: RP2040, treq: number, count: number): number {
    chip.writeUint32(DMA + READ_ADDR, SRAM);
    chip.writeUint32(DMA + WRITE_ADDR, SRAM + 0x100);
    chip.writeUint32(DMA + TRANS_COUNT, count);
    chip.writeUint32(DMA + CTRL_TRIG, CH_EN | SIZE_WORD | INCR_WRITE | (treq << 15));
    let cycles = 0;
    while (chip.readUint32(DMA + CTRL_TRIG) & BUSY && cycles < 1e6) {
      pass(chip, CYCLE);
      cycles++;
    }
    return cycles;
  }

  it.each([0, 1, 2, 3])('takes a transfer for each X / Y of a cycle, from timer %i', (timer) => {
    const chip = createRp2040();
    const TIMER = DMA + 0x420 + 4 * timer;
    chip.writeUint32(TIMER, (1 << 16) | 15625); // 8 kHz
    expect(paced(chip, 0x3b + timer, 4)).toBe(4 * 15625);
    chip.writeUint32(TIMER, (2 << 16) | 25);
    expect(paced(chip, 0x3b + timer, 100)).toBe(1250);
  });

  it('takes one transfer for each wrap of a PWM slice', () => {
    const b = bench();
    b.set(4, TOP, 249);
    b.set(4, CSR, EN);
    b.run(1);
    expect(paced(b.chip, 24 + 4, 10)).toBe(2499);
    b.run(10_000);
    // A wrap that nobody waited for is not kept for the next transfer
    expect(paced(b.chip, 24 + 4, 1)).toBeGreaterThan(200);
  });
});

describe('the alarms of the Pico', () => {
  it('go off as the counter comes to their time, wherever in a microsecond they were set', () => {
    const chip = createRp2040();
    const [ALARM1, TIMERAWL, INTR, INTE] = [0x14, 0x28, 0x34, 0x38].map((r) => 0x40054000 + r);
    chip.writeUint32(INTE, 2);
    let at = -1;
    chip.setInterrupt = (_irq, raised) => {
      if (raised) at = chip.readUint32(TIMERAWL);
    };
    for (let phase = 0; phase < 400; phase++) {
      pass(chip, phase * CYCLE + 1e6 / 7);
      const due = chip.readUint32(TIMERAWL) + (phase % 5);
      at = -1;
      chip.writeUint32(ALARM1, due);
      while (at < 0) pass(chip, CYCLE);
      chip.writeUint32(INTR, 2);
      expect(at).toBe(due);
    }
  });
});

describe('the sleep of the Pico (ARM DDI 0419, B1.5.17 to B1.5.19)', () => {
  const [NOP, WFI, WFE, CPSID, CPSIE, BX_LR] = [0xbf00, 0xbf30, 0xbf20, 0xb672, 0xb662, 0x4770];
  const CODE = 0x20000000;
  const HANDLER = CODE + 0x100;
  const VECTORS = CODE + 0x1000;
  const IRQ = 5;

  /** The core at `code`, with interrupt 5 enabled and a handler that does nothing. */
  function sleeper(...code: number[]) {
    const chip = createRp2040();
    const { core } = chip;
    code.forEach((opcode, i) => chip.writeUint16(CODE + 2 * i, opcode));
    [NOP, BX_LR].forEach((opcode, i) => chip.writeUint16(HANDLER + 2 * i, opcode));
    chip.writeUint32(VECTORS + 4 * (16 + IRQ), HANDLER | 1);
    core.VTOR = VECTORS;
    core.SP = CODE + 0x2000;
    core.PC = CODE;
    core.enabledInterrupts = 1 << IRQ;
    core.eventRegistered = false;
    return {
      core,
      raise: () => core.setInterrupt(IRQ, true),
      /** Runs as the simulator does, up to `instructions` or until it sleeps. */
      run: (instructions: number) => {
        for (let i = 0; i < instructions && !sleeps(core); i++) core.executeInstruction();
      },
    };
  }

  it('ends a WFI with an interrupt that PRIMASK masks, and holds the handler back', () => {
    const { core, raise, run } = sleeper(CPSID, WFI, NOP, NOP, CPSIE, NOP);
    run(9);
    expect(core.waiting).toBe(true);
    raise();
    expect(sleeps(core)).toBe(false);
    run(2);
    expect([core.PC, core.IPSR]).toEqual([CODE + 8, 0]);
    run(2); // CPSIE, and the first instruction of the handler
    expect(core.IPSR).toBe(16 + IRQ);
  });

  it('does not sleep over an interrupt that is pending already', () => {
    const { core, raise, run } = sleeper(CPSID, NOP, WFI, NOP, NOP);
    run(1);
    raise();
    run(3);
    expect(sleeps(core)).toBe(false);
    expect([core.PC, core.IPSR]).toEqual([CODE + 8, 0]);
  });

  it.each([true, false])('sleeps on in a WFE behind PRIMASK, pending before: %s', (before) => {
    const { core, raise, run } = sleeper(CPSID, WFE, NOP);
    run(1);
    if (before) raise();
    run(3);
    if (!before) raise();
    expect(sleeps(core)).toBe(true);
  });

  it('takes the handler of an interrupt that nothing masks from either', () => {
    for (const wait of [WFI, WFE]) {
      const { core, raise, run } = sleeper(wait, NOP);
      run(9);
      expect(core.waiting).toBe(true);
      raise();
      expect([sleeps(core), core.IPSR]).toEqual([false, 16 + IRQ]);
    }
  });

  it('does not wake for an interrupt that is off, nor for one that cannot preempt', () => {
    const { core, raise, run } = sleeper(WFI, NOP);
    core.enabledInterrupts = 0;
    run(9);
    raise();
    expect(sleeps(core)).toBe(true);

    const nested = sleeper(WFI, NOP);
    nested.core.IPSR = 16 + IRQ; // in the handler of the same priority
    nested.run(9);
    nested.raise();
    expect(sleeps(nested.core)).toBe(true);
  });
});
