/**
 * registerSupplySource: a part a private build ships is a power source to the
 * circuit check's graph rules, with the positive pins and the voltage its
 * reader takes from the part's properties, as a battery is: a board supply
 * pin over its rating, a source with no return path. An id nobody registered
 * is no source to them, as before, even when it emits a voltage source.
 */
import { describe, it, expect } from 'vitest';
import { isSupplySourceId, registerSupplySource, verifyCircuit } from '../simulation/verify/circuitVerifier';
import { registerSpiceMapper, type Mapper } from '../simulation/spice/componentToSpice';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import type { BuildNetlistInput } from '../simulation/spice/types';

/** A cell whose voltage is a property ('+' / '−', like battery-9v). */
const cellMapper: Mapper = (comp, netLookup) => {
  const pos = netLookup('+');
  const neg = netLookup('−');
  if (!pos || !neg) return null;
  return {
    cards: [
      `V_${comp.id} ${pos} ${comp.id}_int DC ${parseValueWithUnits(comp.properties.voltage, 3.7)}`,
      `R_${comp.id}_esr ${comp.id}_int ${neg} 0.1`,
    ],
    modelsUsed: new Set(),
    supplies: [pos],
  };
};
const CELL = 'test-registered-supply';
const UNREGISTERED = 'test-unregistered-supply';
registerSpiceMapper(CELL, cellMapper);
registerSpiceMapper(UNREGISTERED, cellMapper);
registerSupplySource(CELL, (comp) => ({
  posPins: ['+'],
  volts: parseValueWithUnits(comp.properties.voltage, 3.7),
}));

/** A converter's output (OUT+ / OUT-): its return pin is not named as a
 *  battery's, so it says which one it is. */
const outputMapper: Mapper = (comp, netLookup) => {
  const pos = netLookup('OUT+');
  const neg = netLookup('OUT-');
  if (!pos || !neg) return null;
  return {
    cards: [
      `V_${comp.id} ${pos} ${comp.id}_int DC 5`,
      `R_${comp.id}_out ${comp.id}_int ${neg} 0.05`,
    ],
    modelsUsed: new Set(),
    supplies: [pos],
  };
};
const OUTPUT = 'test-registered-output';
const OUTPUT_NO_NEG = 'test-registered-output-no-neg';
registerSpiceMapper(OUTPUT, outputMapper);
registerSpiceMapper(OUTPUT_NO_NEG, outputMapper);
registerSupplySource(OUTPUT, () => ({ posPins: ['OUT+'], negPins: ['OUT-'], volts: 5 }));
registerSupplySource(OUTPUT_NO_NEG, () => ({ posPins: ['OUT+'], volts: 5 }));

type Part = BuildNetlistInput['components'][number];
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  properties,
});

function w(
  id: string,
  from: [string, string],
  to: [string, string],
): BuildNetlistInput['wires'][number] {
  return {
    id,
    start: { componentId: from[0], pinName: from[1] },
    end: { componentId: to[0], pinName: to[1] },
  };
}

const esp32: BuildNetlistInput['boards'][number] = {
  id: 'esp32',
  boardKind: 'esp32',
  vcc: 3.3,
  pins: {},
  groundPinNames: ['GND', 'GND.1', 'GND.2'],
  vccPinNames: ['3V3', 'VIN', '5V'],
};

/** The cell's + on an ESP32's VIN (6 V maximum), its − on GND. */
function onVin(metadataId: string, voltage: string): BuildNetlistInput {
  return {
    components: [part('bat', metadataId, { voltage })],
    wires: [w('w1', ['bat', '+'], ['esp32', 'VIN']), w('w2', ['esp32', 'GND'], ['bat', '−'])],
    boards: [esp32],
    analysis: { kind: 'op' },
  };
}

const overVoltage = (r: Awaited<ReturnType<typeof verifyCircuit>>) =>
  r.warnings.find((x) => x.code === 'over-voltage' && x.componentId === 'esp32');
