/**
 * The clock of a board, as the circuit and the parts read it: the engine's own
 * wherever there is one. The cycles that the XIAO boards report move once a
 * frame, and those of the RP2350 leave out the time its core slept: all the
 * edges of a frame were in the circuit at one and the same moment, and a part
 * that waits for the board's time waited many times longer.
 */
import { describe, expect, it } from 'vitest';
import { guestMillis } from '../simulation/parts/partUtils';
import { guestMsOf } from '../simulation/spice/guestClock';

const avr = { getCurrentCycles: () => 32_000, getClockHz: () => 16_000_000 };

describe('the clock of a board', () => {
  it.each([
    ['an AVR, by its cycles', avr, 2],
    [
      'an engine with a clock of its own, whatever its cycles say',
      { ...avr, getCurrentNanos: () => 7e6 },
      7,
    ],
    [
      'one behind a bridge',
      { getGuestMicros: () => 5000, getCurrentCycles: () => -1, getClockHz: () => 0 },
      5,
    ],
    [
      'one that has not started',
      { ...avr, getCurrentCycles: () => 0, getCurrentNanos: () => -1 },
      0,
    ],
    [
      'a board on the server',
      { getGuestMicros: () => -1, getCurrentCycles: () => -1, getClockHz: () => 0 },
      null,
    ],
    ['no board', undefined, null],
  ])('of %s', (_name, sim, ms) => {
    expect(guestMsOf(sim)).toBe(ms);
    if (sim) expect(guestMillis(sim as never)).toBe(ms);
  });

  it('goes on for the parts when the program reboots the chip', () => {
    let ms = 0;
    const board = { getCurrentNanos: () => ms * 1e6 } as never;
    const clocks = [2000, 4000, 20, 1000, 0, 5].map((now) => {
      ms = now;
      return [guestMsOf(board), guestMillis(board)];
    });
    expect(clocks).toEqual([
      [2000, 2000],
      [4000, 4000],
      [20, 4020],
      [1000, 5000],
      [0, 5000],
      [5, 5005],
    ]);
  });
});
