/**
 * The files a program comes in, read into the pieces it is made of and the
 * address each one goes to: Intel HEX, ELF and UF2. (A .bin says nothing of its
 * address: utils/firmwareLoader.ts knows where it goes.)
 *
 * They read as a programmer does: a file that is damaged or cut short is
 * refused, and what is no part of the program is left out.
 */

/** A piece of a program and the address it goes to. */
export interface Segment {
  address: number;
  data: Uint8Array;
  /** Of a file for several chips, the one this piece is for (CHIP_OF_TARGET, lib/boardFirmware.ts). */
  target?: number;
}

/**
 * Why a board does not take a file. The code names the text the user reads
 * (editor.firmware in the locales, refusalText in utils/firmwareLoader.ts); the
 * message says it in English and with more detail, for the console and the logs.
 */
export type RefusalCode =
  | 'unreadable'
  | 'otherChip'
  | 'nothingToStart'
  | 'needsMerged'
  | 'tooLarge'
  | 'takesNone';

export class FirmwareRefusal extends Error {
  readonly code: RefusalCode;
  readonly params: Record<string, string>;

  constructor(code: RefusalCode, message: string, params: Record<string, string> = {}) {
    super(message);
    this.name = 'FirmwareRefusal';
    this.code = code;
    this.params = params;
  }
}

const unreadable = (reason: string) => new FirmwareRefusal('unreadable', reason);

// ── Intel HEX ────────────────────────────────────────────────────────────────

/** Record types. The last two are of a micro:bit's Universal Hex, one file for both of its versions. */
const HEX_DATA = 0x00;
const HEX_END = 0x01;
const HEX_SEGMENT = 0x02;
const HEX_LINEAR = 0x04;
const HEX_BOARD = 0x0a;
const HEX_BOARD_DATA = 0x0d;

/** The bytes of a record without its checksum, or null for a line that is no whole record. */
function hexRecordBytes(line: string): Uint8Array | null {
  if (!/^:(?:[0-9a-f]{2}){5,}$/i.test(line)) return null;
  const bytes = new Uint8Array((line.length - 1) / 2);
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(line.slice(1 + i * 2, 3 + i * 2), 16);
    sum += bytes[i];
  }
  return bytes[0] === bytes.length - 5 && (sum & 0xff) === 0 ? bytes.subarray(0, -1) : null;
}

export function readIntelHex(text: string): Segment[] {
  const segments: Segment[] = [];
  /** What the 16 bits of an address count from. */
  let from = 0;
  let target: number | undefined;
  let ended = false;
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.trim();
    if (line === '') continue;
    const record = hexRecordBytes(line);
    const type = record?.[3];
    if (ended && target === undefined) {
      // Text after the end is no part of the file. Data there is a second file,
      // which some programmers write and others drop.
      if (type === HEX_DATA) throw unreadable('The hex file has data after its end record');
      continue;
    }
    if (!record) throw unreadable(`The hex file has a damaged line: ${line.slice(0, 50)}`);
    const data = record.subarray(4);
    const word = (record[4] << 8) | record[5];
    ended = type === HEX_END;
    if (type === HEX_DATA || type === HEX_BOARD_DATA) {
      segments.push({ address: from + ((record[1] << 8) | record[2]), data, target });
    } else if (type === HEX_SEGMENT) {
      from = word * 16;
    } else if (type === HEX_LINEAR) {
      from = word * 65536;
    } else if (type === HEX_BOARD) {
      target = word;
    }
  }
  if (!ended) throw unreadable('The hex file is cut short: its end record is missing');
  return segments;
}

/** One line of an Intel HEX file. */
function hexRecord(type: number, address: number, data: ArrayLike<number>): string {
  const bytes = [data.length, (address >> 8) & 0xff, address & 0xff, type, ...Array.from(data)];
  // Two's complement checksum
  bytes.push(-bytes.reduce((sum, b) => sum + b, 0) & 0xff);
  return ':' + bytes.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

/** A flash's bytes from `base` on as Intel HEX text, 16 to a line. */
export function binaryToIntelHex(data: Uint8Array, base = 0): string {
  const lines: string[] = [];
  const BYTES_PER_LINE = 16;
  // A data record has the low 16 bits of its address: the others go before each next 64 KB.
  let upper = 0;

  for (let at = 0; at < data.length; at += BYTES_PER_LINE) {
    const address = base + at;
    if (address >>> 16 !== upper) {
      upper = address >>> 16;
      lines.push(hexRecord(HEX_LINEAR, 0, [upper >>> 8, upper & 0xff]));
    }
    lines.push(hexRecord(HEX_DATA, address, data.subarray(at, at + BYTES_PER_LINE)));
  }

  lines.push(hexRecord(HEX_END, 0, []));
  return lines.join('\n');
}

// ── ELF ──────────────────────────────────────────────────────────────────────

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]; // \x7FELF

/** The size of the header an ELF32 file starts with. */
const ELF32_HEADER = 52;

