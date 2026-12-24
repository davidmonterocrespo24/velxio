/**
 * Stream frames from the user's webcam to the simulator's ESP32-CAM
 * peripheral over WebSocket.
 *
 * Lifecycle:
 *   - start(boardId): asks for camera permission, starts capture loop.
 *   - stop():         turns the webcam off, tells backend to detach.
 *   - status:         'idle' | 'requesting' | 'streaming' | 'denied' | 'error'.
 *
 * The frame transport goes through Esp32Bridge.sendCameraFrame(), which
 * is also what the test suite uses. The ctypes binding in the worker
 * pushes the bytes into the QEMU OV2640+I²S peripheral.
 *
 * Implementation notes:
 *   - 10 fps, each frame in the shape that the program asked of its camera
 *     and no larger than QVGA (320×240): see pictureFor.
 *   - JPEG output is BOUNDED via `encodeBoundedJpeg` so any webcam on any
 *     PC produces frames that fit in the buffer of the camera driver.
 *     Detail-rich scenes get progressively lower quality, and then a
 *     smaller picture.
 *   - We use OffscreenCanvas when available (Chrome/Edge); fall back
 *     to a hidden DOM canvas for Safari < 17.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CameraMode } from '../simulation/Esp32Bridge';
import { getEsp32Bridge } from '../store/useSimulatorStore';

export type WebcamStatus =
  | 'idle'
  | 'requesting'
  | 'streaming'
  | 'denied'
  | 'error';

export interface UseWebcamFramesResult {
  status: WebcamStatus;
  errorMessage: string | null;
  /** Frames sent since the last start(). Useful for live counter UI. */
  framesSent: number;
  /** Last frame payload size (bytes). */
  lastFrameBytes: number;
  /** JPEG quality level used for the last frame (0.1 - 0.5). The
   *  encoder drops this dynamically when scenes are too complex to
   *  fit in the emulator's per-frame byte budget. */
  lastQualityUsed: number;
  /** True if the last frame had to be downscaled (the quality ladder
   *  bottomed out): a scene that does not fit even at quality 0.1. */
  lastDownscaled: boolean;
  start: (boardId: string) => Promise<void>;
  stop: () => void;
  /** A `<video>` element ref the caller can render for a self-preview. */
  videoRef: React.RefObject<HTMLVideoElement | null>;
}

const FRAME_WIDTH = 320;
const FRAME_HEIGHT = 240;
const FRAME_INTERVAL_MS = 100; // 10 fps

/** The driver takes a frame in blocks of this. */
const BLOCK_BYTES = 1024;
/** The most that the engines hand the driver of one frame, with some room: 24 blocks. */
const MAX_FRAME_BYTES = 23000;

/**
 * The picture to send for what the program has set its camera to (QVGA until
 * it has). The driver, esp32-camera, keeps width * height / 5 bytes for a JPEG,
 * fills them in blocks of 1 KiB and wants room for one more as the frame ends.
 * Of a frame that does not fit it never sees the end, and it drops all of it.
 * At 96x96 there is no block to spare: a frame of one still arrives whole.
 */
function pictureFor(mode: CameraMode | null): { width: number; height: number; maxBytes: number } {
  const { format, width, height } = mode ?? {
    format: 'jpeg',
    width: FRAME_WIDTH,
    height: FRAME_HEIGHT,
  };
  const scale = Math.min(1, FRAME_WIDTH / width, FRAME_HEIGHT / height);
  const blocks = Math.floor((width * height) / 5 / 1024) - 1;
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
    // Any other format goes to the driver as pixels, however long this JPEG is.
    maxBytes:
      format === 'jpeg'
        ? Math.min(Math.max(1, blocks) * BLOCK_BYTES, MAX_FRAME_BYTES)
        : MAX_FRAME_BYTES,
  };
}

/** A dark room makes a JPEG shorter than a block, and the driver has no frame until one is full. */
function fillBlock(jpeg: ArrayBuffer): ArrayBuffer {
  if (jpeg.byteLength >= BLOCK_BYTES) return jpeg;
  const block = new Uint8Array(BLOCK_BYTES);
  block.set(new Uint8Array(jpeg));
  return block.buffer;
}

