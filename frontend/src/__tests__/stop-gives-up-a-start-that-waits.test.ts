// @vitest-environment jsdom
/**
 * The toolbar's Stop gives up a start that still waits, the real toolbar on
 * the real store.
 *
 * Stop went over the boards that run. A Raspberry Pi whose start waits for the
 * engine in the tab does not run yet, so it started by itself once the engine
 * had loaded, after the Stop. The canvas used to hide that when the Pi was not
 * the selected board: it stopped every Raspberry Pi that ran while the
 * selected board did not (velxio/velxio-prod#735).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { EditorToolbar } from '../components/editor/EditorToolbar';
import { expectInstantEngine, registerInstantEngine } from '../lib/instantEngine';
import { useSimulatorStore } from '../store/useSimulatorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sim = () => useSimulatorStore.getState();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  registerInstantEngine(null);
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  vi.restoreAllMocks();
});

describe('Stop', () => {
  it('gives up the start of a Raspberry Pi that still waits for its engine', async () => {
    let loaded!: () => void;
    expectInstantEngine(new Promise<void>((done) => (loaded = done)));
    const uno = sim().addBoard('arduino-uno', 0, 0);
    const pi = sim().addBoard('raspberry-pi-4', 400, 0);
    sim().setActiveBoardId(uno);
    // Run all in the first seconds of the page: the Uno runs, the Pi waits.
    useSimulatorStore.setState((s) => ({
      running: true,
      boards: s.boards.map((b) => (b.id === uno ? { ...b, running: true } : b)),
    }));
    sim().startBoard(pi);
    expect(sim().boards.find((b) => b.id === pi)!.running).toBeFalsy();
    await act(async () => root.render(createElement(EditorToolbar)));

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.tb-btn-stop')!.click();
    });
    expect(sim().boards.some((b) => b.running)).toBe(false);

    const run = vi.fn(() => new Promise<void>(() => {}));
    registerInstantEngine({
      decide: () => ({ engine: 'instant', reason: '' }),
      run,
      stop: () => {},
    });
    await act(async () => {
      loaded();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(run).not.toHaveBeenCalled();
    expect(sim().boards.some((b) => b.running)).toBe(false);
  });
});
