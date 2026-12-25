// @vitest-environment jsdom
/**
 * Stm32EngineFactory: what the store does with an STM32 board when an overlay
 * runs it in the tab, and that without one the board keeps its QEMU bridge.
 * The engine here is a stand-in with the in-tab bridges' surface.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SdCardPanel } from '../components/simulator/SdCardPanel';
import { expectInstantEngine } from '../lib/instantEngine';
import { registerProBoards } from '../lib/proBoardRegistry';
import type { BoardKind, OnboardLedVisual } from '../types/board';
import type { Esp32Bridge } from '../simulation/Esp32Bridge';
import { attachOnboardLeds } from '../simulation/onboardLeds';
import { Stm32Bridge } from '../simulation/Stm32Bridge';
import { levelsHanded } from '../simulation/Interconnect';
import { createStm32Engine, installStm32EngineFactory } from '../simulation/Stm32EngineFactory';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import {
  Esp32BridgeShim,
  getBoardPinManager,
  getBoardSimulator,
  getStm32Bridge,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { useEditorStore } from '../store/useEditorStore';
import { installSerialTap, installSimulatorNoteTap, type SimulatorNote } from '../store/serialTap';
import { buildFat16Image, readFat16Image } from '../utils/fatImage';
import { bytesToB64, SD_CARD_BYTES } from '../utils/sdCardFiles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KIND = 'stm32-bluepill' as BoardKind;
const PC13 = 45;
const PA8 = 8;

class FakeEngine {
  connected = false;
  /** This board's Serial is on USART2. */
  readonly console = 1;
  onSerialData: ((ch: string, uart?: number) => void) | null = null;
  onPinChange: ((pin: number, level: boolean) => void) | null = null;
  onPinPwm: ((p: { gpio: number; duty_pct: number; freq_hz?: number }) => void) | null = null;
  onError: ((message: string, code?: string) => void) | null = null;
  onCrash: ((data: Record<string, unknown>) => void) | null = null;
  onNote: ((text: string) => void) | null = null;
  onPinPull: ((pin: number, pull: 0 | 1 | 2) => void) | null = null;
  readsOwnPulls = false;
  readonly driven: Array<[number, boolean]> = [];
  readonly typed: Array<[number[], number | undefined]> = [];
  readonly resets: number[] = [];
  firmware: string | null = null;
  sensors: unknown[] | null = null;
  sdImage: Uint8Array | undefined = undefined;
  /** What is on the card in the board's own slot. */
  card: Uint8Array | null = null;
  readSdImage = () => this.card;
  constructor(
    readonly boardId: string,
    readonly boardKind: BoardKind,
  ) {}
  isConsoleUart = (uart: number) => uart === this.console;
  hostsCustomChips = () => false;
  ownsSensorPin = () => false;
  lineSupport = () => ({ hosts: () => false });
  connect(): void {
    this.connected = true;
  }
  disconnect(): void {
    this.connected = false;
  }
  hasFirmware = () => this.firmware !== null;
  loadFirmware(b64: string): void {
    this.firmware = b64;
  }
  setSensors(list: unknown[]): void {
    this.sensors = list;
  }
  sendPinEvent(pin: number, level: boolean): void {
    this.driven.push([pin, level]);
  }
  releasePinEvent(): void {}
  sendSerialBytes(bytes: number[], uart?: number): void {
    this.typed.push([bytes, uart]);
  }
  resetBoard(): void {
    this.resets.push(this.resets.length);
  }
}

const added: string[] = [];
function place(kind = KIND): { id: string; engine: FakeEngine } {
  let engine!: FakeEngine;
  installStm32EngineFactory((id, kind) => {
    engine = new FakeEngine(id, kind);
    return engine as unknown as Esp32Bridge;
  });
  const id = useSimulatorStore.getState().addBoard(kind, 0, 0);
  added.push(id);
  useSimulatorStore.getState().setActiveBoardId(id);
  return { id, engine };
}
/** The monitor's text, once the batch of this frame has landed. */
const monitor = (id: string, text: string) =>
  vi.waitFor(() => expect(boardOf(id).serialOutput).toContain(text));
