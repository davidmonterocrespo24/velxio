/**
 * An interrupt flag is cleared by writing a one to it, and only that one goes
 * (velxio/velxio-prod#551).
 *
 * On these chips SBI and CBI "will only operate on the specified bit, and can
 * therefore be used on registers containing such Status Flags" (ATmega328P
 * datasheet DS40002061B, section 8.5; ATmega2560, 8.4; ATtiny85, 5.4), and
 * `TIFR1 |= _BV(OCF1A)` compiles to an SBI. With two bits it is IN, ORI and
 * OUT, which writes back every one it has read, and clears them all. What is
 * not a flag reads as 0.
 */
import { describe, it, expect } from 'vitest';
import { avrBench } from './helpers/avrBench';

const SPIN = 'spin:\n rjmp spin';

/** The I/O address of TIFRn, and the data addresses of the timer's TCCRnB, OCRnA and OCRnB. */
type Timer = { n: number; tifr: number; tccrb: number; ocrA: number; ocrB: number; wide: boolean };
const eightBit = (n: number, tifr: number, tccrb: number): Timer => ({
  n,
  tifr,
  tccrb,
  ocrA: tccrb + 2,
  ocrB: tccrb + 3,
  wide: false,
});
const sixteenBit = (n: number, tifr: number, tccrb: number): Timer => ({
  n,
  tifr,
  tccrb,
  ocrA: tccrb + 7,
  ocrB: tccrb + 9,
  wide: true,
});
const UNO = [eightBit(0, 0x15, 0x45), sixteenBit(1, 0x16, 0x81), eightBit(2, 0x17, 0xb1)];
const MEGA = [
  ...UNO,
  sixteenBit(3, 0x18, 0x91),
  sixteenBit(4, 0x19, 0xa1),
  sixteenBit(5, 0x1a, 0x121),
];

/** Runs a timer once round, until TOVn; it leaves every flag of the timer set, and stops it. */
const onceRound = ({ tifr, tccrb, ocrA, ocrB, wide }: Timer): string => `
  ${wide ? `sts ${ocrA + 1}, r1` : ''}
  ldi r16, 100
  sts ${ocrA}, r16
  ${wide ? `sts ${ocrB + 1}, r1` : ''}
  ldi r16, 200
  sts ${ocrB}, r16
  ldi r16, 0xff
  out ${tifr}, r16
  ldi r16, 1
  sts ${tccrb}, r16
round:
  sbis ${tifr}, 0
  rjmp round
  sts ${tccrb}, r1
`;

