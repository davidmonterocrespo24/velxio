// The board's side of the read-back alone, with a host that only writes down
// what it is told (simulation/readBack/PadReadBack).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PadReadBack, type PadLevels, type PadUse } from '../simulation/readBack/PadReadBack';

/** Pads 2 and 3 of a board, with a wire's worth of circuit between them unless told otherwise. */
function board(pins = [2, 3]) {
  const pads = new Map<number, PadUse | null>(pins.map((pin) => [pin, 'z']));
  const seen = {
    asked: [] as string[],
    put: [] as string[],
    served: [] as string[],
    held: 0,
    now: 0,
  };
  const chip = { out: '', holds: true };
  const readBack = new PadReadBack({
    use: (pin) => pads.get(pin)!,
    chips: () => chip.out,
    put: (pin, level, volts) =>
      seen.put.push(`${pin}=${level === null ? '?' : level ? 1 : 0}@${volts}`),
    hold: () => {
      if (!chip.holds) return null;
      seen.held++;
      return () => seen.held--;
    },
    ask: (_group, circuit, state, held) => seen.asked.push(`${circuit}:${state}${held ? '!' : ''}`),
    served: (list, on) => seen.served.push(`${list.join('+')} ${on ? 'on' : 'off'}`),
    now: () => seen.now,
  });
  /** What was said since the last look. */
  const take = (what: 'asked' | 'put' | 'served') => seen[what].splice(0);
  return {
    readBack,
    pads,
    seen,
    chip,
    take,
    plan: (circuit: number, known: Array<readonly [string, PadLevels | null]> = []) =>
      readBack.plan([{ id: 'g', pins, chips: false, circuit, known }]),
    /** The program does something to a pad, and the instruction ends. */
    does: (pin: number, use: PadUse | null) => {
      pads.set(pin, use);
      readBack.moved(pin);
      if (readBack.due) readBack.settle();
    },
    answer: (circuit: number, state: string, levels: Array<boolean | null> | null) =>
      readBack.answered(
        'g',
        circuit,
        state,
        levels && { levels, volts: levels.map((l) => (l === null ? 2.5 : l ? 5 : 0)) },
      ),
  };
}

