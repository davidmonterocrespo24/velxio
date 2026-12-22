/**
 * Emptying the serial monitor. What a board printed in the frame under way is
 * not in the store yet (serialBatcher), and it is as old as the rest: it used
 * to come back a frame after the monitor was emptied, ahead of the first line
 * of the run that a Reset starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSerialTap } from '../store/serialTap';
import { appendHardwareSerial, useSimulatorStore } from '../store/useSimulatorStore';
import { resetStore } from './helpers/multiBoardSetup';

const store = () => useSimulatorStore.getState();
const shown = (id: string) => store().boards.find((b) => b.id === id)!.serialOutput;

describe('emptying the serial monitor', () => {
  let frames: Array<() => void> = [];
  const nextFrame = () => frames.splice(0).forEach((f) => f());
  let raw = '';

  beforeEach(() => {
    resetStore(useSimulatorStore);
    frames = [];
    raw = '';
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    installSerialTap((_board, chunk) => (raw += chunk));
  });
  afterEach(() => {
    installSerialTap(null);
    vi.unstubAllGlobals();
  });

  it.each([
    ['its Clear button', (id: string) => store().clearBoardSerialOutput(id)],
    ['the Clear of the active board', () => store().clearSerialOutput()],
    ['Reset', (id: string) => store().resetBoard(id)],
    ['another kind of board in its place', () => store().setBoardType('arduino-nano')],
  ])('%s leaves nothing of what was printed before it', (_what, empty) => {
    const other = store().addBoard('arduino-uno', 400, 0);
    const id = store().activeBoardId!;
    expect(id).not.toBe(other);
    appendHardwareSerial(id, 'old line\r\n');
    nextFrame();
    expect(shown(id)).toBe('old line\r\n');

    appendHardwareSerial(id, 'old ru');
    appendHardwareSerial(other, 'of another board\r\n');
    empty(id);
    expect(shown(id)).toBe('');
    appendHardwareSerial(id, 'new run\r\n');
    nextFrame();
    expect(shown(id)).toBe('new run\r\n');
    expect(store().serialOutput).toBe('new run\r\n');
    expect(shown(other)).toBe('of another board\r\n');
    // The log of what the boards sent has all of it, in its order.
    expect(raw).toBe('old line\r\nold ruof another board\r\nnew run\r\n');
  });
});
