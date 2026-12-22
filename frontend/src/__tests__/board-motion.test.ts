// @vitest-environment jsdom
/**
 * The tilt pad under a board of this tree whose own accelerometer an overlay
 * emulates (lib/boardMotion): not there by itself, there once the overlay says
 * the board has one, and its tilt goes to the bridge the store keeps for the
 * board. The store keeps the STM32 ones apart, and the pad asked only for the
 * others: it moved and nothing felt it.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardDock } from '../components/simulator/BoardDock';
import { gravityFor } from '../components/simulator/BoardSensorControls';
import { boardHasMotion, registerBoardMotion } from '../lib/boardMotion';
import { getStm32Bridge, useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KIND = 'stm32-f4-discovery' as BoardKind;
const OTHER = 'stm32-blackpill' as BoardKind;

let host: HTMLDivElement;
let root: Root;

/** The control row of a board of `kind` on the canvas; its id. */
function dock(kind: BoardKind): string {
  const id = useSimulatorStore.getState().addBoard(kind, 0, 0);
  const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
  act(() => root.render(createElement(BoardDock, { board, zoom: 1, running: false, showEdit: false })));
  return id;
}
const sensors = () => host.querySelector<HTMLButtonElement>('button[title^="Tilt the board"]');

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  for (const b of useSimulatorStore.getState().boards) useSimulatorStore.getState().removeBoard(b.id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// In this order: a kind stays registered.
describe('a board of this tree with a motion sensor', () => {
  it('has no tilt pad until an overlay registers its kind', () => {
    expect(boardHasMotion(KIND)).toBe(false);
    dock(KIND);
    expect(sensors()).toBeNull();
  });

  it('has it then, and no other kind has', () => {
    registerBoardMotion(KIND);
    dock(KIND);
    expect(sensors()).not.toBeNull();
    dock(OTHER);
    expect(sensors()).toBeNull();
  });

  it('feels what the pad says, through its bridge', () => {
    registerBoardMotion(KIND);
    const id = dock(KIND);
    const setImuAcceleration = vi.fn();
    Object.assign(getStm32Bridge(id)!, { setImuAcceleration });

    act(() => void sensors()!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const pad = [...host.querySelectorAll<HTMLElement>('div')].find((el) => el.style.touchAction === 'none')!;
    vi.spyOn(pad, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 100, height: 100 } as DOMRect);
    // Halfway from the middle to the right edge: 40 of its 80 degrees
    act(() => void pad.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 75, clientY: 50 })));
    expect(setImuAcceleration).toHaveBeenLastCalledWith(...gravityFor(40, 0));
  });
});
