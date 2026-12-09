/**
 * Issue #438: "Cannot deselect the dev board". The board's solid ring and its
 * dock edit row (rotate / copy / paste / remove) followed activeBoardId, which
 * is always set, so a one-board project showed the board as selected even
 * after the user clicked a part.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  boardLooksSelected,
  liveCanvasSelection,
  type CanvasSelection,
} from '../utils/boardSelectionLook';

const sel = (over: Partial<CanvasSelection>): CanvasSelection => ({
  activeBoardId: 'b1',
  selectedBoardId: null,
  selectedComponentId: null,
  selectedWireId: null,
  ...over,
});

describe('boardLooksSelected', () => {
  it('shows the active board as selected when nothing else is (a fresh project)', () => {
    expect(boardLooksSelected('b1', sel({}))).toBe(true);
    expect(boardLooksSelected('b2', sel({}))).toBe(false);
  });

  it('takes the look away from the board when a part is selected', () => {
    expect(boardLooksSelected('b1', sel({ selectedComponentId: 'led1' }))).toBe(false);
  });

  it('takes the look away from the board when a wire is selected', () => {
    expect(boardLooksSelected('b1', sel({ selectedWireId: 'w1' }))).toBe(false);
  });

  it('follows the board the user clicked', () => {
    const s = sel({ activeBoardId: 'b2', selectedBoardId: 'b2' });
    expect(boardLooksSelected('b2', s)).toBe(true);
    expect(boardLooksSelected('b1', s)).toBe(false);
  });
});

describe('liveCanvasSelection', () => {
  const on = {
    boards: [{ id: 'b1' }],
    components: [{ id: 'led1' }],
    wires: [{ id: 'w1' }],
  };

  it('keeps ids that still name something on the canvas', () => {
    const s = sel({ selectedComponentId: 'led1' });
    expect(liveCanvasSelection(s, on)).toEqual(s);
  });

  it('gives the board its look back when the selected part is gone (undo of its add)', () => {
    const s = liveCanvasSelection(sel({ selectedComponentId: 'led9' }), on);
    expect(s.selectedComponentId).toBeNull();
    expect(boardLooksSelected('b1', s)).toBe(true);
  });

  it('drops a removed wire and a removed board', () => {
    const s = liveCanvasSelection(sel({ selectedWireId: 'w9', selectedBoardId: 'b9' }), on);
    expect(s.selectedWireId).toBeNull();
    expect(s.selectedBoardId).toBeNull();
    expect(boardLooksSelected('b1', s)).toBe(true);
  });
});

describe('SimulatorCanvas', () => {
  it('drives the board ring and the dock edit row from the same rule', () => {
    const src = readFileSync(
      resolve(__dirname, '../components/simulator/SimulatorCanvas.tsx'),
      'utf8',
    );
    expect(src).toMatch(/const isActive = boardLooksSelected\(board\.id, canvasSelection\)/);
    expect(src).toMatch(/showEdit=\{!wireInProgress && boardLooksSelected\(board\.id, canvasSelection\)\}/);
    expect(src).not.toMatch(/showEdit=\{!wireInProgress && board\.id === activeBoardId\}/);
    expect(src).toMatch(/const canvasSelection = liveCanvasSelection\(/);
  });
});
