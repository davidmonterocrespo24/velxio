/**
 * A pad of a Pico that was an output once, on its circuit
 * (velxio/velxio-prod#634).
 *
 * With its driver off the pad is an input like any other: the netlist has no
 * source there, and the program reads what the circuit does to it.
 */
import { expect, it, vi } from 'vitest';
import type { RP2040Simulator } from '../simulation/RP2040Simulator';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import '../simulation/parts/ProtocolParts';
import { solvedLedBranch } from '../simulation/parts/ledBranch';
import { useElectricalStore } from '../store/useElectricalStore';
import { boardBench, type Part } from './helpers/boardBench';

const PAD = 0x4001c004 + 4 * 15;
const FUNCSEL = 0x40014004 + 8 * 15;
const SIO = 5;
const IN = 0xd0000004;
const OUT_SET = 0xd0000014;
const OE_SET = 0xd0000024;
const OE_CLR = 0xd0000028;
/** The input buffer on, with the pull-up and with no pull. */
const PULLED_UP = 0x48;
const FLOATING = 0x40;

/**
 * A Pico that waits (nop, b .-2), with `part` between GP15 and ground and the
 * pad driven HIGH. The test writes the registers, as a program would.
 */
async function pico(part: Part, [one, other]: [string, string]) {
  const bench = await boardBench(
    'raspberry-pi-pico',
    new Uint8Array([0x00, 0xbf, 0xfd, 0xe7]),
    [part],
    [
      [
        [part.id, one],
        ['board', 'GP15'],
      ],
      [
        [part.id, other],
        ['board', 'GND.1'],
      ],
    ],
  );
  const mcu = (bench.sim as RP2040Simulator).getMCU()!;
  const volts = () => {
    const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
    return nodeVoltages[pinNetMap.get('board:GP15')!];
  };
  mcu.writeUint32(OUT_SET, 1 << 15);
  mcu.writeUint32(OE_SET, 1 << 15);
  mcu.writeUint32(FUNCSEL, SIO);
  await bench.until(() => volts() > 3);
  return {
    bench,
    volts,
    level: () => (mcu.readUint32(IN) >>> 15) & 1,
    letGo(pad: number) {
      mcu.writeUint32(PAD, pad);
      mcu.writeUint32(OE_CLR, 1 << 15);
    },
    /** An output for some microseconds and an input again, as a scan takes a column. */
    takeForAMoment() {
      mcu.writeUint32(OE_SET, 1 << 15);
      mcu.writeUint32(OE_CLR, 1 << 15);
    },
  };
}

/** How many netlists the page has built, by its debug helper. */
const netlists = (): number => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return (globalThis as unknown as { __spiceDebug(): { rebuildCount: number } }).__spiceDebug()
    .rebuildCount;
};

it('reads the button on it', async () => {
  const button = { id: 'button', metadataId: 'pushbutton' };
  const { bench, level, letGo } = await pico(button, ['1.l', '2.l']);
  letGo(PULLED_UP);
  await bench.run(100);
  expect(level()).toBe(1);
  bench.set('button', { pressed: true });
  await bench.until(() => level() === 0);
  bench.set('button', { pressed: false });
  await bench.until(() => level() === 1);
});

it('has no source on it', async () => {
  const resistor = { id: 'r', metadataId: 'resistor', properties: { value: '10000' } };
  const { bench, volts, level, letGo } = await pico(resistor, ['1', '2']);
  letGo(FLOATING);
  await bench.until(() => volts() < 0.1);
  expect(level()).toBe(0);
});

it('taken for a moment and let go of again, it leaves the netlist that was loaded', async () => {
  // The netlist has a source for a pad that is driven and none for one that is
  // not: each of the two asked for another one, twelve times a second for a
  // sketch that scans a key matrix (velxio/velxio-prod#818).
  const resistor = { id: 'r', metadataId: 'resistor', properties: { value: '10000' } };
  const { bench, volts, letGo, takeForAMoment } = await pico(resistor, ['1', '2']);
  letGo(FLOATING);
  await bench.until(() => volts() < 0.1);
  await bench.run(100);
  const before = netlists();
  for (let scan = 0; scan < 5; scan++) {
    takeForAMoment();
    await bench.run(50);
  }
  expect(netlists() - before).toBe(0);
  expect(volts()).toBeLessThan(0.1);
});

it('driven for one frame of every six, the LED on it is seen each time', async () => {
  // A netlist that waited to see whether the pad stays driven had it in one
  // pulse of twenty (velxio/velxio-prod#818).
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench(
    'raspberry-pi-pico',
    new Uint8Array([0x00, 0xbf, 0xfd, 0xe7]),
    [
      { id: 'led', metadataId: 'led', properties: { color: 'red' } },
      { id: 'rl', metadataId: 'resistor', properties: { value: '220' } },
    ],
    [
      [
        ['board', 'GP15'],
        ['rl', '1'],
      ],
      [
        ['rl', '2'],
        ['led', 'A'],
      ],
      [
        ['led', 'C'],
        ['board', 'GND.1'],
      ],
    ],
  );
  const mcu = (bench.sim as RP2040Simulator).getMCU()!;
  mcu.writeUint32(PAD, FLOATING);
  mcu.writeUint32(OUT_SET, 1 << 15);
  mcu.writeUint32(FUNCSEL, SIO);
  await bench.run(300);
  const PULSES = 20;
  let seen = 0;
  for (let pulse = 0; pulse < PULSES; pulse++) {
    let lit = false;
    for (let frame = 0; frame < 6; frame++) {
      if (frame === 0) mcu.writeUint32(OE_SET, 1 << 15);
      if (frame === 1) mcu.writeUint32(OE_CLR, 1 << 15);
      await bench.run(16);
      const reading = solvedLedBranch('v_led_sense');
      if (reading.kind === 'lit' && reading.brightness > 0.05) lit = true;
    }
    if (lit) seen++;
  }
  expect(seen).toBeGreaterThanOrEqual(PULSES - 2);
}, 120_000);
