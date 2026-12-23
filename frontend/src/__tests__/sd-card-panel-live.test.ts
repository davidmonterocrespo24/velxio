// @vitest-environment jsdom
/**
 * sd-card-panel-live.test.ts - the SD panel's "Card contents" lists the card
 * the GUEST is talking to, files the sketch wrote included.
 *
 * The card on the canvas is the OSS `microsd-card` part on the bus fabric, on
 * every engine family. The panel used to read its listing back from an ESP32
 * bridge's own SdSpiCard, which existed because every JS bridge built a second
 * card for the canvas part; that duplicate is gone (a board builds a card only
 * for a slot it declares), so the bridge has nothing to say about a canvas
 * card and the live view went blank on every board.
 *
 * Proof at the only altitude that means anything: real Arduino SD.h firmware
 * (the microsd-rw fixture, avr8js) mounts the image, writes out.txt, and the
 * panel - the real component, mounted and rendered - lists out.txt afterwards.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ProtocolParts';
import { buildFat16Image } from '../utils/fatImage';
import { busRegistry } from '../simulation/buses';
import type { NetResolver } from '../simulation/buses';
import { SdCardPanel } from '../components/simulator/SdCardPanel';
import { registerSdImageReader } from '../store/useSimulatorStore';
import { b64ToBytes, SD_CARD_BYTES, type UploadedSdFile } from '../utils/sdCardFiles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOARD = 'uno-1';
const CARD = 'sd-1';
/** The Uno's SPI pads, and the chip select the sketch drives. */
const WIRING: Record<string, number> = { SCK: 13, DI: 11, DO: 12, CS: 10 };

const circuit: NetResolver = {
  resolve: (ref) =>
    ref.kind === 'board'
      ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
      : ref.componentId === CARD && WIRING[ref.pinName] !== undefined
        ? { kind: 'board', boardId: BOARD, pin: WIRING[ref.pinName] }
        : { kind: 'floating' },
  boardKind: () => 'arduino-uno',
  boards: () => [BOARD],
};

// Vitest runs from the frontend root. `import.meta.url` is not a file URL in
// the jsdom environment, so the fixture is read from there instead.
const HEX = readFileSync(
  resolve(process.cwd(), 'src/__tests__/fixtures/microsd-rw/microsd-rw.ino.hex'),
  'utf-8',
);

function runUntil(sim: AVRSimulator, budget: number, pred: () => boolean): void {
  for (let i = 0; i < budget; i++) {
    sim.step();
    if ((i & 0x3ff) === 0 && pred()) return;
  }
}

/** Run the fixture sketch against a card on the canvas. Returns the part's
 *  detach, so the card leaves no reader behind for the next test. */
function runSketchWithCard(): () => void {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(HEX);
  busRegistry.setResolver(circuit);
  busRegistry.bindEngine(BOARD, sim.getBusBinding());
  const img = buildFat16Image([
    { name: 'hello.txt', data: new TextEncoder().encode('SD WORKS 123') },
  ]);
  const el = { id: CARD, sdImageData: img } as unknown as HTMLElement;
  const detach = PartSimulationRegistry.get('microsd-card')!.attachEvents!(
    el,
    sim as never,
    () => null,
    CARD,
  );

  let out = '';
  sim.onSerialData = (ch) => {
    out += ch;
  };
  runUntil(sim, 60_000_000, () => out.includes('DONE') || out.includes('FAIL'));
  // The panel can only be right about a card the sketch really wrote to.
  expect(out).toContain('RBACK:written-123');
  expect(out).toContain('DONE');
  return detach ?? (() => {});
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

/** Mount the real panel and give back the HTML it rendered. */
async function renderPanel(
  props: { boardId?: string | null; componentId?: string | null } = {},
): Promise<string> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(SdCardPanel, { files: [], onChange: () => {}, ...props }));
  });
  return host.innerHTML;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  busRegistry.clear();
});

