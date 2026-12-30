/**
 * What each board takes as a program: its chip, the form its loader reads, its
 * flash and what the chip starts from it. "Upload firmware" makes that form of
 * a file, or says why the board cannot run it (utils/firmwareLoader.ts). A
 * board of the overlay brings its own row (ProBoardDef.firmware).
 */

import { BOARD_KIND_FQBN, isStm32BoardKind, type BoardKind } from '../types/board';
import { esp32ChipOf } from '../types/boardOptions';
import { getProBoard } from './proBoardRegistry';

export interface BoardFirmware {
  /** The chip, by the name CHIP_OF_TARGET has for it. */
  chip: string;
  /** The architectures of its cores, by the names detectArchitectureFromElf has. */
  cores: readonly string[];
  /**
   * What the board's loader reads: Intel HEX text, the flash from its first
   * byte on (in base64), or a .hex, .elf or .bin as it is (the last two in
   * base64).
   */
  form: 'hex' | 'image' | 'file';
  flash: { base: number; size: number };
  /** The addresses the chip starts a program from, the usual one first. */
  startsAt: readonly number[];
  /** The chip that starts what is at one of them, if one does: `program` is the flash from there on. */
  chipOf: (program: Uint8Array, at: number) => string | undefined;
}

const KB = 1024;
const MB = 1024 * KB;

/**
 * The chip a part of a file for several is for: by the family of a UF2 block
 * (Microsoft's uf2families.json), or by the board of a section in a micro:bit's
 * Universal Hex.
 */
export const CHIP_OF_TARGET: Readonly<Record<number, string>> = {
  0xe48bff56: 'RP2040',
  0xe48bff57: 'RP2350', // at these addresses, whatever its partitions
  0xe48bff58: 'RP2350', // data
  0xe48bff59: 'RP2350', // ARM, secure
  0xe48bff5a: 'RP2350', // RISC-V
  0xe48bff5b: 'RP2350', // ARM, not secure
  0xada52840: 'nRF52840',
  0x621e937a: 'nRF52833',
  0xada54b15: 'nRF54L15',
  0x68ed2b88: 'SAMD21',
  0x55114460: 'SAMD51',
  0x7be8976d: 'RA4M1',
  0x5ee21072: 'STM32F1',
  0x5d1a0a2e: 'STM32F2',
  0x57755a57: 'STM32F4',
  0x6d0922fa: 'STM32F4', // the F407
  0x8fb060fe: 'STM32F4', // the F407VG
  0x2dc309c5: 'STM32F4', // the F411xE
  0x06d1097b: 'STM32F4', // the F411xC
  0x1c5f21b0: 'ESP32',
  0xbfdd4eee: 'ESP32-S2',
  0xc47e5767: 'ESP32-S3',
  0x3101f7c1: 'ESP32-S31',
  0x2b88d29c: 'ESP32-C2',
  0xd42ba06c: 'ESP32-C3',
  0xf71c0343: 'ESP32-C5',
  0x540ddf62: 'ESP32-C6',
  0x332726f6: 'ESP32-H2',
  0x3d308e94: 'ESP32-P4',
  // micro:bit V1 and V1.5, and the versions of the V2
  0x9900: 'nRF51822',
  0x9901: 'nRF51822',
  0x9903: 'nRF52833',
  0x9904: 'nRF52833',
  0x9905: 'nRF52833',
  0x9906: 'nRF52833',
};

// ── AVR ──────────────────────────────────────────────────────────────────────

/** It runs whatever its flash holds. */
const avr = (chip: string, size: number): BoardFirmware => ({
  chip,
  cores: ['AVR'],
  form: 'hex',
  flash: { base: 0, size },
  startsAt: [0],
  chipOf: (program) => (program.length > 0 ? chip : undefined),
});

export const ATMEGA328P = avr('ATmega328P', 32 * KB);
export const ATMEGA2560 = avr('ATmega2560', 256 * KB);

// ── RP2040 and RP2350 ────────────────────────────────────────────────────────

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
}

/**
 * What their boot ROMs look for, and wait on USB without: the RP2040 its second
 * stage, 252 bytes with their CRC-32 behind them (datasheet, 2.8.1.3.1), the
 * RP2350 the marker of a block in the first 4 KB (datasheet, 5.1.5).
 */
function rpChipOf(program: Uint8Array): string | undefined {
  const view = new DataView(program.buffer, program.byteOffset, Math.min(program.length, 4 * KB));
  if (view.byteLength >= 256 && view.getUint32(252, true) === crc32(program.subarray(0, 252))) {
    return 'RP2040';
  }
  for (let at = 0; at + 4 <= view.byteLength; at += 4) {
    if (view.getUint32(at, true) === 0xffffded3) return 'RP2350';
  }
  return undefined;
}

