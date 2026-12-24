/**
 * What useWebcamFrames needs of a browser, for a test in jsdom: a webcam, and
 * a canvas whose JPEGs are as long as a real encoder's would be. A JPEG here is
 * its two markers with nothing in between, and says what it was made of.
 */
import { vi } from 'vitest';

export interface TestJpeg extends ArrayBuffer {
  width: number;
  height: number;
  /** The part of the webcam's picture that is on it: left, top, width, height. */
  cut: number[];
}

/** What is in front of the webcam. */
export interface Scene {
  width: number;
  height: number;
  /** Bytes of JPEG that a pixel takes at quality 1. */
  detail: number;
}

/** Install both, until vi.unstubAllGlobals() and vi.restoreAllMocks(). The scene can be changed as it runs. */
export function installWebcam(scene: Scene): void {
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width: number;
      height: number;
      private cut: number[] = [];
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return {
          drawImage: (_from: unknown, ...at: number[]) => {
            // Four numbers are a place on the canvas, for the whole picture.
            this.cut = at.length === 4 ? [0, 0, scene.width, scene.height] : at.slice(0, 4);
          },
        };
      }
      async convertToBlob({ quality }: { quality: number }) {
        const { width, height, cut } = this;
        const size = Math.round(width * height * quality * scene.detail);
        const bytes = new Uint8Array(size);
        bytes.set([0xff, 0xd8, 0xff, 0xe0]);
        bytes.set([0xff, 0xd9], size - 2);
        return {
          size,
          arrayBuffer: async () => Object.assign(bytes.buffer, { width, height, cut }) as TestJpeg,
        };
      }
    },
  );
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    writable: true,
    value: null,
  });
  vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockImplementation(() => scene.width);
  vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockImplementation(() => scene.height);
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
}
