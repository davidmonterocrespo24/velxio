/**
 * Phase correct PWM whatever the order in which a program writes the mode, the
 * top and the compare values (velxio/velxio-prod#550).
 *
 * The counter goes up to TOP and down to BOTTOM. While the top is still 0, or
 * lower than the counter, there is no TOP to turn at: the counter runs on to
 * its last value and starts over at 0 (ATmega328P datasheet DS40002061B,
 * section 16.9.3), one turn of it at most. The compare registers are loaded at
 * TOP, or at BOTTOM in modes 8 and 9, and the pin takes the level of its new
 * value there (section 15.7.4, figure 16-12).
 *
 * The board's timers start as the Arduino core leaves them: mode 1, over 64.
 * The idle loop is one instruction of two cycles, which without a prescaler
 * moves the counter by two: each case runs with it on an even value, where a
 * step ends at 0, and on an odd one, where it jumps over it.
 */
import { describe, it, expect } from 'vitest';
import { avrBench, type PinEdge } from './helpers/avrBench';

const SPIN = 'spin:\n rjmp spin';
const PARITIES = [0, 1];

const TOV = 1;

/** A timer with the pin of its channel B, an output. */
const TIMER1 = {
  a: 0x80,
  b: 0x81,
  tcnt: 0x84,
  icr: 0x86,
  ocrA: 0x88,
  ocrB: 0x8a,
  tifr: 0x36,
  ddr: 0x24,
  bit: 2,
  pin: 10,
  max: 0xffff,
};
const TIMER2 = {
  a: 0xb0,
  b: 0xb1,
  tcnt: 0xb2,
  icr: 0,
  ocrA: 0xb3,
  ocrB: 0xb4,
  tifr: 0x37,
  ddr: 0x2a,
  bit: 3,
  pin: 3,
  max: 0xff,
};
type Timer = typeof TIMER1;
const WGM_A = 0x03;
const COM_B = 0x20;
const COM_B_INVERTED = 0x30;
const COM_A_TOGGLE = 0x40;
const CLOCK_64 = (t: Timer) => (t === TIMER2 ? 4 : 3);

/** A board whose timer has run for `ticks` of the 510 of its mode 1. */
function board(t: Timer, ticks: number, variant: 'uno' | 'mega' = 'uno') {
  const b = avrBench(SPIN, variant);
  const put = (addr: number, value: number): void =>
    t.max === 0xff ? b.poke(addr, value) : b.poke16(addr, value);
  b.poke(t.ddr, 1 << t.bit);
  b.poke(t.a, 1);
  b.poke(t.b, CLOCK_64(t));
  b.run(ticks * 64);
  const mode = (wgm: number, com = COM_B, clock = 1): void => {
    b.poke(t.a, com | (wgm & WGM_A));
    b.poke(t.b, ((wgm & 0x0c) << 1) | clock);
  };
  const count = (): number => b.peek(t.tcnt) | (t.max === 0xff ? 0 : b.peek(t.tcnt + 1) << 8);
  const edges = (since = 0, pin = t.pin): PinEdge[] =>
    b.edges.filter((e) => e.pin === pin && e.cycle >= since);
  return { ...b, put, mode, count, edges };
}

