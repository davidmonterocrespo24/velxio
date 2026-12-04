/**
 * The handle between the serial monitor and the scope moves height from one
 * to the other (velxio/velxio-prod#276): both shared one height, so dragging
 * it grew or shrank the two together and neither could be taller.
 */
import { describe, it, expect } from 'vitest';
import { tradeHeight } from '../utils/panelSplit';

describe('the handle between two stacked panels (#276)', () => {
  it('gives the lower panel what it takes from the upper one', () => {
    expect(tradeHeight({ upper: 200, lower: 200 }, 60, 80, 600)).toEqual({ upper: 140, lower: 260 });
    expect(tradeHeight({ upper: 200, lower: 200 }, -50, 80, 600)).toEqual({ upper: 250, lower: 150 });
  });

  it('stops at either panel limit, the pair keeping its size', () => {
    expect(tradeHeight({ upper: 200, lower: 200 }, 500, 80, 600)).toEqual({ upper: 80, lower: 320 });
    expect(tradeHeight({ upper: 200, lower: 200 }, -500, 80, 600)).toEqual({ upper: 320, lower: 80 });
    expect(tradeHeight({ upper: 590, lower: 100 }, 50, 80, 600)).toEqual({ upper: 540, lower: 150 });
  });
});
