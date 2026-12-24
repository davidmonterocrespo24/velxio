/**
 * A servo follows the net of its signal wire: a pin of a board or an output of
 * a chip. On a net with neither it stands still, whatever the board does with
 * its Timer1 (velxio/velxio-prod#675). On the app's own store, engine, tracer
 * and solvers.
 */
import { describe, expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import { AVRSimulator } from '../simulation/AVRSimulator';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';
import '../simulation/parts/ComplexParts';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { boardBench, type End, type Part } from './helpers/boardBench';

/** 'board.9 servo.PWM' is a wire from pin 9 of the board to pin PWM of the servo. */
const wire = (ends: string): [End, End] => {
  const [a, b] = ends.split(' ').map((end): End => {
    const dot = end.indexOf('.');
    return [end.slice(0, dot), end.slice(dot + 1)];
  });
  return [a!, b!];
};

/** Timer1 gives D9 a pulse of 1472 us, which is 90 degrees, every 20 ms: fast PWM up to ICR1. */
const timer1 = avrProgram(`
  ldi r16, 0x02
  out 0x04, r16      ; DDRB: D9 is an output
  ldi r16, 0x9c
  sts 0x87, r16      ; ICR1 = 39999
  ldi r16, 0x3f
  sts 0x86, r16
  ldi r16, 0x0b
  sts 0x89, r16      ; OCR1A = 2943
  ldi r16, 0x7f
  sts 0x88, r16
  ldi r16, 0x82
  sts 0x80, r16      ; TCCR1A
  ldi r16, 0x1a
  sts 0x81, r16      ; TCCR1B: over 8
stop:
  rjmp stop
`);

/** The first output of a 74HC595 has the same pulse: DS is on D8, SHCP on D9 and STCP on D10. */
const shiftRegister = avrProgram(`
  ldi r16, 0x07
  out 0x04, r16      ; DDRB
again:
  ldi r17, 1
  rcall put
  ldi r24, 0x00      ; 5888 turns of 4 cycles
  ldi r25, 0x17
  rcall wait
  ldi r17, 0
  rcall put
  ldi r24, 0x20
  ldi r25, 0x4e
  rcall wait
  rjmp again
put:
  out 0x05, r17      ; DS, with both clocks low
  ori r17, 0x02
  out 0x05, r17
  ldi r17, 0x04
  out 0x05, r17
  ret
wait:
  sbiw r24, 1
  brne wait
  ret
`);

const supply = ['servo.V+ board.5V', 'servo.GND board.GND.1'];
const servo: Part = { id: 'servo', metadataId: 'servo' };
const resistor: Part = { id: 'r', metadataId: 'resistor', properties: { value: '1000' } };
const breadboard: Part = { id: 'bb', metadataId: 'breadboard' };

const angleOf = async (program: string, parts: Part[], wires: string[]) => {
  const bench = await boardBench(
    'arduino-uno',
    program,
    [servo, ...parts],
    [...supply, ...wires].map(wire),
  );
  await bench.run(200);
  return (bench.element('servo') as unknown as { angle?: number }).angle;
};

describe('a servo beside an Uno whose Timer1 makes servo pulses on D9', () => {
  it.each<[string, Part[], string[], number | undefined]>([
    ['turns on D9', [], ['servo.PWM board.9'], 90],
    [
      'turns on D9 over a breadboard and a resistor',
      [breadboard, resistor],
      ['servo.PWM bb.10t.a', 'bb.10t.c r.1', 'r.2 board.9'],
      90,
    ],
    ['stands still on D10', [], ['servo.PWM board.10'], undefined],
    [
      'stands still on a row of a breadboard that leads nowhere',
      [breadboard],
      ['servo.PWM bb.10t.a'],
      undefined,
    ],
    ['stands still behind a resistor that leads nowhere', [resistor], ['servo.PWM r.1'], undefined],
    ['stands still with no wire at all on its signal', [], [], undefined],
  ])('%s', { timeout: 60_000 }, async (_what, parts, wires, angle) => {
    expect(await angleOf(timer1, parts, wires)).toBe(angle);
  });
});

describe('a servo on an output of a chip', () => {
  const chip: Part = { id: 'chip', metadataId: '74hc595' };
  const wires = [
    'chip.DS board.8',
    'chip.SHCP board.9',
    'chip.STCP board.10',
    'chip.OE board.GND.2',
    'chip.MR board.5V',
    'chip.VCC board.5V',
    'chip.GND board.GND.3',
  ];

  it(
    'turns with the one of a 74HC595 that has the pulse, and with no other',
    { timeout: 60_000 },
    async () => {
      expect(await angleOf(shiftRegister, [chip], [...wires, 'servo.PWM chip.Q0'])).toBe(90);
      expect(await angleOf(shiftRegister, [chip], [...wires, 'servo.PWM chip.Q3'])).toBeUndefined();
    },
  );

  // Each with how some microseconds pass on its clock.
  const boards = {
    uno(pins: PinManager) {
      const sim = new AVRSimulator(pins, 'uno');
      sim.loadHex(':00000001FF\n');
      const { cpu } = sim as unknown as { cpu: { cycles: number } };
      return { sim, pass: (us: number) => void (cpu.cycles += us * 16) };
    },
    pico(pins: PinManager) {
      const sim = new RP2040Simulator(pins);
      sim.loadBinary(btoa('\0'.repeat(1024)));
      const clock = sim.getMCU()!.clock as unknown as { tick(nanos: number): void };
      return { sim, pass: (us: number) => clock.tick(us * 1000) };
    },
  };

  it.each(['uno', 'pico'] as const)(
    'takes its edges, and the PWM that a PCA9685 tells as a duty, beside a board: %s',
    (board) => {
      const pins = new PinManager();
      const { sim, pass } = boards[board](pins);
      const output = syntheticChipPin('chip', 'P1');
      const horn: { angle?: number } = {};
      PartSimulationRegistry.get('servo')!.attachEvents!(
        horn as unknown as HTMLElement,
        sim as never,
        (name) => (name === 'PWM' ? output : null),
        'servo',
      );
      pins.triggerPinChange(output, true);
      pass(1472);
      pins.triggerPinChange(output, false);
      expect(horn.angle).toBe(90);
      pins.updatePwm(output, 544 / 20_000);
      expect(horn.angle).toBe(0);
    },
  );
});
