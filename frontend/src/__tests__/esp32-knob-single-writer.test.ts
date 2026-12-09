// @vitest-environment jsdom
/**
 * The potentiometer's knob reaches an ESP32's ADC through one path, the part,
 * at the right scale (velxio/velxio-prod#175).
 *
 * The canvas kept a second, legacy listener on every wokwi-potentiometer whose
 * SIG was wired to an ESP32 pad. It read the knob's value (0..1023, the
 * element's range: docs.wokwi.com/parts/wokwi-potentiometer) as a percentage
 * and wrote value / 100 * 3300 mV straight into the bridge: about ten times too
 * high and saturated from 100 up, through the old QEMU ADC2 indices (8..17)
 * where both bridges now expect 10 + channel. Every change of the canvas tore
 * the listener down for 300 ms, so it won on the first input after a pause and
 * stuck on pads the SPICE feed does not overwrite (VP and VN, or a pot with
 * only SIG wired). The potentiometer part already writes raw / 1023 * 3.3 V.
 *
 * With the pot wired to VCC and GND the solve wrote SIG as well, and a solve
 * reports the knob where it was when it began: one that landed after the next
 * turn wrote the older position over the newer, and a rising knob read
 * backwards now and then. Once a solve feeds the pad, the part leaves it
 * alone; where the solve feed skips the board or the pad, the part keeps
 * writing, or the knob would freeze at the first solve.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
// Registers the potentiometer part.
import '../simulation/parts/ComplexParts';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { solveFeedsAdcPad } from '../simulation/spice/solveFedAdcPads';
import { registerProBoards, type ProBoardDef, type ProBoardSimulator } from '../lib/proBoardRegistry';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import * as Esp32ElementModule from '../components/velxio-components/Esp32Element';

const CANVAS = join(__dirname, '../components/simulator/SimulatorCanvas.tsx');

const boards: string[] = [];
const disconnect: Array<() => void> = [];
afterEach(() => {
  for (const off of disconnect.splice(0)) off();
  useElectricalStore.getState().reset();
  for (const id of boards.splice(0)) useSimulatorStore.getState().removeBoard?.(id);
});

describe('one writer for the knob on an ESP32 (velxio/velxio-prod#175)', () => {
  it('the canvas writes no ADC value of its own', () => {
    const src = readFileSync(CANVAS, 'utf8');
    expect(src).not.toMatch(/\.setAdc\(/);
    expect(src).not.toMatch(/adcPinMapFor/);
  });

  it('the legacy QEMU-index ADC map (ADC2 at 8..17) is gone with it', () => {
    expect('adcPinMapFor' in Esp32ElementModule).toBe(false);
    expect('ESP32_ADC_PIN_MAP' in Esp32ElementModule).toBe(false);
  });

  it('the potentiometer part sends value / 1023 * 3.3 V: 1023 is 3300 mV, 512 is 1651.6 mV', () => {
    const id = useSimulatorStore.getState().addBoard('esp32' as never, 0, 0);
    boards.push(id);
    const shim = getBoardSimulator(id) as unknown as { bridge: { setAdc(ch: number, mv: number): void } };
    const calls: Array<[number, number]> = [];
    shim.bridge.setAdc = (ch, mv) => {
      calls.push([ch, mv]);
    };
    let onInput: (() => void) | null = null;
    const el = {
      value: '1023',
      addEventListener: (_e: string, cb: () => void) => {
        onInput = cb;
      },
      removeEventListener: () => {},
    } as unknown as HTMLElement & { value: string };
    PartSimulationRegistry.get('potentiometer')!.attachEvents!(
      el,
      getBoardSimulator(id) as never,
      (pin: string) => (pin === 'SIG' ? 34 : null),
      'pot1',
    );
    el.value = '512';
    onInput!();
    expect(calls.map(([ch]) => ch)).toEqual([6, 6]); // GPIO34 is ADC1 channel 6
    expect(calls[0]![1]).toBeCloseTo(3300, 6);
    expect(calls[1]![1]).toBeCloseTo((512 / 1023) * 3300, 6);
  });
});

/** A pot on an ESP32 whose SIG is GPIO34, with every ADC write recorded. */
function knobOnEsp32() {
  const id = useSimulatorStore.getState().addBoard('esp32' as never, 0, 0);
  boards.push(id);
  const shim = getBoardSimulator(id) as unknown as { bridge: { setAdc(ch: number, mv: number): void } };
  const writes: number[] = [];
  shim.bridge.setAdc = (_ch, mv) => {
    writes.push(mv);
  };
  let onInput: (() => void) | null = null;
  const el = {
    value: '0',
    addEventListener: (_e: string, cb: () => void) => {
      onInput = cb;
    },
    removeEventListener: () => {},
  } as unknown as HTMLElement & { value: string };
  PartSimulationRegistry.get('potentiometer')!.attachEvents!(
    el,
    getBoardSimulator(id) as never,
    (pin: string) => (pin === 'SIG' ? 34 : null),
    'pot1',
  );
  const turn = (raw: number) => {
    el.value = String(raw);
    onInput!();
  };
  return { id, writes, turn };
}

/** A solve of the divider with the knob at `raw`, landing now. */
function solveLands(boardId: string, raw: number, wiper = true) {
  const net = 'n_sig';
  useElectricalStore.getState().setSolveResult({
    ...useElectricalStore.getState(),
    nodeVoltages: { [net]: (raw / 1023) * 3.3, n_vcc: 3.3 },
    pinNetMap: new Map([
      [`${boardId}:34`, net],
      ['pot1:SIG', net],
    ]),
    sourcedNets: new Set(wiper ? [net, 'n_vcc'] : ['n_vcc']),
  });
}

