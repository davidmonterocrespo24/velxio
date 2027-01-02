/**
 * Connect every timer's output-compare units to their pins, the way
 * analogWrite() leaves TCCRnA (COMnA1/COMnB1, and COMnC1 on the Mega's 16-bit
 * timers). Tests that poke OCR registers directly need it: a duty only reaches
 * the pin while its compare unit is connected, and there is one only while the
 * timer runs, which the core's init() sees to: phase correct PWM to 255, over
 * 64. (Its Timer0 runs fast PWM, a duty of its own: avr-pwm-duty-by-mode.)
 */
const TCCR_A = [0x44, 0x80, 0xb0, 0x90, 0xa0, 0x120]; // timers 0..5 (3..5: ATmega2560), TCCRnB after each
/**
 * DDRA to DDRL of an ATmega2560, of which an ATmega328P has B, C and D. A
 * compare unit has its pin only while the pin is an output, and
 * pinMode(pin, OUTPUT) is the first thing analogWrite() does.
 */
const DDRS = [0x21, 0x24, 0x27, 0x2a, 0x2d, 0x30, 0x33, 0x101, 0x104, 0x107, 0x10a];

export function connectAllCompareOutputs(cpu: { data: Uint8Array }): void {
  for (const addr of DDRS) cpu.data[addr] = 0xff;
  for (const addr of TCCR_A) {
    cpu.data[addr] |= 0xa9; // COMnA1 | COMnB1 | COMnC1 | WGMn0
    cpu.data[addr + 1] |= addr === 0xb0 ? 4 : 3; // Timer2 has dividers of its own
  }
}

/**
 * The same for the ATtiny85, whose COM bits live elsewhere: COM0A1 | COM0B1 in
 * TCCR0A (0x4A), COM1A1 in TCCR1 (0x50) and COM1B1 in GTCCR (0x4C), which is
 * where ATTinyCore's analogWrite() sets them. Timer0 runs as above, and Timer1
 * in the PWM of both channels, as its init() leaves it. PB0 to PB4 are outputs
 * (DDRB, 0x37), as it makes the pin it writes.
 */
export function connectTiny85CompareOutputs(cpu: { data: Uint8Array }): void {
  cpu.data[0x37] |= 0x1f;
  cpu.data[0x4a] |= 0xa1;
  cpu.data[0x53] |= 3;
  cpu.data[0x50] |= 0xe3; // CTC1 | PWM1A | COM1A1, over 4
  cpu.data[0x4c] |= 0x60; // PWM1B | COM1B1
}
