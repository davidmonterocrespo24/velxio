// @vitest-environment jsdom
/**
 * "Upload firmware": a file becomes the program its board's loader reads, by the
 * board's row in lib/boardFirmware.ts, or the board refuses it and says why, in
 * the toolbar and in the page's language. The store asks the same of a program
 * it kept, and one board's refusal is no other board's (velxio/velxio-prod#647).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompilationConsole } from '../components/editor/CompilationConsole';
import { EditorToolbar } from '../components/editor/EditorToolbar';
import { i18n, loadLocale } from '../i18n';
import { rp2350, setEsp32FlashSize } from '../lib/boardFirmware';
import { registerProBoards, type ProBoardSimulator } from '../lib/proBoardRegistry';
import type { Esp32Bridge } from '../simulation/Esp32Bridge';
import { installEsp32BridgeFactory } from '../simulation/Esp32BridgeFactory';
import { installStm32EngineFactory } from '../simulation/Stm32EngineFactory';
import { useSimulatorStore } from '../store/useSimulatorStore';
import {
  BOARD_KIND_LABELS,
  isPiBoardKind,
  type BoardInstance,
  type BoardKind,
} from '../types/board';
import type { CompilationLog } from '../utils/compilationLogger';
import { binaryToIntelHex } from '../utils/firmwareFormats';
import { readFirmwareFile, refusalText } from '../utils/firmwareLoader';
import { hexToUint8Array } from '../utils/hexParser';
import { b64ToBytes, bytesToB64 } from '../utils/sdCardFiles';
import {
  expectBoardTakesItsProgram,
  expectBoardTakesNoFile,
  SAMPLES,
} from './helpers/boardUploads';
import { espFlash, espImage, fileOf, program, uf2File } from './helpers/firmwareFiles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MB = 1024 * 1024;
const fixture = (path: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', path)));
const store = () => useSimulatorStore.getState();
const boardOf = (id: string) => store().boards.find((b) => b.id === id)!;

afterEach(async () => {
  for (const { id } of [...store().boards]) store().removeBoard(id);
  installEsp32BridgeFactory(null);
  installStm32EngineFactory(null);
  setEsp32FlashSize(() => 16 * MB);
  await i18n.changeLanguage('en');
  vi.restoreAllMocks();
});

describe('every board of the open tree', () => {
  const kinds = Object.keys(BOARD_KIND_LABELS) as BoardKind[];
  it.each(kinds.filter((kind) => !isPiBoardKind(kind)))(
    '%s takes the program of its chip',
    (kind) => expectBoardTakesItsProgram(kind),
  );
  it.each(kinds.filter((kind) => isPiBoardKind(kind)))('%s runs Linux and takes no file', (kind) =>
    expectBoardTakesNoFile(kind),
  );
});

describe('the files a build leaves', () => {
  it('are the same program for a Pico', async () => {
    const programOf = async (name: string) =>
      (await readFirmwareFile(fileOf(name, fixture(`rp2040-blink/${name}`)), 'raspberry-pi-pico'))
        .program;
    expect(await programOf('rp2040-blink.ino.elf')).toBe(await programOf('rp2040-blink.ino.bin'));
  });

  it('are the same program for an Uno', async () => {
    const hex = new TextDecoder().decode(fixture('avr-blink/avr-blink.ino.hex'));
    for (const [name, content] of [
      ['blink.elf', fixture('avr-blink/avr-blink.ino.elf')],
      ['blink.bin', hexToUint8Array(hex)],
    ] as const) {
      const { program } = await readFirmwareFile(fileOf(name, content), 'arduino-uno');
      expect(hexToUint8Array(program), name).toEqual(hexToUint8Array(hex));
    }
  });
});

describe('a whole flash of an ESP32', () => {
  it('is no larger than what it has: the erased rest is not its program', async () => {
    setEsp32FlashSize(() => 4 * MB);
    const flash = espFlash('ESP32', 16 * MB);
    const upload = () => readFirmwareFile(fileOf('app.merged.bin', flash), 'esp32');
    expect((await upload()).program === bytesToB64(flash.slice(0, 4 * MB))).toBe(true);
    flash[8 * MB] = 0;
    await expect(upload()).rejects.toMatchObject({
      code: 'tooLarge',
      params: { size: '8.1 MB', max: '4 MB' },
    });
  });

  it('may begin with the bootloader, which goes where the chip reads it', async () => {
    // As esptool merges it with --target-offset 0x1000.
    const flash = espFlash('ESP32');
    const upload = async (name: string, content: Uint8Array | string) =>
      (await readFirmwareFile(fileOf(name, content), 'esp32')).program;
    expect(await upload('app.bin', flash.slice(0x1000))).toBe(bytesToB64(flash));
    // A hex says where by itself, and at 0 the chip does not look.
    await expect(upload('app.hex', binaryToIntelHex(flash.slice(0x1000)))).rejects.toMatchObject({
      code: 'needsMerged',
    });
  });

  it('for another of them says which', async () => {
    const file = fileOf('app.merged.bin', espFlash('ESP32-S3'));
    await expect(readFirmwareFile(file, 'esp32')).rejects.toMatchObject({
      code: 'otherChip',
      params: { theirs: 'ESP32-S3', chip: 'ESP32' },
    });
  });
});

describe('a .bin, which says nothing of its chip', () => {
  it('is known by what a Pico or a Pico 2 starts from', async () => {
    const file = fileOf('blink.bin', SAMPLES.RP2350.data);
    await expect(readFirmwareFile(file, 'raspberry-pi-pico')).rejects.toMatchObject({
      code: 'otherChip',
      params: { theirs: 'RP2350', chip: 'RP2040' },
    });
  });
});

describe('the reason of a refusal', () => {
  const cases: [code: string, kind: BoardKind, file: File, says: string][] = [
    [
      'unreadable',
      'arduino-uno',
      fileOf('a.hex', ':0100000011EF\n'),
      'Este archivo de firmware está dañado o incompleto. Compílalo o descárgalo de nuevo.',
    ],
    [
      'otherChip',
      'raspberry-pi-pico',
      fileOf('a.uf2', uf2File(SAMPLES.SAMD21, SAMPLES.SAMD21.family)),
      'Este firmware es para otro chip (SAMD21). Esta placa lleva el RP2040.',
    ],
    [
      'nothingToStart',
      'raspberry-pi-pico',
      fileOf('a.hex', binaryToIntelHex(program(64))),
      'el RP2040 arranca desde 0x10000000, y ahí no hay ninguno.',
    ],
    ['needsMerged', 'esp32-s3', fileOf('a.bin', espImage(9, true)), 'el bootloader del ESP32-S3'],
    [
      'tooLarge',
      'attiny85',
      fileOf('a.bin', program(9000)),
      'es demasiado grande: 8.8 KB. Esta placa admite 8 KB como máximo.',
    ],
    ['takesNone', 'raspberry-pi-4', fileOf('a.bin', program(64)), 'no admite archivos de firmware'],
  ];

  it.each(cases)('%s is told in the language of the page', async (code, kind, file, says) => {
    const refusal = await readFirmwareFile(file, kind).catch((err) => err);
    expect(refusal.code).toBe(code);
    await loadLocale('es');
    await i18n.changeLanguage('es');
    expect(refusalText(refusal)).toContain(says);
  });

  it('of a loader is its own message', () => {
    expect(refusalText(new Error('no such chip'))).toBe('no such chip');
  });
});

describe('the toolbar and the Output panel', () => {
  /** As the editor's page has them: an upload opens the panel, and the toolbar then hides its own line. */
  function Page() {
    const [open, setOpen] = useState(false);
    const [logs, setLogs] = useState<CompilationLog[]>([]);
    const toolbar = {
      consoleOpen: open,
      setConsoleOpen: setOpen,
      compileLogs: logs,
      setCompileLogs: setLogs,
    };
    const output = { isOpen: open, onClose: () => {}, logs, onClear: () => {} };
    return createElement(
      'div',
      null,
      createElement(EditorToolbar, toolbar),
      open && createElement(CompilationConsole, output),
    );
  }

  async function upload(file: File): Promise<string> {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Page)));
    const input = [...host.querySelectorAll<HTMLInputElement>('input[type="file"]')].find((i) =>
      i.accept.split(',').includes('.uf2'),
    )!;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });
    const said = host.textContent ?? '';
    await act(async () => root.unmount());
    host.remove();
    return said;
  }

  it('loads a .uf2, and leaves the program as it was for one of another chip', async () => {
    const id = store().addBoard('raspberry-pi-pico', 0, 0);
    store().setActiveBoardId(id);
    const { RP2040, SAMD21 } = SAMPLES;
    await upload(fileOf('blink.uf2', uf2File(RP2040, RP2040.family)));
    const loaded = boardOf(id).compiledProgram;
    expect(b64ToBytes(loaded!)).toEqual(RP2040.data);
    await loadLocale('es');
    await i18n.changeLanguage('es');
    const said = await upload(fileOf('samd.uf2', uf2File(SAMD21, SAMD21.family)));
    expect(said).toContain('Este firmware es para otro chip (SAMD21). Esta placa lleva el RP2040.');
    expect(boardOf(id).compiledProgram).toBe(loaded);
  });
});