/** The middle of the webcam's picture in the shape asked for, as the sensor cuts its own. */
function drawPicture(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  width: number,
  height: number,
): void {
  const { videoWidth, videoHeight } = video;
  const scale = Math.min(videoWidth / width, videoHeight / height);
  const w = width * scale;
  const h = height * scale;
  ctx.drawImage(video, (videoWidth - w) / 2, (videoHeight - h) / 2, w, h, 0, 0, width, height);
}

// ── Bounded JPEG encoder ────────────────────────────────────────────────────
// Different webcams produce wildly different JPEG sizes for the same
// quality setting (4-7 KiB on cheap fixed cams, 7-10 KiB Logitech-class,
// 10-15 KiB HD/1080p webcams). A single fixed quality cannot cover
// every device, so the quality goes down until the frame fits.
const QUALITY_LADDER = [0.6, 0.5, 0.4, 0.3, 0.2, 0.1] as const;
/** The size of the last resort, of the picture asked for: 240×180 for QVGA. */
const FALLBACK_SCALE = 0.75;

interface EncodedFrame {
  buf: ArrayBuffer;
  bytes: number;
  quality: number;
  downscaled: boolean;
}

/** Run `convertToBlob` / `toBlob` uniformly across OffscreenCanvas and
 *  HTMLCanvasElement. Returns null if the underlying API rejects. */
function canvasToJpeg(
  c: OffscreenCanvas | HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== 'undefined' && c instanceof OffscreenCanvas) {
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }
  return new Promise((resolve) =>
    (c as HTMLCanvasElement).toBlob(resolve, 'image/jpeg', quality),
  );
}

/** Last-resort fallback for HD/4K webcams: redraw the full-size
 *  canvas onto a smaller scratch canvas. The image content is
 *  preserved (just down-sampled), so JPEG quality 0.3 on it almost
 *  always lands well below the byte cap. */
function downscaleCanvas(
  src: OffscreenCanvas | HTMLCanvasElement,
  w: number,
  h: number,
): OffscreenCanvas | HTMLCanvasElement {
  let dst: OffscreenCanvas | HTMLCanvasElement;
  if (typeof OffscreenCanvas !== 'undefined') {
    dst = new OffscreenCanvas(w, h);
  } else {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    dst = c;
  }
  const ctx = (dst as HTMLCanvasElement).getContext('2d');
  if (ctx) {
    ctx.drawImage(src as CanvasImageSource, 0, 0, w, h);
  }
  return dst;
}

/** Encode the canvas to JPEG with progressively lower quality until
 *  the result fits in `maxBytes`. Falls back to a smaller picture
 *  (with its own quality ladder) if full resolution cannot fit.
 *  Returns null when the canvas is invalid, the browser refuses to
 *  encode, or nothing fits the budget — a skipped frame is recoverable,
 *  an oversized one corrupts the guest's frame buffer (truncated EOI). */
async function encodeBoundedJpeg(
  c: OffscreenCanvas | HTMLCanvasElement,
  maxBytes: number,
): Promise<EncodedFrame | null> {
  for (const q of QUALITY_LADDER) {
    const blob = await canvasToJpeg(c, q);
    if (!blob) return null;
    if (blob.size <= maxBytes) {
      return {
        buf: await blob.arrayBuffer(),
        bytes: blob.size,
        quality: q,
        downscaled: false,
      };
    }
  }
  // Worst case: HD/4K webcam, ultra-detailed scene — quality 0.1 at full
  // resolution still overshoots the budget. Downscale and re-run the ladder.
  const small = downscaleCanvas(
    c,
    Math.round(c.width * FALLBACK_SCALE),
    Math.round(c.height * FALLBACK_SCALE),
  );
  for (const q of [0.4, 0.3, 0.2, 0.1]) {
    const blob = await canvasToJpeg(small, q);
    if (!blob) return null;
    if (blob.size <= maxBytes) {
      return {
        buf: await blob.arrayBuffer(),
        bytes: blob.size,
        quality: q,
        downscaled: true,
      };
    }
  }
  return null;
}

