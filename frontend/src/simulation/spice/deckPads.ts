/**
 * The pads of boards in the deck of a solve: their pin numbers, and which of
 * them the deck has a source on.
 */
import type { BoardKind } from '../../types/board';
import { isStm32BoardKind } from '../../types/board';
import { boardPinToNumber } from '../../utils/boardPinMapping';
import { stm32PinNameToLinear } from '../Stm32Bridge';
import { sanitizeSpiceId } from './NetlistBuilder';

/** Map a board pin name to a plain GPIO number, or -1 if it isn't one we
 *  drive digitally (GND/VCC/UART-named pads, etc.). Delegates to the
 *  canonical silkscreen->GPIO table so labeled pins resolve too — the old
 *  digits/GPIO-only regex returned -1 for nano-esp32 'D2'/'A0', which left
 *  INPUT_PULLUP buttons permanently LOW on that family (2026-07 audit).
 *  STM32 names pins PA0/PC13/… and its PinManager + setPinState key on the
 *  linear pin (port*16+pin). */
export function gpioOfPad(boardKind: BoardKind, name: string): number {
  if (isStm32BoardKind(boardKind)) return stm32PinNameToLinear(name);
  const n = boardPinToNumber(boardKind, name);
  if (n != null) return n;
  if (/^\d+$/.test(name)) return parseInt(name, 10); // "4", "15"
  const m = name.match(/^GPIO(\d+)$/i) || name.match(/^GP(\d+)$/i);
  return m ? parseInt(m[1], 10) : -1;
}

/** The name a deck gives the source of a board's pad. */
export function padSourceName(boardId: string, pinName: string): string {
  return `v_${sanitizeSpiceId(boardId)}_${sanitizeSpiceId(pinName)}`.toLowerCase();
}

/**
 * Asks whether the deck has a source on a pad of a board. A line with one
 * solves at what that pad was driving when the deck was built, which says
 * nothing of where the line goes when the pad lets go of it.
 */
export function deckDrives(
  boards: ReadonlyArray<{ id: string; boardKind: BoardKind }>,
  pinNetMap: ReadonlyMap<string, string>,
  voltageSources: readonly string[] | null | undefined,
): (pad: { boardId: string; pin: number }) => boolean {
  let pads: Set<string> | null = null;
  return ({ boardId, pin }) => {
    if (!pads) {
      pads = new Set();
      const sources = new Set(voltageSources ?? []);
      const kinds = new Map(boards.map((b) => [b.id, b.boardKind]));
      for (const key of pinNetMap.keys()) {
        const colon = key.lastIndexOf(':');
        const id = key.slice(0, colon);
        const kind = kinds.get(id);
        const name = key.slice(colon + 1);
        if (kind && sources.has(padSourceName(id, name))) pads.add(`${id}:${gpioOfPad(kind, name)}`);
      }
    }
    return pads.has(`${boardId}:${pin}`);
  };
}
