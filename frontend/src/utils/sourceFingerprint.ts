/**
 * Cheap, stable fingerprint of what a board compile depends on: its
 * workspace files (name + content), the language mode, the per-board
 * build options, its declared library manifest (it decides which libraries
 * the build links) and the files it flashes into its SPIFFS partition (an
 * ESP32's Board Options > Filesystem Files: the merged image carries them,
 * so adding one makes the last build stale). Stored on the board when a program is recorded
 * (`compileBoardProgram`) and compared against the live sources to detect a
 * stale build (code edited after the last compile).
 *
 * FNV-1a over a canonical string; collisions are irrelevant here (a false
 * "fresh" only skips a warning) and speed matters (runs on every render of
 * the Flash dialog).
 */
import type { BoardInstance } from '../types/board';
import type { SpiffsFile } from '../types/boardOptions';
import { deviceFiles } from './projectOnlyFiles';

export type BoardBuildSettings = Pick<BoardInstance, 'boardOptions' | 'libraries' | 'spiffsFiles'>;

export interface FingerprintFile {
  name: string;
  content: string;
}

/** One key per SPIFFS file list, cached by the array (the store replaces
 *  it on every change): its contents can run to megabytes, and the Flash
 *  dialog asks on every render. */
const spiffsKeys = new WeakMap<readonly SpiffsFile[], string>();

function spiffsKey(files: readonly SpiffsFile[]): string {
  const hit = spiffsKeys.get(files);
  if (hit !== undefined) return hit;
  let h = 0x811c9dc5;
  const feed = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  };
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    feed(`${f.name}\u0000${f.contentB64}\u0001`);
  }
  const key = `${files.length}.${h.toString(16)}`;
  spiffsKeys.set(files, key);
  return key;
}

export function fingerprintSources(
  board: Pick<BoardInstance, 'languageMode'> & BoardBuildSettings,
  files: readonly FingerprintFile[],
): string {
  // Project-only files (utils/projectOnlyFiles) are not built, so editing one
  // does not make the last build stale.
  const canonical =
    deviceFiles(files)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((f) => `${f.name}\u0000${f.content}`)
      .join('\u0001') +
    `\u0002${board.languageMode ?? ''}\u0002${JSON.stringify(board.boardOptions ?? null)}` +
    // The manifest only when the board declares one (null and [] build
    // differently: scan-all against none), and SPIFFS files only when there
    // are some, so a board with neither keeps the fingerprint it had before
    // they counted.
    (board.libraries != null ? `\u0004${JSON.stringify(board.libraries)}` : '') +
    (board.spiffsFiles?.length ? `\u0003${spiffsKey(board.spiffsFiles)}` : '');
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${canonical.length.toString(36)}-${h.toString(16).padStart(8, '0')}`;
}
