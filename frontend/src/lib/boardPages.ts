/**
 * The page about a board, for the places that name one (an example's page).
 *
 * Mirrors the other OSS->Pro seams (galleryExampleFilter.ts, proBoardGate.ts):
 * the open-source build has no page per board and names the board in plain
 * text; an overlay that ships such pages says where each one is.
 */
export interface BoardPage {
  /** Path without a locale prefix, e.g. "/esp32-simulator/". */
  path: string;
  /** The board as that page calls it. */
  name: string;
}

type BoardPageResolver = (boardKind: string) => BoardPage | null;

let _impl: BoardPageResolver | null = null;

/** Installed by the overlay. Pass null to clear (hot reload). */
export function installBoardPages(impl: BoardPageResolver | null): void {
  _impl = impl;
}

export function boardPageFor(boardKind: string): BoardPage | null {
  return _impl?.(boardKind) ?? null;
}
