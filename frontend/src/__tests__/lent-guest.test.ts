/**
 * What a board run by its own frames and by a master on another board does with
 * its time, and with what its program stands still for (buses/lentGuest.ts).
 */
import { describe, expect, it, vi } from 'vitest';

import { GuestHolds, LentGuest } from '../simulation/buses/lentGuest';

describe('LentGuest', () => {
  /** A guest whose clock goes as far as it is asked to. */
  function guest() {
    let clock = 0;
    const lent = new LentGuest(
      () => clock,
      (seconds) => lent.during(() => (clock += seconds)),
    );
    return {
      lent,
      frame: (seconds: number) => lent.during(() => (clock += lent.less(seconds, 0.05))),
    };
  }

  it('does in its own frame what a master has left of it', () => {
    const { lent, frame } = guest();
    lent.run(0.004);
    lent.run(0.001);
    frame(0.016);
    lent.framed();
    expect(lent.seconds()).toBeCloseTo(0.016, 9);
    frame(0.016);
    expect(lent.seconds()).toBeCloseTo(0.032, 9);
  });

  it('sits out the frames that a master ran in advance, 50 ms at most', () => {
    const { lent } = guest();
    lent.run(0.04);
    expect(lent.less(0.016, 0.05)).toBe(0);
    expect(lent.less(0.016, 0.05)).toBe(0);
    expect(lent.less(0.016, 0.05)).toBeCloseTo(0.008, 9);
    lent.run(1);
    expect(lent.less(0.016, 0.05)).toBe(0);
    expect(lent.less(0.06, 0.05)).toBeCloseTo(0.01, 9);
  });

  it('goes as far as its master has come, and by the wall again once that has let go', () => {
    const { lent } = guest();
    lent.keepTo(() => 0.003);
    expect(lent.toMaster()).toBe(0.003);
    lent.keepTo(() => null);
    expect(lent.toMaster()).toBeNull();
    lent.keepTo(null);
    expect(lent.toMaster()).toBeNull();
  });

  it('is not run from inside an instruction of its own', () => {
    const { lent } = guest();
    lent.during(() => {
      expect(lent.executing()).toBe(true);
      lent.run(1);
    });
    expect(lent.seconds()).toBe(0);
  });

  it('may be run by a slave of its own that waits for its answer', () => {
    const { lent } = guest();
    lent.onSlice(() => lent.run(0.002));
    lent.during(() => lent.takeSlaves());
    expect(lent.seconds()).toBe(0.002);
  });
});

describe('GuestHolds', () => {
  /** A core that enters a handler of two instructions, if it may. */
  function held({ masked = false } = {}) {
    let pc = 100;
    const holds = new GuestHolds(() => ({
      at: () => `${pc}`,
      interrupt: () => {
        if (!masked) pc = 10;
      },
    }));
    const now = vi.fn(() => release());
    const release = holds.add(now);
    return { holds, now, release, step: () => (pc = pc === 10 ? 11 : 100) };
  }

  it('lets a master have the handlers of the program, and holds it where it was', () => {
    const { holds, now, step } = held();
    expect(holds.passes(true)).toBe(true);
    step();
    expect(holds.passes(true)).toBe(true);
    expect(now).not.toHaveBeenCalled();
    expect(holds.on).toBe(true);
  });

  it('gives up the answer for a master that waits for the program itself', () => {
    const { holds, now } = held({ masked: true });
    expect(holds.passes(false)).toBe(false);
    expect(now).not.toHaveBeenCalled();
    expect(holds.passes(true)).toBe(true);
    expect(now).toHaveBeenCalledOnce();
    expect(holds.on).toBe(false);
  });

  it('stays while one of two is on, and each release ends its own', () => {
    const { holds, release } = held({ masked: true });
    const other = holds.add();
    release();
    release();
    expect(holds.on).toBe(true);
    expect(holds.passes(true)).toBe(false); // it says nothing to do instead
    other();
    expect(holds.on).toBe(false);
    expect(holds.passes(false)).toBe(true);
  });
});
