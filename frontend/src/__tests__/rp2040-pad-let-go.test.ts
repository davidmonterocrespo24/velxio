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
  };
}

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