/** Each full period from one rising edge to the next, as [period, HIGH time]. */
function waves(edges: PinEdge[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let rise = edges.findIndex((e) => e.high);
  for (; rise >= 0 && rise + 2 < edges.length; rise += 2) {
    const [up, down, next] = edges.slice(rise, rise + 3);
    out.push([next.cycle - up.cycle, down.cycle - up.cycle]);
  }
  return out;
}
const every = (n: number, wave: [number, number]) => new Array(n).fill(wave);

describe('phase correct PWM in any order of writing (velxio/velxio-prod#550)', () => {
  /** The loop of delayMicroseconds(): four cycles a turn. */
  const wait = (name: string, turns: number): string => `
      ldi r24, ${turns & 0xff}
      ldi r25, ${turns >> 8}
    ${name}:
      sbiw r24, 1
      brne ${name}`;

  it('Timer1 in mode 11 with its top written last starts within one turn of the counter', () => {
    for (const odd of PARITIES) {
      const b = avrBench(`
        ldi r16, 0x01
        sts 0x80, r16      ; TCCR1A: mode 1
        ldi r16, 0x03
        sts 0x81, r16      ; TCCR1B: over 64
        ldi r16, 0x24
        out 0x04, r16      ; pins 10 and 13 are outputs
        ${wait('up', 1_600 + 16 * odd)}
        sbi 0x05, 5        ; pin 13 tells the instant
        ldi r16, 0x23
        sts 0x80, r16      ; TCCR1A = COM1B1 | WGM11 | WGM10
        ldi r16, 0x11
        sts 0x81, r16      ; TCCR1B = WGM13 | CS10
        ldi r16, 0x01
        sts 0x89, r16
        ldi r16, 0x90
        sts 0x88, r16      ; OCR1A = 400
        ldi r16, 0
        sts 0x8b, r16
        ldi r16, 100
        sts 0x8a, r16      ; OCR1B = 100
        ${SPIN}
      `);
      b.run(100_000);
      const start = b.edges.find((e) => e.pin === 13)!.cycle;
      const pwm = b.edges.filter((e) => e.pin === 10);
      expect(pwm[0].cycle - start).toBeLessThan(65_536 + 800);
      expect(waves(pwm.slice(2)).slice(0, 20)).toEqual(every(20, [800, 200]));
    }
  });

  it('an infrared carrier on Timer2 with its top written last sends its first burst whole', () => {
    for (const odd of PARITIES) {
      const b = avrBench(`
        ldi r16, 0x01
        sts 0xb0, r16      ; TCCR2A = WGM20: mode 1
        ldi r16, 0x04
        sts 0xb1, r16      ; TCCR2B = CS22: over 64
        sbi 0x0a, 3        ; pins 3 and 13 are outputs
        sbi 0x04, 5
        ${wait('up', 1_600 + 16 * odd)}
        ldi r16, 0x09
        sts 0xb1, r16      ; TCCR2B = WGM22 | CS20: mode 5
        ldi r16, 210
        sts 0xb3, r16      ; OCR2A: 38 kHz
        ldi r16, 70
        sts 0xb4, r16      ; OCR2B
        ldi r17, 0x21
        ldi r18, 0x01
        sts 0xb0, r17      ; COM2B1 on: a mark of 100 periods
        sbi 0x05, 5
        ${wait('mark', 10_500)}
        sts 0xb0, r18      ; and off: a space
        cbi 0x05, 5
        ${SPIN}
      `);
      b.run(60_000);
      const [start, end] = b.edges.filter((e) => e.pin === 13).map((e) => e.cycle);
      const rises = b.edges.filter((e) => e.pin === 3 && e.high).map((e) => e.cycle);
      expect(rises[0] - start).toBeLessThan(256 + 420);
      expect(end - rises.at(-1)!).toBeLessThanOrEqual(420);
      expect(rises.length).toBeGreaterThanOrEqual(99);
    }
  });

  const ways: Array<[string, number]> = [
    ['up', 100],
    ['down', 410],
  ];
  // A top of 8 bits: OCR1x written in mode 1 keeps no more (section 16.9.4).
  const top = 200;
  const modes: Array<[number, Timer]> = [
    [5, TIMER2],
    [8, TIMER1],
    [9, TIMER1],
    [10, TIMER1],
    [11, TIMER1],
  ];
  for (const [way, ticks] of ways) {
    for (const [wgm, t] of modes) {
      for (const [clock, divider] of [
        [1, 1],
        [2, 8],
      ]) {
        it(`mode ${wgm} over ${divider}, set on the way ${way}: the top first or last`, () => {
          for (const topFirst of [true, false]) {
            for (const odd of PARITIES) {
              const b = board(t, ticks + odd);
              const tops = (): void => {
                b.put(wgm === 8 || wgm === 10 ? t.icr : t.ocrA, top);
                b.put(t.ocrB, 150);
              };
              if (topFirst) tops();
              const start = b.cpu().cycles;
              b.mode(wgm, COM_B, clock);
              if (!topFirst) tops();
              b.run(divider * (t.max + 14 * top));
              const pwm = b.edges(start);
              const name = `the top ${topFirst ? 'first' : 'last'}, from ${ticks + odd}`;
              expect(pwm[0].cycle - start, name).toBeLessThanOrEqual(divider * (t.max + 2 * top));
              expect(waves(pwm.slice(2)).slice(0, 3), name).toEqual(
                every(3, [divider * 2 * top, divider * 300]),
              );
            }
          }
        });
      }
    }
  }

  it('fixed tops of 8, 9 and 10 bits, set with the counter above them', () => {
    for (const [wgm, top] of [
      [1, 0xff],
      [2, 0x1ff],
      [3, 0x3ff],
    ]) {
      const b = board(TIMER1, 0);
      b.mode(0, 0);
      b.poke16(TIMER1.tcnt, 60_001);
      b.poke16(TIMER1.ocrB, 100);
      b.run(1_000);
      const start = b.cpu().cycles;
      b.mode(wgm);
      b.run(5_000 + 12 * top);
      const pwm = b.edges(start);
      expect(pwm[0].cycle - start, `mode ${wgm}`).toBeLessThan(4_536 + 2 * top);
      expect(waves(pwm).slice(0, 3), `mode ${wgm}`).toEqual(every(3, [2 * top, 200]));
    }
  });

  it('a counter that ran in normal mode goes on up, whichever way it went before', () => {
    const b = board(TIMER1, 410); // on its way down
    b.mode(0, 0);
    b.run(200);
    b.poke16(TIMER1.icr, 400);
    b.poke16(TIMER1.ocrB, 100);
    const from = b.count();
    b.mode(8);
    b.run(10);
    expect(b.count()).toBeGreaterThan(from);
  });

  it('a top lowered under a counter that goes up costs one turn of it, and one overflow', () => {
    for (const wgm of [8, 10]) {
      for (const odd of PARITIES) {
        const b = board(TIMER1, 0);
        b.poke16(TIMER1.icr, 1_000);
        b.poke16(TIMER1.ocrB, 100);
        b.mode(wgm);
        b.poke16(TIMER1.tcnt, odd);
        b.run(900);
        const bottom = b.cpu().cycles - 900 - odd;
        b.poke16(TIMER1.icr, 400);
        b.poke(TIMER1.tifr, TOV);
        b.run(64_000);
        expect(b.peek(TIMER1.tifr) & TOV, 'still on its way').toBe(0);
        b.run(4_000);
        expect(b.peek(TIMER1.tifr) & TOV, 'at BOTTOM').toBe(TOV);
        const pwm = b.edges(bottom + 65_536);
        expect(waves(pwm.slice(wgm === 8 ? 2 : 0)).slice(0, 2), `mode ${wgm}, from ${odd}`).toEqual(
          every(2, [800, 200]),
        );
      }
    }
  });

  it('a top written as the very value of the counter turns it there', () => {
    const b = board(TIMER1, 0);
    b.poke16(TIMER1.icr, 1_000);
    b.mode(8, COM_B, 5); // over 1024
    b.poke16(TIMER1.tcnt, 0);
    b.run(50 * 1_024 + 500);
    expect(b.count()).toBe(50);
    b.poke16(TIMER1.icr, 50);
    b.run(10 * 1_024);
    expect(b.count()).toBe(40);
  });

  it('a counter that the program puts on its top turns there, as toneAC needs', () => {
    for (const [wgm, t] of modes) {
      const b = board(t, 0);
      b.put(wgm === 8 || wgm === 10 ? t.icr : t.ocrA, top);
      b.mode(wgm, COM_B, CLOCK_64(t));
      b.put(t.tcnt, 0);
      b.run(50 * 64 + 30);
      expect(b.count(), `mode ${wgm}`).toBe(50);
      b.put(t.tcnt, top);
      b.run(10 * 64);
      expect(b.count(), `mode ${wgm}`).toBe(top - 10);
    }
  });

  it('a top moved while the counter goes down is met on the next way up', () => {
    for (const to of [400, 1_600]) {
      const b = board(TIMER1, 0);
      b.poke16(TIMER1.icr, 1_000);
      b.poke16(TIMER1.ocrB, 100);
      b.mode(8);
      b.poke16(TIMER1.tcnt, 0);
      b.run(1_200); // at 800, on its way down
      b.poke16(TIMER1.icr, to);
      const start = b.cpu().cycles;
      b.run(8 * to);
      const pwm = b.edges(start);
      expect(pwm[0].cycle - start).toBeCloseTo(700, -1); // the match at 100
      expect(waves(pwm).slice(0, 3)).toEqual(every(3, [2 * to, 200]));
    }
  });

  it('a duty that leaves TOP, or reaches it, does so at the turn of the counter', () => {
    const b = board(TIMER2, 0);
    b.poke(TIMER2.ocrB, 255);
    b.mode(1);
    b.poke(TIMER2.tcnt, 0);
    b.run(2 * 510 + 100);
    expect(b.edges().at(-1)?.high, 'a constant HIGH').toBe(true);
    const bottom = b.cpu().cycles - 100;
    b.poke(TIMER2.ocrB, 60);
    b.run(510);
    // LOW as the counter leaves TOP, HIGH from its match at 60.
    const [low, high] = b.edges(bottom);
    expect([low.high, high.high]).toEqual([false, true]);
    expect(high.cycle - low.cycle).toBe(255 - 60 - 1);
    b.poke(TIMER2.ocrB, 255);
    b.run(2 * 510);
    const last = b.edges().at(-1)!;
    expect(last.high).toBe(true);
    expect((last.cycle - low.cycle) % 510, 'HIGH from TOP').toBe(0);
  });

  it('inverting is the complement, at the turn as well', () => {
    const b = board(TIMER2, 0);
    b.poke(TIMER2.ocrB, 60);
    b.mode(1, COM_B_INVERTED);
    b.run(6 * 510);
    expect(waves(b.edges()).slice(1, 4)).toEqual(every(3, [510, 510 - 120]));
    b.poke(TIMER2.ocrB, 255);
    b.run(2 * 510);
    const quiet = b.cpu().cycles;
    b.run(3 * 510);
    expect(b.edges(quiet)).toEqual([]);
    expect(b.edges().at(-1)?.high).toBe(false);
  });

  it('OC1A toggles at TOP in modes 9 and 11, with the top written last', () => {
    for (const wgm of [9, 11]) {
      const b = board(TIMER1, 101);
      b.poke(TIMER1.ddr, 1 << 1);
      const start = b.cpu().cycles;
      b.mode(wgm, COM_A_TOGGLE);
      b.poke16(TIMER1.ocrA, 300);
      b.run(65_536 + 6_000);
      const pwm = b.edges(start, 9);
      expect(pwm[0].cycle - start, `mode ${wgm}`).toBeLessThan(65_536 + 600);
      // The counter that comes round to a top of 0 is a match too.
      expect(waves(pwm).slice(1, 4), `mode ${wgm}`).toEqual(every(3, [1_200, 600]));
    }
  });

  it('mode 9 loads at BOTTOM: the counts and the first pulse of a real Uno', () => {
    // Both measured on a board in wokwi/avr8js#111: a new top and TCNT1 = 0,
    // then four LDS of TCNT1L read 1, 3, 5 and 3; and OC1B is HIGH from the 0.
    const b = avrBench(`
      sbi 0x04, 2        ; pin 10 is an output
      ldi r16, 0x08
      sts 0x88, r16      ; OCR1A = 8
      ldi r16, 0x02
      sts 0x8a, r16      ; OCR1B = 2
      ldi r16, 0x21
      sts 0x80, r16      ; TCCR1A = COM1B1 | WGM10
      ldi r16, 0x11
      sts 0x81, r16      ; TCCR1B = WGM13 | CS10: mode 9
      sts 0x85, r1
      sts 0x84, r1       ; TCNT1 = 0
      ldi r16, 0x05
      sts 0x88, r16      ; OCR1A = 5
      sts 0x84, r1       ; TCNT1 = 0
      lds r17, 0x84
      lds r18, 0x84
      lds r19, 0x84
      lds r20, 0x84
      ${SPIN}
    `);
    b.run(60);
    expect([...b.cpu().data.slice(17, 21)]).toEqual([1, 3, 5, 3]);
    expect(b.edges.find((e) => e.pin === 10)?.high).toBe(true);
    expect(b.edges[0].cycle, 'from the first TCNT1 = 0').toBeLessThan(22);
  });

  it("the Mega's Timers 3, 4 and 5 on every channel, the top written last", () => {
    // TCCRnA, and the pins of its channels A, B and C.
    const timers: Array<[number, number[]]> = [
      [0x90, [5, 2, 3]],
      [0xa0, [6, 7, 8]],
      [0x120, [46, 45, 44]],
    ];
    for (const [tccra, pins] of timers) {
      const b = avrBench(SPIN, 'mega');
      for (const ddr of [0x2d, 0x33, 0x101, 0x10a]) b.poke(ddr, 0xff); // DDRE, G, H and L
      b.poke(tccra, 0x01);
      b.poke(tccra + 1, 0x03);
      b.run(101 * 64);
      b.poke(tccra, 0x6b); // COMnA0, COMnB1 and COMnC1
      b.poke(tccra + 1, 0x11); // mode 11
      b.poke16(tccra + 8, 250); // OCRnA
      b.poke16(tccra + 10, 100);
      b.poke16(tccra + 12, 50);
      b.run(65_536 + 6_000);
      const wavesOf = (pin: number) =>
        waves(b.edges.filter((e) => e.pin === pin).slice(2)).slice(0, 5);
      expect(wavesOf(pins[0]), `pin ${pins[0]}, a toggle`).toEqual(every(5, [1_000, 500]));
      expect(wavesOf(pins[1]), `pin ${pins[1]}`).toEqual(every(5, [500, 200]));
      expect(wavesOf(pins[2]), `pin ${pins[2]}`).toEqual(every(5, [500, 100]));
    }
  });

  it("the ATtiny85's Timer0 in mode 5, the top written last", () => {
    for (const odd of PARITIES) {
      const b = avrBench(SPIN, 'tiny85');
      b.poke(0x37, 0x02); // PB1, OC0B, is an output
      b.poke(0x53, 0x01); // TCCR0B: over 1
      b.poke(0x52, 100 + odd); // TCNT0
      const start = b.cpu().cycles;
      b.poke(0x4a, 0x21); // TCCR0A = COM0B1 | WGM00
      b.poke(0x53, 0x09); // TCCR0B = WGM02 | CS00
      b.poke(0x49, 100); // OCR0A
      b.poke(0x48, 40); // OCR0B
      b.run(2_000);
      const pwm = b.edges.filter((e) => e.pin === 1);
      expect(pwm[0].cycle - start).toBeLessThan(256 + 200);
      expect(waves(pwm.slice(2)).slice(0, 5)).toEqual(every(5, [200, 80]));
    }
  });
});
