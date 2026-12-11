// @vitest-environment jsdom
/**
 * A pin driven by LEDC drawn on the oscilloscope (velxio/velxio-prod#302).
 *
 * On the browser ESP32 an LEDC pin moves no GPIO edge: the engine reports
 * its duty and frequency (onPinPwm, ledc_duty). The scope's digital row only
 * took edges, so the pin stayed flat at its last GPIO level, at 100 % duty
 * too. The row now carries the duty and frequency and draws the pulses, or,
 * on a time base where a period is under a few pixels, the band a scope
 * shows there. The picker also names GPIO 16 and 17 of the DevKit by number
 * as well as by their silkscreen (RX2, TX2).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { useOscilloscopeStore } from '../store/useOscilloscopeStore';
import { drawWaveform } from '../components/simulator/oscilloscopeDraw';
import { boardPads } from '../simulation/boardPads';
import type { BoardKind } from '../types/board';

beforeEach(() => {
  const s = useOscilloscopeStore.getState();
  for (const c of [...s.channels]) s.removeChannel(c.id);
  useOscilloscopeStore.setState({ running: true, triggerMode: 'auto' });
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the store keeps the PWM a pin carries', () => {
  it('a duty between 0 and 100 % is a sample with the duty and frequency', () => {
    useOscilloscopeStore.getState().addChannel('esp32-1', 16, 'RX2 (16)');
    const id = 'osc-ch-esp32-1-16';
    useOscilloscopeStore.getState().pushPinPwm('esp32-1', 16, 0.25, 5000, 100);
    const buf = useOscilloscopeStore.getState().samples[id]!;
    expect(buf.at(-1)).toMatchObject({ timeMs: 100, state: true, pwm: { duty: 0.25, freqHz: 5000 } });
  });

  it('100 % is HIGH and 0 % is LOW, plain levels', () => {
    useOscilloscopeStore.getState().addChannel('esp32-1', 16, 'RX2 (16)');
    const id = 'osc-ch-esp32-1-16';
    const s = useOscilloscopeStore.getState();
    s.pushPinPwm('esp32-1', 16, 1, 5000, 100);
    s.pushPinPwm('esp32-1', 16, 0, 5000, 200);
    const buf = useOscilloscopeStore.getState().samples[id]!;
    expect(buf.slice(-2)).toEqual([
      { timeMs: 100, state: true },
      { timeMs: 200, state: false },
    ]);
  });

  it('the same duty reported again adds nothing', () => {
    useOscilloscopeStore.getState().addChannel('esp32-1', 16, 'RX2 (16)');
    const id = 'osc-ch-esp32-1-16';
    const s = useOscilloscopeStore.getState();
    s.pushPinPwm('esp32-1', 16, 0.5, 5000, 100);
    s.pushPinPwm('esp32-1', 16, 0.5, 5000, 110);
    s.pushPinPwm('esp32-1', 16, 1, 5000, 120);
    s.pushPinPwm('esp32-1', 16, 1, 5000, 130);
    expect(useOscilloscopeStore.getState().samples[id]!.map((p) => p.timeMs)).toEqual([100, 120]);
  });

  it('a pin no channel watches, or a paused scope, takes nothing', () => {
    useOscilloscopeStore.getState().addChannel('esp32-1', 16, 'RX2 (16)');
    const id = 'osc-ch-esp32-1-16';
    useOscilloscopeStore.getState().pushPinPwm('esp32-1', 17, 0.5, 5000, 100);
    useOscilloscopeStore.setState({ running: false });
    useOscilloscopeStore.getState().pushPinPwm('esp32-1', 16, 0.5, 5000, 100);
    expect(useOscilloscopeStore.getState().samples[id]).toEqual([]);
  });
});

/** A fake 2D context that records the trace's path and fills. */
function recorder() {
  const calls: Array<{ op: string; x: number; y: number; w?: number; h?: number; color: string }> = [];
  let stroke = '';
  let fill = '';
  const ctx = new Proxy(
    {},
    {
      get: (_o, k: string) => {
        if (k === 'moveTo' || k === 'lineTo') return (x: number, y: number) => calls.push({ op: k, x, y, color: stroke });
        if (k === 'fillRect') return (x: number, y: number, w: number, h: number) => calls.push({ op: k, x, y, w, h, color: fill });
        if (k === 'measureText') return () => ({ width: 10 });
        return () => undefined;
      },
      set: (_o, k: string, v: unknown) => {
        if (k === 'strokeStyle') stroke = String(v);
        if (k === 'fillStyle') fill = String(v);
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('the row draws the PWM', () => {
  const size = { width: 500, height: 100 };
  const HIGH_Y = 15;
  const LOW_Y = 85;

  it('at 0.1 ms/div, 5 kHz at 25 % is a pulse of 25 px every 100 px', () => {
    const { ctx, calls } = recorder();
    // From t = 0 the pin carries 5 kHz at 25 %; the window is 0..1 ms.
    const samples = [{ timeMs: 0, state: true, pwm: { duty: 0.25, freqHz: 5000 } }];
    drawWaveform(ctx, size, samples, '#ff0', 1, 1);
    const trace = calls.filter((c) => c.color === '#ff0' && (c.op === 'lineTo' || c.op === 'moveTo'));
    // Rising edges: a vertical move from LOW to HIGH.
    const rises: number[] = [];
    const falls: number[] = [];
    for (let i = 1; i < trace.length; i++) {
      const a = trace[i - 1]!;
      const b = trace[i]!;
      if (b.op !== 'lineTo' || Math.abs(a.x - b.x) > 1e-6) continue;
      if (a.y === LOW_Y && b.y === HIGH_Y) rises.push(Math.round(b.x));
      if (a.y === HIGH_Y && b.y === LOW_Y) falls.push(Math.round(b.x));
    }
    // The wave rose at the window's left edge: the row starts HIGH there.
    expect(trace[0]).toMatchObject({ op: 'moveTo', x: 0, y: HIGH_Y });
    expect(rises).toEqual([100, 200, 300, 400]);
    expect(falls).toEqual([25, 125, 225, 325, 425]);
  });

  it('at 500 ms/div the same PWM is a band between LOW and HIGH', () => {
    const { ctx, calls } = recorder();
    const samples = [
      { timeMs: 0, state: false },
      { timeMs: 1000, state: true, pwm: { duty: 0.25, freqHz: 5000 } },
      { timeMs: 3000, state: false },
    ];
    drawWaveform(ctx, size, samples, '#ff0', 5000, 5000);
    const bands = calls.filter((c) => c.op === 'fillRect' && c.color === '#ff0');
    expect(bands).toHaveLength(1);
    expect(bands[0]!.x).toBeCloseTo(100, 0);
    expect(bands[0]!.w).toBeCloseTo(200, 0);
    expect(bands[0]!.y).toBe(HIGH_Y);
    expect(bands[0]!.h).toBe(LOW_Y - HIGH_Y);
  });

  it('a window that starts inside a PWM stretch keeps its phase', () => {
    const { ctx, calls } = recorder();
    const samples = [{ timeMs: 0, state: true, pwm: { duty: 0.5, freqHz: 1000 } }];
    // 1 kHz, window 10.25..11.25 ms: the wave rose at 10 and 11, fell at 10.5.
    drawWaveform(ctx, size, samples, '#ff0', 11.25, 1);
    const trace = calls.filter((c) => c.color === '#ff0' && (c.op === 'lineTo' || c.op === 'moveTo'));
    expect(trace[0]).toMatchObject({ op: 'moveTo', x: 0, y: HIGH_Y });
    const verticals = trace
      .slice(1)
      .filter((c, i) => c.op === 'lineTo' && Math.abs(trace[i]!.x - c.x) < 1e-6 && trace[i]!.y !== c.y)
      .map((c) => Math.round(c.x));
    expect(verticals).toEqual([125, 375]);
  });
});

describe('the picker names a pad by number as well as silkscreen', () => {
  function mountBoard(id: string, pinInfo: Array<{ name: string; x: number; y: number }>) {
    const el = document.createElement('div');
    el.id = id;
    (el as HTMLElement & { pinInfo?: unknown }).pinInfo = pinInfo;
    document.body.appendChild(el);
  }

  it('the DevKit V1 lists RX2 and TX2 with their GPIO numbers', () => {
    mountBoard('esp32-1', [
      { name: '4', x: 134, y: 156 },
      { name: 'RX2', x: 134, y: 143 },
      { name: '16', x: 134, y: 143 },
      { name: 'TX2', x: 134, y: 131 },
      { name: '17', x: 134, y: 131 },
    ]);
    const labels = boardPads('esp32-1', 'esp32' as BoardKind).map((p) => [p.pin, p.label]);
    expect(labels).toContainEqual([16, 'RX2 (16)']);
    expect(labels).toContainEqual([17, 'TX2 (17)']);
    expect(labels).toContainEqual([4, '4']);
  });

  it('a XIAO keeps D2, the name a sketch writes, without its chip pin', () => {
    mountBoard('xiao-1', [
      { name: '10', x: 7, y: 50 },
      { name: 'D2', x: 7, y: 50 },
    ]);
    expect(boardPads('xiao-1', 'xiao-samd21' as BoardKind)).toEqual([{ pin: 10, label: 'D2' }]);
  });
});

describe('an ESP32 board reports its PWM to the scope', () => {
  it('onPinPwm from the engine lands on the channel watching the pin', async () => {
    const { useSimulatorStore, getEsp32Bridge } = await import('../store/useSimulatorStore');
    useSimulatorStore.getState().addBoard('esp32' as never, 0, 0, 'esp32-ledc');
    useOscilloscopeStore.getState().addChannel('esp32-ledc', 16, 'RX2 (16)');
    const bridge = getEsp32Bridge('esp32-ledc')!;
    bridge.onPinPwm!({ gpio: 16, duty_pct: 100, freq_hz: 5000 });
    bridge.onPinPwm!({ gpio: 16, duty_pct: 33, freq_hz: 5000 });
    // The pad's own pin manager still gets the duty, as before.
    const buf = useOscilloscopeStore.getState().samples['osc-ch-esp32-ledc-16']!;
    expect(buf.map((p) => [p.state, p.pwm?.duty])).toEqual([
      [true, undefined],
      [true, 0.33],
    ]);
    expect(buf[1]!.pwm!.freqHz).toBe(5000);
    expect(buf[1]!.timeMs).toBeGreaterThanOrEqual(buf[0]!.timeMs);
  });
});
