/**
 * What the ATmega's receiver says of a damaged frame.
 *
 * FEn and UPEn in UCSRnA "are located in the receive buffer together with the
 * frame for which they indicate the error status", and are "valid until the
 * receive buffer (UDRn) is read" (ATmega328P datasheet DS40002061B, sections
 * 20.7.4 and 20.11.2). A sketch that waits for a break (a DMX or a LIN slave)
 * looks for FE beside a byte of zeros; HardwareSerial reads a byte with UPE and
 * throws it away. The registers are written here as Serial.begin writes them,
 * on a CPU whose sketch (avr-serial-no-begin) uses no USART.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';

const HEX = readFileSync(
  fileURLToPath(
    new URL('./fixtures/avr-serial-no-begin/avr-serial-no-begin.ino.hex', import.meta.url),
  ),
  'utf-8',
);

const [UCSR0A, UCSR0B, UCSR0C, UBRR0L, UDR0] = [0xc0, 0xc1, 0xc2, 0xc4, 0xc6];
const [RXC, FE, DOR, UPE, U2X] = [0x80, 0x10, 0x08, 0x04, 0x02];
const RXEN = 0x10;
const FLAGS = RXC | FE | DOR | UPE;
/** 9600 baud at 16 MHz with U2X. */
const UBRR = 207;

interface Cpu {
  cycles: number;
  data: Uint8Array;
  readData(address: number): number;
  writeData(address: number, value: number): void;
}

function receiver(ucsrc = 0x06) {
  const sim = new AVRSimulator(new PinManager());
  sim.loadHex(HEX);
  const cpu = (sim as unknown as { cpu: Cpu }).cpu;
  const port = sim.getBusBinding().uart![0]!;
  const run = (cycles: number) => {
    for (const end = cpu.cycles + cycles; cpu.cycles < end; ) sim.step();
  };
  run(16_000); // the core's init(), which leaves UCSR0B at 0
  cpu.writeData(UCSR0A, U2X);
  cpu.writeData(UCSR0C, ucsrc);
  cpu.writeData(UBRR0L, UBRR);
  cpu.writeData(UCSR0B, RXEN);
  const bits = 10 + (ucsrc & 0x20 ? 1 : 0);
  return {
    port,
    cpu,
    /** One character's time, and a little for the clock events. */
    character: () => run((UBRR + 1) * 8 * bits + 10),
    flags: () => cpu.readData(UCSR0A) & FLAGS,
    data: () => cpu.readData(UDR0),
  };
}

describe('the receiver of an ATmega', () => {
  it('has FE with a byte whose stop bit was low, until UDR is read', () => {
    const r = receiver();
    r.port.receiveDamaged!(0x00, { framing: true, parity: false });
    expect(r.flags()).toBe(0); // still on the wire
    r.character();
    expect(r.flags()).toBe(RXC | FE);
    r.cpu.writeData(UCSR0A, U2X); // as HardwareSerial does at each byte it sends
    expect(r.flags()).toBe(RXC | FE);
    expect(r.data()).toBe(0x00);
    expect(r.flags()).toBe(0);
  });

  it('has the flags of each byte with that byte', () => {
    const r = receiver();
    r.port.receive(0x41);
    r.port.receiveDamaged!(0x00, { framing: true, parity: false });
    r.port.receive(0x42);
    const got: Array<[number, number]> = [];
    for (let i = 0; i < 3; i++) {
      r.character();
      const flags = r.flags();
      got.push([r.data(), flags]);
    }
    expect(got).toEqual([
      [0x41, RXC],
      [0x00, RXC | FE],
      [0x42, RXC],
    ]);
  });

  it('has UPE for a wrong parity bit, with parity checking on (UPM = 10)', () => {
    for (const [ucsrc, flags] of [
      [0x26, RXC | UPE],
      [0x06, RXC],
    ]) {
      const r = receiver(ucsrc);
      r.port.receiveDamaged!(0x41, { framing: false, parity: true });
      r.character();
      expect(r.flags()).toBe(flags);
      expect(r.data()).toBe(0x41);
      expect(r.flags()).toBe(0);
    }
  });
});
