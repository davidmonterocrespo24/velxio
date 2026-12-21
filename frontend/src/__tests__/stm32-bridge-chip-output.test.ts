// @vitest-environment jsdom
/**
 * What a custom chip in the STM32 worker says, and what a display chip there
 * paints, reaches the tab (velxio-prod #527).
 *
 * The STM32 bridge had no case for chip_log, chip_warning, chip_error and
 * chip_framebuffer and dropped all four: on an STM32 board a chip's printf
 * never showed, a chip that did not start gave no reason, and a display chip
 * stayed blank. The bridge now hands them to the function the ESP32 bridge
 * uses (customChips/workerChipMessages.ts), and starts the chips of a run
 * again when its socket opens, as the ESP32 bridge does. The ESP32 side is
 * chip-output.test.ts and chip-framebuffer-transport.test.ts; the worker that
 * names the chip in its events is pro's stm32_worker (velxio-prod #525).
 *
 * The real Stm32Bridge runs over a socket that stands in for the backend's,
 * and the worker's events arrive on it as the backend relays them. The last
 * case builds the board with the store, so the bridge is behind the real
 * Stm32BridgeShim and the real custom-chip part attaches to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { assembleWat } from './helpers/wat';
import { Stm32Bridge } from '../simulation/Stm32Bridge';
import {
  CHIP_FAULT_EVENT,
  chipErrorText,
  chipRunErrorSentence,
  chipRunStarted,
  chipStartFailureSentence,
  flushChipOutput,
  reportChipOutput,
  reportChipStartFailure,
  type ChipFaultDetail,
} from '../simulation/customChips/chipOutput';
import { markChipFaults } from '../simulation/parts/CustomChipPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { getBoardSimulator, getStm32Bridge, useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileLogsStore } from '../store/useCompileLogsStore';

/** The socket the bridge opens. Keeps every frame the tab sends. */
class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: MockWebSocket | null = null;
  readyState = 0;
  url: string;
  sent: Array<{ type: string; data?: Record<string, unknown> }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockWebSocket.last = this;
  }
  send(frame: string): void {
    this.sent.push(JSON.parse(frame));
  }
  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  /** One worker event as the backend relays it: {type, data}. */
  receive(type: string, data: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ type, data }) });
  }
}

/** What wasmtime says for each trap, as a worker sends it in a chip_error
 *  (recorded; chip-output.test.ts reads the same file). */
const WASMTIME_SAYS = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'chip-traps', 'wasmtime-trap-texts.json'), 'utf8'),
).texts as Record<string, string>;

/** What the worker's runtime says for a chip with no chip_setup
 *  (backend chip_module_check.NO_CHIP_SETUP), the error of its `load`. */
const NO_CHIP_SETUP =
  'The chip has no chip_setup function, so the simulator cannot start it. ' +
  'A Velxio chip defines void chip_setup(void); a chip written for Wokwi includes ' +
  'wokwi-api.h and defines void chip_init(void). In C++ the function goes inside ' +
  'extern "C" { }.';

/** What it says to a chip that attaches a UART after chip_setup
 *  (wasm_chip_runtime._late_uart_attach_text), a warning. */
const LATE_UART =
  "vx_uart_attach was called after chip_setup. This chip runs in the simulator's " +
  "server, which wires a chip's UARTs when chip_setup returns, so the UART this " +
  'call attached (handle 1) is on no wire. Attach every UART in chip_setup.';

const BOARD = 'stm32-out';
const CHIP = 'stm32-chip';
const OTHER = 'stm32-other-chip';
const DISPLAY = 'stm32-display-chip';
const IDS = [CHIP, OTHER, DISPLAY];

function addChip(id: string, properties: Record<string, unknown>): void {
  useSimulatorStore.setState(
    (s) =>
      ({
        components: [
          ...s.components.filter((c) => c.id !== id),
          { id, metadataId: 'custom-chip', x: 0, y: 0, properties },
        ],
      }) as never,
  );
}

/** What the Output panel shows of one chip's run (its build aside). */
function runLines(id: string): Array<[string, string]> {
  return useCompileLogsStore
    .getState()
    .logs.filter((l) => l.target?.id === id && l.run)
    .map((l) => [l.type, l.message]);
}

/** Every chip_fault the tab dispatches while the test runs. */
function faultsSeen(): ChipFaultDetail[] {
  const faults: ChipFaultDetail[] = [];
  const onFault = (e: Event) => faults.push((e as CustomEvent<ChipFaultDetail>).detail);
  window.addEventListener(CHIP_FAULT_EVENT, onFault);
  offs.push(() => window.removeEventListener(CHIP_FAULT_EVENT, onFault));
  return faults;
}

/** A Blue Pill's bridge whose worker hosts CHIP, started: the record of the
 *  chip, as its part files it, rides in the start. */
