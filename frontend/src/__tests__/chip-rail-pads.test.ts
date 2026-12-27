/**
 * A custom chip's pad wired straight to a board's supply or ground reads that
 * rail from the chip's first instruction (simulation/customChips/chipRailPads).
 *
 * Every Run wipes the synthetic chip pins, and the circuit solve that sets
 * them again lands after the firmware's setup() has run. A Verilog 74HC595
 * with SRCLR on 5 V read its clear as asserted until then, and cleared every
 * bit a shiftOut() in setup() sent it: the LEDs stayed dark on some runs and
 * lit on others (found in the app, 2026-12-20).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/CustomChipPart';
import { ChipInstance } from '../simulation/customChips';
import type { ChipInstanceOptions } from '../simulation/customChips/ChipRuntime';
import {
  boardPadVolts,
  levelAtAnySupply,
  railLevelOfPad,
  seedRailPads,
} from '../simulation/customChips/chipRailPads';
import { chipInputLevel } from '../simulation/customChips/padVolts';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';
import { PinManager } from '../simulation/PinManager';
import { boardPadsOnNode } from '../simulation/PinTrace';
import type { TraceState } from '../simulation/PinTrace';
import { useSimulatorStore } from '../store/useSimulatorStore';

const CHIP = 'chip-rails';
const UNO = 'arduino-uno';

type End = readonly [componentId: string, pinName: string];

const wire = (id: string, a: End, b: End) => ({
  id,
  start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
  end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
  waypoints: [],
  color: '#22c55e',
});

const chip = {
  id: CHIP,
  metadataId: 'custom-chip',
  x: 0,
  y: 0,
  properties: { chipJson: JSON.stringify({ pins: ['A', 'B'] }) },
};
const resistor = { id: 'r1', metadataId: 'resistor', x: 0, y: 0, properties: { value: '10000' } };
const breadboard = { id: 'bb', metadataId: 'breadboard', x: 0, y: 0, properties: {} };

/** A canvas with an Uno (or the boards given), the chip, a resistor and a breadboard. */
function canvas(wires: Array<[End, End]>, boards: Array<{ id: string; boardKind: string }> = [{ id: UNO, boardKind: UNO }]) {
  return {
    boards: boards.map((b) => ({ ...b, x: 0, y: 0, running: false })),
    components: [chip, resistor, breadboard],
    wires: wires.map(([a, b], i) => wire(`w${i}`, a, b)),
  } as unknown as TraceState;
}

describe('levelAtAnySupply', () => {
  it('takes 0 V low and a 3.3 V or 5 V rail high, and leaves a level the supply decides', () => {
    expect(levelAtAnySupply(0)).toBe(false);
    expect(levelAtAnySupply(3.3)).toBe(true);
    expect(levelAtAnySupply(5)).toBe(true);
    expect(levelAtAnySupply(12)).toBe(true);
    // High on a 1.8 V chip, low on a 5 V one.
    expect(levelAtAnySupply(1.8)).toBeNull();
    expect(levelAtAnySupply(2.5)).toBeNull();
  });

  it('says what chipInputLevel says at every supply a chip can have', () => {
    for (const volts of [0, 1.8, 2.5, 3.3, 5]) {
      const level = levelAtAnySupply(volts);
      if (level === null) continue;
      for (let supply = 0.6; supply <= 15; supply += 0.1) {
        expect(chipInputLevel(volts, undefined, supply)).toBe(level);
      }
    }
  });
});

describe('boardPadVolts', () => {
  it('reads an Uno pad as the netlist does', () => {
    const state = canvas([]);
    expect(boardPadVolts(state, UNO, 'GND.1')).toBe(0);
    expect(boardPadVolts(state, UNO, 'GND')).toBe(0);
    expect(boardPadVolts(state, UNO, '5V')).toBe(5);
    expect(boardPadVolts(state, UNO, '3.3V')).toBe(3.3);
    // Not a supply the board declares: the solve decides.
    expect(boardPadVolts(state, UNO, 'RESET')).toBeNull();
    expect(boardPadVolts(state, UNO, 'VIN')).toBeNull();
    expect(boardPadVolts(state, 'no-such-board', '5V')).toBeNull();
  });

  it('grounds a GND pad its board does not list, by its name, as the netlist does', () => {
    // The ESP32 DevKit's GND.3 is in no list of the board's.
    const state = canvas([], [{ id: 'esp', boardKind: 'esp32' }]);
    expect(boardPadVolts(state, 'esp', 'GND.3')).toBe(0);
  });

  it("puts a VCC pad at its own board's volts, as the netlist does", () => {
    const state = canvas([], [
      { id: 'esp', boardKind: 'esp32' },
      { id: UNO, boardKind: UNO },
    ]);
    expect(boardPadVolts(state, UNO, '5V')).toBe(5);
    expect(boardPadVolts(state, 'esp', '3V3')).toBe(3.3);
  });
});

