// @vitest-environment jsdom
/**
 * A program for an ESP32 that uses Bluetooth is told that the simulator has
 * none (velxio/velxio-prod#553): beside the end of each build in the console,
 * and in the board's monitor at the start of each run. The compiler and the
 * engine are stand-ins; the toolbar and the store are the app's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import '../i18n';
import { EditorToolbar } from '../components/editor/EditorToolbar';
import { registerProBoards } from '../lib/proBoardRegistry';
import type { CompileResult } from '../services/compilation';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { installEsp32BridgeFactory } from '../simulation/Esp32BridgeFactory';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';
import { bluetoothNote } from '../utils/bluetoothNote';
import type { CompilationLog } from '../utils/compilationLogger';

const build = vi.hoisted(() => ({ result: {} as unknown }));
vi.mock('../services/compilation', async (original) => ({
  ...(await original<typeof import('../services/compilation')>()),
  compileCode: async () => build.result,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P4 = 'velxio-bluetooth-test-p4' as BoardKind;
registerProBoards([
  {
    kind: P4,
    label: 'Bluetooth test P4',
    fqbn: 'esp32:esp32:esp32p4',
    description: 'a board whose chip has no radio',
    tag: 'velxio-bluetooth-test-p4',
    size: { w: 100, h: 100 },
    esp32Family: 'esp32-p4',
  },
]);

const NOTE = 'Velxio does not simulate the Bluetooth of this board';
const BLE = '#include <BLEDevice.h>\nvoid setup() { BLEDevice::init("x"); }\nvoid loop() {}\n';
const PLAIN = 'void setup() {}\nvoid loop() {}\n';

describe('a program that uses Bluetooth', () => {
  const told = (name: string, content: string, ...more: Array<[string, string]>) =>
    bluetoothNote(
      'esp32',
      [[name, content], ...more].map(([n, c]) => ({ name: n, content: c })),
    ) !== null;

  it.each([
    ['sketch.ino', '#include <BLEDevice.h>'],
    // The library of version 4 of the core: one header.
    ['sketch.ino', '#include <BLE.h>'],
    ['sketch.ino', '#include "BLE.h"\nvoid setup() { BLE.begin("x"); }'],
    ['sketch.ino', '#include <NimBLEDevice.h>'],
    ['sketch.ino', '  #  include "BluetoothSerial.h"  // the HC-05 of the tutorials'],
    ['sketch.ino', '#include <BleKeyboard.h>'],
    ['sketch.ino', '#include <ArduinoBLE.h>'],
    ['sketch.ino', '#include <PS4Controller.h>'],
    ['sketch.ino', '#include <Bluepad32.h>'],
    ['radio.cpp', '#include "esp_gap_ble_api.h"'],
    ['main.c', '#include "nimble/nimble_port.h"'],
    ['radio.h', '#pragma once\r\n#include <BLEServer.h>\r\n'],
    ['main.py', 'import bluetooth'],
    ['main.py', 'import time, ubluetooth as bt'],
    ['main.py', 'try:\n    from bluetooth import BLE\nexcept ImportError:\n    pass'],
    ['main.py', 'import aioble'],
  ])('is known by its line, in %s: %s', (name, line) => {
    expect(told(name, `${line}\n`)).toBe(true);
    expect(told('sketch.ino', PLAIN, [name, `${line}\n`])).toBe(true);
  });

  it.each([
    ['sketch.ino', '// #include <BLEDevice.h>'],
    ['sketch.ino', '/* before:\n#include <BLEDevice.h>\n*/'],
    ['sketch.ino', 'const char *page = R"(\n#include <BLEDevice.h>\n)";'],
    [
      'sketch.ino',
      '#include <WiFi.h>\n#include <SoftwareSerial.h>\nSoftwareSerial bluetooth(4, 5);',
    ],
    ['main.py', '# import bluetooth'],
    ['main.py', '"""\nimport bluetooth\n"""'],
    ['main.py', 'import my.bluetooth_names, bluetooth_names'],
    ['notes.md', '#include <BLEDevice.h>\nimport bluetooth'],
  ])('is not one that only speaks of it, in %s: %s', (name, text) => {
    expect(told(name, `${text}\n`)).toBe(false);
  });

  it('is not one with a file of its own of such a name', () => {
    const include = '#include "BLEDevice.h"\n';
    expect(told('sketch.ino', include, ['BLEDevice.h', 'struct Button {};\n'])).toBe(false);
    expect(told('sketch.ino', include, ['BLEDevice.h', '#include <NimBLEDevice.h>\n'])).toBe(true);
    expect(told('src/button.cpp', include, ['src/BLEDevice.h', 'struct Button {};\n'])).toBe(false);
  });

  it('is looked for in one pass, however long a line is', () => {
    const before = performance.now();
    expect(told('main.py', `import ${' '.repeat(100_000)}time\n`)).toBe(false);
    expect(told('main.py', `import ${'time, '.repeat(20_000)}machine\n`)).toBe(false);
    expect(performance.now() - before).toBeLessThan(2000);
  });

  it('is told what is true of its board', () => {
    const on = (kind: BoardKind) => bluetoothNote(kind, [{ name: 'sketch.ino', content: BLE }]);
    expect(on('esp32')).toContain(NOTE);
    expect(on('esp32-s3')).toBe(on('esp32'));
    expect(on('esp32-c3')).toBe(on('esp32'));
    expect(on(P4)).toContain('The ESP32-P4 has no radio of its own');
    expect(on('arduino-uno')).toBeNull();
    expect(on('pi-pico-w')).toBeNull();
  });
});

/** An engine that prints a line as it starts. */
class Engine extends Esp32Bridge {
  running = false;
  get connected(): boolean {
    return this.running;
  }
  connect(): void {
    this.running = true;
    for (const ch of 'hello\r\n') this.onSerialData?.(ch);
  }
  disconnect(): void {
    this.running = false;
  }
}

