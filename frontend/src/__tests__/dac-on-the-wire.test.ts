/**
 * What is on a wire with an analog output of another board: an ADC, a digital
 * input and a custom chip's analog pin. They read the circuit, on the app's own
 * store, connectors and solver; the engine that has the DAC is not in this
 * tree, and its bridge says here what it would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import '../simulation/parts/ProtocolParts';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';
import { getBoardPinManager, getEsp32Bridge, useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { boardBench, type BoardBench, type End, type Part } from './helpers/boardBench';
import { assembleWat } from './helpers/wat';

const send = (register: string, n: number) => `
wait${n}:
  lds r16, 0xC0      ; UCSR0A
  sbrs r16, 5        ; until the data register is empty
  rjmp wait${n}
  sts 0xC6, ${register}
`;
/** Sends A0 in 8 bits, a nibble to a character from '@' on, and D2 as '0' or '1', over and over. */
const UNO = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter is on
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: against AVCC, left adjusted, channel 0
loop:
  ldi r16, 0xC7
  sts 0x7A, r16      ; ADCSRA: start one
converting:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp converting
  lds r17, 0x79      ; ADCH
  in r18, 0x09       ; PIND
  mov r19, r17
  swap r19
  andi r19, 15
  ori r19, 0x40
  andi r17, 15
  ori r17, 0x40
  lsr r18
  lsr r18
  andi r18, 1
  ori r18, 0x30
  ${send('r19', 1)}
  ${send('r17', 2)}
  ${send('r18', 3)}
  rjmp loop
