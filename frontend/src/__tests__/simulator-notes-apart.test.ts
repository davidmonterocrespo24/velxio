/**
 * The lines the simulator writes into a monitor are not the firmware's. They
 * used to go in by the board's own UART path, so whoever reads the raw bytes
 * heard them too (a CI run that waits for a text, or ends at one, could be
 * satisfied by a sentence of ours), and a monitor set to another baud rate
 * showed them as garbage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSerialTap, installSimulatorNoteTap } from '../store/serialTap';
import { installSerialWireModel } from '../store/serialWire';
import {
  appendHardwareSerial,
  appendSimulatorNote,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { resetStore } from './helpers/multiBoardSetup';

const store = () => useSimulatorStore.getState();
const shown = (id: string) => store().boards.find((b) => b.id === id)!.serialOutput;

describe('a line of the simulator in a serial monitor', () => {
  let frames: Array<() => void> = [];
  const nextFrame = () => frames.splice(0).forEach((f) => f());
  /** What the two taps heard, in one list. */
  let heard: string[] = [];

  beforeEach(() => {
    resetStore(useSimulatorStore);
    frames = [];
    heard = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    installSerialTap((_board, chunk) => heard.push(chunk));
    installSimulatorNoteTap((_board, note) => heard.push(`${note.kind}: ${note.text}`));
  });
  afterEach(() => {
    installSerialTap(null);
    installSimulatorNoteTap(null);
    installSerialWireModel(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stands where it was written among what the board prints, and is told apart', () => {
    const id = store().activeBoardId!;
    appendHardwareSerial(id, 'one ');
    appendSimulatorNote(id, 'the panel refreshed blank');
    appendHardwareSerial(id, 'two');
    nextFrame();
    const all = 'one \r\n[Velxio] the panel refreshed blank\r\ntwo';
    expect(shown(id)).toBe(all);
    expect(store().serialOutput).toBe(all);
    expect(heard).toEqual(['one ', 'note: the panel refreshed blank', 'two']);
  });

  it('goes to its board alone', () => {
    const id = store().activeBoardId!;
    const other = store().addBoard('arduino-uno', 400, 0);
    appendSimulatorNote(other, 'of the other');
    expect(shown(other)).toBe('\r\n[Velxio] of the other\r\n');
    expect(shown(id)).toBe('');
    expect(store().serialOutput).toBe('');
  });

  it('is readable at whatever baud rate the monitor is set to', () => {
    const id = store().activeBoardId!;
    installSerialWireModel({
      display: (_board, text) => text.replace(/./g, '?'),
      transmit: (_board, bytes) => bytes,
    });
    appendHardwareSerial(id, 'abc');
    appendSimulatorNote(id, 'a note');
    nextFrame();
    expect(shown(id)).toBe('???\r\n[Velxio] a note\r\n');
  });

  it('says why a start was refused, as an error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = store().addBoard('no-such-board' as never, 400, 0);
    store().startBoard(id);
    expect(shown(id)).toMatch(/\[Velxio\] The board "no-such-board"/);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(/^error: The board "no-such-board"/);
  });

  it('lands also when whoever hears of it throws', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installSimulatorNoteTap(() => {
      throw new Error('no');
    });
    const id = store().activeBoardId!;
    appendSimulatorNote(id, 'a note');
    expect(shown(id)).toBe('\r\n[Velxio] a note\r\n');
  });
});
