/**
 * What each board's own LEDs show now, by board: simulation/onboardLeds.ts
 * works it out. It is apart from the canvas's state so that an LED that
 * changes draws its board again and not every part and wire beside it: a fade
 * changes it every frame.
 */
import { create } from 'zustand';
import { sameLedVisual } from '../simulation/onboardLeds';
import type { BoardLedVisuals } from '../types/board';

interface BoardLedState {
  leds: Readonly<Record<string, BoardLedVisuals>>;
  /** These LEDs of a board changed. */
  light(boardId: string, changed: BoardLedVisuals): void;
  /** Only these boards have power: the LEDs of any other are dark, and forgotten. */
  powered(boardIds: readonly string[]): void;
}

export const useBoardLedStore = create<BoardLedState>()((set) => ({
  leds: {},
  light: (boardId, changed) =>
    set((s) => {
      const now = s.leds[boardId];
      if (Object.entries(changed).every(([id, v]) => sameLedVisual(now?.[id], v))) return s;
      return { leds: { ...s.leds, [boardId]: { ...now, ...changed } } };
    }),
  powered: (boardIds) =>
    set((s) => {
      const left = Object.entries(s.leds).filter(([id]) => boardIds.includes(id));
      return left.length === Object.keys(s.leds).length ? s : { leds: Object.fromEntries(left) };
    }),
}));
