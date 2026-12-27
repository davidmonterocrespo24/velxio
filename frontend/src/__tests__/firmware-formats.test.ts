/**
 * The files a program comes in, read into its pieces and their addresses
 * (utils/firmwareFormats.ts): what tools put in them besides the program is
 * left out, and a damaged one is refused.
 */
import { describe, expect, it } from 'vitest';
import {
  binaryToIntelHex,
  readElf,
  readIntelHex,
  readUf2,
  type Segment,
} from '../utils/firmwareFormats';
import {
  blocksOf,
  elfFile,
  hexLine,
  MICROBIT_V1_ID,
  MICROBIT_V2_ID,
  program,
  uf2Blocks,
  uf2File,
  universalHex,
} from './helpers/firmwareFiles';

const END = ':00000001FF';

/** The pieces one behind the other: where the first begins, and the bytes. */
function joined(segments: Segment[]): { address: number; data: number[] } {
  let next = segments[0].address;
  for (const { address, data } of segments) {
    expect(address).toBe(next);
    next += data.length;
  }
  return { address: segments[0].address, data: segments.flatMap(({ data }) => Array.from(data)) };
}

describe('a hex file', () => {
  it('has its data at the addresses its records give', () => {
    const text = [
      hexLine(4, 0, [0x10, 0x00]),
      hexLine(0, 0x0100, [1, 2]),
      hexLine(5, 0, [0x10, 0, 1, 0]), // where to start: no part of the program
      hexLine(2, 0, [0x20, 0x00]),
      hexLine(0, 0x0008, [3]),
      END,
    ].join('\r\n');
    expect(readIntelHex(text)).toEqual([
      { address: 0x10000100, data: Uint8Array.of(1, 2) },
      { address: 0x20008, data: Uint8Array.of(3) },
    ]);
  });

  it('is what binaryToIntelHex writes, at any address', () => {
    const flash = program(0x100);
    const text = binaryToIntelHex(flash, 0x1000ffc0);
    expect(text.split('\n')).toHaveLength(16 + 2 + 1); // the data, two upper halves, the end
    expect(joined(readIntelHex(text))).toEqual({ address: 0x1000ffc0, data: Array.from(flash) });
  });

  it.each([
    ['with a wrong checksum', ':0100000011EF', 'a damaged line'],
    ['with a line cut short', ':10000000112233', 'a damaged line'],
    ['with a line that is no record', 'Not found', 'a damaged line'],
    ['with no end', hexLine(0, 0, [1]), 'its end record is missing'],
    ['with a return alone after a line', `${hexLine(0, 1, [1])}\r${END}`, 'a damaged line'],
    ['with a second one behind it', `${END}\n${hexLine(0, 0, [1])}\n${END}`, 'data after its end'],
  ])('%s is refused', (_what, text, why) => {
    expect(() => readIntelHex(`${hexLine(0, 0, [7])}\n${text}\n`)).toThrow(why);
  });

  it('may have text behind its end', () => {
    expect(readIntelHex(`${hexLine(0, 0, [7])}\n${END}\nbuilt by hand\n`)).toHaveLength(1);
  });

  it('for both versions of the micro:bit says which piece is for which', () => {
    const [v1, v2] = [program(48), program(96).reverse()];
    const segments = readIntelHex(
      universalHex([
        { board: MICROBIT_V1_ID, program: v1 },
        { board: MICROBIT_V2_ID, program: v2 },
      ]),
    );
    const of = (board: number) => joined(segments.filter(({ target }) => target === board));
    expect(of(MICROBIT_V1_ID)).toEqual({ address: 0, data: Array.from(v1) });
    expect(of(MICROBIT_V2_ID)).toEqual({ address: 0, data: Array.from(v2) });
  });
});

describe('an ELF', () => {
  const pieces = [
    { address: 0x4000, data: program(64) },
    { address: 0x6000, data: program(16) },
  ];

  it.each([
    ['behind its headers', undefined],
    ['in a segment that begins with them', 0],
  ])('has its program %s', (_where, headersAt) => {
    expect(readElf(elfFile(0x28, pieces, headersAt))).toEqual(pieces);
  });

  it('whose segment has nothing but its headers has one piece less', () => {
    const file = elfFile(0x28, [{ address: 0x200, data: new Uint8Array(4) }, pieces[1]], 0);
    expect(readElf(file)).toEqual([pieces[1]]);
  });
});

describe('a UF2', () => {
  const RP2350 = 0xe48bff59;
  const piece = { address: 0x10000000, data: program(700) };

  it('has its program in its blocks, with the chip it is for', () => {
    const segments = readUf2(uf2File(piece, RP2350));
    expect(joined(segments)).toEqual({ ...piece, data: Array.from(piece.data) });
    expect(new Set(segments.map(({ target }) => target))).toEqual(new Set([RP2350]));
    expect(readUf2(uf2File(piece))[0].target).toBeUndefined();
  });

  it('of a RP2350 may begin with a block that is no part of it', () => {
    const e10 = {
      address: 0x10ffff00,
      data: new Uint8Array(256).fill(0xef),
      no: 0,
      count: 2,
      flags: 0x8000,
      family: 0xe48bff57,
    };
    const segments = readUf2(uf2Blocks([e10, ...blocksOf(piece, RP2350)]));
    expect(joined(segments).address).toBe(0x10000000);
    // A program for the same family, whatever its partitions, is one.
    expect(readUf2(uf2File(piece, e10.family))).toHaveLength(3);
  });

  it('may have blocks that are not for the main flash, and count all the same', () => {
    const blocks = blocksOf(piece);
    blocks[1].flags = 0x0001;
    expect(readUf2(uf2Blocks(blocks)).map(({ address }) => address)).toEqual([
      0x10000000, 0x10000200,
    ]);
  });

  const damaged = uf2File(piece);
  damaged[512 + 508] ^= 1;
  const [first] = blocksOf(piece);
  const tooLong = uf2Blocks([first]);
  tooLong.set([0xff, 0x01], 16);
  it.each([
    ['cut short', uf2File(piece).slice(0, 1200), 'it has 2 of its 3 blocks'],
    ['with a damaged block', damaged, 'it has 2 of its 3 blocks'],
    ['with a block over its size', tooLong, 'claims 511 bytes'],
    ['with no program', uf2Blocks([{ ...first, count: 1, flags: 1 }]), 'no blocks of a program'],
    ['that is no more than a name', new Uint8Array(100), 'no blocks of a program'],
  ])('%s is refused', (_what, bytes, why) => {
    expect(() => readUf2(bytes)).toThrow(why);
  });

  it('for two chips counts its blocks for each, or all in one', () => {
    const theirs = blocksOf({ ...piece, data: program(300) }, 0xe48bff56);
    const mine = blocksOf(piece, RP2350);
    expect(readUf2(uf2Blocks([...theirs, ...mine]))).toHaveLength(5);
    expect(() => readUf2(uf2Blocks([...theirs, ...mine.slice(1)]))).toThrow('2 of its 3 blocks');
    const inOne = [...theirs, ...mine].map((block, no) => ({ ...block, no, count: 5 }));
    expect(readUf2(uf2Blocks(inOne))).toHaveLength(5);
    expect(() => readUf2(uf2Blocks(inOne.slice(1)))).toThrow('4 of its 5 blocks');
  });
});
