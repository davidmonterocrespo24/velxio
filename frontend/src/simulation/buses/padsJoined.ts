/**
 * A wire from a board to itself: MOSI to MISO, the loopback test of every SPI
 * tutorial. No part is on such a bus, so nothing registers a device for it,
 * and the board read the idle 0xFF where the bench gives back the byte sent.
 */

import { boardPadsOnNode, type TraceState } from '../PinTrace';
import { boardPinToNumber } from '../../utils/boardPinMapping';

/** Whether two pins of one board are on one node, by a wire or over a breadboard. */
export function padsJoined(state: TraceState, boardId: string, a: number, b: number): boolean {
  const kind = state.boards.find((x) => x.id === boardId)?.boardKind;
  if (!kind) return false;
  const pinOf = (end: { componentId: string; pinName: string }): number | null =>
    end.componentId === boardId ? boardPinToNumber(kind, end.pinName) : null;
  for (const w of state.wires) {
    for (const [near, far] of [
      [w.start, w.end],
      [w.end, w.start],
    ] as const) {
      if (pinOf(near) !== a) continue;
      if (pinOf(far) === b) return true;
      if (state.boards.some((x) => x.id === far.componentId)) continue;
      const { gpio } = boardPadsOnNode(state, far.componentId, far.pinName);
      if (gpio.some((hit) => hit.boardId === boardId && hit.arduinoPin === b)) return true;
    }
  }
  return false;
}
