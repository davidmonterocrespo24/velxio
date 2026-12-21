// @vitest-environment jsdom
/**
 * The file explorer's Compile button on a chip writes into the compile
 * console, under the chip, as the toolbar's Compile does (velxio-prod #500).
 *
 * It wrote only to the browser's devtools console, so a student who pressed
 * it on a chip with a syntax error saw a red icon and a tooltip saying
 * "clang exited with a non-zero status", never the compiler's line.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const compileChip = vi.fn();
vi.mock('../services/chipCompileService', () => ({
  compileChip: (...a: unknown[]) => compileChip(...a),
  chipSdkVersion: async () => null,
}));

import { FileExplorer } from '../components/editor/FileExplorer';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileLogsStore } from '../store/useCompileLogsStore';
import { chipFileGroupId } from '../store/useEditorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHIP = 'chip-compile-console';
let root: Root;
let host: HTMLDivElement;

function compileButton(): HTMLButtonElement {
  const section = [...host.querySelectorAll<HTMLElement>('.fe-board-section')].find((s) =>
    (s.textContent ?? '').includes('Console chip'),
  );
  const button = [...(section?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) =>
    /^(Compile chip\.c to WASM|Compiling\.\.\.|Compile failed: )/.test(b.title),
  );
  if (!button) throw new Error(`no compile button; explorer says: ${host.textContent}`);
  return button;
}

beforeEach(async () => {
  compileChip.mockReset();
  useCompileLogsStore.getState().clear();
  useSimulatorStore.getState().addComponent({
    id: CHIP,
    metadataId: 'custom-chip',
    x: 0,
    y: 0,
    properties: {
      chipName: 'Console chip',
      sourceC: '#include "velxio-chip.h"\nvoid chip_setup(void) {\n  int x = 1\n}\n',
      chipJson: JSON.stringify({ name: 'Console chip', pins: ['A'] }),
      wasmBase64: '',
    },
  } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(FileExplorer, { onSaveClick: () => {}, onNewClick: () => {} }));
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSimulatorStore.getState().removeComponent(CHIP);
  useCompileLogsStore.getState().clear();
});

describe("a chip's own Compile button", () => {
  it("writes the compile into the console under the chip, with the compiler's line marked", async () => {
    compileChip.mockResolvedValue({
      success: false,
      wasm_base64: null,
      stdout: '',
      stderr: "chip.c:3:12: error: expected ';' at end of declaration\n1 error generated.\n",
      error: "The chip did not compile: the compiler's messages give the line of each error.",
      byte_size: 0,
    });
    useCompileLogsStore.getState().appendLogs([
      { timestamp: new Date(), type: 'error', message: 'an earlier compile of this chip', target: { id: CHIP, label: 'Console chip', kind: 'chip' } },
    ]);

    await act(async () => {
      compileButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => expect(compileButton().title.startsWith('Compile failed: ')).toBe(true));

    const logs = useCompileLogsStore.getState().logs;
    expect(logs.every((l) => l.target?.id === CHIP && l.target.kind === 'chip')).toBe(true);
    expect(logs.some((l) => l.message === 'an earlier compile of this chip')).toBe(false);
    const located = logs.find((l) => l.message.startsWith('chip.c:3:12: error:'));
    expect(located?.type).toBe('error');
    expect(located?.location).toMatchObject({ groupId: chipFileGroupId(CHIP), position: { lineNumber: 3, column: 12 } });
    expect(logs.some((l) => l.message.includes("The chip did not compile: the compiler's messages give the line"))).toBe(true);
    expect(compileButton().title).toBe("Compile failed: chip.c:3:12: error: expected ';' at end of declaration");
  });
});
