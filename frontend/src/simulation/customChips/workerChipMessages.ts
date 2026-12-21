/**
 * What a board's QEMU worker sends about the custom chips it hosts, as the
 * board's bridge receives it (Esp32Bridge, Stm32Bridge): a chip's vx_log and
 * printf lines and its diagnostics (chip_log, chip_warning, chip_error), and
 * the rows a display chip painted (chip_framebuffer).
 *
 * Every such bridge hands these messages here, so a chip says the same thing
 * and shows the same picture whichever worker hosts it. The STM32 bridge had
 * no case for them and dropped all four: on an STM32 board a chip's Output
 * stayed empty, a chip that did not start gave no reason, and a display chip
 * stayed blank (velxio-prod #527).
 */
import { relayWorkerChipEvent } from './chipOutput';

/** One `chip_framebuffer` event: rows y0..y1 of a chip's RGBA buffer. */
export interface ChipFramebufferFrame {
  width: number;
  height: number;
  y0: number;
  y1: number;
  rowsZlibB64: string;
}

/** What a bridge gives: its board, which names a line no chip claims, and
 *  where a display chip's rows go. */
export interface WorkerChipBridge {
  readonly boardId: string;
  readonly onChipFramebuffer: ((componentId: string, frame: ChipFramebufferFrame) => void) | null;
}

/**
 * A chip_log, chip_warning, chip_error or chip_framebuffer message from the
 * bridge's worker; any other message is left alone.
 *
 * A line goes to the browser console as `[chip:<id>] ...`, with the board's
 * id when the worker did not name the chip, and to the chip's own group in
 * the Output panel when it did (chipOutput's relayWorkerChipEvent). A frame
 * goes to the bridge's onChipFramebuffer under the chip's id, as a
 * ChipFramebufferFrame (the worker's rows_zlib_b64 is its rowsZlibB64); a
 * frame that names no chip (an older worker) has nowhere to go and is
 * dropped.
 */
export function handleWorkerChipMessage(
  bridge: WorkerChipBridge,
  type: string,
  data: Record<string, unknown>,
): void {
  switch (type) {
    case 'chip_log':
    case 'chip_warning':
    case 'chip_error': {
      const text = String(data.text ?? data.error ?? JSON.stringify(data));
      const chipId = typeof data.component_id === 'string' ? data.component_id : null;
      const line = `[chip:${chipId ?? bridge.boardId}] ${text.replace(/\n$/, '')}`;
      if (type === 'chip_log') console.log(line);
      else console.warn(line);
      if (chipId) relayWorkerChipEvent(chipId, type, data);
      break;
    }
    case 'chip_framebuffer': {
      const componentId = data.component_id as string;
      if (!componentId) break; // an older worker payload: nowhere to route it
      bridge.onChipFramebuffer?.(componentId, {
        width: data.width as number,
        height: data.height as number,
        y0: data.y0 as number,
        y1: data.y1 as number,
        rowsZlibB64: data.rows_zlib_b64 as string,
      });
      break;
    }
  }
}
