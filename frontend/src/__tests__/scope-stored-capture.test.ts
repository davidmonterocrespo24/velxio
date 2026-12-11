// @vitest-environment jsdom
/**
 * The oscilloscope works on the capture it already holds.
 *
 * - velxio/velxio-prod#303: on a board-less canvas, setting the trigger to
 *   Normal (or changing its source, edge or level) with a capture on screen
 *   left it ARMED: the crossing was looked for only in the next capture,
 *   which does not come until the circuit is solved again. It is looked for
 *   in the stored capture now.
 * - velxio/velxio-prod#304: a board-less capture (32 800 points over the
 *   0.2 s of the book's debounce project) was reduced to 2000 points by
 *   sample index whatever the time base, so seven 0.25 ms bounces drew as
 *   nine or ten irregular peaks and, at 0.1 ms/div, the trace started a
 *   third of the way into the screen. The capture is kept whole (the draw
 *   reduces it by pixel column in the visible window), a capture too big
 *   even for that is reduced by time, and the trace enters at the left edge.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useOscilloscopeStore, decimateMinMax, ANALOG_MAX_SAMPLES } from '../store/useOscilloscopeStore';
import { drawAnalogWaveform } from '../components/simulator/oscilloscopeDraw';

beforeEach(() => {
  const s = useOscilloscopeStore.getState();
  for (const c of [...s.channels]) s.removeChannel(c.id);
  useOscilloscopeStore.setState({ running: true, triggerMode: 'auto', triggerChannelId: null, triggerLevelV: null, triggeredAtMs: null, triggerStatus: 'idle', triggerEdge: 'rising' });
});

/** 0.2 s at ~6 µs steps: K high, seven 0.25 ms low bounces from 50 ms, then low from 60 ms. */
function debounceCapture(): { t: number[]; v: number[] } {
  const t: number[] = [];
  const v: number[] = [];
  const n = 32_800;
  for (let i = 0; i < n; i++) {
    const ms = (i / (n - 1)) * 200;
    let level = 5;
    if (ms >= 50 && ms < 53.5) level = Math.floor((ms - 50) / 0.25) % 2 === 0 ? 0 : 5;
    if (ms >= 60) level = 0;
    t.push(ms);
    v.push(level);
  }
  return { t, v };
}

describe('the trigger looks in the capture on screen (#303)', () => {
  it('Normal, falling, on the probed net, finds the first falling edge without a new capture', () => {
    const id = useOscilloscopeStore.getState().addNetChannel('n9', 'n9');
    const { t, v } = debounceCapture();
    useOscilloscopeStore.getState().pushAnalogBlock(id, t, v);
    const s = useOscilloscopeStore.getState();
    s.setTriggerMode('normal');
    s.setTriggerChannel(id);
    s.setTriggerEdge('falling');
    const after = useOscilloscopeStore.getState();
    expect(after.triggerStatus).toBe('triggered');
    expect(after.triggeredAtMs).toBeGreaterThanOrEqual(50);
    expect(after.triggeredAtMs).toBeLessThan(50.01);
  });

  it('Single on the stored capture captures and stops', () => {
    const id = useOscilloscopeStore.getState().addNetChannel('n9', 'n9');
    const { t, v } = debounceCapture();
    useOscilloscopeStore.getState().pushAnalogBlock(id, t, v);
    useOscilloscopeStore.getState().setTriggerChannel(id);
    useOscilloscopeStore.getState().setTriggerMode('single');
    const after = useOscilloscopeStore.getState();
    expect(after.triggerStatus).toBe('captured');
    expect(after.running).toBe(false);
  });

  it('a level the capture never crosses stays armed', () => {
    const id = useOscilloscopeStore.getState().addNetChannel('n9', 'n9');
    const { t, v } = debounceCapture();
    useOscilloscopeStore.getState().pushAnalogBlock(id, t, v);
    const s = useOscilloscopeStore.getState();
    s.setTriggerChannel(id);
    s.setTriggerMode('normal');
    s.setTriggerLevelV(7);
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('armed');
    s.setTriggerLevelV(2.5);
    expect(useOscilloscopeStore.getState().triggerStatus).toBe('triggered');
  });
});

describe('the capture is kept at its own resolution (#304)', () => {
  it('a 32 800-point capture is stored whole', () => {
    const id = useOscilloscopeStore.getState().addNetChannel('n9', 'n9');
    const { t, v } = debounceCapture();
    useOscilloscopeStore.getState().pushAnalogBlock(id, t, v);
    const buf = useOscilloscopeStore.getState().samples[id]!;
    expect(buf).toHaveLength(32_800);
    // The seven bounces are all there: seven falling edges between 50 and 54 ms.
    let falls = 0;
    for (let i = 1; i < buf.length; i++) {
      if (buf[i]!.timeMs > 54) break;
      if (buf[i - 1]!.volts! > 2.5 && buf[i]!.volts! <= 2.5) falls++;
    }
    expect(falls).toBe(7);
  });

  it('a capture above the cap is reduced by time, not by sample index', () => {
    // Dense samples in the first millisecond, sparse after: index buckets
    // would spend almost every point on that millisecond.
    const t: number[] = [];
    for (let i = 0; i < ANALOG_MAX_SAMPLES * 2; i++) t.push(i * (1 / (ANALOG_MAX_SAMPLES * 2)));
    for (let i = 1; i <= 1000; i++) t.push(1 + i);
    const v = t.map((ms) => Math.sin(ms));
    const out = decimateMinMax(t, v, ANALOG_MAX_SAMPLES);
    expect(out.length).toBeLessThanOrEqual(ANALOG_MAX_SAMPLES);
    const late = out.filter((p) => p.timeMs > 1).length;
    expect(late).toBeGreaterThan(900);
  });
});

describe('the analog trace enters at the left edge (#304)', () => {
  it('a window that starts inside the capture draws from x = 0', () => {
    const calls: Array<[string, number, number, string]> = [];
    let stroke = '';
    const ctx = new Proxy(
      {},
      {
        get: (_o, k: string) => {
          if (k === 'moveTo' || k === 'lineTo') return (x: number, y: number) => calls.push([k, x, y, stroke]);
          if (k === 'measureText') return () => ({ width: 10 });
          if (k === 'createPattern') return () => null;
          if (k === 'strokeStyle') return stroke;
          return () => undefined;
        },
        set: (_o, k: string, value: unknown) => {
          if (k === 'strokeStyle') stroke = String(value);
          return true;
        },
      },
    ) as unknown as CanvasRenderingContext2D;
    // 1 ms window (0.1 ms/div) from 40.0 to 41.0 ms on a 0.2 s ramp sampled every 0.3 ms.
    const samples = Array.from({ length: 667 }, (_, i) => ({ timeMs: i * 0.3, state: false, volts: i * 0.3 }));
    drawAnalogWaveform(ctx, { width: 500, height: 100 }, samples, '#0f0', 41, 1, 10, 0, 8);
    // The trace (drawn in its colour) starts on the left edge and reaches the right one.
    const trace = calls.filter((c) => c[3] === '#0f0');
    expect(trace.length).toBeGreaterThan(0);
    expect(trace[0]![0]).toBe('moveTo');
    expect(trace[0]![1]).toBeLessThanOrEqual(0.5);
    // 40.0 ms on a ramp of 1 V/ms at 10 V/div over 8 divisions, centred on 0 V.
    expect(trace[0]![2]).toBeCloseTo(50 - (40 / 80) * 100, 0);
    expect(Math.max(...trace.map((c) => c[1]))).toBeGreaterThanOrEqual(499.5);
  });
});