const rp = (chip: string, cores: string[], size: number): BoardFirmware => ({
  chip,
  cores,
  form: 'image',
  flash: { base: 0x10000000, size },
  startsAt: [0x10000000],
  chipOf: rpChipOf,
});

/** With the 2 MB of flash a Pico has. */
export const RP2040 = rp('RP2040', ['ARM'], 2 * MB);

/** Each board has a flash of its own size. */
export const rp2350 = (size: number) => rp('RP2350', ['ARM', 'RISC-V'], size);

// ── ESP32 ────────────────────────────────────────────────────────────────────

/** Espressif's chips: the id in the header of their images, and where the ROM reads the bootloader. */
const ESP_CHIPS: Readonly<Record<string, { id: number; bootloader: number }>> = {
  ESP32: { id: 0, bootloader: 0x1000 },
  'ESP32-S2': { id: 2, bootloader: 0x1000 },
  'ESP32-S3': { id: 9, bootloader: 0 },
  'ESP32-S31': { id: 32, bootloader: 0x2000 },
  'ESP32-C2': { id: 12, bootloader: 0 },
  'ESP32-C3': { id: 5, bootloader: 0 },
  'ESP32-C5': { id: 23, bootloader: 0x2000 },
  'ESP32-C6': { id: 13, bootloader: 0 },
  'ESP32-H2': { id: 16, bootloader: 0 },
  'ESP32-P4': { id: 18, bootloader: 0x2000 },
};

/** The first byte of an image, and the word that opens the description only an application has. */
const ESP_IMAGE = 0xe9;
const ESP_APP_DESCRIPTION = 0xabcd5432;

/** The chip a bootloader is for. The ROM starts nothing else: not an application by itself. */
function espChipOf(program: Uint8Array, at: number): string | undefined {
  if (program.length < 0x24 || program[0] !== ESP_IMAGE) return undefined;
  const view = new DataView(program.buffer, program.byteOffset);
  if (view.getUint32(0x20, true) === ESP_APP_DESCRIPTION) return undefined;
  const id = view.getUint16(12, true);
  return Object.keys(ESP_CHIPS).find(
    (chip) => ESP_CHIPS[chip].id === id && ESP_CHIPS[chip].bootloader === at,
  );
}

type Esp32Chip = NonNullable<ReturnType<typeof esp32ChipOf>>;

/** QEMU's machines have 16 MB. */
let esp32FlashSize: (chip: Esp32Chip) => number = () => 16 * MB;

/** For an overlay with engines of its own, which hold less. */
export function setEsp32FlashSize(sizeOf: (chip: Esp32Chip) => number): void {
  esp32FlashSize = sizeOf;
}

function esp32(kind: Esp32Chip): BoardFirmware {
  const chip = kind.toUpperCase();
  return {
    chip,
    cores: kind === 'esp32' || kind === 'esp32-s3' ? ['Xtensa'] : ['RISC-V'],
    form: 'image',
    flash: { base: 0, size: esp32FlashSize(kind) },
    // The other two are for its siblings: a file for one of them says so there.
    startsAt: [...new Set([ESP_CHIPS[chip].bootloader, 0, 0x1000, 0x2000])],
    chipOf: espChipOf,
  };
}

// ── STM32 ────────────────────────────────────────────────────────────────────

/**
 * Their bridge reads the file, and refuses what its board's chip cannot start.
 * It has no reader for a UF2, which goes to it as a hex if it has a program
 * where the chip starts.
 */
function stm32(kind: BoardKind): BoardFirmware {
  const chip = `STM32F${/F(\d)\d\d/.exec(BOARD_KIND_FQBN[kind] ?? '')?.[1]}`;
  return {
    chip,
    cores: ['ARM'],
    form: 'file',
    flash: { base: 0x08000000, size: 1 * MB },
    startsAt: [0x08000000],
    chipOf: (program) => ((program[3] ?? 0xff) === 0xff ? undefined : chip),
  };
}

const OPEN_BOARDS: Partial<Record<BoardKind, BoardFirmware>> = {
  'arduino-uno': ATMEGA328P,
  'arduino-nano': ATMEGA328P,
  'arduino-mega': ATMEGA2560,
  attiny85: avr('ATtiny85', 8 * KB),
  'raspberry-pi-pico': RP2040,
  'pi-pico-w': RP2040,
};

/** The board's row, or null for one that takes no firmware file: it runs Linux, or is an FPGA. */
export function boardFirmware(kind: BoardKind): BoardFirmware | null {
  const row = getProBoard(kind)?.firmware ?? OPEN_BOARDS[kind];
  if (row) return row;
  const chip = esp32ChipOf(kind);
  if (chip) return esp32(chip);
  return isStm32BoardKind(kind) ? stm32(kind) : null;
}
