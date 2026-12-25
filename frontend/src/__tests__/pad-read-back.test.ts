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
    chips: (group) => (group === 'g' ? chip.out : ''),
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

  it('puts nothing of what the program before drove on the pads of a chip that starts over', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, true]);
    b.does(3, 'h');
    b.take('put');
    b.take('served');
    b.readBack.restart();
    expect(b.take('put')).toEqual([]);
    expect(b.take('served')).toEqual(['2+3 off']);
  });

  it('asks for the whole scan at once when the circuit changes, but not for what it was at long ago', () => {
    const b = board();
    b.plan(1);
    const scan = [
      [2, 'l'],
      [2, 'z'],
      [3, 'l'],
      [3, 'z'],
    ] as const;
    b.does(2, 'h');
    b.answer(1, 'hz', [true, true]);
    for (let i = 0; i < 60; i++) {
      for (const [pin, use] of scan) b.does(pin, use);
      for (const state of ['lz', 'zz', 'zl']) b.answer(1, state, [false, false]);
    }
    b.does(2, 'l');
    b.take('asked');
    b.plan(2);
    expect(b.take('asked')).toEqual(['2:lz', '2:zz', '2:zl']);
    // They are under way: the program comes by them without another word.
    for (const [pin, use] of scan) b.does(pin, use);
    expect(b.take('asked')).toEqual([]);
    expect(b.seen.held).toBe(0);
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

  it('has nothing of the circuit of before for a program that begins', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, true]);
    // The circuit changes after Stop, and then the program starts.
    b.does(2, 'z');
    b.plan(2);
    b.readBack.restart();
    b.take('asked');
    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['2:lz!']);
    b.answer(2, 'lz', [false, false]);

    // It changes once more, and is told when the chip has started already.
    b.does(2, 'z');
    b.readBack.restart();
    b.plan(3);
    b.take('asked');
    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['3:lz!']);
    // A circuit that has not changed is known as it was.
    b.answer(3, 'lz', [false, true]);
    b.does(2, 'z');
    b.readBack.restart();
    b.take('asked');
    b.does(2, 'l');
    expect(b.take('asked')).toEqual([]);
  });

  it('waits for the rest of a new circuit once the program has noticed something of it', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, true]);
    b.does(2, 'z');
    b.answer(1, 'zz', [true, true]);
    b.does(2, 'l');

    // A key is pressed. A scan that goes on reads what it read before for a while.
    b.plan(2);
    b.does(2, 'z');
    expect(b.seen.held).toBe(0);
    b.does(2, 'l');
    b.take('put');
    // Then the pad falls, which may have woken the program: what it reads next is of the same circuit.
    b.answer(2, 'lz', [false, false]);
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    b.does(2, 'z');
    expect(b.take('put')).toEqual([]);
    expect(b.seen.held).toBe(1);
    b.answer(2, 'zz', [true, true]);
    expect(b.take('put')).toEqual(['2=1@5', '3=1@5']);
    expect(b.seen.held).toBe(0);

    // Where nothing is new to it there is nothing to wait for, and nor where it cannot.
    b.plan(3);
    b.answer(3, 'zz', [true, true]);
    b.does(2, 'l');
    expect(b.seen.held).toBe(0);
    b.answer(3, 'lz', [false, true]);
    b.chip.holds = false;
    b.take('put');
    b.does(2, 'z');
    b.plan(4);
    b.answer(4, 'zz', [false, false]);
    b.does(2, 'l');
    expect(b.take('put').slice(-2)).toEqual(['2=0@0', '3=1@5']);
  });

  it('does not stop a board whose pads all drive', () => {
    const b = board([2, 3, 4]);
    b.plan(1);
    for (const pin of [2, 3, 4]) b.does(pin, 'l');
    b.answer(1, 'lzz', [false, false, false]);
    b.answer(1, 'llz', [false, false, false]);
    b.take('put');
    b.take('asked');
    // A display that is refreshed: nobody reads.
    for (const pin of [3, 2, 4]) {
      b.pads.set(pin, 'h');
      b.readBack.moved(pin);
      b.readBack.chipsMoved('g');
      expect(b.readBack.due).toBe(false);
    }
    expect([b.take('put'), b.take('asked')]).toEqual([[], []]);
    // One that is let go of reads what the others make of it, from the level it had.
    b.does(3, 'z');
    expect(b.take('asked')).toEqual(['1:hzh!']);
    b.answer(1, 'hzh', [true, null, true]);
    expect(b.take('put')).toEqual(['2=1@5', '3=1@2.5', '4=1@5']);

    // When the group is given back the pads have the levels they drove last.
    b.does(3, 'h');
    b.does(4, 'l');
    expect(b.take('put')).toEqual(['2=1@null', '3=1@null', '4=1@null']);
    b.does(2, null);
    expect(b.take('put')).toEqual(['2=1@null', '3=1@null', '4=0@null']);
    expect(b.take('served').at(-1)).toBe('2+3+4 off');

    // The same when they have all begun to drive with one write.
    const port = board([2, 3, 4]);
    port.plan(1);
    for (const pin of [2, 3, 4]) port.pads.set(pin, 'h');
    port.readBack.moved(2);
    port.readBack.settle();
    port.pads.set(4, 'l');
    port.readBack.moved(4);
    expect([port.readBack.due, port.take('put'), port.take('asked')]).toEqual([false, [], []]);
    port.does(3, 'z');
    port.answer(1, 'hzl', [true, null, false]);
    expect(port.take('put')).toEqual(['2=1@5', '3=1@2.5', '4=0@0']);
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
    const until = (ms: number) => {
      b.seen.now += ms;
      vi.advanceTimersByTime(ms);
      return b.seen.held;
    };
    b.plan(1);
    b.does(2, 'l');
    // The solver may have to start first.
    expect([until(9999), until(1)]).toEqual([1, 0]);
    expect(b.take('served')).toEqual([]);
    b.answer(1, 'lz', [false, false]);
    expect(b.take('served')).toEqual(['2+3 on']);

    b.readBack.restart();
    b.does(2, 'h');
    expect([until(1999), until(1)]).toEqual([1, 0]);
    // That was no slow machine: the next one is not for free.
    b.does(2, 'u');
    expect(b.seen.held).toBe(0);
  });

  it('waits for 64 states whatever they take and for 1.5 s more, and then rests', () => {
    const b = board();
    b.plan(1);
    let n = 0;
    const next = (ms: number) => {
      b.chip.out = `|${n++}`;
      b.readBack.chipsMoved('g');
      if (b.readBack.due) b.readBack.settle();
      const { held } = b.seen;
      b.seen.now += ms;
      b.answer(1, `zz${b.chip.out}`, [false, false]);
      return held;
    };
    b.does(2, 'z');
    const scan = () => Array.from({ length: 64 }, () => next(500));
    expect(new Set(scan())).toEqual(new Set([1]));
    b.take('served');
    expect([next(700), next(700), next(200), next(10)]).toEqual([1, 1, 1, 0]);
    // Whoever has the pads without it has them for some seconds, and the board does not stop.
    expect(b.take('served')).toEqual(['2+3 off']);
    b.take('asked');
    for (let i = 0; i < 50; i++) {
      next(100);
      expect(b.readBack.due).toBe(false);
    }
    expect([b.take('asked'), b.take('served')]).toEqual([[], []]);
    // It gets three hundredths of the time.
    b.seen.now += 5_000;
    expect([next(100), next(100), next(100), next(100)]).toEqual([1, 1, 1, 0]);
    b.readBack.restart();
    expect(new Set(scan())).toEqual(new Set([1]));
  });

  it('serves a scan beside a group that rests', () => {
    const b = board([2, 3, 5, 6]);
    const group = (id: string, circuit: number, pins: number[]) => ({
      ...{ id, circuit, pins },
      chips: false,
      known: [],
    });
    b.readBack.plan([group('g', 1, [2, 3]), group('keys', 2, [5, 6])]);
    // States without end, until there is nothing left to wait with.
    for (let n = 0; n < 64 + 5; n++) {
      b.chip.out = `|${n}`;
      b.readBack.chipsMoved('g');
      if (b.readBack.due) b.readBack.settle();
      b.seen.now += 400;
      b.answer(1, `zz|${n}`, [false, false]);
    }
    b.readBack.chipsMoved('g');
    expect(b.readBack.due).toBe(false);
    b.take('asked');
    // The first scan of the keys does not wait, and the second has its answers.
    const scan = () => {
      b.does(5, 'l');
      const had = b.readBack.serves(6);
      b.readBack.answered('keys', 2, 'lz', { levels: [false, false], volts: [0, 0] });
      b.does(5, 'z');
      b.readBack.answered('keys', 2, 'zz', { levels: [false, false], volts: [0, 0] });
      return had;
    };
    expect([scan(), scan(), scan()]).toEqual([false, true, true]);
    expect(b.take('asked')).toEqual(['2:lz', '2:zz']);
  });

  it('has no more than 64 questions under way that nobody waits for', () => {
    const b = board();
    b.chip.holds = false;
    b.plan(1);
    b.does(2, 'l');
    for (let n = 1; n < 100; n++) {
      b.chip.out = `|${n}`;
      b.readBack.chipsMoved('g');
      b.readBack.settle();
    }
    expect(b.take('asked')).toHaveLength(64);
    b.answer(1, 'lz', [false, false]);
    b.does(2, 'l');
    expect(b.take('asked')).toEqual(['1:lz|99']);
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

  it('looks at every pad again when they may all have changed', () => {
    const b = board();
    b.plan(1);
    b.does(2, 'l');
    b.answer(1, 'lz', [false, false]);
    b.take('asked');
    b.take('put');

    // A peripheral of the chip has taken pad 3, and no pad has moved for it.
    b.pads.set(3, null);
    expect(b.readBack.due).toBe(false);
    b.readBack.allMoved();
    expect(b.readBack.due).toBe(true);
    b.readBack.settle();
    expect(b.take('served')).toEqual(['2+3 on', '2+3 off']);
    expect(b.readBack.serves(2)).toBe(false);

    b.pads.set(3, 'z');
    b.readBack.allMoved();
    b.readBack.settle();
    expect(b.take('put')).toEqual(['2=0@0', '3=0@0']);
    expect(b.take('served')).toEqual(['2+3 on']);
    expect(b.take('asked')).toEqual([]);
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
