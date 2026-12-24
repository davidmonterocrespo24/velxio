/**
 * The interrupts of the AVR that ask for as long as their condition lasts
 * (velxio/velxio-prod#535).
 *
 * "The second type of interrupts will trigger as long as the interrupt
 * condition is present" (ATmega328P datasheet DS40002061B, section 7.7), and
 * entering the vector does not end it: UDRE until UDR is written (20.6.3), RXC
 * until it is read (20.7.3), TWINT until a one is written to it (22.9.2), the
 * EEPROM's ready while no write is under way (8.6.3), and both flags of the
 * ATtiny85's USI until a one is written to them (its datasheet, 15.5.3). TXC
 * is of the first type: an event, that its vector clears.
 *
 * Every test runs its program twice, the second time after a reset, which
 * builds the chip anew.
 */
import { describe, it, expect } from 'vitest';
import { avrBench } from './helpers/avrBench';

const SPIN = 'spin:\n rjmp spin';

/** The byte address of an interrupt vector. */
const vector = (n: number): number => 4 * n;

/** UCSRnA; UCSRnB is next to it, then UCSRnC, UBRRnL at 4 and UDRn at 6. */
const USARTS = {
  uno: [{ ucsrA: 0xc0, udre: vector(19) }],
  mega: [
    { ucsrA: 0xc0, udre: vector(26) },
    { ucsrA: 0xc8, udre: vector(37) },
    { ucsrA: 0xd0, udre: vector(52) },
    { ucsrA: 0x130, udre: vector(55) },
  ],
};

