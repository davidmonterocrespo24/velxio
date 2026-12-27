/**
 * "Upload firmware": a .hex, .bin, .elf or .uf2 turned into the program string
 * the board's loader reads (compileBoardProgram), by the board's row in
 * lib/boardFirmware.ts. A file the board cannot run is refused with the reason:
 * one for another chip, with nothing where the chip starts, or larger than its
 * flash.
 */

import i18next from 'i18next';
import { isKnownBoardKind, type BoardKind } from '../types/board';
import { esp32ChipOf } from '../types/boardOptions';
import { boardFirmware, CHIP_OF_TARGET, type BoardFirmware } from '../lib/boardFirmware';
import {
  binaryToIntelHex,
  FirmwareRefusal,
  isElf,
  isUf2,
  readElf,
  readIntelHex,
  readUf2,
  type Segment,
} from './firmwareFormats';
import { b64ToBytes, bytesToB64 } from './sdCardFiles';

// ── Format detection ─────────────────────────────────────────────────────────

export type FirmwareFormat = 'hex' | 'bin' | 'elf' | 'uf2';

export function detectFirmwareFormat(filename: string, bytes: Uint8Array): FirmwareFormat {
  // What the file says of itself goes first
  if (isElf(bytes)) return 'elf';
  if (isUf2(bytes)) return 'uf2';

  // Check file extension
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (ext === 'hex' || ext === 'ihex') return 'hex';
  if (ext === 'elf' || ext === 'uf2') return ext;

  // An Intel HEX file begins with a record: a colon, and eight digits at least
  const start = new TextDecoder().decode(bytes.subarray(0, 9));
  return /^:[0-9a-f]{8}$/i.test(start) ? 'hex' : 'bin';
}

// ── ELF architecture detection ───────────────────────────────────────────────

// ELF e_machine values
const EM_ARM = 0x28;
const EM_AVR = 0x53;
const EM_XTENSA = 0x5e;
const EM_RISCV = 0xf3;

export interface ElfInfo {
  machine: number;
  is32bit: boolean;
  isLittleEndian: boolean;
  suggestedBoard: BoardKind | null;
  architectureName: string;
}

export function detectArchitectureFromElf(bytes: Uint8Array): ElfInfo | null {
  if (bytes.length < 20) return null;
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return null;

  const is32bit = bytes[4] === 1;
  const isLittleEndian = bytes[5] === 1;

  // e_machine at offset 18 (2 bytes)
  const machine = isLittleEndian ? bytes[18] | (bytes[19] << 8) : (bytes[18] << 8) | bytes[19];

  let suggestedBoard: BoardKind | null = null;
  let architectureName = 'Unknown';

  switch (machine) {
    case EM_AVR:
      suggestedBoard = 'arduino-uno';
      architectureName = 'AVR';
      break;
    case EM_ARM:
      suggestedBoard = 'raspberry-pi-pico';
      architectureName = 'ARM';
      break;
    case EM_RISCV:
      suggestedBoard = 'esp32-c3';
      architectureName = 'RISC-V';
      break;
    case EM_XTENSA:
      suggestedBoard = 'esp32';
      architectureName = 'Xtensa';
      break;
  }

  return { machine, is32bit, isLittleEndian, suggestedBoard, architectureName };
}

// ── What the board gets ─────────────────────────────────────────────────────

const inHex = (n: number) => `0x${n.toString(16)}`;

/** A size as people read it, rounded up: 32 KB, 41.7 KB, 16 MB. */
function inBytes(n: number): string {
  const [size, unit] = n < 1024 * 1024 ? [n / 1024, 'KB'] : [n / 1024 / 1024, 'MB'];
  return `${Math.ceil(size * 10) / 10} ${unit}`;
}

const otherChip = (theirs: string, chip: string) =>
  new FirmwareRefusal('otherChip', `This file is for another chip: ${theirs}, not ${chip}`, {
    theirs,
    chip,
  });

/** The pieces of the file that are for the board's chip. */
function segmentsFor(board: BoardFirmware, format: FirmwareFormat, bytes: Uint8Array): Segment[] {
  if (format === 'bin') {
    // It says nothing of its address: it goes where a chip would start it, or to the flash's first byte.
    const address = board.startsAt.find((at) => board.chipOf(bytes, at)) ?? board.flash.base;
    return [{ address, data: bytes }];
  }
  if (format === 'elf') {
    const info = detectArchitectureFromElf(bytes);
    if (info && !board.cores.includes(info.architectureName)) {
      const { architectureName, machine } = info;
      throw otherChip(
        architectureName === 'Unknown' ? `ELF machine ${machine}` : architectureName,
        board.chip,
      );
    }
    return readElf(bytes);
  }
  const all = format === 'uf2' ? readUf2(bytes) : readIntelHex(new TextDecoder().decode(bytes));
  const chipOf = ({ target }: Segment) =>
    target === undefined ? board.chip : (CHIP_OF_TARGET[target] ?? inHex(target));
  const own = all.filter((segment) => chipOf(segment) === board.chip);
  if (own.length === 0 && all.length > 0) throw otherChip(chipOf(all[0]), board.chip);
  return own;
}

/**
 * How far from the flash's base an address is still meant for it. avr-gcc puts
 * the RAM, the EEPROM and the fuses from here on, and the other chips have
 * their option bytes farther away.
 */