describe('boardPadsOnNode', () => {
  it('lists every board pad on the node, and none past a part', () => {
    const state = canvas([
      [[CHIP, 'A'], [UNO, '7']],
      [[CHIP, 'A'], ['bb', '10t.a']],
      [['bb', '10t.e'], [UNO, '8']],
      [['bb', '10t.c'], [UNO, '5V']],
      [[CHIP, 'A'], ['r1', '1']],
      [['r1', '2'], [UNO, 'GND.1']],
    ]);
    const { gpio, rails } = boardPadsOnNode(state, CHIP, 'A');
    expect(gpio.map((p) => p.arduinoPin).sort()).toEqual([7, 8]);
    expect(rails.map((p) => [p.boardId, p.railName])).toEqual([[UNO, '5V']]);
  });
});

describe('railLevelOfPad', () => {
  it('a pad wired to 5 V reads high, to GND low, to 3.3 V high', () => {
    expect(railLevelOfPad(canvas([[[CHIP, 'A'], [UNO, '5V']]]), CHIP, 'A')).toBe(true);
    expect(railLevelOfPad(canvas([[[CHIP, 'A'], [UNO, 'GND.1']]]), CHIP, 'A')).toBe(false);
    expect(railLevelOfPad(canvas([[[CHIP, 'A'], [UNO, '3.3V']]]), CHIP, 'A')).toBe(true);
  });

  it('a pad on a breadboard rail that 5 V feeds reads high', () => {
    const state = canvas([
      [[UNO, '5V'], ['bb', 'tp.1']],
      [[CHIP, 'A'], ['bb', 'tp.20']],
    ]);
    expect(railLevelOfPad(state, CHIP, 'A')).toBe(true);
  });

  it('leaves to the solve a pad behind a resistor, on a GPIO, on RESET, on a short, or unwired', () => {
    // A pull-up: the level is the solve's (another part may pull harder).
    expect(
      railLevelOfPad(
        canvas([
          [[CHIP, 'A'], ['r1', '1']],
          [['r1', '2'], [UNO, '5V']],
        ]),
        CHIP,
        'A',
      ),
    ).toBeNull();
    // A GPIO on the node drives it.
    expect(
      railLevelOfPad(
        canvas([
          [[CHIP, 'A'], [UNO, '5V']],
          [[CHIP, 'A'], [UNO, '7']],
        ]),
        CHIP,
        'A',
      ),
    ).toBeNull();
    expect(railLevelOfPad(canvas([[[CHIP, 'A'], [UNO, 'RESET']]]), CHIP, 'A')).toBeNull();
    // A pad that is no supply leaves the node to the solve, a supply beside it or not.
    expect(
      railLevelOfPad(
        canvas([
          [[CHIP, 'A'], [UNO, '5V']],
          [[CHIP, 'A'], [UNO, 'RESET']],
        ]),
        CHIP,
        'A',
      ),
    ).toBeNull();
    // 5 V and GND on one node: a short the solve reports.
    expect(
      railLevelOfPad(
        canvas([
          [[CHIP, 'A'], [UNO, '5V']],
          [[CHIP, 'A'], [UNO, 'GND.2']],
        ]),
        CHIP,
        'A',
      ),
    ).toBeNull();
    expect(railLevelOfPad(canvas([[[CHIP, 'B'], [UNO, '5V']]]), CHIP, 'A')).toBeNull();
  });

  it('two pads of one rail agree', () => {
    const state = canvas([
      [[CHIP, 'A'], [UNO, 'GND.1']],
      [[CHIP, 'A'], [UNO, 'GND.2']],
    ]);
    expect(railLevelOfPad(state, CHIP, 'A')).toBe(false);
  });
});

