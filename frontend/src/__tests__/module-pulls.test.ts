/**
 * The pull resistors a module has on its own board (simulation/modulePulls),
 * in the circuit of what is wired there (velxio/velxio-prod#426).
 *
 * Nobody draws them, and without them an idle I2C line solved at 0 V: a meter
 * on SDA read 0 V where the bench reads the supply, and that LOW was pushed
 * into the board's pad. On the netlist, ngspice and the connector that takes a
 * solve to the pads.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
import type { Wire } from '../types/wire';
import { modulePulls, registerModulePulls } from '../simulation/modulePulls';
import {
  CUSTOM_CHIP_ID,
  recordChipBackedPart,
  resetChipBackedPartsForTest,
} from '../simulation/customChips/chipBackedParts';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from '../simulation/spice/runNetlist';
import { buildInputFromStore, type StoreSnapshot } from '../simulation/spice/storeAdapter';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { solvedGpioOverVoltages } from '../simulation/verify/gpioOverVoltage';
import { buildPreflightSnapshot } from '../simulation/verify/verifyFromStore';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';

type Part = StoreSnapshot['components'][number];
type PinState = StoreSnapshot['boards'][number]['pinStates'][string];

const PILL = 'stm32-bluepill' as BoardKind;
const ESP32 = 'esp32' as BoardKind;

const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  properties,
});
const meter = part('vm', 'instr-voltmeter');
const METER: Array<[string, string]> = [
  ['vm:V+', 'm:SDA'],
  ['vm:V-', 'GND'],
];
/** A module `m` fed by `from`, and its bus on PB7 and PB6. */
const onBus = (from = '3V3', id = 'm'): Array<[string, string]> => [
  [`${id}:VCC`, from],
  [`${id}:GND`, 'GND'],
  [`${id}:SDA`, 'PB7'],
  [`${id}:SCL`, 'PB6'],
];

const wiring = (wires: Array<[string, string]>, board = 'b'): Wire[] => {
  const end = (at: string) => {
    const [componentId, pinName] = at.includes(':') ? at.split(':') : [board, at];
    return { componentId: componentId!, pinName: pinName!, x: 0, y: 0 };
  };
  return wires.map(([a, b], i) => ({
    id: `w${i}`,
    start: end(a),
    end: end(b),
    waypoints: [],
    color: '#0f0',
  }));
};

/** A board `b` with these parts, and what is wired: `PB7` is a pad of it, `m:SDA` one of a part. */
function circuit(
  parts: Part[],
  wires: Array<[string, string]>,
  { kind = PILL, pins = {} }: { kind?: BoardKind; pins?: Record<string, PinState> } = {},
) {
  const built = buildNetlist(
    buildInputFromStore({
      components: parts,
      wires: wiring(wires),
      boards: [{ id: 'b', boardKind: kind, pinStates: pins }],
    }),
  );
  const netOf = (at: string) => built.pinNetMap.get(at.includes(':') ? at : `b:${at}`)!;
  return {
    ...built,
    netOf,
    volts: async (at: string) => (await runNetlist(built.netlist)).dcValue(`v(${netOf(at)})`),
  };
}

afterEach(() => {
  registerModulePulls('test-module', []);
  resetChipBackedPartsForTest();
  useSimulatorStore.setState({ wires: [], components: [] });
  useElectricalStore.getState().reset();
});