const FLASH_REACH = 0x800000;

/** The board's flash with the program in it, up to its last byte: 0xff where the file has nothing. */
function flashWith(segments: Segment[], { base, size }: BoardFirmware['flash']): Uint8Array {
  const reach = Math.max(size, FLASH_REACH);
  const own = segments.filter(({ address }) => address >= base && address < base + reach);
  let end = 0;
  for (const { address, data } of own) end = Math.max(end, address - base + data.length);
  const flash = new Uint8Array(end).fill(0xff);
  for (const { address, data } of own) flash.set(data, address - base);
  // A file filled up to the flash of a larger chip has no more than its program.
  while (end > size && flash[end - 1] === 0xff) end--;
  return flash.subarray(0, end);
}

/** A file in the form the board's loader reads. Throws a FirmwareRefusal for one the board cannot run. */
function programFor(boardKind: BoardKind, format: FirmwareFormat, bytes: Uint8Array): string {
  const board = boardFirmware(boardKind);
  const asItIs = () => (format === 'hex' ? new TextDecoder().decode(bytes) : bytesToB64(bytes));
  if (!board) {
    // One whose kind the overlay has yet to register: savedProgramFor reads it then.
    if (!isKnownBoardKind(boardKind)) return asItIs();
    throw new FirmwareRefusal('takesNone', 'This board takes no firmware file');
  }

  const { chip, form, startsAt, chipOf } = board;
  const { base, size } = board.flash;
  const segments = segmentsFor(board, format, bytes);
  if (form === 'file' && format !== 'uf2') return asItIs();

  const flash = flashWith(segments, board.flash);
  const theirs = startsAt.map((at) => chipOf(flash.subarray(at - base), at)).find(Boolean);
  if (theirs && theirs !== chip) throw otherChip(theirs, chip);
  if (!theirs) {
    const address = inHex(startsAt[0]);
    throw esp32ChipOf(boardKind)
      ? new FirmwareRefusal(
          'needsMerged',
          `This file has no bootloader for the ${chip} at ${address}, so it is not the merged .bin`,
          { chip },
        )
      : new FirmwareRefusal(
          'nothingToStart',
          `This file has no program at ${address}, where the ${chip} starts`,
          { chip, address },
        );
  }
  if (flash.length > size) {
    throw new FirmwareRefusal(
      'tooLarge',
      `The program is too large: it takes ${flash.length} bytes, and the flash has ${size}`,
      { size: inBytes(flash.length), max: inBytes(size) },
    );
  }
  if (form === 'image') return bytesToB64(flash);
  return format === 'hex' ? asItIs() : binaryToIntelHex(flash, base);
}

/** The same for a program the store kept, in whatever form it is. */
export function savedProgramFor(boardKind: BoardKind, program: string): string {
  const isHex = /^\s*:/.test(program);
  let bytes: Uint8Array;
  try {
    bytes = isHex ? new TextEncoder().encode(program) : b64ToBytes(program);
  } catch {
    throw new FirmwareRefusal('unreadable', 'The saved program is neither Intel HEX nor base64');
  }
  try {
    return programFor(boardKind, isHex ? 'hex' : detectFirmwareFormat('', bytes), bytes);
  } catch (err) {
    // A build for a larger flash than the engine has: it runs as it did when it was compiled.
    if (err instanceof FirmwareRefusal && err.code === 'tooLarge') return program;
    throw err;
  }
}

/** What the user reads of a load that failed: a refusal, in the language of the page. */
export function refusalText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof FirmwareRefusal)) return message;
  return (
    i18next.t(`editor.firmware.${err.code}`, { ...err.params, defaultValue: message }) ?? message
  );
}

// ── Main entry point ─────────────────────────────────────────────────────────

export interface FirmwareLoadResult {
  /** Program string ready for compileBoardProgram() */
  program: string;
  /** Detected format */
  format: FirmwareFormat;
  /** ELF info if available */
  elfInfo: ElfInfo | null;
  /** Human-readable status */
  message: string;
}

/**
 * What a page reads at once. It says nothing of the program: an ELF can have
 * tens of MB of debug information, and a UF2 is twice its program.
 */
const MAX_FILE_SIZE = 64 * 1024 * 1024;

const FORMAT_NAMES = { hex: 'Intel HEX', bin: 'binary', elf: 'ELF', uf2: 'UF2' };

/**
 * Read a firmware file and convert it to the format expected by compileBoardProgram().
 *
 * @param file - The File object from the file input
 * @param boardKind - The current board's kind (determines output format)
 * @returns The program string + metadata
 */
export async function readFirmwareFile(
  file: File,
  boardKind: BoardKind,
): Promise<FirmwareLoadResult> {
  const size = inBytes(file.size);
  if (file.size > MAX_FILE_SIZE) {
    const max = inBytes(MAX_FILE_SIZE);
    throw new FirmwareRefusal('tooLarge', `File too large (${size}). Max ${max}.`, { size, max });
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const format = detectFirmwareFormat(file.name, bytes);
  const program = programFor(boardKind, format, bytes);
  const elfInfo = format === 'elf' ? detectArchitectureFromElf(bytes) : null;
  const details = elfInfo ? `${elfInfo.architectureName}, ${size}` : size;
  const message = `Loaded ${FORMAT_NAMES[format]} firmware (${details})`;
  return { program, format, elfInfo, message };
}
