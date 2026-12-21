/**
 * A 7-segment display whose common a transistor switches, on a canvas with a
 * board (simulation/parts/sevenSegPins.ts, simulation/parts/ChipParts.ts).
 *
 * The classic multiplexed wiring: an NPN on the low side of a common cathode
 * (collector on the common, emitter on GND, base on a GPIO through a
 * resistor), or a PNP on the high side of a common anode (emitter on the
 * supply). The transistor is a switch: while it conducts the common is
 * driven (LOW through the NPN, HIGH through the PNP) and its digit selected;
 * while it is off the common is open and the digit dark.
 *
 * With a board on the canvas the display is not in the circuit's netlist, so
 * the common's node holds nothing but the collector, and the collector reads
 * the same level with the transistor on and off (the first cases measure it
 * with the real ngspice). The part follows the base's drive through the
 * switch instead. Each case solves the real netlist and publishes it the way
 * the circuit service does, and attaches the real '7segment' part with the
 * resolvers DynamicComponent builds (the SPICE-resolved one for a pin whose
 * trace crosses the transistor), with the circuit on the canvas.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import { getMixedModeScheduler, __resetMixedModeScheduler } from '../simulation/spice/MixedModeScheduler';
import {
  createDefaultPinResolver,
  createSpiceResolvedPinResolver,
  configFromLogicFamily,
} from '../simulation/PinResolver';
import { getBoardLogicFamily } from '../simulation/LogicFamilies';
import { traceDetailed } from '../simulation/PinTrace';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ChipParts';
import { PinManager } from '../simulation/PinManager';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { displayPinSwitch } from '../simulation/parts/sevenSegPins';

type Comp = { id: string; metadataId: string; x: number; y: number; properties: Record<string, unknown> };
type Wire = { id: string; start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } };
type Circuit = { components: Comp[]; wires: Wire[] };

const BOARD = 'uno';
const BOARDS = [{ id: BOARD, boardKind: 'arduino-uno' }];
const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];
const comp = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Comp => ({
  id,
  metadataId,
  x: 0,
  y: 0,
  properties,
});
const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const bits = (p: number) => Array.from({ length: 8 }, (_, i) => (p >> i) & 1);

/**
 * One digit: segment A on D2 through 220 R, the common on the collector of a
 * transistor whose base hangs on D9 through 1 k. NPN low side for a common
 * cathode (emitter on GND), PNP high side for a common anode (emitter on 5V).
 */
function oneDigit(kind: 'npn-cathode' | 'pnp-anode'): Circuit {
  const anode = kind === 'pnp-anode';
  return {
    components: [
      comp('seg', '7segment', { digits: 1, common: anode ? 'anode' : 'cathode' }),
      comp('ra', 'resistor', { value: '220' }),
      comp('rb', 'resistor', { value: '1k' }),
      comp('q1', anode ? 'bjt-2n3906' : 'bjt-2n2222'),
    ],
    wires: [
      w('w1', [BOARD, '2'], ['ra', '1']),
      w('w2', ['ra', '2'], ['seg', 'A']),
      w('w3', [BOARD, '9'], ['rb', '1']),
      w('w4', ['rb', '2'], ['q1', 'B']),
      w('w5', ['q1', 'C'], ['seg', 'COM.1']),
      w('w6', ['q1', 'E'], [BOARD, anode ? '5V' : 'GND.1']),
    ],
  };
}

/** Solve the netlist with the board pins at `levels` and publish it as the circuit service does. */
async function solveAndPublish(c: Circuit, levels: Record<string, boolean>): Promise<Record<string, number>> {
  const pins: Record<string, { type: 'digital'; v: number }> = {
    '5V': { type: 'digital', v: 5 },
    'GND.1': { type: 'digital', v: 0 },
  };
  for (const [pad, high] of Object.entries(levels)) pins[pad] = { type: 'digital', v: high ? 5 : 0 };
  const { netlist, pinNetMap } = buildNetlist({
    components: c.components,
    wires: c.wires,
    boards: [{ id: BOARD, boardKind: 'arduino-uno', vcc: 5, pins, groundPinNames: ['GND.1'], vccPinNames: ['5V'] }] as never,
    analysis: { kind: 'op' },
  });
  const result = await runNetlist(netlist);
  const volts: Record<string, number> = {};
  for (const name of result.variableNames) {
    const m = name.toLowerCase().match(/^v\((.+)\)$/);
    if (m) volts[m[1]] = result.dcValue(name);
  }
  const scheduler = getMixedModeScheduler();
  const byPin: Record<string, number> = {};
  for (const [key, net] of pinNetMap) {
    const i = key.indexOf(':');
    const v = net === '0' ? 0 : volts[net];
    if (typeof v !== 'number') continue;
    scheduler.publishVoltage(key.slice(0, i), key.slice(i + 1), v);
    byPin[key] = v;
  }
  return byPin;
}