describe('the solve and the part do not take turns at SIG', () => {
  it('a turning knob never reads backwards when the solves lag one turn behind', () => {
    const { id, writes, turn } = knobOnEsp32();
    disconnect.push(connectAnalogInputsToMcu());
    solveLands(id, 0);
    writes.length = 0;
    // Each turn asks for a solve; each solve lands after the next turn.
    let solving = 0;
    for (const raw of [100, 200, 300, 400, 500]) {
      turn(raw);
      solveLands(id, solving);
      solving = raw;
    }
    solveLands(id, solving);
    expect(writes.length).toBeGreaterThan(0);
    for (let i = 1; i < writes.length; i++) expect(writes[i]!).toBeGreaterThanOrEqual(writes[i - 1]!);
    expect(writes[writes.length - 1]!).toBeCloseTo((500 / 1023) * 3300, 6);
  });

  it('the part still writes SIG before any solve, and when no solve drives it', () => {
    const { id, writes, turn } = knobOnEsp32();
    disconnect.push(connectAnalogInputsToMcu());
    expect(solveFeedsAdcPad(getBoardSimulator(id), 34)).toBe(false);
    turn(512);
    expect(writes[writes.length - 1]!).toBeCloseTo((512 / 1023) * 3300, 6);
    // SIG alone wired: its net is in the map but nothing sources it.
    solveLands(id, 0, false);
    expect(solveFeedsAdcPad(getBoardSimulator(id), 34)).toBe(false);
    turn(1023);
    expect(writes[writes.length - 1]!).toBeCloseTo(3300, 6);
  });

  it('once a solve feeds the pad, a turn writes nothing itself', () => {
    const { id, writes, turn } = knobOnEsp32();
    disconnect.push(connectAnalogInputsToMcu());
    solveLands(id, 0);
    expect(solveFeedsAdcPad(getBoardSimulator(id), 34)).toBe(true);
    writes.length = 0;
    turn(700);
    expect(writes).toEqual([]);
  });

  it('a solved net with no solve feed connected leaves the part writing', () => {
    const { id, writes, turn } = knobOnEsp32();
    solveLands(id, 0);
    turn(700);
    expect(writes[writes.length - 1]!).toBeCloseTo((700 / 1023) * 3300, 6);
  });

  it('when the feed is torn down, the part takes the pad back', () => {
    const { id, writes, turn } = knobOnEsp32();
    const off = connectAnalogInputsToMcu();
    solveLands(id, 0);
    expect(solveFeedsAdcPad(getBoardSimulator(id), 34)).toBe(true);
    off();
    expect(solveFeedsAdcPad(getBoardSimulator(id), 34)).toBe(false);
    turn(300);
    expect(writes[writes.length - 1]!).toBeCloseTo((300 / 1023) * 3300, 6);
  });
});

/**
 * An overlay board whose def declares no adcPins: the shape of the XIAO
 * RP2040 (an RP2040Simulator, silk D0 on GPIO26). The solve feed has no table
 * for it and writes nothing, so the part is the knob's only writer there.
 */
describe('a board the solve feed has no ADC table for', () => {
  const KIND = 'test-knob-no-adc-table';

  it('keeps the part writing after a solve of the divider lands', () => {
    registerProBoards([
      {
        kind: KIND,
        label: 'Knob board without an ADC table',
        fqbn: null,
        description: 'test',
        tag: 'velxio-test-knob-no-adc',
        size: { w: 10, h: 10 },
        pinToNumber: (name: string) => (name === 'D0' ? 26 : null),
        createSimulator: (pm: unknown) =>
          new RP2040Simulator(pm as never) as unknown as ProBoardSimulator,
      } as ProBoardDef,
    ]);
    const id = useSimulatorStore.getState().addBoard(KIND as never, 0, 0);
    boards.push(id);
    const sim = getBoardSimulator(id) as unknown as RP2040Simulator;
    expect(sim).toBeInstanceOf(RP2040Simulator);
    const adc: Array<[number, number]> = [];
    sim.setADCValue = (channel: number, value: number) => {
      adc.push([channel, value]);
    };
    let onInput: (() => void) | null = null;
    const el = {
      value: '0',
      addEventListener: (_e: string, cb: () => void) => {
        onInput = cb;
      },
      removeEventListener: () => {},
    } as unknown as HTMLElement & { value: string };
    PartSimulationRegistry.get('potentiometer')!.attachEvents!(
      el,
      sim as never,
      (pin: string) => (pin === 'SIG' ? 26 : null),
      'pot1',
    );
    disconnect.push(connectAnalogInputsToMcu());
    // The divider solves, SIG's net is sourced and finite, on pad D0.
    useElectricalStore.getState().setSolveResult({
      ...useElectricalStore.getState(),
      nodeVoltages: { n_sig: 0, n_vcc: 3.3 },
      pinNetMap: new Map([
        [`${id}:D0`, 'n_sig'],
        ['pot1:SIG', 'n_sig'],
      ]),
      sourcedNets: new Set(['n_sig', 'n_vcc']),
    });
    expect(solveFeedsAdcPad(sim, 26)).toBe(false);
    adc.length = 0;
    el.value = '1023';
    onInput!();
    expect(adc).toEqual([[0, 4095]]);
  });
});
