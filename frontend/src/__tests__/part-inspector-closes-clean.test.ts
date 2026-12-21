// @vitest-environment jsdom
/**
 * Closing the Part Inspector stops its measuring. The preview measures the
 * part's element and, while it has no size yet, retries on a timer and then a
 * frame. A retry still pending when the dialog closed went on to call
 * requestAnimationFrame: on 2026-12-21 one fired after its test file had
 * ended, the environment was gone, and the ReferenceError stopped a deploy's
 * gate. In jsdom an element never has a size, so the retries always run here.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import metadata from '../../public/components-metadata.json';
import { PartInspectorDialog } from '../components/simulator/PartInspectorDialog';
import type { ComponentMetadata } from '../types/component-metadata';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const CATALOGUE = (metadata as { components: ComponentMetadata[] }).components;
const resistor = CATALOGUE.find((c) => c.id === 'resistor')!;
// a stand-in for the part's element: the preview only needs one registered
// under its tag (jsdom gives it no size, so the measuring keeps retrying)
if (!customElements.get(resistor.tagName)) {
  customElements.define(resistor.tagName, class extends HTMLElement {});
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the Part Inspector, once closed', () => {
  it('asks for no frame from a retry that was still pending', async () => {
    vi.useFakeTimers();
    const frames = vi.spyOn(globalThis, 'requestAnimationFrame');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(PartInspectorDialog, {
          componentId: 'r1',
          componentMetadata: resistor,
          componentProperties: { value: '220' },
          position: { x: 0, y: 0 },
          pinInfo: [],
          onClose: () => {},
          onDelete: () => {},
          onPropertyChange: () => {},
        }),
      );
    });
    // a few rounds of measure -> no size -> retry timer -> frame
    for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTime(20));
    expect(frames.mock.calls.length).toBeGreaterThan(1);

    act(() => root!.unmount());
    root = null;
    const atClose = frames.mock.calls.length;
    vi.advanceTimersByTime(2000);
    expect(frames.mock.calls.length).toBe(atClose);
  });
});
