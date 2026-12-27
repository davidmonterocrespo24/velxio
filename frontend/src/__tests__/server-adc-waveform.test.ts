/**
 * A signal that repeats, on an analog pin of an ESP32 whose engine is on the
 * server: when it goes over the socket. The feed pushes the signal again at
 * every line that the program prints (connectAnalogInputsToMcu), and QEMU plays
 * it from its beginning each time that it gets it, so a program that prints
 * what it reads would see the first milliseconds of it over and over.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Esp32Bridge } from '../simulation/Esp32Bridge';

class Socket {
  static readonly OPEN = 1;
  readyState = Socket.OPEN;
  sent: Array<{ type: string; data?: { channel: number; period_ns: number } }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    sockets.push(this);
  }
  send(message: string): void {
    this.sent.push(JSON.parse(message));
  }
  close(): void {}
}

let sockets: Socket[] = [];
let bridge: Esp32Bridge;
beforeEach(() => {
  sockets = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['performance'] });
  bridge = new Esp32Bridge('esp', 'esp32');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SINE = Uint16Array.of(0, 2048, 4095, 2048, 0);
/** The feed pushes it on GPIO34, and with `ms` between, `times` in all. */
function push(samples: Uint16Array, times = 1, ms = 16): void {
  for (let i = 0; i < times; i++) {
    bridge.setAdcWaveform(6, samples, 20e6);
    vi.advanceTimersByTime(ms);
  }
}
/** How many waveforms went over the last socket since this was asked. */
function waveforms(): number {
  const { sent } = sockets.at(-1)!;
  return sent.splice(0).filter(({ type }) => type === 'esp32_adc_waveform').length;
}
const say = (event: string) =>
  sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'system', data: { event } }) });

it('goes once, however often the feed pushes it, and at once when it is another', () => {
  bridge.connect();
  sockets[0].onopen!();
  push(SINE, 30);
  expect(waveforms()).toBe(1);
  const half = SINE.map((code) => code >> 1);
  push(half);
  expect(waveforms()).toBe(1);
  bridge.clearAdcWaveform(6);
  push(half);
  expect(waveforms()).toBe(2);
});

it('goes again to a guest that can have lost it', () => {
  push(SINE);
  bridge.connect();
  // The store hears of the connection, and the feed of the store, before the guest is started.
  bridge.onConnected = () => push(SINE);
  sockets[0].onopen!();
  waveforms();
  push(SINE);
  expect(waveforms()).toBe(1);
  // After a hot reload.
  say('booted');
  push(SINE);
  expect(waveforms()).toBe(1);
  // One that restarts by itself says nothing.
  push(SINE, 200);
  expect(waveforms()).toBe(3);
});