const noReturn = (r: Awaited<ReturnType<typeof verifyCircuit>>, id: string) =>
  r.warnings.find((x) => x.code === 'no-return-path' && x.componentId === id);

describe('registerSupplySource: a board supply pin over its rating', () => {
  it('a registered 12 V cell on VIN is named, with its voltage', { timeout: 30_000 }, async () => {
    const ov = overVoltage(await verifyCircuit(onVin(CELL, '12V')));
    expect(ov, 'over-voltage on the ESP32').toBeDefined();
    expect(ov!.metric).toBe(12);
    expect(ov!.message).toContain('12.0 V');
  });

  it(
    'the voltage is the property: the same cell at 5 V is within VIN',
    { timeout: 30_000 },
    async () => {
      expect(overVoltage(await verifyCircuit(onVin(CELL, '5')))).toBeUndefined();
    },
  );

  it(
    'the same 12 V source unregistered is not read as one, as before',
    { timeout: 30_000 },
    async () => {
      expect(overVoltage(await verifyCircuit(onVin(UNREGISTERED, '12V')))).toBeUndefined();
    },
  );
});

describe('registerSupplySource: a source needs its return path', () => {
  const halfWired = (metadataId: string): BuildNetlistInput => ({
    components: [
      part('bat', metadataId, { voltage: '9' }),
      part('r1', 'resistor', { value: '1k' }),
    ],
    wires: [w('w1', ['bat', '+'], ['r1', '1'])],
    boards: [],
    analysis: { kind: 'op' },
  });

  it('a registered cell with only + wired has no return path', { timeout: 30_000 }, async () => {
    const finding = noReturn(await verifyCircuit(halfWired(CELL)), 'bat');
    expect(finding).toBeDefined();
    expect(finding!.message).toContain('positive (+)');
  });

  it('an unregistered one is no source to the rule', { timeout: 30_000 }, async () => {
    expect(noReturn(await verifyCircuit(halfWired(UNREGISTERED)), 'bat')).toBeUndefined();
  });

  const closedLoop = (metadataId: string): BuildNetlistInput => ({
    components: [part('out', metadataId), part('r1', 'resistor', { value: '1k' })],
    wires: [w('w1', ['out', 'OUT+'], ['r1', '1']), w('w2', ['r1', '2'], ['out', 'OUT-'])],
    boards: [],
    analysis: { kind: 'op' },
  });

  it(
    'negPins names the return pin of an output whose pins are not + and −',
    { timeout: 30_000 },
    async () => {
      expect(noReturn(await verifyCircuit(closedLoop(OUTPUT)), 'out')).toBeUndefined();
      // Without it, OUT- is not a return pin and the closed loop reads as open.
      expect(noReturn(await verifyCircuit(closedLoop(OUTPUT_NO_NEG)), 'out')?.message).toContain(
        'positive (+)',
      );
    },
  );
});

