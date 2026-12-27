// @vitest-environment jsdom
/**
 * The webcam's frames fit in the buffer that the camera driver of an ESP32
 * keeps for one (velxio/velxio-prod#436): width * height / 5 bytes of the
 * frame size that the program asked for, in blocks of 1 KiB, one of them
 * spare. A frame that is longer is lost whole, so a scene full of detail left
 * the picture black. The browser is a stand-in, the hook is the app's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useWebcamFrames } from '../hooks/useWebcamFrames';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { installEsp32BridgeFactory } from '../simulation/Esp32BridgeFactory';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { installWebcam, madeOf, type Scene } from './helpers/webcam';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The bridge of a board with a camera, and what it was sent. */
class Bridge extends Esp32Bridge {
  sent: Array<{ jpeg: ArrayBuffer; told: string }> = [];
  sendCameraAttach(): void {}
  sendCameraDetach(): void {}
  sendCameraFrame(jpeg: ArrayBuffer, width: number, height: number): void {
    this.sent.push({ jpeg, told: `${width}x${height}` });
  }
}

let scene: Scene;
let bridge: Bridge;
let root: Root;

beforeEach(async () => {
  scene = { width: 640, height: 480, detail: 0.6 };
  installWebcam(scene);
  installEsp32BridgeFactory((id, kind) => (bridge = new Bridge(id, kind)));
  const id = useSimulatorStore.getState().addBoard('esp32-cam', 0, 0);
  let start = async (_board: string) => {};
  const Camera = () => {
    start = useWebcamFrames().start;
    return null;
  };
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Camera)));
  await act(async () => start(id));
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const { id } of useSimulatorStore.getState().boards)
    useSimulatorStore.getState().removeBoard(id);
  installEsp32BridgeFactory(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A frame made after this moment: the one under way can still be of before. */
async function frame() {
  const from = bridge.sent.length;
  await act(async () => vi.waitFor(() => expect(bridge.sent.length).toBeGreaterThan(from + 1)));
  const { jpeg, told } = bridge.sent.at(-1)!;
  const { width, height, cut } = madeOf(jpeg);
  return {
    size: `${width}x${height}`,
    told,
    cut: cut.map((n) => Number(n.toFixed(2))),
    bytes: jpeg.byteLength,
  };
}

/** The program sets its camera to this. */
function ask(size: string, format = 'jpeg'): void {
  const [width, height] = size.split('x').map(Number);
  bridge.cameraMode = () => ({ format, width, height });
}

describe('a frame of the webcam', () => {
  it('is one for QVGA where the engine does not tell what the program asked for', async () => {
    const { bytes, ...sent } = await frame();
    expect(sent).toEqual({ size: '320x240', told: '320x240', cut: [0, 0, 640, 480] });
    expect(bytes).toBeLessThanOrEqual(14336);
  });

  it.each([
    { asked: '320x240', size: '320x240', most: 14336, cut: [0, 0, 640, 480] },
    { asked: '240x240', size: '240x240', most: 10240, cut: [80, 0, 480, 480] },
    { asked: '176x144', size: '176x144', most: 3072, cut: [26.67, 0, 586.67, 480] },
    { asked: '160x120', size: '160x120', most: 2048, cut: [0, 0, 640, 480] },
    // The buffer has room for one block in all, and the driver takes it.
    { asked: '96x96', size: '96x96', most: 1024, cut: [80, 0, 480, 480] },
    // No larger than the webcam is read at.
    { asked: '1600x1200', size: '320x240', most: 23000, cut: [0, 0, 640, 480] },
    { asked: '1280x720', size: '320x180', most: 23000, cut: [0, 60, 640, 360] },
  ])(
    'has the shape of the $asked asked for, in $most bytes',
    async ({ asked, size, most, cut }) => {
      ask(asked);
      const { bytes, ...sent } = await frame();
      expect(sent).toEqual({ size, told: size, cut });
      expect(bytes).toBeLessThanOrEqual(most);
      // Nor much less than that: a step more of quality would not fit.
      expect(bytes * 2).toBeGreaterThan(most);
    },
  );

  it('follows a program that sets another size, and one that asks for pixels', async () => {
    ask('240x240');
    expect((await frame()).size).toBe('240x240');
    ask('160x120');
    expect((await frame()).size).toBe('160x120');
    // The bridge makes the pixels out of this JPEG: the driver's buffer is for them.
    ask('160x120', 'rgb565');
    const { size, bytes } = await frame();
    expect(size).toBe('160x120');
    expect(bytes).toBeGreaterThan(2048);
  });

  it('fills a block of the driver, which has no frame until one is full', async () => {
    // A dark room: 900 bytes at the best quality.
    scene.detail = 0.078125;
    ask('160x120');
    expect(await frame()).toMatchObject({ size: '160x120', bytes: 1024 });
    // The JPEG as it was, and then nothing that the driver could take for its end.
    const sent = new Uint8Array(bridge.sent.at(-1)!.jpeg);
    expect([...sent.subarray(898, 900)]).toEqual([0xff, 0xd9]);
    expect(sent.subarray(900).every((b) => b === 0)).toBe(true);
  });

  it('is a smaller picture where none of the size asked for fits', async () => {
    scene.detail = 1.2;
    ask('160x120');
    const { size, told, bytes } = await frame();
    expect([size, told]).toEqual(['120x90', '160x120']);
    expect(bytes).toBeLessThanOrEqual(2048);
  });
});