describe("a module's own pull-ups", () => {
  it.each([
    ['its 3.3 V', '3V3', 3.3],
    ['the 5 V it is fed with', '5V', 5],
  ])(
    'take an idle bus to %s, with a meter on it too',
    { timeout: 60_000 },
    async (_what, from, volts) => {
      const c = circuit([part('m', 'lcd1602-i2c'), meter], [...onBus(from), ...METER]);
      expect(await c.volts('PB7')).toBeCloseTo(volts, 2);
      expect(await c.volts('PB6')).toBeCloseTo(volts, 2);
      expect(c.sourcedNets.has(c.netOf('PB7'))).toBe(true);
      // No pull of the chip moves it.
      expect(c.netHold.get(c.netOf('PB7'))).toBe('firm');
    },
  );

  it(
    'are in parallel with those of the other modules, and with what is drawn',
    { timeout: 60_000 },
    async () => {
      const r = part('r', 'resistor', { value: '10k' });
      const down: Array<[string, string]> = [
        ['r:1', 'PB7'],
        ['r:2', 'GND'],
      ];
      const one = circuit([part('m', 'bmp280'), r], [...onBus(), ...down]);
      expect(await one.volts('PB7')).toBeCloseTo(3.3 / 2, 2);
      const two = circuit(
        [part('m', 'bmp280'), part('n', 'bmp280'), r],
        [...onBus(), ...onBus('3V3', 'n'), ...down],
      );
      expect(await two.volts('PB7')).toBeCloseTo((3.3 * 2) / 3, 2);
    },
  );

  it(
    'give way to a wire to ground and to a pin the sketch drives',
    { timeout: 60_000 },
    async () => {
      const short = circuit([part('m', 'bmp280')], [...onBus(), ['PB7', 'GND']]);
      expect(short.netOf('PB7')).toBe('0');
      expect(await short.volts('PB6')).toBeCloseTo(3.3, 2);
      const low = circuit([part('m', 'bmp280')], onBus(), {
        pins: { PB7: { type: 'digital', v: 0 } },
      });
      expect(await low.volts('PB7')).toBeLessThan(0.05);
    },
  );

  it('hold nothing on a module with no supply', () => {
    const c = circuit([part('m', 'bmp280')], onBus().slice(1));
    expect(c.netlist).not.toMatch(/_pull/);
    expect(c.sourcedNets.has(c.netOf('PB7'))).toBe(false);
  });

  it('are found by the pad that is wired: the 5V of a DS1307', { timeout: 60_000 }, async () => {
    const [, ...rest] = onBus();
    const c = circuit([part('m', 'ds1307'), meter], [['m:5V', '5V'], ...rest, ...METER]);
    expect(await c.volts('PB7')).toBeCloseTo(5, 2);
  });

  it(
    'have a pull-down beside them: the AD0 of a GY-521 reads LOW',
    { timeout: 60_000 },
    async () => {
      const c = circuit([part('m', 'mpu6050')], [...onBus(), ['m:AD0', 'PA0']]);
      expect(await c.volts('PA0')).toBeCloseTo(0, 3);
      expect(c.netHold.get(c.netOf('PA0'))).toBe('firm');
    },
  );
});

describe('who has them', () => {
  const custom = (chipJson: string) =>
    modulePulls({ metadataId: CUSTOM_CHIP_ID, properties: { chipJson } });

  it('a part that says so, and says it again', () => {
    registerModulePulls('test-module', [{ pad: 'DQ', pull: 'up', ohms: 4700 }]);
    expect(modulePulls({ metadataId: 'test-module' })).toEqual([
      { pad: 'DQ', pull: 'up', ohms: 4700 },
    ]);
    registerModulePulls('test-module', [{ pad: 'DQ', pull: 'down' }]);
    expect(modulePulls({ metadataId: 'test-module' })).toEqual([{ pad: 'DQ', pull: 'down' }]);
  });

  it('a custom chip, by its chip.json', { timeout: 60_000 }, async () => {
    const pulls = { DIO: 'up', CLK: 'sideways' };
    const chip = part('c', CUSTOM_CHIP_ID, {
      chipJson: JSON.stringify({ pins: ['VCC', 'GND', 'DIO', 'CLK'], pulls }),
    });
    const c = circuit(
      [chip, meter],
      [
        ['c:VCC', '3V3'],
        ['c:DIO', 'PB0'],
        ['c:CLK', 'PB1'],
        ['vm:V+', 'PB0'],
        ['vm:V-', 'GND'],
      ],
    );
    expect(await c.volts('PB0')).toBeCloseTo(3.3, 2);
    expect(c.netlist.match(/_pull/g)).toHaveLength(1);
    expect(custom('{ not json')).toEqual([]);
    expect(custom('')).toEqual([]);
  });

  it('a part on a chip model, by its pads', () => {
    recordChipBackedPart('test-chip', {
      wasmBase64: '',
      pins: ['data'],
      pinRename: { data: 'DIO' },
      outputs: [],
      pulls: { data: 'up' },
    });
    expect(modulePulls({ metadataId: 'test-chip' })).toEqual([{ pad: 'DIO', pull: 'up' }]);
    expect(modulePulls({ metadataId: 'led' })).toEqual([]);
  });
});

