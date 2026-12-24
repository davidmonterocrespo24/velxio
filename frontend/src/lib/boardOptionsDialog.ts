/**
 * The dialog behind "Board Options" of a board whose build has choices of its own.
 *
 * The ESP32 family has the app's (components/simulator/BoardOptionsModal.tsx). An
 * extension brings the one of its boards here, by kind; a board with neither has no
 * such entry in its menu, which is every other one of the open-source build.
 */
import type { ComponentType } from 'react';
import type { BoardInstance, BoardKind } from '../types/board';
import type { BoardOptions } from '../types/boardOptions';

export interface BoardOptionsDialogProps {
  board: BoardInstance;
  /** Undefined: the board has no choice of its own any more. */
  onApply: (options: BoardOptions | undefined) => void;
  onClose: () => void;
}

const dialogs = new Map<BoardKind, ComponentType<BoardOptionsDialogProps>>();

export function registerBoardOptionsDialog(
  kinds: Iterable<BoardKind>,
  dialog: ComponentType<BoardOptionsDialogProps>,
): void {
  for (const kind of kinds) dialogs.set(kind, dialog);
}

export function boardOptionsDialogOf(
  kind: BoardKind,
): ComponentType<BoardOptionsDialogProps> | undefined {
  return dialogs.get(kind);
}