describe('SD panel live listing vs the card the guest writes to', () => {
  it('lists the file a real SD.h sketch wrote on the canvas card', async () => {
    const detach = runSketchWithCard();
    try {
      // The property dialog opens on the card without naming it (it passes no
      // board and no component), which is the case that lost its listing.
      const html = await renderPanel();
      // FAT 8.3 names, as the card stores them.
      expect(html).toContain('OUT.TXT'); // written by the sketch, this run
      expect(html).toContain('HELLO.TXT'); // and what the card shipped with
      expect(html).toContain('11 B'); // "written-123"
      expect(html).not.toContain('Run the simulation to mount the card');
    } finally {
      detach();
    }
  });

  it('finds the same card when the panel is told which component it is', async () => {
    const detach = runSketchWithCard();
    try {
      const html = await renderPanel({ componentId: CARD });
      expect(html).toContain('OUT.TXT');
    } finally {
      detach();
    }
  });

  it('a detached card is gone from the panel, not stale', async () => {
    runSketchWithCard()(); // run, then take the card off the canvas
    const html = await renderPanel();
    expect(html).not.toContain('OUT.TXT');
    expect(html).toContain('Run the simulation to mount the card');
  });

  it("a board whose slot publishes nothing lists nothing, not the canvas card", async () => {
    // The ESP32 built-in slots keep their card on the engine bridge, so a
    // board panel can come up with no reader of its own. A card lying on the
    // canvas is a DIFFERENT card: guessing it here would show the user files
    // that are not in that slot.
    const detach = runSketchWithCard();
    try {
      const html = await renderPanel({ boardId: 'board-with-no-reader' });
      expect(html).not.toContain('OUT.TXT');
      expect(html).not.toContain('HELLO.TXT');
      expect(html).toContain('Run the simulation to mount the card');
    } finally {
      detach();
    }
  });

  it("a board's slot panel lists the board's card, never the canvas card", async () => {
    const detach = runSketchWithCard();
    // A board with a built-in slot: its own card, published under the board id
    // (what the XIAO display boards' built-ins do).
    const slotImage = buildFat16Image([
      { name: 'slot.txt', data: new TextEncoder().encode('board slot') },
    ]);
    const unpublish = registerSdImageReader(BOARD, () => slotImage);
    try {
      const html = await renderPanel({ boardId: BOARD });
      expect(html).toContain('SLOT.TXT');
      expect(html).not.toContain('OUT.TXT');
      expect(html).not.toContain('HELLO.TXT');
    } finally {
      unpublish();
      detach();
    }
  });
});

it('lists what the card gets just after a Stop, as from an engine in a worker', async () => {
  const card = (name: string) => buildFat16Image([{ name, data: new Uint8Array(1) }]);
  let image = card('old.txt');
  const unpublish = registerSdImageReader(BOARD, () => image);
  try {
    expect(await renderPanel({ boardId: BOARD })).toContain('OLD.TXT');
    image = card('last.txt');
    await act(async () => new Promise((done) => setTimeout(done, 700)));
    expect(host!.innerHTML).toContain('LAST.TXT');
  } finally {
    unpublish();
  }
});

describe('files the user puts on the card', () => {
  /** The panel in a parent that keeps its files, and a way to pick some there. */
  async function panel(had: UploadedSdFile[] = []) {
    let files = had;
    const draw = () =>
      root!.render(
        createElement(SdCardPanel, {
          files,
          onChange: (next) => {
            files = next;
            draw();
          },
        }),
      );
    host = document.createElement('div');
    root = createRoot(host);
    await act(async () => draw());
    return {
      names: () => files.map((f) => f.name),
      bytes: (name: string) => b64ToBytes(files.find((f) => f.name === name)!.contentB64),
      text: () => host!.querySelector('[role=status]')?.textContent ?? null,
      async pick(...picked: Array<{ name: string; bytes: number; path?: string }>) {
        const input = host!.querySelector<HTMLInputElement>('input[type=file]')!;
        const list = picked.map(({ name, bytes, path }) => {
          const file = new File([new Uint8Array(bytes).fill(7)], name);
          file.arrayBuffer ??= async () => new Uint8Array(bytes).fill(7).buffer;
          return Object.defineProperty(file, 'webkitRelativePath', { value: path ?? '' });
        });
        Object.defineProperty(input, 'files', { configurable: true, value: list });
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((done) => setTimeout(done, 20));
        });
      },
      async remove(name: string) {
        const row = [...host!.querySelectorAll('.sd-card-file')].find((r) =>
          r.textContent!.startsWith(name),
        )!;
        await act(async () => row.querySelector('button')!.click());
      },
    };
  }

  it('are on it, with their paths and their bytes', async () => {
    const card = await panel();
    await card.pick({ name: 'a.bin', bytes: 3 }, { name: 'b.wav', bytes: 5, path: 'MUSIC/b.wav' });
    expect(card.names()).toEqual(['a.bin', 'MUSIC/b.wav']);
    expect([...card.bytes('MUSIC/b.wav')]).toEqual([7, 7, 7, 7, 7]);
    expect(card.text()).toBeNull();
  });

  it('are named when the card has no room for them, until there is another pick', async () => {
    const card = await panel();
    await card.pick({ name: 'big.wav', bytes: SD_CARD_BYTES - 1024 });
    await card.pick({ name: 'photo.jpg', bytes: 2000 }, { name: 'note.txt', bytes: 20 });
    expect(card.names()).toEqual(['big.wav', 'note.txt']);
    expect(card.text()).toBe('The microSD card holds 7.9 MB, and has no room for photo.jpg.');
    await card.remove('big.wav');
    expect([card.names(), card.text()]).toEqual([['note.txt'], null]);
    await card.pick({ name: 'photo.jpg', bytes: 2000 });
    expect(card.names()).toEqual(['note.txt', 'photo.jpg']);
  });

  it('take the place of those with their names', async () => {
    const card = await panel();
    await card.pick({ name: 'big.wav', bytes: SD_CARD_BYTES });
    await card.pick({ name: 'BIG.WAV', bytes: SD_CARD_BYTES - 700 });
    expect([card.names(), card.text()]).toEqual([['BIG.WAV'], null]);
    expect(card.bytes('BIG.WAV')).toHaveLength(SD_CARD_BYTES - 700);
  });
});
