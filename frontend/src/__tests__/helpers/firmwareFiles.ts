/**
 * Firmware files made in a test, as linkers and their tools write them: an ELF,
 * a UF2, a micro:bit's Universal Hex and an ESP32's flash.
 */
import { binaryToIntelHex } from '../../utils/firmwareFormats';

export interface Piece {
  address: number;
  data: Uint8Array;
}

export const fileOf = (name: string, content: Uint8Array | string): File =>
  new File([typeof content === 'string' ? content : new Uint8Array(content)], name);

/** Bytes that differ from their neighbours, and a table of 0xff among them as erased flash has it. */
export const program = (length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, i) => 1 + (i % 251)).fill(0xff, 0x40, 0x60);

/**
 * An ELF32 with a loadable segment for each piece. With `headersAt` the first
 * one begins there with the ELF's own headers, and zeros up to the piece, as
 * the linkers of the SAMD21, the RA4M1, the MG24 and the nRF52840 make it.
 */
export function elfFile(machine: number, pieces: Piece[], headersAt?: number): Uint8Array {
  const HEADER = 52;
  const PROGRAM_HEADER = 32;
  const own = HEADER + pieces.length * PROGRAM_HEADER;
  const offsets: number[] = [];
  let end = headersAt === undefined ? own : pieces[0].address - headersAt;
  for (const { data } of pieces) {
    offsets.push(end);
    end += data.length;
  }
  const file = new Uint8Array(end);
  const view = new DataView(file.buffer);
  file.set([0x7f, 0x45, 0x4c, 0x46, 1, 1]);
  view.setUint16(18, machine, true);
  view.setUint32(28, HEADER, true);
  view.setUint16(42, PROGRAM_HEADER, true);
  view.setUint16(44, pieces.length, true);
  pieces.forEach(({ address, data }, i) => {
    const [offset, at] =
      i === 0 && headersAt !== undefined ? [0, headersAt] : [offsets[i], address];
    const header = HEADER + i * PROGRAM_HEADER;
    view.setUint32(header, 1, true); // PT_LOAD
    view.setUint32(header + 4, offset, true);
    view.setUint32(header + 12, at, true);
    view.setUint32(header + 16, offsets[i] + data.length - offset, true);
    file.set(data, offsets[i]);
  });
  return file;
}

export interface Uf2Block extends Piece {
  no: number;
  count: number;
  flags?: number;
  family?: number;
}

export function uf2Blocks(blocks: Uf2Block[]): Uint8Array {
  const file = new Uint8Array(blocks.length * 512);
  const view = new DataView(file.buffer);
  blocks.forEach(({ address, data, no, count, flags = 0, family }, i) => {
    const allFlags = family === undefined ? flags : flags | 0x2000;
    [0x0a324655, 0x9e5d5157, allFlags, address, data.length, no, count, family ?? 0].forEach(
      (word, k) => view.setUint32(i * 512 + k * 4, word, true),
    );
    file.set(data, i * 512 + 32);
    view.setUint32(i * 512 + 508, 0x0ab16f30, true);
  });
  return file;
}

/** The blocks of a piece, 256 bytes in each. */
export function blocksOf({ address, data }: Piece, family?: number): Uf2Block[] {
  const count = Math.ceil(data.length / 256);
  return Array.from({ length: count }, (_, no) => {
    const at = no * 256;
    return { address: address + at, data: data.slice(at, at + 256), no, count, family };
  });
}

export const uf2File = (piece: Piece, family?: number) => uf2Blocks(blocksOf(piece, family));

/** One line of a hex file. */
export function hexLine(type: number, address: number, data: ArrayLike<number>): string {
  const bytes = [data.length, address >> 8, address & 0xff, type, ...Array.from(data)];
  bytes.push(-bytes.reduce((sum, byte) => sum + byte, 0) & 0xff);
  return `:${bytes.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

/** The board ids of a Universal Hex. */
export const [MICROBIT_V1_ID, MICROBIT_V2_ID] = [0x9900, 0x9903];

/**
 * A section for each version of the micro:bit, which names it (type 0A). The
 * V2 has its program in records of a type of its own (0D), which a V1 skips.
 */
export function universalHex(sections: { board: number; program: Uint8Array }[]): string {
  const lines = sections.flatMap(({ board, program }) => [
    hexLine(4, 0, [0, 0]),
    hexLine(0x0a, 0, [board >> 8, board & 0xff, 0xc0, 0xde]),
    ...binaryToIntelHex(program)
      .split('\n')
      .slice(0, -1)
      .map((line) => {
        const bytes = Array.from(line.slice(1).match(/../g)!, (byte) => parseInt(byte, 16));
        const [, high, low, type] = bytes;
        return type === 0 && board === MICROBIT_V2_ID
          ? hexLine(0x0d, (high << 8) | low, bytes.slice(4, -1))
          : line;
      }),
    hexLine(0x0b, 0, []),
  ]);
  return `${[...lines, hexLine(1, 0, [])].join('\n')}\n`;
}

/** Espressif's chips: the id in the header of an image, and where the ROM reads the bootloader. */
export const ESP_IMAGES = {
  ESP32: { id: 0, bootloader: 0x1000 },
  'ESP32-S3': { id: 9, bootloader: 0 },
  'ESP32-C3': { id: 5, bootloader: 0 },
  'ESP32-C6': { id: 13, bootloader: 0 },
  'ESP32-C5': { id: 23, bootloader: 0x2000 },
  'ESP32-P4': { id: 18, bootloader: 0x2000 },
  'ESP32-S31': { id: 32, bootloader: 0x2000 },
} as const;

/** An image's header with nothing behind it. An application has its description there. */
export function espImage(id: number, isApp = false): Uint8Array {
  const image = program(0x100);
  image.set([0xe9, 1, 2, 0x20]);
  image.set([id, 0], 12);
  if (isApp) image.set([0x32, 0x54, 0xcd, 0xab], 0x20);
  return image;
}

/** The flash of an ESP32 as esptool merges it: the bootloader, and the application at 0x10000. */
export function espFlash(chip: keyof typeof ESP_IMAGES, size = 0x10100): Uint8Array {
  const { id, bootloader } = ESP_IMAGES[chip];
  const flash = new Uint8Array(size).fill(0xff);
  flash.set(espImage(id), bootloader);
  flash.set(espImage(id, true), 0x10000);
  return flash;
}