export const isElf = (bytes: Uint8Array): boolean =>
  ELF_MAGIC.every((byte, i) => bytes[i] === byte);

/** The loadable (PT_LOAD) segments of a 32-bit ELF file, at their physical addresses. */
export function readElf(bytes: Uint8Array): Segment[] {
  if (!isElf(bytes)) throw unreadable('This is not an ELF file');
  if (bytes.length < ELF32_HEADER) {
    throw unreadable('The ELF file is cut short: its header is not whole');
  }
  if (bytes[4] !== 1) throw unreadable('Only 32-bit ELF files are supported');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const littleEndian = bytes[5] === 1;
  const u16 = (at: number) => view.getUint16(at, littleEndian);
  const u32 = (at: number) => view.getUint32(at, littleEndian);

  const headers = u32(28); // e_phoff
  const headerSize = u16(42); // e_phentsize
  const headerCount = u16(44); // e_phnum
  if (headers === 0 || headerCount === 0) throw unreadable('ELF file has no program headers');
  if (headers + headerCount * headerSize > bytes.length) {
    throw unreadable('The ELF file is cut short: its program headers are not whole');
  }
  /** Where the ELF's own headers end, at the start of the file. */
  const ownEnd = headers === ELF32_HEADER ? headers + headerCount * headerSize : ELF32_HEADER;

  const PT_LOAD = 1;
  const segments: Segment[] = [];
  for (let header = headers; header < headers + headerCount * headerSize; header += headerSize) {
    const size = u32(header + 16); // p_filesz
    if (u32(header) !== PT_LOAD || size === 0) continue;
    const offset = u32(header + 4);
    const end = offset + size;
    if (end > bytes.length) {
      throw unreadable(`ELF segment at offset 0x${offset.toString(16)} extends beyond file`);
    }
    // Some linkers begin the first segment with the ELF's own headers, and
    // zeros from there to where the program is.
    let start = offset;
    if (offset < ownEnd) {
      start = ownEnd;
      while (start + 4 <= end && u32(start) === 0) start += 4;
    }
    if (start >= end) continue;
    segments.push({ address: u32(header + 12) + start - offset, data: bytes.subarray(start, end) });
  }
  if (segments.length === 0) throw unreadable('No loadable segments found in ELF file');
  return segments;
}

// ── UF2 ──────────────────────────────────────────────────────────────────────

const UF2_BLOCK = 512;
const UF2_START = 0x0a324655;
const UF2_START_2 = 0x9e5d5157;
const UF2_END = 0x0ab16f30;
/** The most bytes a block carries. */
const UF2_PAYLOAD = 476;

/** Flags of a block: it is not for the main flash, it is a piece of another file, it names its chip. */
const UF2_NOT_MAIN_FLASH = 0x0001;
const UF2_FILE_CONTAINER = 0x1000;
const UF2_FAMILY = 0x2000;

/**
 * A RP2350's file may begin with a block that steers around an erratum of its
 * boot ROM (RP2350-E10): of this family, and with 0xef in all of its bytes. It
 * is no part of the program, and counts a second block that is not there.
 */
const RP2350_ABSOLUTE = 0xe48bff57;
const isE10Block = (target: number | undefined, data: Uint8Array) =>
  target === RP2350_ABSOLUTE && data.every((byte) => byte === 0xef);

export function isUf2(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
  return view.getUint32(0, true) === UF2_START && view.getUint32(4, true) === UF2_START_2;
}

export function readUf2(bytes: Uint8Array): Segment[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segments: Segment[] = [];
  /**
   * The numbers of the blocks seen, by how many the block says there are: of
   * several files put one behind the other, each counts its own.
   */
  const seen = new Map<number, Set<number>>();
  for (let at = 0; at + UF2_BLOCK <= bytes.length; at += UF2_BLOCK) {
    const u32 = (field: number) => view.getUint32(at + field, true);
    // A bootloader passes over such a block. If it was one of the program's, its number is missing.
    if (u32(0) !== UF2_START || u32(4) !== UF2_START_2 || u32(508) !== UF2_END) continue;
    const flags = u32(8);
    const target = flags & UF2_FAMILY ? u32(28) : undefined;
    const size = u32(16);
    if (size > UF2_PAYLOAD) throw unreadable(`A block of the UF2 file claims ${size} bytes`);
    const data = bytes.subarray(at + 32, at + 32 + size);
    if (isE10Block(target, data)) continue;
    const count = u32(24);
    seen.set(count, (seen.get(count) ?? new Set()).add(u32(20)));
    if (flags & (UF2_NOT_MAIN_FLASH | UF2_FILE_CONTAINER)) continue;
    segments.push({ address: u32(12), data, target });
  }
  if (segments.length === 0) throw unreadable('The UF2 file has no blocks of a program');
  for (const [count, numbers] of seen) {
    if (numbers.size < count) {
      throw unreadable(`The UF2 file is cut short: it has ${numbers.size} of its ${count} blocks`);
    }
  }
  return segments;
}