`);

/** A chip with one analog pin, AIN, and what it reads there. */
const METER = assembleWat(`(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $register (param i32 i32) (result i32)))
  (import "env" "vx_pin_read_analog" (func $read (param i32) (result f64)))
  (global $ain (mut i32) (i32.const 0))
  (data (i32.const 64) "AIN\\00")
  (func (export "volts") (result f64) (call $read (global.get $ain)))
  (func (export "chip_setup") (global.set $ain (call $register (i32.const 64) (i32.const 2)))))`);

const PIN = 25;
const dac = () => getEsp32Bridge('dac')!;
const out = (volts: number | null) => dac().onPinDac!({ gpio: PIN, volts, buffered: true });
const OUT: End = ['dac', '25'];
const wires: Array<[End, End]> = [
  [OUT, ['board', 'A0']],
  [OUT, ['board', '2']],
  [OUT, ['meter', 'AIN']],
  [OUT, ['r', '1']],
  [
    ['r', '2'],
    ['dac', 'GND'],
  ],
  [
    ['dac', 'GND'],
    ['board', 'GND'],
  ],
];
/** 100 k to ground: what the wire is at with nobody on it. */
const parts: Part[] = [
  { id: 'r', metadataId: 'resistor', properties: { value: '100000' } },
  { id: 'meter', metadataId: 'custom-chip-meter' },
];

/** What the Uno last sent: the volts at A0, to 20 mV, and D2. */
function reads(bench: BoardBench): { a0: number; d2: boolean } {
  const [last] = [...bench.text.slice(-12).matchAll(/([@-O])([@-O])([01])/g)].slice(-1);
  if (!last) return { a0: NaN, d2: false };
  const code = ((last[1]!.charCodeAt(0) & 15) << 4) | (last[2]!.charCodeAt(0) & 15);
  return { a0: ((code + 0.5) / 256) * 5, d2: last[3] === '1' };
}
const at = (bench: BoardBench, volts: number) =>
  bench.until(() => Math.abs(reads(bench).a0 - volts) < 0.03, 3000);

describe("a voltage of a board's DAC on a wire to other things", () => {
  beforeEach(() => useSimulatorStore.getState().addBoard('esp32' as never, 0, 0, 'dac'));
  afterEach(() => useSimulatorStore.getState().removeBoard('dac'));

  it('is at the ADC, the digital input and the chip that read it, until the DAC lets go', async () => {
    const bench = await boardBench('arduino-uno', UNO, parts, wires);
    const meter = await ChipInstance.create({
      wasm: METER,
      componentId: 'meter',
      pinManager: new PinManager(),
      wires: new Map(),
    });
    meter.start();
    const metered = () => (meter.exports.volts as () => number)();
    await at(bench, 0);

    // An input of an Uno is HIGH from 2.6 V and LOW again at 2.1 V.
    for (const [volts, d2] of [
      [1.2, false],
      [2.4, false],
      [3.1, true],
      [2.4, true],
      [0.8, false],
    ] as const) {
      out(volts);
      await at(bench, volts);
      expect(metered(), `${volts}`).toBeCloseTo(volts, 2);
      await bench.until(() => reads(bench).d2 === d2);
    }

    out(null);
    await at(bench, 0);
    expect(metered()).toBeCloseTo(0, 2);
    meter.dispose();
  }, 60_000);

  it('gives a digital input every edge of a wave, by the levels of that input', async () => {
    const bench = await boardBench('arduino-uno', UNO, parts, wires);
    await at(bench, 0);
    const d2: boolean[] = [];
    getBoardPinManager('board')!.onPinChange(2, (_pin, state) => void d2.push(state));
    // An Uno reads 2.4 V as what it read before, where the board with the DAC would have a
    // HIGH. That one turns its output off for a moment each time that it writes it.
    for (let i = 0; i < 10; i++) {
      for (const volts of [3.2, 2.4, 1, 2.4, 3, 0.3]) {
        out(null);
        out(volts);
      }
      await bench.run(5);
    }
    expect(d2).toEqual(Array.from({ length: 40 }, (_, i) => i % 2 === 0));
  }, 60_000);

  it("is gone with Stop and with Reset, and is the digital output's when the pin becomes one", async () => {
    const bench = await boardBench('arduino-uno', UNO, parts, wires);
    for (const over of [
      () => useSimulatorStore.getState().stopBoard('dac'),
      () => useSimulatorStore.getState().resetBoard('dac'),
    ]) {
      out(2);
      await at(bench, 2);
      over();
      await at(bench, 0);
    }
    out(1);
    await at(bench, 1);
    // pinMode(25, OUTPUT); digitalWrite(25, HIGH), with the DAC still on behind it.
    dac().onPinDir!(PIN, 1);
    dac().onPinChange!(PIN, true);
    await at(bench, 3.3);
    dac().onPinChange!(PIN, false);
    await at(bench, 0);
    // An input again: the DAC has the pad to itself.
    dac().onPinDir!(PIN, 0);
    await at(bench, 1);
    // A reset of an ESP32 board lets go of a digital output at once too.
    out(null);
    dac().onPinDir!(PIN, 1);
    dac().onPinChange!(PIN, true);
    await at(bench, 3.3);
    useSimulatorStore.getState().resetBoard('dac');
    await at(bench, 0);
  }, 60_000);

  it('a wave of it is a few states of the circuit with its mean, and one of its voltages to who samples it', async () => {
    const bench = await boardBench('arduino-uno', UNO, parts, wires);
    out(1);
    await at(bench, 1);
    const windows: Array<{ states: number; mean: number; sampled: number }> = [];
    const stop = useElectricalStore.subscribe(({ window, pinNetMap, nodeVoltages }, prev) => {
      if (!window || window === prev.window) return;
      const net = pinNetMap.get('dac:25')!;
      const mean = window.states.reduce((sum, s) => sum + s.weight * s.nodeVoltages[net]!, 0);
      windows.push({ states: window.states.length, mean, sampled: nodeVoltages[net]! });
    });
    // 100 Hz from 0.5 V to 2.5 V, a value in each tenth of a millisecond of a frame, for half a second.
    const wave = Array.from({ length: 100 }, (_, n) => 1.5 + Math.sin((2 * Math.PI * n) / 100));
    for (let frame = 0; frame < 30; frame++) {
      for (let n = 0; n < 160; n++) out(wave[(frame * 160 + n) % 100]!);
      await bench.run(16);
    }
    stop();
    const waves = windows.filter(({ states }) => states > 1).slice(1);
    expect(waves.length).toBeGreaterThan(3);
    expect(Math.max(...waves.map(({ states }) => states))).toBeLessThanOrEqual(5);
    expect(waves.reduce((sum, w) => sum + w.mean, 0) / waves.length).toBeCloseTo(1.5, 0);
    for (const { sampled } of waves)
      expect(Math.min(...wave.map((v) => Math.abs(v - sampled)))).toBeLessThan(2e-4);
    out(2.2);
    await at(bench, 2.2);
  }, 60_000);

  it('charges a capacitor behind a resistor as time goes by', async () => {
    const bench = await boardBench(
      'arduino-uno',
      UNO,
      [
        { id: 'r', metadataId: 'resistor', properties: { value: '10000' } },
        { id: 'c', metadataId: 'capacitor', properties: { value: '20u' } },
      ],
      [
        [OUT, ['r', '1']],
        [
          ['r', '2'],
          ['c', '1'],
        ],
        [
          ['r', '2'],
          ['board', 'A0'],
        ],
        [
          ['c', '2'],
          ['dac', 'GND'],
        ],
        [
          ['dac', 'GND'],
          ['board', 'GND'],
        ],
      ],
    );
    out(0.2);
    await at(bench, 0.2);
    // 0.2 s for 63 % of the way.
    out(3);
    const seen = new Set<number>();
    await bench.until(() => {
      seen.add(reads(bench).a0);
      return reads(bench).a0 > 2.9;
    }, 5000);
    expect([...seen].filter((v) => v > 0.4 && v < 2.7).length).toBeGreaterThan(3);
  }, 60_000);

  it("a wire to the chip's own ADC is a net before the program runs, with no part on the canvas", async () => {
    const followed: string[] = [];
    Object.assign(dac(), {
      analogOutputs: [PIN],
      followAdc: (channel: number, gpio: number) => followed.push(`${channel} ${gpio}`) > 0,
    });
    await boardBench('arduino-uno', UNO, [], [[OUT, ['dac', '34']]]);
    // GPIO34 is ADC1's channel 6; GPIO25 is ADC2's channel 8.
    await vi.waitUntil(() => followed.includes('6 25') && followed.includes('18 25'), {
      timeout: 10_000,
    });
  }, 60_000);
});