describe('seedRailPads', () => {
  const state = canvas([
    [[CHIP, 'A'], [UNO, '5V']],
    [[CHIP, 'B'], [UNO, 'GND.1']],
  ]);

  it('sets the synthetic pin of a rail-tied pad, once, and no board pin', () => {
    const pm = new PinManager();
    const keyA = syntheticChipPin(CHIP, 'A');
    const keyB = syntheticChipPin(CHIP, 'B');
    const heardA = vi.fn();
    const heardBoard = vi.fn();
    pm.onPinChange(keyA, heardA);
    pm.onPinChange(7, heardBoard);
    // B already reads low: nothing to tell anyone.
    const heardB = vi.fn();
    pm.onPinChange(keyB, heardB);

    const pads = [
      ['A', 'A'],
      ['B', 'B'],
    ] as const;
    seedRailPads(pm, CHIP, pads, new Map([['A', keyA], ['B', keyB]]), state);
    expect(pm.getPinState(keyA)).toBe(true);
    expect(pm.getPinState(keyB)).toBe(false);
    expect(heardA).toHaveBeenCalledTimes(1);
    expect(heardB).not.toHaveBeenCalled();

    // Again (a second attach of the same chip): the pin is where it was.
    seedRailPads(pm, CHIP, pads, new Map([['A', keyA], ['B', keyB]]), state);
    expect(heardA).toHaveBeenCalledTimes(1);

    // A pad the board reaches by a GPIO number is the board's to drive.
    seedRailPads(pm, CHIP, pads, new Map([['A', 7]]), state);
    expect(heardBoard).not.toHaveBeenCalled();
    expect(pm.getPinState(7)).toBe(false);
  });

  it('does nothing on a board-less pin manager', () => {
    expect(() => seedRailPads({}, CHIP, [['A', 'A']], new Map([['A', syntheticChipPin(CHIP, 'A')]]), state)).not.toThrow();
    expect(() => seedRailPads(null, CHIP, [['A', 'A']], new Map(), state)).not.toThrow();
  });
});

describe('a chip wired to the rails, at attach', () => {
  const before = useSimulatorStore.getState();
  afterEach(() => {
    useSimulatorStore.setState({ components: before.components, wires: before.wires });
    vi.restoreAllMocks();
  });

  /** Attach the chip, and return what each pin read when the chip was created. */
  async function levelsAtCreate(
    wires: Array<[End, End]>,
    trace: Record<string, number | null>,
  ): Promise<Record<string, boolean>> {
    useSimulatorStore.setState({
      components: [
        {
          id: CHIP,
          metadataId: 'custom-chip',
          x: 0,
          y: 0,
          properties: {
            // Any non-empty payload: create() is stubbed, nothing decodes it.
            wasmBase64: 'AGFzbQEAAAA=',
            chipJson: JSON.stringify({ pins: ['SER', 'SRCLR', 'OE', 'Q0'] }),
          },
        },
        resistor,
      ],
      wires: wires.map(([a, b], i) => wire(`w${i}`, a, b)),
    } as never);
    const pm = new PinManager();
    let read: Record<string, boolean> | null = null;
    vi.spyOn(ChipInstance, 'create').mockImplementation(async (opts: ChipInstanceOptions) => {
      const levels: Record<string, boolean> = {};
      for (const [name, key] of opts.wires ?? []) levels[name] = pm.getPinState(key);
      read = levels;
      return { start() {}, dispose() {}, tickTimers() {} } as never;
    });
    const logic = PartSimulationRegistry.get('custom-chip')!;
    const detach = logic.attachEvents!(
      {} as HTMLElement,
      { pinManager: pm } as never,
      (pin: string) => (pin in trace ? trace[pin] : null),
      CHIP,
    );
    await vi.waitFor(() => expect(read).not.toBeNull());
    detach?.();
    return read!;
  }

  it('reads SRCLR on 5 V high and OE on GND low from its first instruction', async () => {
    const read = await levelsAtCreate(
      [
        [[UNO, '2'], [CHIP, 'SER']],
        [[UNO, '5V'], [CHIP, 'SRCLR']],
        [[UNO, 'GND.1'], [CHIP, 'OE']],
      ],
      { SER: 2, SRCLR: -1, OE: -1, Q0: null },
    );
    expect(read).toEqual({ SER: false, SRCLR: true, OE: false, Q0: false });
  });

  it('leaves a pulled-up SRCLR to the solve', async () => {
    const read = await levelsAtCreate(
      [
        [[CHIP, 'SRCLR'], ['r1', '1']],
        [['r1', '2'], [UNO, '5V']],
      ],
      { SRCLR: -1 },
    );
    expect(read.SRCLR).toBe(false);
  });
});
