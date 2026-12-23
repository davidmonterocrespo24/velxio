/**
 * Firmware file loader — reads .hex, .bin, and .elf files and converts them
 * into the string format expected by compileBoardProgram().
 *
 * - AVR boards expect Intel HEX text
 * - RP2040 boards expect base64-encoded raw binary
 * - ESP32 boards expect base64-encoded binary (merged flash image or raw app)
 * - STM32 boards take an ELF whole, in base64, as a compile leaves it
 */

import { BOARD_KIND_FQBN, isStm32BoardKind, type BoardKind } from '../types/board';
import { esp32ChipOf } from '../types/boardOptions';

// ── Format detection ─────────────────────────────────────────────────────────

export type FirmwareFormat = 'hex' | 'bin' | 'elf';

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]; // \x7FELF

export function detectFirmwareFormat(filename: string, bytes: Uint8Array): FirmwareFormat {
  // Check ELF magic
  if (
    bytes.length >= 4 &&
    bytes[0] === ELF_MAGIC[0] &&
    bytes[1] === ELF_MAGIC[1] &&
    bytes[2] === ELF_MAGIC[2] &&
    bytes[3] === ELF_MAGIC[3]
  ) {
    return 'elf';
  }

  // Check file extension
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (ext === 'hex' || ext === 'ihex') return 'hex';
  if (ext === 'elf') return 'elf';

  // Check if content looks like Intel HEX (first non-empty line starts with ':')
  const firstByte = bytes[0];
  if (firstByte === 0x3a) return 'hex'; // ':' character

  return 'bin';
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

/** The processor an Arduino core builds for, by the core's architecture (the second field of an FQBN). */
const CORE_MACHINES: Record<string, number> = {
  avr: EM_AVR,
  nrf52: EM_ARM,
  nrf54l15clean: EM_ARM,
  renesas_uno: EM_ARM,
  rp2040: EM_ARM,
  samd: EM_ARM,
  silabs: EM_ARM,
  stm32: EM_ARM,
};

/** Of the rp2040 core's boards, the ones with a RP2350 have cores of both kinds, and their FQBN names one. */
const HAS_BOTH_KINDS = /:arch=/;

/** Whether an ELF is for the kind of processor the board has. A board nothing here knows takes any. */
export function elfFitsBoard(elf: ElfInfo, boardKind: BoardKind): boolean {
  const esp32 = esp32ChipOf(boardKind);
  if (esp32) {
    return elf.machine === (esp32 === 'esp32' || esp32 === 'esp32-s3' ? EM_XTENSA : EM_RISCV);
  }
  const fqbn = BOARD_KIND_FQBN[boardKind] ?? '';
  const machine = CORE_MACHINES[fqbn.split(':')[1] ?? ''];
  if (machine === undefined || elf.machine === machine) return true;
  return elf.machine === EM_RISCV && HAS_BOTH_KINDS.test(fqbn);
}

// ── ELF program extraction ───────────────────────────────────────────────────

/** A piece of a program and the physical address it goes to. */
interface LoadSegment {
  paddr: number;
  data: Uint8Array;
}

/** The size of the header an ELF32 file starts with. */
const ELF32_HEADER = 52;

/** Where the flash ends in the ELF files of avr-gcc: the RAM, the EEPROM and the fuses come after it. */
const AVR_FLASH_END = 0x800000;

/**
 * The loadable (PT_LOAD) segments of a 32-bit ELF file, by address. Throws, with
 * the reason, for a file that is no such ELF and for one that is not whole.
 */
function loadSegmentsOf(bytes: Uint8Array): LoadSegment[] {
  if (ELF_MAGIC.some((byte, i) => bytes[i] !== byte)) {
    throw new Error('This is not an ELF file');
  }
  if (bytes.length < ELF32_HEADER) {
    throw new Error('The ELF file is cut short: its header is not whole');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const is32bit = bytes[4] === 1;
  const isLE = bytes[5] === 1;

  if (!is32bit) {
    throw new Error('Only 32-bit ELF files are supported');
  }

  const u16 = (off: number) => (isLE ? view.getUint16(off, true) : view.getUint16(off, false));
  const u32 = (off: number) => (isLE ? view.getUint32(off, true) : view.getUint32(off, false));

  // ELF32 header fields
  const e_phoff = u32(28); // program header table offset
  const e_phentsize = u16(42); // program header entry size
  const e_phnum = u16(44); // number of program header entries

  if (e_phoff === 0 || e_phnum === 0) {
    throw new Error('ELF file has no program headers');
  }

  // Collect PT_LOAD segments
  const PT_LOAD = 1;
  const segments: LoadSegment[] = [];

  for (let i = 0; i < e_phnum; i++) {
    const phOff = e_phoff + i * e_phentsize;
    if (phOff + e_phentsize > bytes.length) {
      throw new Error('The ELF file is cut short: its program headers are not whole');
    }

    const p_type = u32(phOff);
    if (p_type !== PT_LOAD) continue;

    const p_offset = u32(phOff + 4);
    const p_paddr = u32(phOff + 12);
    const p_filesz = u32(phOff + 16);

    if (p_filesz === 0) continue;
    if (p_offset + p_filesz > bytes.length) {
      throw new Error(`ELF segment at offset 0x${p_offset.toString(16)} extends beyond file`);
    }

    segments.push({
      paddr: p_paddr,
      data: bytes.slice(p_offset, p_offset + p_filesz),
    });
  }

  if (segments.length === 0) {
    throw new Error('No loadable segments found in ELF file');
  }

  return segments.sort((a, b) => a.paddr - b.paddr);
}

/** A program's segments in one image, from its lowest physical address on. */
function flatImage(segments: LoadSegment[]): Uint8Array {
  const baseAddr = segments[0].paddr;
  const lastSeg = segments[segments.length - 1];
  const totalSize = lastSeg.paddr - baseAddr + lastSeg.data.length;
  const result = new Uint8Array(totalSize);

  for (const seg of segments) {
    result.set(seg.data, seg.paddr - baseAddr);
  }

  return result;
}

/**
 * Extract loadable (PT_LOAD) segments from a 32-bit ELF file.
 * Returns a flat binary image starting at the lowest physical address.
 */
export function extractLoadSegmentsFromElf(bytes: Uint8Array): Uint8Array {
  return flatImage(loadSegmentsOf(bytes));
}

// ── Binary ↔ Intel HEX conversion ───────────────────────────────────────────

/** One line of an Intel HEX file. */
function hexRecord(type: number, address: number, data: ArrayLike<number>): string {
  const bytes = [data.length, (address >> 8) & 0xff, address & 0xff, type, ...Array.from(data)];
  // Two's complement checksum
  bytes.push(-bytes.reduce((sum, b) => sum + b, 0) & 0xff);
  return ':' + bytes.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

/** Convert a flat binary to Intel HEX text format (16 bytes per data record). */
export function binaryToIntelHex(data: Uint8Array): string {
  const lines: string[] = [];
  const BYTES_PER_LINE = 16;

  for (let addr = 0; addr < data.length; addr += BYTES_PER_LINE) {
    // A data record has the low 16 bits of its address: the others go before each next 64 KB.
    if (addr > 0 && (addr & 0xffff) === 0) {
      lines.push(hexRecord(0x04, 0, [(addr >>> 24) & 0xff, (addr >>> 16) & 0xff]));
    }
    lines.push(hexRecord(0x00, addr, data.subarray(addr, addr + BYTES_PER_LINE)));
  }

  lines.push(hexRecord(0x01, 0, []));
  return lines.join('\n');
}

/** Convert ArrayBuffer to base64 string. */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// ── Board classification helpers ─────────────────────────────────────────────

const AVR_BOARDS = new Set<BoardKind>(['arduino-uno', 'arduino-nano', 'arduino-mega', 'attiny85']);

const RP2040_BOARDS = new Set<BoardKind>(['raspberry-pi-pico', 'pi-pico-w']);

function isAvrBoard(kind: BoardKind): boolean {
  return AVR_BOARDS.has(kind);
}

function isRp2040Board(kind: BoardKind): boolean {
  return RP2040_BOARDS.has(kind);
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

const MAX_FILE_SIZE = 16 * 1024 * 1024; // 16 MB absolute max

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
  if (file.size > MAX_FILE_SIZE) {
    throw new Error(
      `File too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Max ${MAX_FILE_SIZE / 1024 / 1024} MB.`,
    );
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const format = detectFirmwareFormat(file.name, bytes);

  let elfInfo: ElfInfo | null = null;
  let program: string;
  let message: string;

  switch (format) {
    case 'hex': {
      // Intel HEX — read as text
      const text = new TextDecoder().decode(bytes);
      if (isAvrBoard(boardKind)) {
        // AVR/RISC-V: pass HEX text directly
        program = text;
      } else {
        // Non-AVR boards: we could parse HEX → binary → base64, but loadHex also exists
        // for ESP32-C3 and RISC-V. Pass as text and let compileBoardProgram route it.
        program = text;
      }
      message = `Loaded Intel HEX firmware (${(file.size / 1024).toFixed(1)} KB)`;
      break;
    }

    case 'bin': {
      // Raw binary — convert to base64
      program = arrayBufferToBase64(buffer);
      message = `Loaded binary firmware (${(file.size / 1024).toFixed(1)} KB)`;
      break;
    }

    case 'elf': {
      elfInfo = detectArchitectureFromElf(bytes);
      const archName = elfInfo?.architectureName ?? 'unknown';

      // Every board refuses a file that is not whole, here, where the user reads why.
      const segments = loadSegmentsOf(bytes);

      if (isStm32BoardKind(boardKind)) {
        // Its segments say where in the flash each part goes, which the flat
        // image below does not: a program linked behind a bootloader would
        // run from the wrong place.
        program = arrayBufferToBase64(buffer);
        message = `Loaded ELF firmware (${archName}, ${(file.size / 1024).toFixed(1)} KB)`;
        break;
      }

      if (isAvrBoard(boardKind)) {
        // AVR needs Intel HEX text, of what goes to the flash
        const flash = segments.filter((segment) => segment.paddr < AVR_FLASH_END);
        program = binaryToIntelHex(flatImage(flash.length > 0 ? flash : segments));
        message = `Loaded ELF firmware (${archName}, ${(file.size / 1024).toFixed(1)} KB) → Intel HEX`;
      } else {
        // RP2040/ESP32 need base64 binary
        program = arrayBufferToBase64(flatImage(segments).buffer);
        message = `Loaded ELF firmware (${archName}, ${(file.size / 1024).toFixed(1)} KB) → binary`;
      }
      break;
    }
  }

  return { program, format, elfInfo, message };
}