type El = { values: number[]; digits: number; common: string };

/**
 * Put the circuit on the canvas and attach the real '7segment' part as
 * DynamicComponent does: getArduinoPin is the trace, and a pin whose trace
 * crossed an active device gets the SPICE-resolved resolver.
 */
function attach(c: Circuit, sim: { pinManager: PinManager }, el: El): () => void {
  useSimulatorStore.setState({ components: c.components, wires: c.wires, boards: BOARDS } as never);
  const state = { components: c.components, wires: c.wires, boards: BOARDS };
  const pm = sim.pinManager;
  const tracer = (idOrPin: string, maybePin?: string): number | null =>
    traceDetailed(state as never, maybePin !== undefined ? idOrPin : 'seg', maybePin ?? idOrPin, 0).arduinoPin;
  const getPinResolver = (pin: string) =>
    traceDetailed(state as never, 'seg', pin, 0).crossedActiveDevice
      ? createSpiceResolvedPinResolver(
          'seg',
          pin,
          getMixedModeScheduler(),
          configFromLogicFamily(getBoardLogicFamily('arduino-uno')),
        )
      : createDefaultPinResolver(
          'seg',
          pin,
          {
            components: state.components as never,
            boards: state.boards as never,
            wires: state.wires as never,
            ownerBoard: null,
            ownerBoardVcc: 5,
            subscribeArduinoPin: (p, cb) => pm.onPinChange(p, cb),
            readArduinoPin: (p) => pm.getPinState(p),
          },
          tracer,
        );
  return PartSimulationRegistry.get('7segment')!.attachEvents!(
    el as unknown as HTMLElement,
    sim as never,
    (pad) => tracer(pad),
    'seg',
    getPinResolver as never,
  );
}

afterEach(() => {
  __resetMixedModeScheduler();
  useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
  vi.useRealTimers();
});