describe('registerSupplySource: Rule 1 reads the current of a registered source', () => {
  /** The source's + wired straight onto its own − (a pack shorted by a wire). */
  const shorted = (metadataId: string, voltage = '9'): BuildNetlistInput => ({
    components: [part('bat', metadataId, { voltage })],
    wires: [w('w1', ['bat', '+'], ['bat', '−'])],
    boards: [],
    analysis: { kind: 'op' },
  });
  const shortOf = (r: Awaited<ReturnType<typeof verifyCircuit>>, id: string) =>
    r.errors.find((x) => x.code === 'short-circuit' && x.componentId === id);

  it('a registered pack shorted is a short circuit, as a 9 V battery is', { timeout: 30_000 }, async () => {
    const battery = shortOf(await verifyCircuit(shorted('battery-9v')), 'bat');
    expect(battery, 'the built-in battery, the reference').toBeDefined();
    const pack = shortOf(await verifyCircuit(shorted(CELL)), 'bat');
    expect(pack, 'the registered pack').toBeDefined();
    // 9 V behind the mapper's 0.1 ohm: 90 A.
    expect(pack!.metric).toBeGreaterThan(80);
    expect(pack!.message).toContain(`${CELL} bat`);
  });

  it('an unregistered part with the same cards is not read, as before', { timeout: 30_000 }, async () => {
    expect(shortOf(await verifyCircuit(shorted(UNREGISTERED)), 'bat')).toBeUndefined();
  });

  it('isSupplySourceId knows the built-in kinds and the registered ids', () => {
    expect(isSupplySourceId('battery-9v')).toBe(true);
    expect(isSupplySourceId('power-supply')).toBe(true);
    expect(isSupplySourceId('signal-generator')).toBe(true);
    expect(isSupplySourceId(CELL)).toBe(true);
    expect(isSupplySourceId(UNREGISTERED)).toBe(false);
    expect(isSupplySourceId('resistor')).toBe(false);
    // An inherited key is no registration.
    expect(isSupplySourceId('toString')).toBe(false);
  });

  // A registered source that moves on its own: a 10 V-peak sine, 0 V at
  // t = 0, so the operating point sees no current at all. Over the window it
  // drives 7.07 V RMS into 10 ohm: 0.70 A RMS, over the 0.5 A threshold.
  const SINE = 'test-registered-sine-source';
  registerSpiceMapper(SINE, (comp, netLookup) => {
    const pos = netLookup('+');
    const neg = netLookup('−');
    if (!pos || !neg) return null;
    return {
      cards: [`V_${comp.id} ${pos} ${comp.id}_int SIN(0 10 50)`, `R_${comp.id}_esr ${comp.id}_int ${neg} 0.1`],
      modelsUsed: new Set(),
      supplies: [pos],
    };
  });
  registerSupplySource(SINE, () => ({ posPins: ['+'], volts: 10 }));

  it(
    'the window of a moving circuit gives a registered source its RMS current',
    { timeout: 60_000 },
    async () => {
      const input: BuildNetlistInput = {
        components: [part('ac', SINE), part('r1', 'resistor', { value: '10' })],
        wires: [w('w1', ['ac', '+'], ['r1', '1']), w('w2', ['r1', '2'], ['ac', '−'])],
        boards: [],
        analysis: { kind: 'tran', step: '1.000e-4', stop: '8.000e-2', period: 0.02, timeVarying: true },
      };
      const finding = shortOf(await verifyCircuit(input), 'ac');
      expect(finding, 'short circuit read over the window').toBeDefined();
      expect(finding!.message).toContain('RMS');
      expect(finding!.metric).toBeGreaterThan(0.65);
      expect(finding!.metric).toBeLessThan(0.75);
    },
  );
});

describe('registerSupplySource: a rated current (limitAmps) for Rule 1', () => {
  // A pack rated for 3 A: 12 V behind the mapper's 0.1 ohm ESR.
  const RATED = 'test-registered-rated-pack';
  registerSpiceMapper(RATED, cellMapper);
  registerSupplySource(RATED, (comp) => ({
    posPins: ['+'],
    volts: parseValueWithUnits(comp.properties.voltage, 12),
    limitAmps: 3,
  }));

  /** The pack across a load of `ohms`: 12 V / (ohms + 0.1). */
  const loaded = (metadataId: string, ohms: string): BuildNetlistInput => ({
    components: [part('bat', metadataId, { voltage: '12' }), part('r1', 'resistor', { value: ohms })],
    wires: [w('w1', ['bat', '+'], ['r1', '1']), w('w2', ['r1', '2'], ['bat', '−'])],
    boards: [],
    analysis: { kind: 'op' },
  });
  const rule1 = (r: Awaited<ReturnType<typeof verifyCircuit>>) =>
    r.errors.filter((x) => (x.code === 'short-circuit' || x.code === 'source-overload') && x.componentId === 'bat');

  it('a normal 1 A load is no short circuit for a pack rated for 3 A', { timeout: 30_000 }, async () => {
    // 12 V into 11.9 ohm: 1.0 A.
    expect(rule1(await verifyCircuit(loaded(RATED, '11.9')))).toEqual([]);
  });

  it('4 A from it is an overload of its rating, not a short circuit', { timeout: 30_000 }, async () => {
    // 12 V into 2.9 ohm: 4.0 A.
    const found = rule1(await verifyCircuit(loaded(RATED, '2.9')));
    expect(found.map((f) => f.code)).toEqual(['source-overload']);
    expect(found[0]!.metric).toBeGreaterThan(3.9);
    expect(found[0]!.metric).toBeLessThan(4.1);
    expect(found[0]!.message).toContain('3.00 A it is rated for');
    expect(found[0]!.message).not.toContain('—');
  });

  it('without limitAmps the fixed 0.5 A threshold holds, as before: 1 A is a possible short', { timeout: 30_000 }, async () => {
    const found = rule1(await verifyCircuit(loaded(CELL, '11.9')));
    expect(found.map((f) => f.code)).toEqual(['short-circuit']);
    expect(found[0]!.message).toContain('threshold 500.0 mA');
  });
});

