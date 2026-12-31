/**
 * No engine simulates the Bluetooth controller of an ESP32. A program that uses
 * it builds and starts, and stops where it turns it on, with nothing on the
 * screen to say why. So the simulator says it: beside the build in the console,
 * and in the board's monitor as a run starts.
 */
import i18next from 'i18next';
import type { BoardKind } from '../types/board';
import { esp32ChipOf } from '../types/boardOptions';
import { codePieces } from './codePieces';

/**
 * A line that includes a Bluetooth library (Arduino's own, BLE.h since version 4
 * of the core and BLEDevice.h before it, and those that keep to its names, those of the game controllers, and the two hosts of ESP-IDF)
 * or imports MicroPython's.
 */
const TAKES_IN = new RegExp(
  String.raw`^[ \t]*(?:` +
    String.raw`#[ \t]*include[ \t]*[<"](?<header>(?:BLE|(?:NimBLE|BLE|Ble|Bluetooth)[A-Z\d]\w*|(?:Arduino|Simple)BLE|[Pp][Ss][345]Controller|Bluepad32|DabbleESP32|esp_gap_(?:ble|bt)_api|nimble\/nimble_port)\.h)[>"]|` +
    String.raw`from[ \t]+(?:u?bluetooth|aioble)\b|` +
    String.raw`import[ \t]+(?:[\w.][\w. \t]*,[ \t]*)*(?:u?bluetooth|aioble)\b)`,
  'gm',
);

const SOURCE = /\.(ino|c|cpp|h|hpp|py)$/i;

/** Whether the program takes in a Bluetooth library: not in a comment, nor a file of its own of such a name. */
function usesBluetooth(files: ReadonlyArray<{ name: string; content: string }>): boolean {
  const lastLine = (code: string) =>
    [...code.matchAll(TAKES_IN)]
      .filter(({ groups }) => !files.some((f) => f.name.split('/').at(-1) === groups?.header))
      .at(-1);
  return files.some(({ name, content }) => {
    const line = SOURCE.test(name) && lastLine(content);
    if (!line) return false;
    // The text ahead of a line says whether it is code. What follows can be a long picture.
    const code = codePieces(name, content.slice(0, line.index + line[0].length))
      .filter(({ kind, text }) => kind !== 'comment' && !(kind === 'string' && text.includes('\n')))
      .map(({ text }) => text)
      .join('');
    return lastLine(code) !== undefined;
  });
}

/** What to tell of a program that uses Bluetooth on a board of `kind`; null when there is nothing to say. */
export function bluetoothNote(
  kind: BoardKind,
  files: ReadonlyArray<{ name: string; content: string }>,
): string | null {
  const chip = esp32ChipOf(kind);
  // An S31 goes on without the radio, and its engine says so when the program turns it on.
  if (!chip || chip === 'esp32-s31' || !usesBluetooth(files)) return null;
  return chip === 'esp32-p4'
    ? i18next.t('editor.console.bluetoothNoRadio')
    : i18next.t('editor.console.bluetooth');
}
