/**
 * A small program for each chip a board of Velxio has, where its builds put it,
 * and the check that a board takes the one for its chip in every form a file
 * comes in. Both trees walk their boards with it: upload-firmware.test.ts here,
 * uploadedFirmware.test.ts in the overlay.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { boardFirmware } from '../../lib/boardFirmware';
import type { BoardKind } from '../../types/board';
import { binaryToIntelHex } from '../../utils/firmwareFormats';
import { readFirmwareFile } from '../../utils/firmwareLoader';
import { hexToUint8Array } from '../../utils/hexParser';
import { b64ToBytes, bytesToB64 } from '../../utils/sdCardFiles';
import {
  elfFile,
  ESP_IMAGES,
  espFlash,
  espImage,
  fileOf,
  program,
  uf2File,
  type Piece,
} from './firmwareFiles';

const [X86, ARM, AVR, XTENSA, RISCV] = [0x03, 0x28, 0x53, 0x5e, 0xf3];

interface Sample extends Piece {
  /** The processor its ELF names. */
  machine: number;
  /** What its UF2 names it by, in Microsoft's uf2families.json. */
  family?: number;
  /** Where the segment begins that its linker maps the ELF's own headers in. */
  headersAt?: number;
}

/** A program for a Cortex-M: the stack, the handlers, and what they would run. */
function cortexM(at: number): Uint8Array {
  const data = program(0x400);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x20008000, true);
  for (let vector = 4; vector < 0x40; vector += 4) view.setUint32(vector, at + 0x201, true);
  return data;
}
const arm = (address: number, family?: number, headersAt?: number): Sample => ({
  address,
  data: cortexM(address),
  machine: ARM,
  family,
  headersAt,
});

/** A Pico's, whose first 256 bytes have a checksum the chip asks for. */
const blink = readFileSync(join(__dirname, '../fixtures/rp2040-blink/rp2040-blink.ino.bin'));

/** The marker of a block that a RP2350 looks for, where the build of a sketch has it. */
const withBlock = program(0x400);
withBlock.set([0xd3, 0xde, 0xff, 0xff], 0x114);

const ESP_FAMILIES = {
  ESP32: 0x1c5f21b0,
  'ESP32-S3': 0xc47e5767,
  'ESP32-C3': 0xd42ba06c,
  'ESP32-C6': 0x540ddf62,
  'ESP32-C5': 0xf71c0343,
  'ESP32-P4': 0x3d308e94,
  'ESP32-S31': 0x3101f7c1,
};
const esp = (chip: keyof typeof ESP_FAMILIES): Sample => ({
  address: 0,
  data: espFlash(chip),
  machine: chip === 'ESP32' || chip === 'ESP32-S3' ? XTENSA : RISCV,
  family: ESP_FAMILIES[chip],
});

export const SAMPLES: Readonly<Record<string, Sample>> = {
  ATmega328P: { address: 0, data: program(0x400), machine: AVR },
  ATmega2560: { address: 0, data: program(0x11000), machine: AVR },
  ATtiny85: { address: 0, data: program(0x400), machine: AVR },
  RP2040: {
    address: 0x10000000,
    data: new Uint8Array(blink),
    machine: ARM,
    family: 0xe48bff56,
  },
  RP2350: { address: 0x10000000, data: withBlock, machine: RISCV, family: 0xe48bff5a },
  nRF52833: arm(0, 0x621e937a),
  nRF52840: arm(0x27000, 0xada52840, 0x20000),
  nRF54L15: arm(0, 0xada54b15),
  SAMD21: arm(0x2000, 0x68ed2b88, 0),
  RA4M1: arm(0x4000, 0x7be8976d, 0),
  EFR32MG24: arm(0x08006000, undefined, 0x08000000),
  STM32F1: arm(0x08000000, 0x5ee21072),
  STM32F2: arm(0x08000000, 0x5d1a0a2e),
  STM32F4: arm(0x08000000, 0x57755a57),
  ...Object.fromEntries(
    Object.keys(ESP_FAMILIES).map((chip) => [chip, esp(chip as keyof typeof ESP_FAMILIES)]),
  ),
};

/**
 * The board takes the program of its chip in each form, and its loader has the
 * same flash each time. It refuses the UF2 of every other chip, an ELF of
 * another processor and a program larger than its flash, each with its reason.
 */
export async function expectBoardTakesItsProgram(kind: BoardKind): Promise<void> {
  const { chip, form, flash } = boardFirmware(kind)!;
  const sample = SAMPLES[chip];
  expect(sample, `a program for a ${chip}`).toBeDefined();
  const { address, data, machine, family, headersAt } = sample;
  const elf = elfFile(machine, [sample], headersAt);

  const upload = (name: string, content: Uint8Array | string) =>
    readFirmwareFile(fileOf(name, content), kind);
  /** What the loader has in the flash from the program's address on. */
  const expectFlashed = async (name: string, content: Uint8Array | string) => {
    const { program: text } = await upload(name, content);
    const bytes =
      form === 'image' ? b64ToBytes(text) : hexToUint8Array(text, flash.size, flash.base);
    // As text: a comparison of so many numbers one by one takes seconds.
    expect(bytesToB64(bytes.slice(address - flash.base)), name).toBe(bytesToB64(data));
  };
  const expectRefused = (name: string, content: Uint8Array | string, refusal: object) =>
    expect(upload(name, content), name).rejects.toMatchObject(refusal);

  await expectFlashed('a.hex', binaryToIntelHex(data, address));
  await expectFlashed('a.uf2', uf2File(sample, family));
  if (form === 'file') {
    // Its bridge reads the file by itself.
    expect((await upload('a.bin', data)).program).toBe(bytesToB64(data));
    expect((await upload('a.elf', elf)).program).toBe(bytesToB64(elf));
  } else {
    await expectFlashed('a.bin', data);
    await expectRefused('larger.bin', larger(sample, flash), { code: 'tooLarge' });
  }
  if (chip in ESP_IMAGES) {
    // What a build's .elf and .ino.bin have is the application, without the bootloader.
    const { id } = ESP_IMAGES[chip as keyof typeof ESP_IMAGES];
    const refusal = { code: 'needsMerged', params: { chip } };
    await expectRefused('app.bin', espImage(id, true), refusal);
    await expectRefused('app.elf', elfFile(machine, [{ address: 0x42000020, data }]), refusal);
  } else if (form !== 'file') {
    await expectFlashed('a.elf', elf);
  }

  for (const [theirs, other] of Object.entries(SAMPLES)) {
    if (theirs === chip || !other.family) continue;
    const block = { address: other.address, data: other.data.slice(0, 256) };
    const refusal = { code: 'otherChip', params: { theirs, chip } };
    await expectRefused(`${theirs}.uf2`, uf2File(block, other.family), refusal);
  }
  await expectRefused('x86.elf', elfFile(X86, [sample]), { code: 'otherChip' });
}

/** A flash with the program in it, and a byte more than it holds. */
function larger({ address, data }: Piece, flash: { base: number; size: number }): Uint8Array {
  const bytes = new Uint8Array(flash.size + 1).fill(1);
  bytes.set(data, address - flash.base);
  return bytes;
}

/** It runs Linux or is an FPGA: there is no program to put in its flash. */
export async function expectBoardTakesNoFile(kind: BoardKind): Promise<void> {
  expect(boardFirmware(kind)).toBeNull();
  await expect(readFirmwareFile(fileOf('a.bin', program(0x400)), kind)).rejects.toMatchObject({
    code: 'takesNone',
  });
}