describe('registerSupplySource: the reader sees which pins of the part are wired', () => {
  // A converter module: 5 V on OUT+ / OUT- while something feeds IN+ / IN-.
  // Its reader says so from the wiring it is given; with nothing on its input
  // its output is no source, and the load on it is reported as unpowered.
  const CONVERTER = 'test-registered-converter';
  registerSpiceMapper(CONVERTER, (comp, netLookup) => {
    const pos = netLookup('OUT+');
    const neg = netLookup('OUT-');
    if (!pos || !neg) return null;
    return {
      cards: [`V_${comp.id} ${pos} ${comp.id}_int DC 5`, `R_${comp.id}_out ${comp.id}_int ${neg} 0.05`],
      modelsUsed: new Set(),
      supplies: [pos],
    };
  });
  const seen: string[][] = [];
  registerSupplySource(CONVERTER, (_comp, ctx) => {
    seen.push([...ctx.wiredPins].sort());
    return ctx.wiredPins.has('IN+') && ctx.wiredPins.has('IN-')
      ? { posPins: ['OUT+'], negPins: ['OUT-'], volts: 5 }
      : null;
  });

  const load: BuildNetlistInput['wires'] = [
    w('o1', ['conv', 'OUT+'], ['r1', '1']),
    w('o2', ['r1', '2'], ['conv', 'OUT-']),
  ];
  const unpoweredLoad = (r: Awaited<ReturnType<typeof verifyCircuit>>) =>
    r.warnings.find((x) => x.code === 'unpowered-net' && x.message.includes('resistor r1'));

  it(
    'a converter with nothing on its input powers nothing: its load is unpowered',
    { timeout: 30_000 },
    async () => {
      seen.length = 0;
      const r = await verifyCircuit({
        components: [part('conv', CONVERTER), part('r1', 'resistor', { value: '1k' })],
        wires: load,
        boards: [],
        analysis: { kind: 'op' },
      });
      expect(seen[0], 'the reader is given the wired pins').toEqual(['OUT+', 'OUT-']);
      expect(unpoweredLoad(r), 'r1 reported as unpowered').toBeDefined();
    },
  );

  it('fed from a battery, the same converter powers its load', { timeout: 30_000 }, async () => {
    seen.length = 0;
    const r = await verifyCircuit({
      components: [
        part('bat', 'battery-9v'),
        part('conv', CONVERTER),
        part('r1', 'resistor', { value: '1k' }),
      ],
      wires: [w('i1', ['bat', '+'], ['conv', 'IN+']), w('i2', ['conv', 'IN-'], ['bat', '−']), ...load],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(seen[0]).toEqual(['IN+', 'IN-', 'OUT+', 'OUT-']);
    expect(unpoweredLoad(r)).toBeUndefined();
    expect(noReturn(r, 'conv')).toBeUndefined();
  });
});