describe('a program the store hands to a board', () => {
  it('throws when its loader does not take it, and the board keeps the one it had', () => {
    const id = store().addBoard('raspberry-pi-pico', 0, 0);
    const kept = bytesToB64(SAMPLES.RP2040.data);
    store().compileBoardProgram(id, kept);
    expect(() => store().compileBoardProgram(id, 'no base64: %')).toThrow();
    expect(boardOf(id).compiledProgram).toBe(kept);
  });
});

describe('a program the store kept', () => {
  class FakeBridge {
    connected = false;
    firmware: string | null = null;
    onSerialData = null;
    hasFirmware = () => this.firmware !== null;
    loadFirmware(program: string): void {
      this.firmware = program;
    }
    connect(): void {
      this.connected = true;
    }
    disconnect(): void {
      this.connected = false;
    }
    setSensors(): void {}
    lineSupport = () => ({ hosts: () => false });
    hostsCustomChips = () => false;
    isConsoleUart = () => true;
  }

  /** A board whose page was loaded again: its bridge has nothing, the store has `compiledProgram`. */
  function reloaded(kind: BoardKind, compiledProgram: string): { id: string; bridge: FakeBridge } {
    let bridge!: FakeBridge;
    const make = () => (bridge = new FakeBridge()) as unknown as Esp32Bridge;
    installEsp32BridgeFactory(make);
    installStm32EngineFactory(make);
    const id = store().addBoard(kind, 0, 0);
    store().updateBoard(id, { compiledProgram });
    return { id, bridge };
  }

  it('is asked at Run what a file is: one the board cannot start ends the Run with the reason', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = reloaded('esp32', bytesToB64(espFlash('ESP32')));
    const bad = reloaded('esp32', bytesToB64(espImage(0, true)));
    for (const { id } of [good, bad]) store().startBoard(id);

    expect(good.bridge.connected).toBe(true);
    expect(good.bridge.firmware).toBe(boardOf(good.id).compiledProgram);
    expect(boardOf(good.id).running).toBe(true);

    expect(bad.bridge.connected).toBe(false);
    expect(bad.bridge.firmware).toBeNull();
    expect(boardOf(bad.id)).toMatchObject({ running: false, compiledProgram: null });
    expect(boardOf(bad.id).serialOutput).toContain('without the bootloader of the ESP32');
  });

  it('of an STM32 goes to its bridge as it is', () => {
    const hex = binaryToIntelHex(SAMPLES.STM32F1.data, 0x08000000);
    const { id, bridge } = reloaded('stm32-bluepill', hex);
    store().startBoard(id);
    expect(bridge.firmware).toBe(hex);
    expect(bridge.connected).toBe(true);
  });

  it('that is larger than the engine runs, as when it was compiled', () => {
    setEsp32FlashSize(() => 4 * MB);
    const flash = espFlash('ESP32', 5 * MB);
    flash[flash.length - 1] = 0;
    const { id, bridge } = reloaded('esp32', bytesToB64(flash));
    store().startBoard(id);
    expect(bridge.firmware).toBe(boardOf(id).compiledProgram);
    expect(bridge.connected).toBe(true);
  });

  it('for a kind that registers later is read then, and one refused keeps no other from its own', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kind = 'late-upload-test' as BoardKind;
    const saved = (id: string) =>
      ({ id, boardKind: kind, x: 0, y: 0, languageMode: 'arduino' }) as BoardInstance;
    store().loadProjectState({
      boards: [saved('bad'), saved('good')],
      fileGroups: { 'group-bad': [], 'group-good': [] },
      components: [],
      wires: [],
      activeBoardId: 'bad',
    });
    const { RP2350 } = SAMPLES;
    for (const [id, file] of [
      ['bad', fileOf('a.bin', program(64))],
      ['good', fileOf('b.uf2', uf2File(RP2350, RP2350.family))],
    ] as const) {
      store().compileBoardProgram(id, (await readFirmwareFile(file, kind)).program);
    }

    const loaded: Record<string, string> = {};
    const simulator = { isProBoardSimulator: true, onSerialData: null, stop() {}, reset() {} };
    registerProBoards([
      {
        kind,
        label: 'Late board',
        fqbn: 'rp2040:rp2040:test',
        description: 'registered after the project loaded',
        tag: 'velxio-late-upload-test',
        size: { w: 10, h: 10 },
        firmware: rp2350(2 * MB),
        createSimulator: () => ({ ...simulator }) as unknown as ProBoardSimulator,
        loadFirmware: (_sim, text, { boardId }) => {
          loaded[boardId] = text;
        },
      },
    ]);
    const flash = bytesToB64(RP2350.data);
    expect(loaded).toEqual({ good: flash });
    expect(boardOf('good').compiledProgram).toBe(flash);
    expect(boardOf('bad').compiledProgram).toBeNull();
    expect(boardOf('bad').serialOutput).toContain('the RP2350 starts from 0x10000000');
  });
});