describe('a common switched by a transistor, with a board on the canvas', () => {
  it('the trace reaches the base through the transistor, and the part finds the switch', () => {
    const c = oneDigit('npn-cathode');
    const state = { components: c.components, wires: c.wires, boards: BOARDS };
    const t = traceDetailed(state as never, 'seg', 'COM.1', 0);
    expect({ pin: t.arduinoPin, crossed: t.crossedActiveDevice }).toEqual({ pin: 9, crossed: true });
    expect(displayPinSwitch(state as never, 'seg', 'COM.1')).toBe('npn');
    expect(displayPinSwitch(state as never, 'seg', 'A')).toBe(null);
    const p = oneDigit('pnp-anode');
    expect(displayPinSwitch({ components: p.components, wires: p.wires, boards: BOARDS } as never, 'seg', 'COM.1')).toBe('pnp');
  });

  it('an emitter on no rail is no switch', () => {
    const c = oneDigit('npn-cathode');
    c.wires = c.wires.filter((wire) => wire.id !== 'w6');
    expect(displayPinSwitch({ components: c.components, wires: c.wires, boards: BOARDS } as never, 'seg', 'COM.1')).toBe(
      null,
    );
  });

  for (const kind of ['npn-cathode', 'pnp-anode'] as const) {
    it(`${kind}: the collector reads the same logic level with the transistor off and on`, { timeout: 60_000 }, async () => {
      const c = oneDigit(kind);
      // NPN: base HIGH turns it on. PNP: base LOW turns it on.
      const onLevel = kind === 'npn-cathode';
      const lit = kind === 'npn-cathode';
      const off = (await solveAndPublish(c, { '2': lit, '9': !onLevel }))['seg:COM.1'];
      __resetMixedModeScheduler();
      const on = (await solveAndPublish(c, { '2': lit, '9': onLevel }))['seg:COM.1'];
      const fam = getBoardLogicFamily('arduino-uno');
      const level = (v: number) => (v >= fam.vih ? 'HIGH' : v <= fam.vil ? 'LOW' : 'DEADBAND');
      // The display's dies are not in the deck: the node is the bare
      // collector, at the base's side of the switch whatever it does.
      expect({ off: level(off), on: level(on) }).toEqual(
        kind === 'npn-cathode' ? { off: 'LOW', on: 'LOW' } : { off: 'HIGH', on: 'HIGH' },
      );
    });

    it(`${kind}: the digit is dark with the transistor off and lit with it on`, { timeout: 60_000 }, async () => {
      const c = oneDigit(kind);
      const anode = kind === 'pnp-anode';
      // Segment A driven to its lit level; the base off, then on.
      const litA = !anode;
      const baseOn = !anode;
      await solveAndPublish(c, { '2': litA, '9': !baseOn });
      vi.useFakeTimers();
      const pm = new PinManager();
      pm.triggerPinChange(2, litA, 'mcu');
      pm.triggerPinChange(9, !baseOn, 'mcu');
      const el: El = { values: new Array(8).fill(0), digits: 1, common: anode ? 'anode' : 'cathode' };
      const off = attach(c, { pinManager: pm }, el);
      vi.advanceTimersByTime(50);
      expect(el.values).toEqual(bits(0));
      pm.triggerPinChange(9, baseOn, 'mcu');
      vi.advanceTimersByTime(50);
      expect(el.values).toEqual(bits(0x01));
      pm.triggerPinChange(9, !baseOn, 'mcu');
      vi.advanceTimersByTime(50);
      // Deselected: no board clock here, so the digit keeps what it showed
      // last, as a multiplexed digit does between its turns.
      expect(el.values).toEqual(bits(0x01));
      off();
    });
  }

  it('a 4-digit cathode multiplexed through four NPNs shows each digit its own pattern', { timeout: 60_000 }, async () => {
    // Segments A..DP on D2..D9 through 220 R; DIGn on the collector of an NPN
    // whose base hangs on A0+n through 1 k, emitter on GND.
    const c: Circuit = { components: [comp('seg', '7segment', { digits: 4, common: 'cathode' })], wires: [] };
    SEGMENTS.forEach((s, i) => {
      c.components.push(comp(`r${s}`, 'resistor', { value: '220' }));
      c.wires.push(w(`ws${i}a`, [BOARD, String(2 + i)], [`r${s}`, '1']), w(`ws${i}b`, [`r${s}`, '2'], ['seg', s]));
    });
    for (let d = 0; d < 4; d++) {
      c.components.push(comp(`rb${d}`, 'resistor', { value: '1k' }), comp(`q${d}`, 'bjt-2n2222'));
      c.wires.push(
        w(`wd${d}a`, [BOARD, `A${d}`], [`rb${d}`, '1']),
        w(`wd${d}b`, [`rb${d}`, '2'], [`q${d}`, 'B']),
        w(`wd${d}c`, [`q${d}`, 'C'], ['seg', `DIG${d + 1}`]),
        w(`wd${d}d`, [`q${d}`, 'E'], [BOARD, 'GND.1']),
      );
    }
    // One solve with DIG1's NPN on and the others off: the collectors read
    // LOW either way, so further solves change nothing.
    const levels: Record<string, boolean> = {};
    for (let i = 0; i < 8; i++) levels[String(2 + i)] = false;
    for (let d = 0; d < 4; d++) levels[`A${d}`] = d === 0;
    await solveAndPublish(c, levels);
    // The board: a pin manager and a guest clock the test moves (16 MHz).
    vi.useFakeTimers();
    const pm = new PinManager();
    let cycles = 0;
    const sim = {
      pinManager: pm,
      isRunning: () => true,
      getBusBinding: () => ({
        pins: {} as never,
        spi: [],
        clock: { now: () => cycles, clockHz: () => 16e6, scheduleEdge: () => {}, at: () => () => {} },
      }),
    };
    const el: El = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
    const off = attach(c, sim as never, el);
    // The sketch: 1, 2., 3, 4, 2 ms a digit, its NPN's base HIGH, the next
    // digit's segments written while the current one is still on.
    const PATTERNS = [0x06, 0x5b | 0x80, 0x4f, 0x66];
    for (let k = 0; k < 40; k++) {
      const d = k % 4;
      for (let i = 0; i < 8; i++) pm.triggerPinChange(2 + i, ((PATTERNS[d] >> i) & 1) === 1, 'mcu');
      for (let i = 0; i < 4; i++) pm.triggerPinChange(14 + i, i === d, 'mcu');
      cycles += 2 * 16_000;
      vi.advanceTimersByTime(2);
    }
    vi.advanceTimersByTime(60);
    const shown = [...el.values];
    off();
    expect(shown).toEqual(PATTERNS.flatMap(bits));
  });
});
