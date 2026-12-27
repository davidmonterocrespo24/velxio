/**
 * The ATmega's TWI as an I2C slave against the shared slave-port suite: avr8js
 * behind AVRSimulator, with the Uno build of fixtures/i2c_slave_responder.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { AVRSimulator } from '../../simulation/AVRSimulator';
import { defineI2cPeripheralConformance } from '../../simulation/buses/conformance/i2cPeripheralConformance';
import { PinManager } from '../../simulation/PinManager';

const hex = readFileSync(
  fileURLToPath(new URL('../fixtures/i2c_slave_responder/i2c_slave_responder.ino.hex', import.meta.url)),
  'utf-8',
);

defineI2cPeripheralConformance('ATmega328P', async () => {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(hex);
  let text = '';
  sim.onSerialData = (ch: string) => {
    text += ch;
  };
  const cycles = () => (sim as unknown as { cpu: { cycles: number } }).cpu.cycles;
  return {
    binding: () => sim.getBusBinding(),
    pins: { sda: 18, scl: 19 }, // A4, A5
    // The store's Run starts the frame loop, which run() stands in for, and
    // its Stop is a reset: the next Run boots from setup().
    start: async () => {},
    run: async (ms) => {
      const end = cycles() + ms * 16_000;
      while (cycles() < end) sim.step();
    },
    stop: async () => sim.reset(),
    text: () => text,
  };
});
