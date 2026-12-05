/**
 * Which board wears the selection look on the canvas: the solid blue ring
 * and the dock's edit row (rotate / copy / paste / remove).
 *
 * Both used to follow activeBoardId alone. That id is always set (it is the
 * board whose code the editor shows), so in a one-board project the board
 * looked selected forever: clicking a part gave the part its dashed outline
 * while the board kept its ring and its edit row (issue #438).
 *
 * Now the look follows what the user picked last: a board they clicked; or,
 * with no part or wire selected, the active board, as before (so a fresh
 * project still shows the board's edit row). A selected part or wire takes
 * the look away from every board.
 */
export interface CanvasSelection {
  activeBoardId: string | null;
  selectedBoardId: string | null;
  selectedComponentId: string | null;
  selectedWireId: string | null;
}

export function boardLooksSelected(boardId: string, sel: CanvasSelection): boolean {
  if (sel.selectedBoardId) return boardId === sel.selectedBoardId;
  if (sel.selectedComponentId || sel.selectedWireId) return false;
  return boardId === sel.activeBoardId;
}