describe('interrupts that last as long as their condition (velxio/velxio-prod#535)', () => {
  for (const variant of ['uno', 'mega'] as const) {
    USARTS[variant].forEach(({ ucsrA, udre }, unit) => {
      const [ucsrB, ubrrL, udr] = [ucsrA + 1, ucsrA + 4, ucsrA + 6];

      it(`USART${unit} of the ${variant}: a queue emptied by the UDRE interrupt starts again, a poll goes on, TXC comes once`, () => {
        const b = avrBench(
          `
          jmp main
          _LOC ${udre}
          jmp empty
          inc r22              ; TXC
          reti
          _LOC 0x100
        empty:                 ; the next letter of the queue, or the end of it
          cp r20, r21
          breq none
          sts ${udr}, r20
          inc r20
          reti
        none:
          ldi r16, 0x08
          sts ${ucsrB}, r16    ; UDRIE off
          reti
        main:
          ldi r16, 3
          sts ${ubrrL}, r16
          ldi r16, 0x08
          sts ${ucsrB}, r16    ; TXEN
          ldi r20, 65
          ldi r21, 65
          sei
          rcall print
          rcall print
        poll:
          lds r16, ${ucsrA}
          sbrs r16, 5          ; while (!(UCSRnA & _BV(UDREn)))
          rjmp poll
          ldi r16, 0x40
          sts ${ucsrA}, r16    ; a one clears the TXC of the letters
          ldi r16, 0x48
          sts ${ucsrB}, r16    ; TXEN | TXCIE
          ldi r16, 33
          sts ${udr}, r16
          ${SPIN}
        print:                 ; three letters more, and time to send them
          subi r21, 253
          ldi r16, 0x28
          sts ${ucsrB}, r16    ; TXEN | UDRIE
          ldi r25, 5
        wait:
          dec r24
          brne wait
          dec r25
          brne wait
          ret`,
          variant,
        );
        for (const all of ['ABCDEF!', 'ABCDEF!ABCDEF!']) {
          b.run(12_000);
          expect(b.sent[unit]).toBe(all);
          expect(b.cpu().data[22], 'TXC interrupts').toBe(1);
          b.sim.reset();
        }
      });

      it(`USART${unit} of the ${variant}: a byte waits through the writes of UCSRnB, until RXEN goes off`, () => {
        const b = avrBench(SPIN, variant);
        const RXC = 0x80;
        for (const text of ['a', 'b']) {
          b.poke(ucsrB, 0x18); // RXEN | TXEN
          b.sim.feedUart(unit, text);
          b.run(400);
          expect(b.peek(ucsrA) & RXC, 'received').toBe(RXC);
          b.poke(ucsrB, 0x38); // UDRIE as well
          expect(b.peek(ucsrA) & RXC, 'kept').toBe(RXC);
          expect(b.peek(udr)).toBe(text.charCodeAt(0));
          expect(b.peek(ucsrA) & RXC, 'read').toBe(0);
          b.sim.feedUart(unit, 'z');
          b.run(400);
          expect(b.peek(ucsrA) & RXC, 'received').toBe(RXC);
          b.poke(ucsrB, 0x08); // RXEN off
          b.poke(ucsrB, 0x18);
          expect(b.peek(ucsrA) & RXC, 'flushed').toBe(0);
          b.sim.reset();
        }
      });
    });
  }

  it('the UDRE interrupt asks again after every instruction of the program, until it has a letter', () => {
    const b = avrBench(`
      jmp main
      _LOC ${vector(19)}
      inc r20
      cpi r20, 100
      brne idle
      sts 0xc6, r20
      sts 0xc1, r1         ; UCSR0B = 0
    idle:
      reti
      _LOC 0x100
    main:
      ldi r16, 0x28
      sts 0xc1, r16        ; TXEN0 | UDRIE0
      sei
    count:
      inc r21
      rjmp count
    `);
    b.run(2_000);
    expect(b.cpu().data[20]).toBe(100);
    expect(b.sent[0]).toBe('d');
    b.sim.reset();
    b.run(2_000);
    expect(b.sent[0]).toBe('dd');
  });

  it('TWINT is clear at reset and after a STOP, and inside the interrupt it is set until a one is written', () => {
    for (const [variant, twi] of [
      ['uno', vector(24)],
      ['mega', vector(39)],
    ] as const) {
      const b = avrBench(
        `
        jmp main
        _LOC ${twi}
        jmp taken
        _LOC 0x100
      taken:
        inc r20
        lds r17, 0xbc
        ldi r16, 0x04
        sts 0xbc, r16      ; TWCR = TWEN: TWIE off, a zero to TWINT
        reti
      main:
        lds r16, 0xbc
        ldi r17, 0x05
        sts 0xbc, r17      ; TWEN | TWIE: nothing has happened yet
        mov r18, r16
        sei
        ldi r16, 0xa5
        sts 0xbc, r16      ; a START
        rcall wait
        lds r19, 0xbc
        ldi r16, 0x95
        sts 0xbc, r16      ; a STOP, with TWIE
        rcall wait
        lds r21, 0xbc
        ${SPIN}
      wait:
        ldi r24, 200
      turn:
        dec r24
        brne turn
        ret`,
        variant,
      );
      for (const run of ['first', 'after a reset']) {
        b.run(3_000);
        const [inside, reset, after, taken, stopped] = b.cpu().data.slice(17, 22);
        expect({ reset, inside, after, taken, stopped }, `${variant}, ${run}`).toEqual({
          reset: 0,
          inside: 0xa5,
          after: 0x84,
          taken: 1,
          stopped: 0x05,
        });
        b.sim.reset();
      }
    }
  });

  it("the EEPROM's ready interrupt writes one byte after another, and is not lost on a read", () => {
    for (const [variant, ready] of [
      ['uno', vector(22)],
      ['mega', vector(30)],
      ['tiny85', 2 * 6],
    ] as const) {
      const eecr = variant === 'tiny85' ? 0x1c : 0x1f;
      const [eedr, eearl] = variant === 'tiny85' ? [0x1d, 0x1e] : [0x20, 0x21];
      const b = avrBench(
        `
        rjmp main
        _LOC ${ready}
        rjmp next
        _LOC 0x100
      next:                  ; four bytes, then a read, then the end
        inc r20
        cpi r20, 6
        brsh end
        cpi r20, 5
        breq read
        mov r16, r20
        out ${eearl}, r16
        subi r16, 191
        out ${eedr}, r16
        sbi ${eecr}, 2       ; EEMPE
        sbi ${eecr}, 1       ; EEPE
        reti
      read:
        sbi ${eecr}, 0       ; EERE
        in r17, ${eedr}
        reti
      end:
        cbi ${eecr}, 3
        reti
      main:
        sbi ${eecr}, 3       ; EERIE
        sei
        ${SPIN}`,
        variant,
      );
      const cells = (b.sim as unknown as { eepromBackend: { memory: Uint8Array } }).eepromBackend
        .memory;
      for (const run of ['first', 'after a reset']) {
        b.run(3.5 * 57_600);
        expect(b.cpu().data[20], `${variant}, ${run}: the fourth write is not over`).toBe(4);
        b.run(2 * 57_600);
        expect(b.cpu().data[20], `${variant}, ${run}`).toBe(6);
        expect(String.fromCharCode(...cells.slice(1, 5)), `${variant}, ${run}`).toBe('BCDE');
        expect(b.cpu().data[17], `${variant}, ${run}: read`).toBe(0x45);
        cells.fill(0xff);
        b.sim.reset();
      }
    }
  });

  it('EEPE lasts as long as the write, whatever else SBI and CBI touch in EECR', () => {
    const b = avrBench(`
      ldi r16, 0x5a
      out 0x20, r16        ; EEDR
      sbi 0x1f, 2
      sbi 0x1f, 1          ; a write
      sbi 0x1f, 3          ; EERIE, on and off
      cbi 0x1f, 3
      sbi 0x05, 5
    busy:
      sbic 0x1f, 1         ; while (EECR & _BV(EEPE))
      rjmp busy
      cbi 0x05, 5
      ${SPIN}
    `);
    b.poke(0x24, 0x20);
    b.run(60_000);
    const [start, end] = b.edges.filter((e) => e.pin === 13).map((e) => e.cycle);
    expect(end - start).toBeGreaterThan(57_500);
  });

  it("the flags of the ATtiny85's USI ask until a one is written to them", () => {
    const b = avrBench(
      `
      rjmp main
      _LOC ${2 * 13}
      rjmp start
      rjmp overflow
      _LOC 0x40
    start:                 ; clears its flag the third time
      inc r20
      cpi r20, 3
      brne go
      ldi r16, 0x80
      out 0x0e, r16
    go:
      reti
    overflow:
      inc r21
      cpi r21, 3
      brne go
      ldi r16, 0x40
      out 0x0e, r16
      reti
    main:
      sbi 0x17, 0
      sbi 0x17, 2
      ldi r16, 0xea
      out 0x0d, r16        ; USICR: USISIE, USIOIE and two wires
      sbi 0x18, 2          ; SCL HIGH and SDA LOW: a START
      ldi r16, 0x0f
      out 0x0e, r16        ; the counter is at 15
      ldi r16, 0xeb
      out 0x0d, r16        ; and comes round
      sei
      ${SPIN}`,
      'tiny85',
    );
    for (const run of ['first', 'after a reset']) {
      b.run(400);
      expect([...b.cpu().data.slice(20, 22)], run).toEqual([3, 3]);
      b.sim.reset();
    }
  });
});
