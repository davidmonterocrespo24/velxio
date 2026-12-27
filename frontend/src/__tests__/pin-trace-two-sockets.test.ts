// @vitest-environment jsdom
/**
 * A board plugged into one socket is not plugged into the next one. A seated
 * board joins the socket's pads by name (PinTrace traceThroughSocket), and the
 * question was whether the board sits on ANY socket of the canvas: a XIAO on a
 * Round Display also drove every pad of a reSpeaker Lite that was only wired to
 * it, so the reSpeaker's data pin read as the display's backlight.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boardSeatedOnSocketPad, joinedBoardPads, traceDetailed } from '../simulation/PinTrace';

const PADS = [
  { name: 'D0', x: 0, y: 0 },
  { name: 'D6', x: 0, y: 72 },
  { name: '3V3', x: 0, y: 144 },
];

function mount(id: string, socket: boolean): void {
  const el = document.createElement('div') as HTMLElement & Record<string, unknown>;
  el.id = id;
  el.pinInfo = PADS;
  if (socket) el.boardSocket = { anchorPin: 'D0', accepts: ['xiao-'] };
  document.body.append(el);
}

const board = { id: 'xiao', boardKind: 'xiao-esp32-s3', x: 106, y: 106 };
const components = [
  { id: 'display', metadataId: 'socket-a', x: 100, y: 100, properties: {} },
  { id: 'audio', metadataId: 'socket-b', x: 600, y: 100, properties: {} },
];
const wire = {
  id: 'w',
  start: { componentId: 'xiao', pinName: 'MTDO', x: 0, y: 0 },
  end: { componentId: 'audio', pinName: 'D6', x: 0, y: 0 },
  waypoints: [],
  color: '#000',
};
const state = (wires: unknown[]) => ({ boards: [board], components, wires }) as never;

beforeEach(() => {
  mount('xiao', false);
  mount('display', true);
  mount('audio', true);
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('two sockets, one board', () => {
  it('the socket it sits in has its pads by name', () => {
    expect(traceDetailed(state([]), 'display', 'D6')?.arduinoPin).toBe(43);
  });

  it('the other one is connected by its wires and nothing else', () => {
    expect(traceDetailed(state([]), 'audio', 'D6')?.arduinoPin ?? null).toBeNull();
    expect(traceDetailed(state([wire]), 'audio', 'D6')?.arduinoPin).toBe(40);
    expect(traceDetailed(state([wire]), 'audio', 'D0')?.arduinoPin ?? null).toBeNull();
  });
});

describe('the pads of boards on one line', () => {
  const uno = { id: 'uno', boardKind: 'arduino-uno', x: 900, y: 900 };
  const lines = (...ends: Array<[string, string]>) =>
    joinedBoardPads({
      boards: [board, uno],
      components,
      wires: ends.map(([from, to], i) => {
        const [a, b] = [from, to].map((at) => at.split(':'));
        return {
          ...wire,
          id: `w${i}`,
          start: { componentId: a[0], pinName: a[1] },
          end: { componentId: b[0], pinName: b[1] },
        };
      }),
    } as never);

  it('the one in a socket is on the line of the pad it sits on', () => {
    expect(lines(['uno:2', 'display:D6'])).toEqual([
      {
        pads: [
          { boardId: 'uno', pin: 2, pinName: '2' },
          { boardId: 'xiao', pin: 43, pinName: undefined },
        ],
        rails: [],
      },
    ]);
    expect(lines(['uno:2', 'audio:D6'])).toEqual([]);
  });

  it('one line has every pad it reaches from board to board, and the names of its supplies', () => {
    const [line, ...others] = lines(
      ['uno:2', 'xiao:D6'],
      ['xiao:D0', 'uno:3'],
      ['uno:3', 'uno:2'],
      ['uno:GND', 'uno:2'],
    );
    expect(others).toEqual([]);
    expect(line.pads.map((p) => `${p.boardId} ${p.pinName}`).sort()).toEqual([
      'uno 2',
      'uno 3',
      'xiao D0',
      'xiao D6',
    ]);
    expect(line.rails).toContain('GND');
  });
});

describe('boardSeatedOnSocketPad (the circuit check asks it of a socket pad)', () => {
  it('names the board on a pad of the socket it sits in, a supply pad included', () => {
    expect(boardSeatedOnSocketPad(state([]), 'display', '3V3')).toBe('xiao');
    expect(boardSeatedOnSocketPad(state([]), 'display', 'D6')).toBe('xiao');
  });

  it('answers null for the other socket, a pad the board does not have, and a part that is no socket', () => {
    expect(boardSeatedOnSocketPad(state([]), 'audio', '3V3')).toBeNull();
    expect(boardSeatedOnSocketPad(state([]), 'display', 'NOPE')).toBeNull();
    expect(boardSeatedOnSocketPad(state([]), 'xiao', '3V3')).toBeNull();
  });
});
