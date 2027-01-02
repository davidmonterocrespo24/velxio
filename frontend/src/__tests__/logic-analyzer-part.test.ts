// @vitest-environment jsdom
/**
 * The logic analyzer part: its wired channels go on the oscilloscope panel
 * under their names, leave with the part, and Wokwi's wokwi-logic-analyzer
 * imports as it with no table in between.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useOscilloscopeStore } from '../store/useOscilloscopeStore';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { LOGIC_ANALYZER_ID, logicAnalyzerChannelName } from '../simulation/parts/LogicAnalyzerPart';
import { LOGIC_ANALYZER_TAG, logicAnalyzerPins } from '../components/velxio-components/LogicAnalyzerElement';
import { importFromWokwiZip, buildWokwiDiagram } from '../utils/wokwiZip';

const wire = (id: string, a: string, b: string) => {
  const [ac, ap] = a.split(':');
  const [bc, bp] = b.split(':');
  return {
    id,
    start: { componentId: ac, pinName: ap, x: 0, y: 0 },
    end: { componentId: bc, pinName: bp, x: 0, y: 0 },
    waypoints: [],
    color: '#00c800',
  };
};

function canvas(wires: ReturnType<typeof wire>[]) {
  const board = useSimulatorStore.getState().boards[0];
  useSimulatorStore.setState({
    components: [{ id: 'la', metadataId: LOGIC_ANALYZER_ID, x: 0, y: 0, properties: {} }],
    wires: wires.map((w) => ({
      ...w,
      start: { ...w.start, componentId: w.start.componentId === 'uno' ? board.id : w.start.componentId },
      end: { ...w.end, componentId: w.end.componentId === 'uno' ? board.id : w.end.componentId },
    })),
  } as never);
  return board;
}

const attach = (channelNames = '') => {
  const el = Object.assign(document.createElement(LOGIC_ANALYZER_TAG), { channelNames });
  return PartSimulationRegistry.get(LOGIC_ANALYZER_ID)!.attachEvents!(el, {} as never, () => null, 'la');
};

const reset = () => {
  const osc = useOscilloscopeStore.getState();
  for (const c of osc.channels) osc.removeChannel(c.id);
  if (osc.open) osc.toggleOscilloscope();
};
beforeEach(reset);

describe('the logic analyzer', () => {
  it('has Wokwi\'s nine pins and names its channels from channelNames', () => {
    expect(logicAnalyzerPins.map((p) => p.name)).toEqual(['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'GND']);
    expect(logicAnalyzerChannelName('SDA, SCL', 0)).toBe('SDA');
    expect(logicAnalyzerChannelName('SDA, SCL', 1)).toBe('SCL');
    expect(logicAnalyzerChannelName('SDA, SCL', 2)).toBe('D2');
    expect(logicAnalyzerChannelName(undefined, 5)).toBe('D5');
    expect(logicAnalyzerChannelName('A,,C', 1)).toBe('D1');
  });

  it('puts each wired channel on the panel at the board pin it is on, and opens the panel', () => {
    const board = canvas([wire('w1', 'la:D0', 'uno:13'), wire('w2', 'la:D3', 'uno:2'), wire('w3', 'la:GND', 'uno:GND.1')]);
    expect(board.boardKind).toBe('arduino-uno');
    attach('LED,,,BTN');
    const osc = useOscilloscopeStore.getState();
    expect(osc.channels.map((c) => [c.kind, c.label, c.kind === 'digital' ? c.pin : null])).toEqual([
      ['digital', 'LED', 13],
      ['digital', 'BTN', 2],
    ]);
    expect(osc.open).toBe(true);
  });

  it('takes its channels off when it detaches, and leaves one that was there before', () => {
    const board = canvas([wire('w1', 'la:D0', 'uno:13'), wire('w2', 'la:D1', 'uno:2')]);
    useOscilloscopeStore.getState().addChannel(board.id, 13, 'mine', 5, null);
    const detach = attach();
    expect(useOscilloscopeStore.getState().channels.map((c) => c.label)).toEqual(['mine', 'D1']);
    detach();
    expect(useOscilloscopeStore.getState().channels.map((c) => c.label)).toEqual(['mine']);
  });

  it('does not open the panel again once it was closed', () => {
    canvas([wire('w1', 'la:D0', 'uno:13')]);
    // 'la' opened it in an earlier case of this file; closed since (beforeEach).
    attach()();
    attach();
    expect(useOscilloscopeStore.getState().open).toBe(false);
  });

  it('with nothing wired shows nothing', () => {
    canvas([]);
    attach();
    expect(useOscilloscopeStore.getState().channels).toEqual([]);
  });

  it('is in the catalogue with a datasheet, and the generator keeps it', () => {
    type Meta = { id: string; tagName: string; pinCount: number };
    const read = (file: string) => JSON.parse(readFileSync(resolve(__dirname, file), 'utf8'));
    const m = (read('../../public/components-metadata.json') as { components: Meta[] }).components.find(
      (c) => c.id === LOGIC_ANALYZER_ID,
    )!;
    expect(m).toMatchObject({ tagName: LOGIC_ANALYZER_TAG, pinCount: 9 });
    expect(
      (read('../../../scripts/component-overrides.json') as { _customComponents: Meta[] })._customComponents.find(
        (c) => c.id === LOGIC_ANALYZER_ID,
      ),
    ).toEqual(m);
  });

  it("is what Wokwi's wokwi-logic-analyzer imports as, and exports as", async () => {
    const zip = new JSZip();
    zip.file(
      'diagram.json',
      JSON.stringify({
        version: 1,
        author: 't',
        editor: 'wokwi',
        parts: [
          { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
          { type: 'wokwi-logic-analyzer', id: 'logic1', top: 0, left: 300, attrs: { channelNames: 'SDA,SCL' } },
        ],
        connections: [
          ['logic1:D0', 'uno:A4', 'green', []],
          ['logic1:D1', 'uno:A5', 'green', []],
          ['logic1:GND', 'uno:GND.1', 'black', []],
        ],
      }),
    );
    zip.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
    const result = await importFromWokwiZip(new File([await zip.generateAsync({ type: 'blob' })], 'p.zip'));
    const la = result.components.find((c) => c.id === 'logic1')!;
    expect(la).toMatchObject({ metadataId: LOGIC_ANALYZER_ID, properties: { channelNames: 'SDA,SCL' } });
    const drawn = new Set(logicAnalyzerPins.map((p) => p.name));
    for (const w of result.wires) expect(drawn.has(w.start.pinName), w.start.pinName).toBe(true);
    const out = buildWokwiDiagram(result.components, result.wires, 'arduino-uno').parts.find((p) => p.id === 'logic1')!;
    expect(out.type).toBe('wokwi-logic-analyzer');
  });
});