function startedBridge(): { bridge: Stm32Bridge; ws: MockWebSocket } {
  const bridge = new Stm32Bridge(BOARD, 'stm32-bluepill');
  bridge.sendSensorAttach('custom-chip', 300, { component_id: CHIP, wasm_b64: 'AA==' });
  bridge.connect();
  offs.push(() => bridge.disconnect());
  const ws = MockWebSocket.last!;
  ws.open();
  return { bridge, ws };
}

const offs: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal('WebSocket', MockWebSocket);
  useCompileLogsStore.getState().setLogs([]);
  for (const id of IDS) chipRunStarted(id);
});
afterEach(() => {
  while (offs.length) offs.pop()?.();
  flushChipOutput();
  useCompileLogsStore.getState().setLogs([]);
  useSimulatorStore.setState(
    (s) => ({ components: s.components.filter((c) => !IDS.includes(c.id)) }) as never,
  );
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a chip in the STM32 worker, in the Output panel', () => {
  it("has its lines written under its own group, the board's console kept", () => {
    addChip(CHIP, { chipName: 'sensor' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ws } = startedBridge();
    ws.receive('chip_log', { text: 'reading 42\n', component_id: CHIP });
    // A line that names no chip (an older worker) stays in the console.
    ws.receive('chip_log', { text: 'anonymous' });
    flushChipOutput();
    expect(runLines(CHIP)).toEqual([['info', 'reading 42']]);
    const logs = useCompileLogsStore.getState().logs;
    expect(logs.filter((l) => l.run)).toHaveLength(1);
    expect(logs[0].target).toEqual({ id: CHIP, label: 'sensor', kind: 'chip' });
    expect(log).toHaveBeenCalledWith(`[chip:${CHIP}] reading 42`);
    expect(log).toHaveBeenCalledWith(`[chip:${BOARD}] anonymous`);
  });

  it('has a warning written under its group as a warning', () => {
    addChip(CHIP, { chipName: 'sensor' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ws } = startedBridge();
    ws.receive('chip_warning', { text: LATE_UART, component_id: CHIP });
    flushChipOutput();
    expect(runLines(CHIP)).toEqual([['warning', LATE_UART]]);
    expect(warn).toHaveBeenCalledWith(`[chip:${CHIP}] ${LATE_UART}`);
  });

  it('has a chip that did not start said at once, with the reason, and its part marked', () => {
    addChip(CHIP, { chipName: 'sensor' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = document.createElement('div');
    offs.push(markChipFaults(el, CHIP));
    const faults = faultsSeen();
    const { ws } = startedBridge();
    ws.receive('chip_error', { where: 'load', error: NO_CHIP_SETUP, component_id: CHIP });
    const sentence = chipStartFailureSentence(chipErrorText(NO_CHIP_SETUP));
    expect(sentence).toBe(`The chip did not start: ${NO_CHIP_SETUP}`);
    expect(runLines(CHIP), 'written without waiting for a flush').toEqual([['error', sentence]]);
    expect(el.dataset.chipFault).toBe(sentence);
    expect(el.getAttribute('title')).toBe(sentence);
    expect(faults).toEqual([
      { componentId: CHIP, message: null }, // the start
      { componentId: CHIP, message: sentence },
    ]);
  });

  it("has an error in one of its callbacks said in the chip's C terms, its part not marked", () => {
    addChip(CHIP, { chipName: 'sensor' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = document.createElement('div');
    offs.push(markChipFaults(el, CHIP));
    const { ws } = startedBridge();
    ws.receive('chip_error', { where: 'timer', error: WASMTIME_SAYS.divzero, component_id: CHIP });
    flushChipOutput();
    const sentence = chipRunErrorSentence('timer', chipErrorText(WASMTIME_SAYS.divzero));
    expect(sentence).toBe(
      'The chip failed in a timer callback: it divided an integer by zero, in do_divzero(). ' +
        'It goes on running, so what it does next may be wrong.',
    );
    expect(runLines(CHIP)).toEqual([['error', sentence]]);
    expect(el.dataset.chipFault).toBeUndefined();
  });

  it('has what it said in the last run taken away when the socket opens, and only its own', () => {
    addChip(CHIP, { chipName: 'sensor' });
    addChip(OTHER, { chipName: 'counter' });
    const el = document.createElement('div');
    offs.push(markChipFaults(el, CHIP));
    // The last run: CHIP printed and then did not start; OTHER, a chip this
    // start does not have, printed too.
    reportChipOutput(CHIP, 'log', 'said in the last run');
    reportChipOutput(OTHER, 'log', 'not in this start');
    flushChipOutput();
    reportChipStartFailure(CHIP, 'no memory');
    expect(runLines(CHIP)).toHaveLength(2);
    expect(el.dataset.chipFault).toBeDefined();

    const bridge = new Stm32Bridge(BOARD, 'stm32-bluepill');
    bridge.sendSensorAttach('custom-chip', 300, { component_id: CHIP, wasm_b64: 'AA==' });
    bridge.connect();
    offs.push(() => bridge.disconnect());
    const ws = MockWebSocket.last!;
    expect(runLines(CHIP), 'nothing goes before the run starts').toHaveLength(2);
    ws.open();
    expect(runLines(CHIP)).toEqual([]);
    expect(el.dataset.chipFault).toBeUndefined();
    expect(runLines(OTHER)).toEqual([['info', 'not in this start']]);
    expect(ws.sent[0]).toMatchObject({
      type: 'start_stm32',
      data: {
        sensors: [expect.objectContaining({ sensor_type: 'custom-chip', component_id: CHIP })],
      },
    });
  });
});

describe("a display chip in the STM32 worker, on the bridge's onChipFramebuffer", () => {
  it('gets its rows, the worker fields renamed; a frame that names no chip goes to nobody', () => {
    const { bridge, ws } = startedBridge();
    const seen: Array<[string, unknown]> = [];
    bridge.onChipFramebuffer = (id, frame) => seen.push([id, frame]);
    expect(() =>
      ws.receive('chip_framebuffer', { width: 8, height: 8, y0: 0, y1: 7, rows_zlib_b64: 'eJw=' }),
    ).not.toThrow();
    expect(seen).toEqual([]);
    ws.receive('chip_framebuffer', {
      component_id: CHIP,
      width: 480,
      height: 320,
      y0: 12,
      y1: 40,
      rows_zlib_b64: 'eJw=',
    });
    expect(seen).toEqual([
      [CHIP, { width: 480, height: 320, y0: 12, y1: 40, rowsZlibB64: 'eJw=' }],
    ]);
    // With no display chip on the board nothing listens, and nothing throws.
    bridge.onChipFramebuffer = null;
    expect(() =>
      ws.receive('chip_framebuffer', {
        component_id: CHIP,
        width: 8,
        height: 8,
        y0: 0,
        y1: 7,
        rows_zlib_b64: 'eJw=',
      }),
    ).not.toThrow();
  });
});

describe('a display chip on an STM32 board the store built', () => {
  it("is painted from the worker's frames: CustomChipPart hooks the bridge behind the shim", async () => {
    // inflateZlib reads the rows through Blob.stream(), which the browser's
    // Blob has and jsdom's does not.
    vi.stubGlobal('Blob', NodeBlob);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const W = 4;
    const H = 3;
    const wasm = assembleWat(
      '(module (import "env" "memory" (memory 1)) (func (export "chip_setup")))',
    );
    addChip(DISPLAY, {
      chipName: 'panel',
      wasmBase64: Buffer.from(wasm).toString('base64'),
      chipJson: JSON.stringify({
        name: 'panel',
        pins: ['CS', 'DC'],
        display: { width: W, height: H },
      }),
    });
    const store = useSimulatorStore.getState();
    const boardId = store.addBoard('stm32-bluepill' as never, 0, 0);
    offs.push(() => useSimulatorStore.getState().removeBoard(boardId));
    const shim = getBoardSimulator(boardId) as unknown as { getBridge(): Stm32Bridge };
    const bridge = getStm32Bridge(boardId)!;
    expect(shim.getBridge()).toBe(bridge);

    const el = document.createElement('div');
    el.id = DISPLAY;
    const painted: Array<{ rgba: number[]; width: number; height: number }> = [];
    Object.assign(el, {
      paintFramebuffer: (rgba: Uint8Array, width: number, height: number) =>
        painted.push({ rgba: Array.from(rgba), width, height }),
    });
    document.body.appendChild(el);
    offs.push(() => el.remove());
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
      el,
      shim as never,
      () => null,
      DISPLAY,
    );
    expect(bridge.onChipFramebuffer, 'the hook is on the board bridge').toBeTypeOf('function');

    useSimulatorStore.getState().startBoard(boardId);
    const ws = MockWebSocket.last!;
    ws.open();
    const start = ws.sent.find((m) => m.type === 'start_stm32');
    expect(start?.data?.sensors, 'the worker is told the chip, its display and its id').toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sensor_type: 'custom-chip',
          component_id: DISPLAY,
          display: { width: W, height: H },
        }),
      ]),
    );

    // The chip painted its middle row red: the worker flushes that row alone.
    const row = Uint8Array.from({ length: W * 4 }, (_, i) => [255, 0, 0, 255][i % 4]);
    ws.receive('chip_framebuffer', {
      component_id: DISPLAY,
      width: W,
      height: H,
      y0: 1,
      y1: 1,
      rows_zlib_b64: Buffer.from(deflateSync(row)).toString('base64'),
    });
    await vi.waitFor(() => expect(painted).toHaveLength(1), { timeout: 2000, interval: 10 });
    const image = new Uint8Array(W * H * 4);
    image.set(row, W * 4);
    expect(painted[0]).toEqual({ rgba: Array.from(image), width: W, height: H });

    off?.();
    expect(bridge.onChipFramebuffer, 'the hook leaves with the chip').toBeNull();
  });
});