describe('flags cleared by writing a one (velxio/velxio-prod#551)', () => {
  for (const [variant, timers] of [
    ['uno', UNO],
    ['mega', MEGA],
  ] as const) {
    it(`TIFR0 to TIFR${timers.length - 1} of the ${variant}: SBI clears its flag, CBI none, and OUT every one it writes`, () => {
      for (const timer of timers) {
        const b = avrBench(
          `
          ${onceRound(timer)}
          in r17, ${timer.tifr}
          sbi ${timer.tifr}, 1     ; TIFRn |= _BV(OCFnA)
          in r18, ${timer.tifr}
          cbi ${timer.tifr}, 0     ; TIFRn &= ~_BV(TOVn)
          in r19, ${timer.tifr}
          ldi r16, 0x05
          out ${timer.tifr}, r16   ; TIFRn = _BV(OCFnB) | _BV(TOVn)
          in r20, ${timer.tifr}
          ${SPIN}`,
          variant,
        );
        b.run(70_000);
        // OCRnC, which nobody has written, matches the counter as it comes round to 0.
        const c = variant === 'mega' && timer.wide ? 0x08 : 0;
        expect([...b.cpu().data.slice(17, 21)], `Timer${timer.n}`).toEqual([
          0x07 | c,
          0x05 | c,
          0x05 | c,
          c,
        ]);
      }
    });
  }

  it('an overflow that waits is served after another flag is cleared, and that one is not', () => {
    const b = avrBench(`
      rjmp main
      _LOC 0x2c            ; TIMER1_COMPA
      inc r20
      reti
      _LOC 0x34            ; TIMER1_OVF
      inc r21
      reti
      _LOC 0x80
    main:
      ldi r16, 0x03
      sts 0x6f, r16        ; TIMSK1 = OCIE1A | TOIE1
      ${onceRound(UNO[1])}
      sbi 0x16, 1
      sei
      ${SPIN}
    `);
    b.run(70_000);
    expect([...b.cpu().data.slice(20, 22)]).toEqual([0, 1]);
  });

  it('EIFR and PCIFR: SBI takes back one of two that wait', () => {
    // INT0 and INT1; a pin of PCINT0's group and one of PCINT2's.
    for (const [variant, ints, changes] of [
      ['uno', [2, 3], [8, 7]],
      ['mega', [21, 20], [53, 62]],
    ] as const) {
      const b = avrBench(
        `
        rjmp main
        _LOC 0x100
      main:
        ldi r16, 0x0a
        sts 0x69, r16      ; EICRA: both on the falling edge
        ldi r16, 0x03
        out 0x1d, r16      ; EIMSK
        ldi r16, 0x05
        sts 0x68, r16      ; PCICR
        ldi r16, 0xff
        sts 0x6b, r16      ; PCMSK0
        sts 0x6d, r16      ; PCMSK2
        out 0x1b, r16
      both:
        in r17, 0x1c
        cpi r17, 0x03
        brne both
        in r18, 0x1b
        sbi 0x1c, 0        ; EIFR |= _BV(INTF0)
        sbi 0x1b, 2        ; PCIFR |= _BV(PCIF2)
        in r19, 0x1c
        in r20, 0x1b
        ${SPIN}`,
        variant,
      );
      const pins = [...ints, ...changes];
      for (const pin of pins) b.sim.setPinState(pin, true);
      b.run(200);
      for (const pin of pins.reverse()) b.sim.setPinState(pin, false);
      b.run(200);
      expect([...b.cpu().data.slice(17, 21)], variant).toEqual([0x03, 0x05, 0x02, 0x01]);
    }
  });

  it("the Mega's third channel: its flag is cleared by a one, and its interrupt waits for its enable", () => {
    const b = avrBench(
      `
      jmp main
      _LOC 0x88            ; TIMER3_COMPC
      inc r20
      reti
      _LOC 0x100
    main:
      ${onceRound(MEGA[3])}
      ldi r16, 0x08
      out 0x18, r16        ; TIFR3 = _BV(OCF3C)
      in r17, 0x18
      ${onceRound(MEGA[3]).replaceAll('round', 'again')}
      in r18, 0x18
      sts 0x71, r16        ; TIMSK3 = 1: TOIE3, with I off
      sts 0x71, r1
      sbi 0x18, 0
      ldi r16, 0x08
      sts 0x71, r16        ; TIMSK3 = _BV(OCIE3C)
      sei
      ${SPIN}`,
      'mega',
    );
    b.run(140_000);
    expect([...b.cpu().data.slice(17, 19)]).toEqual([0x07, 0x0f]);
    expect(b.cpu().data[20], 'interrupts of channel C').toBe(1);
  });

  it('ADIF: a zero leaves it, and a one clears it, as the one that ADCSRA |= _BV(ADSC) writes back', () => {
    const b = avrBench(`
      ldi r16, 0x40
      sts 0x7c, r16        ; ADMUX: AVCC
      ldi r16, 0xc1
      sts 0x7a, r16        ; ADCSRA = ADEN | ADSC, over 2
    wait:
      lds r17, 0x7a
      sbrs r17, 4          ; until ADIF
      rjmp wait
      ldi r16, 0x81
      sts 0x7a, r16        ; a zero
      lds r18, 0x7a
      ori r18, 0x40
      sts 0x7a, r18        ; ADCSRA |= _BV(ADSC) writes back the one it has read
      lds r19, 0x7a
      ${SPIN}
    `);
    b.run(80);
    expect([...b.cpu().data.slice(17, 20)]).toEqual([0x91, 0xd1, 0xc1]);
    b.run(80);
    expect(b.peek(0x7a), 'the next conversion is over').toBe(0x91);
  });

  it("the ATtiny85's TIFR: a flag of one timer leaves those of the other", () => {
    const b = avrBench(
      `
      ldi r16, 1
      out 0x33, r16        ; TCCR0B: over 1
      out 0x30, r16        ; TCCR1: over 1
    round:
      dec r24
      brne round
      out 0x33, r1
      out 0x30, r1
      in r17, 0x38
      ldi r16, 0x02
      out 0x38, r16        ; TIFR = _BV(TOV0)
      in r18, 0x38
      ldi r16, 0x44
      out 0x38, r16        ; TIFR = _BV(OCF1A) | _BV(TOV1)
      in r19, 0x38
      ${SPIN}`,
      'tiny85',
    );
    b.run(1_000);
    expect([...b.cpu().data.slice(17, 20)]).toEqual([0x7e, 0x7c, 0x38]);
  });

  it("the ATtiny85's USISR and ADCSRA are in reach of SBI", () => {
    const b = avrBench(
      `
      sbi 0x17, 0          ; SDA and SCL are outputs
      sbi 0x17, 2
      ldi r16, 0x2a
      out 0x0d, r16        ; USICR: two wires, clocked by the program
      sbi 0x18, 2          ; SCL HIGH and SDA LOW: a START
      ldi r16, 0x0f
      out 0x0e, r16        ; USISR: the counter is at 15
      ldi r16, 0x2b
      out 0x0d, r16        ; a clock, and it comes round
      in r17, 0x0e
      sbi 0x0e, 6          ; USISR |= _BV(USIOIF)
      in r18, 0x0e
      ldi r16, 0xc1
      out 0x06, r16        ; ADCSRA = ADEN | ADSC, over 2
    wait:
      sbis 0x06, 4         ; until ADIF
      rjmp wait
      sbi 0x06, 6          ; ADCSRA |= _BV(ADSC)
      in r19, 0x06
      sbi 0x06, 4          ; ADCSRA |= _BV(ADIF)
      in r20, 0x06
      ${SPIN}`,
      'tiny85',
    );
    b.run(200);
    expect([...b.cpu().data.slice(17, 21)]).toEqual([0xc0, 0x80, 0xd1, 0xc1]);
  });
});