const store = () => useSimulatorStore.getState();
const load = store().loadMicroPythonProgram;

/** A selected ESP32 with this program. */
function board(name: string, content: string): string {
  const id = store().addBoard('esp32', 0, 0);
  store().setActiveBoardId(id);
  const group = store().boards.find((b) => b.id === id)!.activeFileGroupId;
  useEditorStore.setState((s) => ({
    fileGroups: {
      ...s.fileGroups,
      [group]: [{ id: `${id}-file`, name, content, modified: false }],
    },
  }));
  return id;
}

beforeEach(() => {
  installEsp32BridgeFactory((id, kind) => new Engine(id, kind));
  for (const { id } of store().boards) store().removeBoard(id);
});
afterEach(() => {
  vi.useRealTimers();
  for (const { id } of store().boards) store().removeBoard(id);
  installEsp32BridgeFactory(null);
  useSimulatorStore.setState({ loadMicroPythonProgram: load });
});

describe("the board's monitor", () => {
  const monitor = async (id: string) => {
    await vi.waitFor(() =>
      expect(store().boards.find((b) => b.id === id)!.serialOutput).toContain('hello'),
    );
    return store().boards.find((b) => b.id === id)!.serialOutput;
  };
  const times = (text: string) => text.split(NOTE).length - 1;

  it('says it once at each run, ahead of what the program prints', async () => {
    const id = board('sketch.ino', BLE);
    store().startBoard(id);
    store().startBoard(id); // the canvas starts the boards that Run All starts
    const first = await monitor(id);
    expect(times(first)).toBe(1);
    expect(first.indexOf(NOTE)).toBeLessThan(first.indexOf('hello'));
    expect(store().boards[0].running).toBe(true);

    store().stopBoard(id);
    store().startBoard(id);
    await vi.waitFor(async () => expect(times(await monitor(id))).toBe(2));

    // Reset empties the monitor and starts the program over.
    store().resetBoard(id);
    await vi.waitFor(async () => expect(times(await monitor(id))).toBe(1), { timeout: 3000 });
  });

  it('says nothing for a program without it', async () => {
    const id = board('sketch.ino', PLAIN);
    store().startBoard(id);
    expect(times(await monitor(id))).toBe(0);
  });
});

describe('the console of the builds', () => {
  let host: HTMLDivElement;
  let root: Root;
  let logs: CompilationLog[];

  function Toolbar() {
    const [open, setOpen] = useState(false);
    const [compileLogs, setCompileLogs] = useState<CompilationLog[]>([]);
    logs = compileLogs;
    return createElement(EditorToolbar, {
      consoleOpen: open,
      setConsoleOpen: setOpen,
      compileLogs,
      setCompileLogs,
    });
  }

  beforeEach(async () => {
    logs = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(Toolbar)));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const OK: CompileResult = { success: true, binary_content: 'AAAA', stdout: '', stderr: '' };
  const FAILED: CompileResult = {
    success: false,
    stdout: '',
    stderr: "sketch.ino:2:1: error: 'BluetoothSerial' does not name a type",
    error: 'Compilation failed',
  };
  const click = async (button: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>(button)!.click());
    await vi.waitFor(() => expect(host.querySelector('.tb-btn-compile:disabled')).toBeNull());
  };
  const said = () => logs.filter((l) => l.message.includes(NOTE));

  it('says it beside a build that went well', async () => {
    build.result = OK;
    await act(async () => void board('sketch.ino', BLE));
    await click('.tb-btn-compile');
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatchObject({ type: 'warning', target: { id: store().activeBoardId } });
    expect(logs.at(-1)).toBe(said()[0]);
  });

  it('says it beside the errors of one that failed', async () => {
    build.result = FAILED;
    await act(
      async () =>
        void board('sketch.ino', '#include <BluetoothSerial.h>\nBluetoothSerial SerialBT;\n'),
    );
    await click('.tb-btn-compile');
    expect(logs.some((l) => l.type === 'error' && l.message.includes('does not name a type'))).toBe(
      true,
    );
    expect(said()).toHaveLength(1);
    expect(logs.at(-1)).toBe(said()[0]);
  });

  it('says it of a MicroPython program', async () => {
    useSimulatorStore.setState({ loadMicroPythonProgram: async () => {} });
    await act(async () => {
      store().setBoardLanguageMode(board('main.py', ''), 'micropython');
      const group = store().boards[0].activeFileGroupId;
      useEditorStore.setState((s) => ({
        fileGroups: {
          ...s.fileGroups,
          [group]: [
            { id: 'main', name: 'main.py', content: 'import bluetooth\n', modified: false },
          ],
        },
      }));
    });
    await click('.tb-btn-compile');
    expect(said()).toHaveLength(1);
  });

  it('says it of each board that uses it when all are built', async () => {
    build.result = OK;
    let ids: string[] = [];
    await act(async () => {
      ids = [board('sketch.ino', BLE), board('sketch.ino', PLAIN), board('sketch.ino', BLE)];
    });
    await act(async () => host.querySelector<HTMLButtonElement>('.tb-btn-compile-all')!.click());
    await vi.waitFor(() => expect(host.querySelector('.tb-btn-compile-all:disabled')).toBeNull());
    expect(said().map((l) => l.target?.id)).toEqual([ids[0], ids[2]]);
  });

  it('says nothing for a program without it', async () => {
    build.result = OK;
    await act(async () => void board('sketch.ino', PLAIN));
    await click('.tb-btn-compile');
    expect(logs.some((l) => l.type === 'success')).toBe(true);
    expect(said()).toEqual([]);
  });
});