describe('the pads a program reads back', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('holds the guest at a state it has not seen, and gives it the answer', () => {
    const b = board();
    b.plan(1);
    expect(b.take('asked')).toEqual([]);

    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['1:lz!']);
    expect(b.seen.held).toBe(1);
    expect(b.readBack.serves(3)).toBe(false);

    b.answer(1, 'lz', [false, false]);
    expect(b.take('served')).toEqual(['2+3 on']);
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    expect(b.seen.held).toBe(0);
    expect(b.readBack.serves(3)).toBe(true);
  });

  it('answers a state that comes back before the next instruction', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, false]);
    b.does(2, 'h');
    b.answer(1, 'hz', [true, true]);
    b.take('asked');
    b.take('put');

    b.does(2, 'l');
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    b.does(2, 'h');
    expect(b.take('put')).toEqual(['2=1@5', '3=1@5']);
    expect(b.take('asked')).toEqual([]);
    expect(b.seen.held).toBe(0);
  });

  it('leaves alone the pads of a program that only reads, or only drives', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'u');
    b.does(3, 'd');
    expect([b.take('asked'), b.take('put'), b.take('served')]).toEqual([[], [], []]);

    const all = board();
    all.does(2, 'h');
    all.does(3, 'l');
    all.plan(1);
    expect([all.take('asked'), all.take('put'), all.take('served')]).toEqual([[], [], []]);
  });

  it('starts a pad that is let go of at the level it drove', () => {
    const b = board();
    b.plan(1, [['lz', { levels: [false, true], volts: [0, 5] }]]);
    b.does(2, 'l');
    b.take('put');
    b.does(3, 'h');
    expect(b.take('put')).toEqual(['2=0@null', '3=1@null']);
    expect(b.take('asked')).toEqual([]);
  });

  it('goes on with the old answers while a new circuit is being solved', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, true]);
    b.take('asked');
    b.take('put');

    b.plan(2);
    expect(b.take('put')).toEqual(['2=0@0', '3=1@5']);
    expect(b.take('asked')).toEqual(['2:lz']);
    expect(b.seen.held).toBe(0);
    // Once is enough, however often the program comes by.
    b.does(2, 'l');
    expect(b.take('asked')).toEqual([]);

    b.take('put');
    b.answer(2, 'lz', [false, false]);
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    // The answer for the circuit that was is late: it changes nothing.
    b.answer(1, 'lz', [false, true]);
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
  });

  it('asks again for a circuit whose question was dropped with it', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.plan(2);
    b.plan(1);
    expect(b.take('asked')).toEqual(['1:lz!', '2:lz!', '1:lz!']);
    expect(b.seen.held).toBe(1);
  });

  it('takes the answers that are at hand with the plan', () => {
    const b = board();
    b.plan(7, [
      ['lz', { levels: [false, false], volts: [0, 0] }],
      ['hz', null],
    ]);
    b.does(2, 'l');
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    // The circuit has no answer in this state: whoever feeds the inputs else does.
    b.does(2, 'h');
    expect(b.take('served')).toEqual(['2+3 on', '2+3 off']);
    expect(b.take('asked')).toEqual([]);
    expect(b.seen.held).toBe(0);
  });

  it('keeps the level of an input between its thresholds', () => {
    const b = board();
    b.plan(1, [
      ['hz', { levels: [true, true], volts: [5, 5] }],
      ['lz', { levels: [false, null], volts: [0, 2.5] }],
    ]);
    b.does(2, 'l');
    expect(b.take('put')).toEqual(['2=0@0', '3=?@2.5']);
    b.does(2, 'h');
    b.does(2, 'l');
    expect(b.take('put').slice(-1)).toEqual(['3=1@2.5']);
  });

  it('lets go while a peripheral has one of the pads', () => {
    const b = board();
    b.plan(1, [['lz', { levels: [false, false], volts: [0, 0] }]]);
    b.does(2, 'l');
    b.does(2, null);
    expect(b.take('served')).toEqual(['2+3 on', '2+3 off']);
    b.does(2, 'l');
    expect(b.take('served')).toEqual(['2+3 on']);
  });

  it('lets go when a part has taken one of the pads by the time it is written', () => {
    const b = board();
    b.plan(1, [['lz', { levels: [false, false], volts: [0, 0] }]]);
    b.does(2, 'l');
    expect(b.readBack.serves(3)).toBe(true);
    b.pads.set(3, null);
    expect(b.readBack.serves(3)).toBe(false);
    expect(b.take('served')).toEqual(['2+3 on', '2+3 off']);
    expect(b.readBack.serves(2)).toBe(false);
  });

  it('counts what the chips on its nets put out as part of the state', () => {
    const b = board([4]);
    b.plan(1);
    b.does(4, 'u');
    expect(b.take('asked')).toEqual([]);
    b.chip.out = '|0';
    b.readBack.chipsMoved('g');
    expect(b.readBack.due).toBe(true);
    b.readBack.settle();
    expect(b.take('asked')).toEqual(['1:u|0!']);
    b.answer(1, 'u|0', [false]);
    expect(b.take('put')).toEqual(['4=0@0']);
  });

  it('asks without a hold while a master on another board waits for this one', () => {
    const b = board();
    b.chip.holds = false;
    b.plan(1);
    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['1:lz']);
    // Somebody waits for the same answer now.
    b.chip.holds = true;
    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['1:lz!']);
    expect(b.seen.held).toBe(1);
    b.answer(1, 'lz', [false, false]);
    expect(b.seen.held).toBe(0);
    expect(b.take('served')).toEqual(['2+3 on']);
  });

  it('gives up an answer that does not come, and takes it when it does', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.seen.now = 1999;
    vi.advanceTimersByTime(1999);
    expect(b.seen.held).toBe(1);
    b.seen.now = 2000;
    vi.advanceTimersByTime(1);
    expect(b.seen.held).toBe(0);
    expect(b.take('served')).toEqual([]);
    b.answer(1, 'lz', [false, false]);
    expect(b.take('served')).toEqual(['2+3 on']);
  });

  it('waits 1.5 s at a stretch, and then three hundredths of the time', () => {
    const b = board();
    b.plan(1);
    let n = 0;
    const next = (ms: number) => {
      b.chip.out = `|${n++}`;
      b.readBack.chipsMoved('g');
      b.readBack.settle();
      const { held } = b.seen;
      b.seen.now += ms;
      b.answer(1, `zz${b.chip.out}`, [false, false]);
      return held;
    };
    b.does(2, 'z');
    expect([next(700), next(700), next(200), next(10)]).toEqual([1, 1, 1, 0]);
    b.seen.now += 2_900;
    expect(next(10)).toBe(0);
    b.seen.now += 1_000;
    expect(next(20)).toBe(1);
    expect(next(20)).toBe(0);
    b.readBack.restart();
    expect(next(20)).toBe(1);
  });

  it('ends the hold with whatever it was for', () => {
    for (const end of ['leave', 'restart', 'dispose'] as const) {
      const b = board();
      b.plan(1);
      b.does(2, 'l');
      expect(b.seen.held).toBe(1);
      b.readBack[end]();
      expect(b.seen.held).toBe(0);
      vi.advanceTimersByTime(5000);
      expect(b.seen.held).toBe(0);
      b.answer(1, 'lz', [false, false]);
      expect(b.take('served')).toEqual(end === 'leave' ? ['2+3 on'] : []);
    }
  });

  it('gives back the pads of a group that the circuit has no more', () => {
    const b = board();
    b.plan(1, [['lz', { levels: [false, false], volts: [0, 0] }]]);
    b.does(2, 'l');
    b.readBack.plan([{ id: 'other', pins: [3, 4], chips: false, circuit: 2, known: [] }]);
    expect(b.take('served')).toEqual(['2+3 on', '2+3 off']);
    expect(b.readBack.serves(2)).toBe(false);
    b.does(2, 'h');
    expect(b.take('asked')).toEqual([]);
  });
});