const boardOf = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)!;
/** What a consumer of the raw bytes hears of the board, and one of the simulator's notes. */
function taps(id: string): { raw: string[]; notes: SimulatorNote[] } {
  const raw: string[] = [];
  const notes: SimulatorNote[] = [];
  installSerialTap((board, chunk) => board === id && raw.push(chunk));
  installSimulatorNoteTap((board, note) => board === id && notes.push(note));
  return { raw, notes };
}

afterEach(() => {
  installSerialTap(null);
  installSimulatorNoteTap(null);
  installStm32EngineFactory(null);
  for (const id of added.splice(0)) useSimulatorStore.getState().removeBoard(id);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('an STM32 board without an overlay engine', () => {
  it('keeps the stock bridge, also when the factory declines or throws', () => {
    expect(createStm32Engine('b', KIND)).toBeNull();
    installStm32EngineFactory(() => null);
    expect(createStm32Engine('b', KIND)).toBeNull();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installStm32EngineFactory(() => {
      throw new Error('no');
    });
    expect(createStm32Engine('b', KIND)).toBeNull();
    const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
    added.push(id);
    expect(getStm32Bridge(id)).toBeInstanceOf(Stm32Bridge);
  });

  it('a pin the firmware makes an input again drives nothing in the circuit', () => {
    const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
    added.push(id);
    const bridge = getStm32Bridge(id) as Stm32Bridge;
    const drives = () =>
      collectPinStates(id, KIND, [
        { start: { componentId: id, pinName: 'PA8' }, end: { componentId: 'r', pinName: '1' } },
      ])['PA8'];
    bridge.onPinDir!(PA8, 1);
    bridge.onPinChange!(PA8, true);
    expect(drives()).toEqual({ type: 'digital', v: 3.3 });
    bridge.onPinDir!(PA8, 0);
    expect(drives()?.type ?? 'input').toBe('input');
  });
});

describe('a Run pressed while an overlay is loading', () => {
  /** A board on the stock bridge, its Run pressed; `land` is the overlay, here or failed to load. */
  function pressedEarly() {
    const asked = vi.spyOn(Stm32Bridge.prototype, 'connect').mockImplementation(() => {});
    let settle!: () => void;
    expectInstantEngine(new Promise<void>((resolve) => (settle = resolve)));
    const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
    added.push(id);
    useSimulatorStore.getState().compileBoardProgram(id, 'AA==');
    useSimulatorStore.getState().startBoard(id);
    const land = async () => {
      settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { id, asked, land };
  }

  it('waits for it, shown as running, and goes on without it when no engine came', async () => {
    const { id, asked, land } = pressedEarly();
    expect(boardOf(id).running).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    await land();
    expect(asked).toHaveBeenCalledTimes(1);
    // the overlay has settled: the next start waits for nothing
    useSimulatorStore.getState().stopBoard(id);
    useSimulatorStore.getState().startBoard(id);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('is left to the engine that took the board meanwhile', async () => {
    const { id, asked, land } = pressedEarly();
    useSimulatorStore.getState().stopBoard(id);
    installStm32EngineFactory((b, kind) => new FakeEngine(b, kind) as unknown as Esp32Bridge);
    expect(useSimulatorStore.getState().rebuildEsp32Bridge(id)).toBe(true);
    useSimulatorStore.getState().startBoard(id);
    await land();
    expect(getStm32Bridge(id)!.connected).toBe(true);
    expect(boardOf(id).running).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    ['stopped', (id: string) => useSimulatorStore.getState().stopBoard(id)],
    [
      'replaced by another under its id',
      (id: string) => {
        useSimulatorStore.getState().removeBoard(id);
        useSimulatorStore.getState().addBoard(KIND, 0, 0, id);
        useSimulatorStore.getState().compileBoardProgram(id, 'AA==');
      },
    ],
  ])('does not start a board that was %s in the wait', async (_what, meanwhile) => {
    const { id, asked, land } = pressedEarly();
    meanwhile(id);
    await land();
    expect(boardOf(id).running).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('an STM32 board on an engine in the tab', () => {
  it('is held where every STM32 bridge is, behind the in-tab shim', () => {
    const { id, engine } = place();
    expect(getStm32Bridge(id)).toBe(engine);
    expect(getBoardSimulator(id)).toBeInstanceOf(Esp32BridgeShim);
  });

  it('shows the console UART in the monitor, and what is typed names no UART', async () => {
    const { id, engine } = place();
    for (const ch of 'hi') engine.onSerialData!(ch, 1);
    engine.onSerialData!('x', 2);
    await monitor(id, 'hi');
    expect(boardOf(id).serialOutput).toBe('hi');
    useSimulatorStore.getState().serialWriteToBoard(id, 'ok');
    expect(engine.typed).toEqual([[[0x6f, 0x6b], undefined]]);
  });

  // A Nucleo's USB port carries USART2 alone (UM1724 6.8): what the sketch
  // sends a module on USART1 is not in its terminal.
  it('leaves USART1 out of the monitor of a board whose console is another', async () => {
    const { id, engine } = place();
    engine.onSerialData!('A', 0);
    engine.onSerialData!('b', 1);
    await monitor(id, 'b');
    expect(boardOf(id).serialOutput).toBe('b');
  });

  it("writes the engine's own lines into the monitor, and not among what the firmware sent", async () => {
    const { id, engine } = place();
    const { raw, notes } = taps(id);
    engine.onSerialData!('a', 1);
    engine.onNote!('a note');
    engine.onSerialData!('b', 1);
    await monitor(id, 'b');
    expect(boardOf(id).serialOutput).toBe('a\r\n[Velxio] a note\r\nb');
    expect(raw.join('')).toBe('ab');
    expect(notes).toEqual([{ kind: 'note', text: 'a note' }]);
  });

  it('gives the board LED and the circuit its levels and PWM', () => {
    const { id, engine } = place();
    const pm = getBoardPinManager(id)!;
    const led: OnboardLedVisual[] = [];
    const detach = attachOnboardLeds(
      KIND,
      {
        onPinChange: (pin, cb) => pm.onPinChange(pin, cb),
        getPinState: (pin) => pm.getPinState(pin),
        getOutputPins: () => pm.getOutputPins(),
        onPinConfigChange: (pin, cb) => pm.onPinConfigChange(pin, cb),
        observeWs2812: () => () => {},
      },
      (_led, visual) => led.push(visual),
    );
    engine.onPinChange!(PC13, true);
    engine.onPinChange!(PC13, false); // the Blue Pill's LED lights on a LOW
    engine.onPinChange!(PC13, true);
    expect(led.slice(-2)).toEqual([true, false]);
    detach();
    engine.onPinPwm!({ gpio: PA8, duty_pct: 25, freq_hz: 1000 });
    const wires = ['PC13', 'PA8'].map((pinName, i) => ({
      id: `w${i}`,
      start: { componentId: id, pinName, x: 0, y: 0 },
      end: { componentId: 'led', pinName: 'A', x: 0, y: 0 },
    }));
    const pins = collectPinStates(id, KIND, wires);
    expect(pins.PC13).toEqual({ type: 'digital', v: 3.3 });
    expect(pins.PA8).toEqual({ type: 'pwm', duty: 0.25 });
  });

  it('leaves the level of a pull to an engine that reads its own', () => {
    const { id, engine } = place();
    engine.onPinPull!(PA8, 2);
    engine.onPinPull!(PA8, 0);
    expect(engine.driven).toEqual([[PA8, false]]); // and nothing ever takes it back
    engine.readsOwnPulls = true;
    engine.onPinPull!(PA8, 1);
    expect(engine.driven).toHaveLength(1);
    expect(getBoardPinManager(id)!.getPinPull(PA8)).toBe(1); // the circuit has the resistor all the same
  });

  it('runs, resets through its bridge, and stops with the reason when refused', async () => {
    const { id, engine } = place();
    const store = useSimulatorStore.getState();
    store.compileBoardProgram(id, 'AAAA');
    expect(engine.firmware).toBe('AAAA');
    store.startBoard(id);
    expect(engine.connected).toBe(true);
    expect(engine.sensors).toEqual([]);
    store.resetBoard(id);
    expect(engine.resets).toHaveLength(1);
    expect(boardOf(id).running).toBe(true); // it runs on, and Stop has to be there
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { raw, notes } = taps(id);
    engine.onError!('No sessions left.');
    expect(boardOf(id).running).toBe(false);
    expect(engine.connected).toBe(false);
    expect(boardOf(id).serialOutput).toContain('[Velxio] No sessions left.');
    expect(raw).toEqual([]);
    expect(notes).toEqual([{ kind: 'error', text: 'No sessions left.' }]);
    store.resetBoard(id);
    expect(boardOf(id).running).toBe(false);
  });

  it('is still running after a Reset that comes before it has leave to start', () => {
    const { id, engine } = place();
    // An overlay that asks a server first: connected once the answer is in.
    engine.connect = () => {};
    const store = useSimulatorStore.getState();
    store.compileBoardProgram(id, btoa('image'));
    store.startBoard(id);
    store.resetBoard(id);
    expect(engine.resets).toHaveLength(1);
    expect(boardOf(id).running).toBe(true);
    store.stopBoard(id);
    store.resetBoard(id);
    expect(boardOf(id).running).toBe(false);
  });

  it("tells the firmware's end without the notice of an ESP32, nor a second line of its fault", () => {
    const { id, engine } = place();
    const { raw, notes } = taps(id);
    const message = 'HardFault: undefined instruction (PC 0x08000100).';
    engine.onNote!(message);
    engine.onCrash!({ message });
    expect(boardOf(id).serialOutput).toBe(`\r\n[Velxio] ${message}\r\n`);
    expect(notes).toEqual([
      { kind: 'note', text: message },
      { kind: 'crash', text: message },
    ]);
    expect(raw).toEqual([]);
    expect(useSimulatorStore.getState().esp32CrashBoardId ?? null).not.toBe(id);
  });

  it('replaces the bridge of a board placed before the engine came', () => {
    const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
    added.push(id);
    expect(getStm32Bridge(id)).toBeInstanceOf(Stm32Bridge);
    installStm32EngineFactory((b, k) => new FakeEngine(b, k) as unknown as Esp32Bridge);
    expect(useSimulatorStore.getState().rebuildEsp32Bridge(id)).toBe(true);
    expect(getStm32Bridge(id)).toBeInstanceOf(FakeEngine);
  });
});

describe('a bridge that another one replaced', () => {
  // Its socket closes a while after the stop, or fails if it was still opening.
  it('has nothing more to say of the board: the run of the new one is shown and goes on', () => {
    const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
    added.push(id);
    useSimulatorStore.getState().setActiveBoardId(id);
    const old = getStm32Bridge(id)!;
    installStm32EngineFactory((b, kind) => new FakeEngine(b, kind) as unknown as Esp32Bridge);
    useSimulatorStore.getState().rebuildEsp32Bridge(id);
    useSimulatorStore.getState().compileBoardProgram(id, 'AA==');
    useSimulatorStore.getState().startBoard(id);
    const { notes } = taps(id);
    old.onError!('WebSocket error');
    old.onDisconnected!();
    expect(boardOf(id).running).toBe(true);
    expect(useSimulatorStore.getState().running).toBe(true);
    expect(notes).toEqual([]);
    // the bridge that has the board still ends its run
    (getStm32Bridge(id) as unknown as Esp32Bridge).onDisconnected!();
    expect(boardOf(id).running).toBe(false);
  });
});

describe('an STM32 that takes the place of another board (an imported project)', () => {
  function uno(): string {
    const id = useSimulatorStore.getState().addBoard('arduino-uno' as BoardKind, 0, 0);
    added.push(id);
    useSimulatorStore.getState().setActiveBoardId(id);
    return id;
  }

  it('has the engine of its kind, and leaves it with the board that comes next', () => {
    const made: FakeEngine[] = [];
    installStm32EngineFactory((id, kind) => {
      made.push(new FakeEngine(id, kind));
      return made[made.length - 1] as unknown as Esp32Bridge;
    });
    const id = uno();
    const store = useSimulatorStore.getState();
    store.setBoardType(KIND as never);
    expect(made.map((e) => e.boardKind)).toEqual([KIND]);
    expect(getStm32Bridge(id)).toBe(made[0]);
    expect(getBoardSimulator(id)).toBeInstanceOf(Esp32BridgeShim);

    store.compileBoardProgram(id, btoa('image'));
    store.startBoard(id);
    expect(made[0].firmware).toBe(btoa('image'));
    expect(made[0].connected).toBe(true);

    store.setBoardType('stm32-blackpill' as never);
    expect(made.map((e) => [e.boardKind, e.connected])).toEqual([
      [KIND, false],
      ['stm32-blackpill', false],
    ]);
    expect(getStm32Bridge(id)).toBe(made[1]);

    store.setBoardType('arduino-uno' as never);
    expect(getStm32Bridge(id)).toBeUndefined();
    expect(getBoardSimulator(id)).toBeDefined();
  });

  // The canvas attaches a board's buttons, keyboard and speaker again when this count moves.
  it('tells what is soldered to the board that it has a new bridge, also over a board of its kind', () => {
    const { id, engine } = place();
    const before = useSimulatorStore.getState().esp32BridgeEpoch;
    useSimulatorStore.getState().setBoardType(KIND as never);
    expect(getStm32Bridge(id)).not.toBe(engine);
    expect(useSimulatorStore.getState().esp32BridgeEpoch).toBeGreaterThan(before);
  });

  it('is wired to the other boards as what it is, not as the board it replaced', () => {
    const st = useSimulatorStore.getState;
    const uno = st().addBoard('arduino-uno' as BoardKind, 400, 0);
    const id = st().addBoard('esp32' as BoardKind, 0, 0);
    added.push(uno, id);
    st().setActiveBoardId(id);
    const wire = (pinName: string, unoPin: string, i: number) => ({
      id: `w${i}`,
      start: { componentId: id, pinName, x: 0, y: 0 },
      end: { componentId: uno, pinName: unoPin, x: 0, y: 0 },
      waypoints: [],
      color: '#000',
    });
    let engine!: FakeEngine;
    installStm32EngineFactory((b, kind) => {
      engine = new FakeEngine(b, kind);
      return engine as unknown as Esp32Bridge;
    });
    st().setBoardType(KIND as never);
    st().setWires([wire('PC13', '7', 0), wire('GND', 'GND.1', 1)]);
    engine.onPinChange!(PC13, true);
    engine.onPinChange!(PC13, false);
    expect(levelsHanded(uno, 7)).toBe(2);
    st().setWires([]);
  });

  it('has the stock bridge when no engine is installed', () => {
    const id = uno();
    useSimulatorStore.getState().setBoardType(KIND as never);
    expect(getStm32Bridge(id)).toBeInstanceOf(Stm32Bridge);
  });
});

describe("the card in an STM32 board's own slot", () => {
  const WITH_SLOT = 'stm32-blackpill' as BoardKind;
  registerProBoards([
    {
      kind: WITH_SLOT,
      label: 'an STM32 board with a slot on its SDIO',
      description: 'test double',
      fqbn: null,
      tag: 'velxio-stm32-bluepill',
      size: { w: 1, h: 1 },
      builtInSd: { bus: 'sdmmc' },
    },
  ]);
  const upload = (name: string, bytes = 3) => ({
    name,
    contentB64: bytesToB64(new Uint8Array(bytes)),
  });
  const cardOnCanvas = (...sdFiles: unknown[]) => ({
    id: 'sd',
    metadataId: 'microsd-card',
    x: 0,
    y: 0,
    properties: { sdFiles },
  });
  /** The files on the card the bridge was given at Run; a short name is in capitals there. */
  const given = (id: string, engine: FakeEngine) => {
    useSimulatorStore.getState().startBoard(id);
    if (engine.sdImage === undefined) return null;
    return readFat16Image(engine.sdImage).map((f) => f.name.toLowerCase());
  };

  afterEach(() => useSimulatorStore.setState({ components: [], wires: [] }));

  it("holds the data files of the board's sketch, whichever one is open, and those of its panel", () => {
    const { id, engine } = place(WITH_SLOT);
    useEditorStore.getState().addFileToGroup(boardOf(id).activeFileGroupId, {
      name: 'notes.txt',
      content: 'of this board',
    });
    const other = place();
    useEditorStore.getState().addFileToGroup(boardOf(other.id).activeFileGroupId, {
      name: 'other.txt',
      content: 'of another',
    });
    expect(given(id, engine)).toEqual(['notes.txt']);
    useSimulatorStore.getState().updateBoard(id, { sdFiles: [upload('song.wav')] });
    expect(given(id, engine)).toEqual(['notes.txt', 'song.wav']);
    expect(given(other.id, other.engine)).toBeNull(); // no slot
  });

  it('holds the uploads of a card on the canvas with no wire, when it has none of its own', () => {
    const { id, engine } = place(WITH_SLOT);
    useSimulatorStore.setState({ components: [cardOnCanvas(upload('canvas.bin'))] });
    expect(given(id, engine)).toEqual(['canvas.bin']);
    useSimulatorStore.getState().updateBoard(id, { sdFiles: [upload('own.bin')] });
    expect(given(id, engine)).toEqual(['own.bin']);
  });

  it('is not the card that is wired to a board, this one or another', () => {
    const { id, engine } = place(WITH_SLOT);
    const end = (componentId: string, pinName: string) => ({ componentId, pinName, x: 0, y: 0 });
    useSimulatorStore.setState({
      components: [cardOnCanvas(upload('canvas.bin'))],
      wires: [
        { id: 'w', start: end(id, 'PA4'), end: end('sd', 'CS'), waypoints: [], color: '#000' },
      ],
    });
    expect(given(id, engine)).toEqual([]);
  });

  it('has what fits, and the monitor names the rest, once', async () => {
    const { id, engine } = place(WITH_SLOT);
    const sdFiles = [
      upload('big.wav', SD_CARD_BYTES - 512),
      upload('more.wav', 1024),
      upload('a.txt'),
    ];
    useSimulatorStore.getState().updateBoard(id, { sdFiles });
    expect(given(id, engine)).toEqual(['big.wav', 'a.txt']);
    const note = '[Velxio] The microSD card holds 7.9 MB, and has no room for more.wav.';
    await monitor(id, note);
    expect(given(id, engine)).toEqual(['big.wav', 'a.txt']);
    getStm32Bridge(id)!.onSerialData!('the end');
    await monitor(id, 'the end');
    expect(boardOf(id).serialOutput.split(note)).toHaveLength(2);
  });

  it('is what the panel of that board lists, and of no other', async () => {
    const file = (name: string) => buildFat16Image([{ name, data: Uint8Array.of(1) }]);
    const { id, engine } = place(WITH_SLOT);
    engine.card = file('log.txt');
    const other = place(); // the active board now, with a card of its own
    other.engine.card = file('else.txt');
    const listed = async (boardId: string) => {
      const host = document.createElement('div');
      const root = createRoot(host);
      await act(async () =>
        root.render(createElement(SdCardPanel, { files: [], onChange: () => {}, boardId })),
      );
      const html = host.innerHTML.toLowerCase();
      act(() => root.unmount());
      return ['log.txt', 'else.txt'].filter((name) => html.includes(name));
    };
    expect(await listed(id)).toEqual(['log.txt']);
    engine.card = null; // no Run yet
    expect(await listed(id)).toEqual([]);
  });
});
