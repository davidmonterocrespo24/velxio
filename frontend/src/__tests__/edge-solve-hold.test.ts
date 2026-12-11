/**
 * The hold an ADC conversion takes while its board's edge is being solved
 * (velxio/velxio-prod#299; the end-to-end case is
 * adc-waits-for-own-step.test.ts): the bookkeeping, the wall-time cap, and
 * the engines' side, a guest whose clock stands still while held.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  beginEdgeSolve,
  edgeSolvePending,
  whenEdgeSolvesSettle,
  __resetEdgeSolves,
} from '../simulation/spice/edgeSolveHold';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';

afterEach(() => {
  __resetEdgeSolves();
  vi.useRealTimers();
});

describe('edgeSolveHold', () => {
  it('waits for every solve of the board under way, and only that board\'s', () => {
    const a = beginEdgeSolve('uno');
    const b = beginEdgeSolve('uno');
    const other = beginEdgeSolve('pico');
    const ran: string[] = [];
    whenEdgeSolvesSettle('uno', 1000, () => ran.push('uno'));
    a();
    a(); // a second call of one end changes nothing
    expect(edgeSolvePending('uno')).toBe(true);
    expect(ran).toEqual([]);
    b();
    expect(ran).toEqual(['uno']);
    expect(edgeSolvePending('uno')).toBe(false);
    expect(edgeSolvePending('pico')).toBe(true);
    other();
  });

  it('runs at once when nothing is under way', () => {
    let ran = 0;
    whenEdgeSolvesSettle('uno', 1000, () => ran++);
    expect(ran).toBe(1);
  });

  it('a solve that never answers ends the wait after the cap, once', () => {
    vi.useFakeTimers();
    const end = beginEdgeSolve('uno');
    let ran = 0;
    whenEdgeSolvesSettle('uno', 2000, () => ran++);
    vi.advanceTimersByTime(1999);
    expect(ran).toBe(0);
    vi.advanceTimersByTime(1);
    expect(ran).toBe(1);
    end();
    expect(ran).toBe(1);
  });
});

describe('RP2040Simulator.holdGuest', () => {
  it('a held guest runs no cycle and its clock stands still; released, it runs on', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const sim = new RP2040Simulator(new PinManager());
    const bin = readFileSync(fileURLToPath(new URL('./fixtures/rp2040-blink/rp2040-blink.ino.bin', import.meta.url)));
    sim.loadBinary(bin.toString('base64'));
    expect(sim.runFrameForTime(1).cyclesAdvanced).toBeGreaterThan(0);
    const release = sim.holdGuest();
    expect(sim.guestHeld).toBe(true);
    expect(sim.runFrameForTime(16)).toEqual({ cyclesAdvanced: 0, instructionsExecuted: 0 });
    release();
    release();
    expect(sim.guestHeld).toBe(false);
    expect(sim.runFrameForTime(1).cyclesAdvanced).toBeGreaterThan(0);
    sim.stop();
    vi.unstubAllGlobals();
  });
});
