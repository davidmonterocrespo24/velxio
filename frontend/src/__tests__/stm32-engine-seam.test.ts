// @vitest-environment jsdom
/**
 * Stm32EngineFactory: what the store does with an STM32 board when an overlay
 * runs it in the tab, and that without one the board keeps its QEMU bridge.
 * The engine here is a stand-in with the in-tab bridges' surface.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardKind, OnboardLedVisual } from '../types/board';
import type { Esp32Bridge } from '../simulation/Esp32Bridge';
import { attachOnboardLeds } from '../simulation/onboardLeds';
import { Stm32Bridge } from '../simulation/Stm32Bridge';
import { createStm32Engine, installStm32EngineFactory } from '../simulation/Stm32EngineFactory';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import {
  Esp32BridgeShim,
  getBoardPinManager,
  getBoardSimulator,
  getStm32Bridge,
  useSimulatorStore,
} from '../store/useSimulatorStore';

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
  onPinPull: ((pin: number, pull: 0 | 1 | 2) => void) | null = null;
  readsOwnPulls = false;
  readonly driven: Array<[number, boolean]> = [];
  readonly typed: Array<[number[], number | undefined]> = [];
  readonly resets: number[] = [];
  firmware: string | null = null;
  sensors: unknown[] | null = null;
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
function place(): { id: string; engine: FakeEngine } {
  let engine!: FakeEngine;
  installStm32EngineFactory((id, kind) => {
    engine = new FakeEngine(id, kind);
    return engine as unknown as Esp32Bridge;
  });
  const id = useSimulatorStore.getState().addBoard(KIND, 0, 0);
  added.push(id);
  useSimulatorStore.getState().setActiveBoardId(id);
  return { id, engine };
}
/** The monitor's text, once the batch of this frame has landed. */
const monitor = (id: string, text: string) =>
  vi.waitFor(() => expect(boardOf(id).serialOutput).toContain(text));
const boardOf = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)!;

afterEach(() => {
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
  it('leaves USART1 out of the monitor of a board whose console is another, and keeps what names no UART', async () => {
    const { id, engine } = place();
    engine.onSerialData!('A', 0);
    engine.onSerialData!('\r\n[Velxio] a note\r\n');
    engine.onSerialData!('b', 1);
    await monitor(id, 'b');
    expect(boardOf(id).serialOutput).toBe('\r\n[Velxio] a note\r\nb');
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
    engine.onError!('No sessions left.');
    expect(boardOf(id).running).toBe(false);
    expect(engine.connected).toBe(false);
    await monitor(id, '[Velxio] No sessions left.');
    store.resetBoard(id);
    expect(boardOf(id).running).toBe(false);
  });

  it('says a crash in the monitor without the notice of an ESP32', async () => {
    const { id, engine } = place();
    engine.onCrash!({ message: 'HardFault: undefined instruction (PC 0x08000100).' });
    await monitor(id, '[Velxio] HardFault');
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