describe('the checks of what a pad takes', () => {
  // GPIO21 and GPIO22 take 3.6 V, and an LCD fed at 5 V has its bus at 5 V.
  const lcd = part('m', 'lcd1602-i2c');
  const bus: Array<[string, string]> = [
    ['m:VCC', 'VIN'],
    ['m:GND', 'GND'],
    ['m:SDA', '21'],
    ['m:SCL', '22'],
  ];
  const beforeRun = async (parts: Part[], wires: Array<[string, string]>) => {
    const boards = [{ id: 'b', boardKind: ESP32 }];
    const { snap, synthesizedPins } = buildPreflightSnapshot({
      components: parts,
      wires: wiring(wires),
      boards,
    });
    const { errors, warnings } = await verifyCircuit(buildInputFromStore(snap), {
      synthesizedPins,
    });
    return [...errors, ...warnings].map(
      (f) => f.message.match(/GPIO\d+ at \S+ V/)?.[0] ?? f.message,
    );
  };

  it('do not name the bus of an LCD fed at 5 V on an ESP32', { timeout: 60_000 }, async () => {
    expect(await beforeRun([lcd], bus)).toEqual([]);
    const c = circuit([lcd], bus, { kind: ESP32 });
    const nodeVoltages = { [c.netOf('21')]: await c.volts('21') };
    expect(nodeVoltages[c.netOf('21')]).toBeCloseTo(5, 2);
    expect(
      solvedGpioOverVoltages([{ id: 'b', boardKind: ESP32 }], nodeVoltages, c.pinNetMap, [lcd]),
    ).toEqual([]);
  });

  it('name a drawn resistor to 5 V on the same line', { timeout: 60_000 }, async () => {
    const r = part('r', 'resistor', { value: '1k' });
    const found = await beforeRun([lcd, r], [...bus, ['r:1', 'VIN'], ['r:2', '21']]);
    expect(found).toEqual(['GPIO21 at 5.0 V']);
  });
});

describe('the pads of the board', () => {
  it(
    'read an idle bus HIGH, a wire to ground LOW, and HIGH again without it',
    { timeout: 60_000 },
    async () => {
      const id = useSimulatorStore.getState().addBoard(PILL, 0, 0);
      const said: string[] = [];
      Object.assign(getBoardSimulator(id) as object, {
        setPinState: (pin: number, level: boolean) =>
          void said.push(`${pin} ${level ? 'high' : 'low'}`),
        releasePinState: (pin: number) => void said.push(`${pin} let go`),
      });
      const stop = connectDigitalInputsToMcu();
      const parts = [part('m', 'bmp280'), meter];
      const solve = async (more: Array<[string, string]> = []) => {
        const wires = wiring([...onBus(), ...METER, ...more], id);
        const built = buildNetlist(
          buildInputFromStore({
            components: parts,
            wires,
            boards: [{ id, boardKind: PILL, pinStates: {} }],
          }),
        );
        const { dcValue } = await runNetlist(built.netlist);
        useSimulatorStore.setState({ components: parts as never, wires });
        useElectricalStore.getState().setSolveResult({
          ...useElectricalStore.getState(),
          ...built,
          nodeVoltages: Object.fromEntries(built.nets.map((net) => [net, dcValue(`v(${net})`)])),
        });
        return said.splice(0);
      };
      // PB6 is line 22 of the chip, PB7 line 23.
      expect((await solve()).sort()).toEqual(['22 high', '23 high']);
      expect(await solve([['PB7', 'GND']])).toEqual(['23 low']);
      expect(await solve()).toEqual(['23 high']);
      stop();
      useSimulatorStore.getState().removeBoard(id);
    },
  );
});
