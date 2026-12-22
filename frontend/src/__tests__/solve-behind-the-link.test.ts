/**
 * A line between two boards has two writers: the link brings each edge at its
 * moment, and the circuit's solve gives both pads a level a frame or more after
 * the circuit was read (connectDigitalInputsToMcu). A level that is out of date
 * by then is not written, or a frame of SoftwareSerial has a bit nobody sent;
 * what holds the line at rest still comes from the solve.
 *
 * On the real store and two Unos. The test drives a pad of the first as its
 * program would, or that has one send a byte, and publishes the solves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import { LINK_MAX_AHEAD_S } from '../simulation/Interconnect';
import { claimPartPin, clearPartPinOwnership } from '../simulation/partPinOwnership';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { useElectricalStore } from '../store/useElectricalStore';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { avrImage } from './helpers/avrImage';
import { setWires } from './helpers/multiBoardSetup';

const store = () => useSimulatorStore.getState();

let disconnect = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  disconnect();
  for (const { id } of store().boards) store().removeBoard(id);
  useSimulatorStore.setState({ wires: [], components: [] });
  useElectricalStore.getState().reset();
  clearPartPinOwnership();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const PIN3 = 1 << 3;
const LOOP = [0xcfff]; // rjmp .-2
/** Serial.begin(9600); Serial.write('B'); */
const SAYS_B = [
  ...[0xe607, 0x9300, 0x00c4], // UBRR0L = 103
  ...[0xe008, 0x9300, 0x00c1], // UCSR0B = TXEN0
  ...[0xe402, 0x9300, 0x00c6], // UDR0 = 'B'
  ...LOOP,
];

/** Two Unos that run, a pin of the first wired to the second's pin 2. */
function twoUnos(pin = 3, program = LOOP) {
  const uno = (words: number[]) => {
    const id = store().addBoard('arduino-uno', 0, 0);
    const sim = getBoardSimulator(id) as AVRSimulator;
    sim.loadHex(avrImage(words));
    return { id, sim, pm: getBoardPinManager(id)! };
  };
  const [from, to] = [uno(program), uno(LOOP)];
  setWires(useSimulatorStore, [
    { fromBoard: from.id, fromPin: `${pin}`, toBoard: to.id, toPin: '2' },
  ]);
  useSimulatorStore.setState({ boards: store().boards.map((b) => ({ ...b, running: true })) });
  disconnect = connectDigitalInputsToMcu();
  const told: boolean[] = [];
  const write = to.sim.setPinState.bind(to.sim);
  // The edges of the link land by the simulator's own queue: these are the solve's.
  let solving = false;
  to.sim.setPinState = (pin, level) => {
    if (solving && pin === 2) told.push(level);
    write(pin, level);
  };
  let latch = 0;
  /** The first's program sets PORTD, with pin 3 an output or not. */
  const port = (value: number, ddr: number) => {
    from.pm.updatePort('PORTD', value, latch, undefined, ddr);
    latch = value;
  };
  const solved = (then: () => void) => {
    solving = true;
    then();
    solving = false;
  };
  return {
    from,
    to,
    /** digitalWrite() on an output, pinMode(OUTPUT) of a pin that is low from reset, and pinMode(INPUT). */
    writes: (level: boolean) => port(level ? PIN3 : 0, PIN3),
    letsGo: () => port(latch, 0),
    /** The levels the second's pad had from the solve since the last look. */
    told: () => told.splice(0),
    /** A solve that found this level on the line. */
    solve: (level: boolean) =>
      solved(() =>
        useElectricalStore.getState().setSolveResult({
          ...useElectricalStore.getState(),
          pinNetMap: new Map([`${from.id}:${pin}`, `${to.id}:2`].map((pad) => [pad, 'n1'])),
          nodeVoltages: { n1: level ? 5 : 0 },
          sourcedNets: new Set(['n1']),
          voltageSources: [],
        }),
      ),
    /** The boards run for `ms`, and no solve lands. */
    run: (ms: number) => {
      for (const { sim } of [from, to]) {
        const end = sim.getCurrentCycles() + ms * 16_000;
        while (sim.getCurrentCycles() < end) sim.step();
      }
      solved(() => vi.advanceTimersByTime(ms));
    },
    reads: () => to.pm.getPinState(2),
  };
}

describe('the level of a solve on a line between two boards', () => {
  it('that the line has left by now is not written', () => {
    const { writes, solve, run, told, reads } = twoUnos();
    writes(true);
    run(100);
    solve(true);
    told();
    writes(false);
    run(5);
    writes(true);
    run(100);
    solve(false); // the circuit as it was in between
    expect(told()).toEqual([]);
    expect(reads()).toBe(true);
    writes(false);
    run(100);
    solve(false);
    expect(told()).toEqual([false]);
  });

  it('is not written over the edges on their way, and is asked about again after them', () => {
    const { writes, solve, run, told, reads } = twoUnos();
    writes(true);
    run(1);
    writes(false);
    run(1);
    writes(true); // a pulse, all of it ahead of the second board
    solve(true);
    expect(told()).toEqual([]);
    run(LINK_MAX_AHEAD_S * 1000);
    expect(told()).toEqual([true]);
    expect(reads()).toBe(true);
  });

  it('is written when the program made the pad an output and no edge said so', () => {
    const { writes, solve, told } = twoUnos();
    writes(false);
    solve(false);
    expect(told()).toEqual([false]);
  });

  it('is written again once the other board has let go of the line', () => {
    const { writes, letsGo, solve, run, told, reads } = twoUnos();
    solve(true); // a pull-up
    expect(told()).toEqual([true]);
    writes(false);
    run(100);
    expect(reads()).toBe(false);
    letsGo();
    solve(true);
    expect(told()).toEqual([true]);
    expect(reads()).toBe(true);
  });

  it('is nothing to go by when a part without a model drives the other pad', () => {
    const { from, solve, run, told, reads } = twoUnos();
    claimPartPin(from.id, 3, 'echo');
    from.sim.setPinState(3, true);
    run(100);
    expect(reads()).toBe(true);
    solve(false);
    expect(told()).toEqual([]);
    expect(reads()).toBe(true);
  });

  it('is not written into a byte that a UART of the line is sending', async () => {
    const { to, solve, run, told, reads } = twoUnos(1, SAYS_B);
    await Promise.resolve(); // the buses learn of the wire
    solve(true);
    expect(told()).toEqual([true]);
    const seen: boolean[] = [];
    to.pm.onPinChange(2, (_pin, level) => void seen.push(level));
    run(0.15); // in the start bit, or the 0 after it
    expect(reads()).toBe(false);
    solve(true); // a UART's TX is at rest in the circuit
    run(2);
    expect(seen).toEqual([false, true, false, true, false, true]); // 0 0100 0010 1, the last bit first
    expect(told()).toEqual([]);
    run(LINK_MAX_AHEAD_S * 1000);
    expect(told()).toEqual([true]);
  });

  it('is written once to each pad: no link passes it on', () => {
    const { from, to, solve, run, told } = twoUnos();
    const seen: string[] = [];
    from.pm.onPinChange(3, (_pin, level) => seen.push(`first ${level}`));
    to.pm.onPinChange(2, (_pin, level) => seen.push(`second ${level}`));
    solve(true);
    run(100);
    expect(told()).toEqual([true]);
    expect(seen.sort()).toEqual(['first true', 'second true']);
  });
});
