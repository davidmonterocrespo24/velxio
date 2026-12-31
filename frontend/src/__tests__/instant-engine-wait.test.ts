/**
 * A Run pressed while the overlay is still loading its instant engine waits
 * for it instead of booting the Linux guest.
 *
 * The overlay registers the engine from an async import that can land
 * seconds after the editor paints. A start in that window found no engine
 * and booted Linux (~90 s and a trial session for a script the browser runs
 * in two). The deploy gate's Pi smoke, which presses Run as soon as the
 * button exists, caught it on 2026-12-08.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const opened: string[] = [];
class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) {
    opened.push(url);
  }
  send() {}
  close() {
    this.readyState = FakeSocket.CLOSING;
  }
}

/** A promise and the functions that settle it. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every settled promise run its callbacks. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

async function fresh() {
  vi.resetModules();
  const seam = await import('../lib/instantEngine');
  const store = await import('../store/useSimulatorStore');
  return { seam, store };
}

function fakeEngine() {
  return {
    decide: vi.fn(() => ({ engine: 'instant' as const, reason: '' })),
    run: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
  };
}

beforeEach(() => {
  opened.length = 0;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('deferUntilInstantEngine', () => {
  it('puts nothing off when no engine is being loaded (the OSS build)', async () => {
    const { seam } = await fresh();
    const start = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(false);
    await flush();
    expect(start).not.toHaveBeenCalled();
  });

  it('puts nothing off once an engine is registered', async () => {
    const { seam } = await fresh();
    seam.expectInstantEngine(new Promise(() => {}));
    seam.registerInstantEngine(fakeEngine());
    expect(seam.deferUntilInstantEngine('b', vi.fn())).toBe(false);
  });

  it('starts once, when the load lands, however many times it was asked', async () => {
    const { seam } = await fresh();
    const load = deferred();
    seam.expectInstantEngine(load.promise);
    const start = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);
    await flush();
    expect(start).not.toHaveBeenCalled();
    load.resolve();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when the start was given up meanwhile', async () => {
    const { seam } = await fresh();
    const load = deferred();
    seam.expectInstantEngine(load.promise);
    const start = vi.fn();
    const other = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);
    expect(seam.deferUntilInstantEngine('other', other)).toBe(true);
    seam.cancelDeferredStart('b');
    load.resolve();
    await flush();
    expect(start).not.toHaveBeenCalled();
    expect(other, 'the start of another board is not given up with it').toHaveBeenCalledTimes(1);
  });

  it('runs the later start, once, when the start is given up and asked for again while the engine loads', async () => {
    const { seam } = await fresh();
    const load = deferred();
    seam.expectInstantEngine(load.promise);
    const givenUp = vi.fn();
    const askedAgain = vi.fn();
    expect(seam.deferUntilInstantEngine('b', givenUp)).toBe(true);
    seam.cancelDeferredStart('b');
    expect(seam.deferUntilInstantEngine('b', askedAgain)).toBe(true);
    load.resolve();
    await flush();
    expect(givenUp).not.toHaveBeenCalled();
    expect(askedAgain).toHaveBeenCalledTimes(1);
  });

  it('goes on without the engine when the load fails, and does not wait again', async () => {
    const { seam } = await fresh();
    const load = deferred();
    seam.expectInstantEngine(load.promise);
    const start = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);
    load.reject(new Error('chunk failed'));
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(seam.deferUntilInstantEngine('b', start)).toBe(false);
  });

  it('goes on without the engine after INSTANT_ENGINE_WAIT_MS', async () => {
    const { seam } = await fresh();
    vi.useFakeTimers();
    seam.expectInstantEngine(new Promise(() => {}));
    const start = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);
    await vi.advanceTimersByTimeAsync(seam.INSTANT_ENGINE_WAIT_MS - 1);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('an engine announced by what is itself still loading', () => {
  it('waits for the second load, and not for the end of the first', async () => {
    const { seam } = await fresh();
    const overlay = deferred();
    const engine = deferred();
    seam.expectInstantEngine(overlay.promise);
    const start = vi.fn();
    expect(seam.deferUntilInstantEngine('b', start)).toBe(true);

    seam.expectInstantEngine(engine.promise);
    overlay.resolve();
    await flush();
    expect(start, 'the overlay is here, its engine is not').not.toHaveBeenCalled();

    seam.registerInstantEngine(fakeEngine());
    engine.resolve();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts with the engine though the first load never ends', async () => {
    const { seam } = await fresh();
    seam.expectInstantEngine(new Promise(() => {}));
    const start = vi.fn();
    seam.deferUntilInstantEngine('b', start);
    const engine = deferred();
    seam.expectInstantEngine(engine.promise);
    engine.resolve();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('goes on without an engine when the overlay ends and announced none', async () => {
    const { seam } = await fresh();
    const overlay = deferred();
    seam.expectInstantEngine(overlay.promise);
    const start = vi.fn();
    seam.deferUntilInstantEngine('b', start);
    overlay.resolve();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(seam.deferUntilInstantEngine('b', start)).toBe(false);
  });

  it('main.tsx announces the overlay before it has come', () => {
    const main = readFileSync(join(__dirname, '../main.tsx'), 'utf8');
    expect(main).toMatch(/expectInstantEngine\(\s*import\('@pro\/index'\)/);
  });
});

describe('startBoard on a Pi while the engine loads', () => {
  it('waits, then runs in the browser instead of booting Linux', async () => {
    const { seam, store } = await fresh();
    const id = store.useSimulatorStore.getState().addBoard('raspberry-pi-3', 10, 10);
    const load = deferred();
    seam.expectInstantEngine(load.promise);

    store.useSimulatorStore.getState().startBoard(id);
    expect(opened, 'no guest is booted while the engine loads').toEqual([]);
    expect(store.useSimulatorStore.getState().boards.find((b) => b.id === id)?.running).toBeFalsy();

    const engine = fakeEngine();
    seam.registerInstantEngine(engine);
    load.resolve();
    await flush();

    expect(engine.run).toHaveBeenCalledWith(id);
    expect(opened).toEqual([]);
    expect(store.useSimulatorStore.getState().boards.find((b) => b.id === id)?.engineMode).toBe(
      'instant',
    );
  });

  it('does not start a board that was stopped while it waited', async () => {
    // The board did not run yet, so nothing showed that a start was on its
    // way: it ran by itself when the engine landed, after the Stop.
    const { seam, store } = await fresh();
    const sim = () => store.useSimulatorStore.getState();
    const id = sim().addBoard('raspberry-pi-3', 10, 10);
    const load = deferred();
    seam.expectInstantEngine(load.promise);

    sim().startBoard(id);
    sim().stopBoard(id);

    const engine = fakeEngine();
    seam.registerInstantEngine(engine);
    load.resolve();
    await flush();

    expect(engine.run).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(sim().boards.find((b) => b.id === id)?.running).toBeFalsy();
  });

  it('starts a board that was stopped and started again while it waited, once', async () => {
    const { seam, store } = await fresh();
    const sim = () => store.useSimulatorStore.getState();
    const id = sim().addBoard('raspberry-pi-3', 10, 10);
    const load = deferred();
    seam.expectInstantEngine(load.promise);

    sim().startBoard(id);
    sim().stopBoard(id);
    sim().startBoard(id);

    const engine = fakeEngine();
    seam.registerInstantEngine(engine);
    load.resolve();
    await flush();

    expect(engine.run).toHaveBeenCalledTimes(1);
    expect(engine.run).toHaveBeenCalledWith(id);
  });

  it('does not start the board that comes under the id of one that was removed while it waited', async () => {
    // What opening another example does: the boards leave, and those of the
    // next project take ids made from their kinds, the same ones.
    const { seam, store } = await fresh();
    const sim = () => store.useSimulatorStore.getState();
    const id = sim().addBoard('raspberry-pi-4', 10, 10);
    const load = deferred();
    seam.expectInstantEngine(load.promise);

    sim().startBoard(id);
    sim().removeBoard(id);
    expect(sim().addBoard('raspberry-pi-4', 10, 10)).toBe(id);

    const engine = fakeEngine();
    seam.registerInstantEngine(engine);
    load.resolve();
    await flush();

    expect(engine.run).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(sim().boards.find((b) => b.id === id)?.running).toBeFalsy();
  });

  it('does not start a board of the project that is loaded while a start waited', async () => {
    const { seam, store } = await fresh();
    const sim = () => store.useSimulatorStore.getState();
    const id = sim().addBoard('raspberry-pi-4', 10, 10);
    const load = deferred();
    seam.expectInstantEngine(load.promise);
    sim().startBoard(id);

    // The load asks for a frame to place the wires in: there is none here.
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const saved = { ...sim().boards.find((b) => b.id === id)! };
    sim().loadProjectState({
      boards: [saved],
      fileGroups: { [saved.activeFileGroupId]: [{ name: 'main.py', content: 'print(1)\n' }] },
      components: [],
      wires: [],
      activeBoardId: id,
    });

    const engine = fakeEngine();
    seam.registerInstantEngine(engine);
    load.resolve();
    await flush();

    expect(engine.run).not.toHaveBeenCalled();
    expect(sim().boards.map((b) => [b.id, !!b.running])).toEqual([[id, false]]);
  });

  it('boots Linux at once when the project pins Linux mode', async () => {
    const { seam, store } = await fresh();
    const id = store.useSimulatorStore.getState().addBoard('raspberry-pi-3', 10, 10);
    seam.expectInstantEngine(new Promise(() => {}));
    store.useSimulatorStore.getState().updateBoard(id, { enginePinned: 'linux' });

    store.useSimulatorStore.getState().startBoard(id);
    expect(opened.filter((u) => u.includes('/simulation/ws/')).length).toBe(1);
  });

  it('boots Linux at once when nothing is being loaded', async () => {
    const { store } = await fresh();
    const id = store.useSimulatorStore.getState().addBoard('raspberry-pi-3', 10, 10);

    store.useSimulatorStore.getState().startBoard(id);
    expect(opened.filter((u) => u.includes('/simulation/ws/')).length).toBe(1);
    expect(store.useSimulatorStore.getState().boards.find((b) => b.id === id)?.engineMode).toBe(
      'linux',
    );
  });
});