export function useWebcamFrames(): UseWebcamFramesResult {
  const [status, setStatus] = useState<WebcamStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [framesSent, setFramesSent] = useState(0);
  const [lastFrameBytes, setLastFrameBytes] = useState(0);
  const [lastQualityUsed, setLastQualityUsed] = useState(0.5);
  const [lastDownscaled, setLastDownscaled] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const boardIdRef = useRef<string | null>(null);
  const canvasRef = useRef<OffscreenCanvas | HTMLCanvasElement | null>(null);

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (boardIdRef.current) {
      const bridge = getEsp32Bridge(boardIdRef.current);
      bridge?.sendCameraDetach();
      boardIdRef.current = null;
    }
    setStatus('idle');
    setFramesSent(0);
  }, []);

  const start = useCallback(async (boardId: string) => {
    setStatus('requesting');
    setErrorMessage(null);
    setFramesSent(0);
    boardIdRef.current = boardId;

    // 1. Request camera permission + media stream.
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: FRAME_WIDTH,
          height: FRAME_HEIGHT,
          frameRate: { ideal: 10, max: 15 },
        },
        audio: false,
      });
    } catch (err: unknown) {
      const e = err as { name?: string; message?: string };
      if (e.name === 'NotAllowedError') {
        setStatus('denied');
        setErrorMessage('Camera permission denied');
      } else if (e.name === 'NotFoundError') {
        setStatus('error');
        setErrorMessage('No camera detected');
      } else {
        setStatus('error');
        setErrorMessage(e.message ?? 'getUserMedia failed');
      }
      return;
    }
    streamRef.current = stream;

    // 2. Wire stream into a hidden <video> for the canvas to draw from.
    if (!videoRef.current) {
      videoRef.current = document.createElement('video');
      videoRef.current.muted = true;
      videoRef.current.autoplay = true;
      videoRef.current.playsInline = true;
    }
    videoRef.current.srcObject = stream;
    try {
      await videoRef.current.play();
    } catch {
      // Some browsers reject .play() until user gesture; harmless if it
      // throws — the next animation tick will proceed anyway.
    }

    // 3. Prepare canvas for JPEG encode.
    if (!canvasRef.current) {
      if (typeof OffscreenCanvas !== 'undefined') {
        canvasRef.current = new OffscreenCanvas(FRAME_WIDTH, FRAME_HEIGHT);
      } else {
        const c = document.createElement('canvas');
        c.width = FRAME_WIDTH;
        c.height = FRAME_HEIGHT;
        canvasRef.current = c;
      }
    }

    // 4. Tell the backend a frame source is on its way.
    const bridge = getEsp32Bridge(boardId);
    if (!bridge) {
      setStatus('error');
      setErrorMessage(`No ESP32 bridge for board ${boardId}`);
      stop();
      return;
    }
    bridge.sendCameraAttach();

    // 5. Start the capture loop.
    setStatus('streaming');
    timerRef.current = window.setInterval(async () => {
      const v = videoRef.current;
      const c = canvasRef.current;
      if (!v || !c || v.readyState < 2) return;

      const { width, height, maxBytes } = pictureFor(
        getEsp32Bridge(boardId)?.cameraMode?.() ?? null,
      );
      if (c.width !== width) c.width = width;
      if (c.height !== height) c.height = height;
      const ctx = (c as HTMLCanvasElement).getContext('2d');
      if (!ctx) return;
      drawPicture(ctx, v, width, height);

      const encoded = await encodeBoundedJpeg(c, maxBytes);
      if (!encoded) return;
      const id = boardIdRef.current;
      if (!id) return;
      const b = getEsp32Bridge(id);
      if (!b) return;
      // The size as drawn, also when the encoder had to make it smaller:
      // `esp_camera_fb_get` tells the program the size that it asked for.
      b.sendCameraFrame(fillBlock(encoded.buf), width, height);
      setFramesSent((n) => n + 1);
      setLastFrameBytes(encoded.bytes);
      setLastQualityUsed(encoded.quality);
      setLastDownscaled(encoded.downscaled);
    }, FRAME_INTERVAL_MS);
  }, [stop]);

  // Stop on unmount.
  useEffect(() => () => stop(), [stop]);

  return {
    status,
    errorMessage,
    framesSent,
    lastFrameBytes,
    lastQualityUsed,
    lastDownscaled,
    start,
    stop,
    videoRef,
  };
}
