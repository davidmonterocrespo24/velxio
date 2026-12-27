/**
 * The end of a script in the instant engine turns its board off, and only the
 * end of the run the board is on: Stop and Run in a row, while the engine still
 * prepares the first one, left the second running on a board that said it was
 * stopped.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerInstantEngine } from '../lib/instantEngine';
import { useSimulatorStore } from '../store/useSimulatorStore';

const runs: Array<() => void> = [];
const engine = {
  decide: () => ({ engine: 'instant' as const, reason: '' }),
  run: vi.fn(() => new Promise<void>((end) => runs.push(end))),
  stop: vi.fn(),
};
const store = () => useSimulatorStore.getState();
const settled = () => new Promise((r) => setTimeout(r, 0));

describe('the end of a run in the instant engine', () => {
  let pi = '';
  const running = () => store().boards.find((b) => b.id === pi)?.running;

  beforeEach(() => {
    runs.length = 0;
    vi.clearAllMocks();
    registerInstantEngine(engine);
    pi = store().addBoard('raspberry-pi-3', 0, 0);
  });

  it('turns the board off', async () => {
    store().startBoard(pi);
    expect(running()).toBe(true);
    runs[0]();
    await settled();
    expect(running()).toBe(false);
  });

  it('leaves it on when Stop and Run came before that end', async () => {
    store().startBoard(pi);
    store().stopBoard(pi);
    expect(engine.stop).toHaveBeenCalledWith(pi);
    store().startBoard(pi);
    runs[0]();
    await settled();
    expect(running()).toBe(true);
    runs[1]();
    await settled();
    expect(running()).toBe(false);
  });

  it('leaves it on when it was started over without a Stop', async () => {
    store().startBoard(pi);
    store().startBoard(pi);
    runs[0]();
    await settled();
    expect(running()).toBe(true);
  });
});
