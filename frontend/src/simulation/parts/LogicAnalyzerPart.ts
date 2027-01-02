/**
 * The logic analyzer (part `logic-analyzer`): each of its channels that is
 * wired goes on the oscilloscope panel, which is the instrument.
 *
 * A channel is resolved the way a probed wire is (probeResolve): a line that
 * a board pin drives is watched at that pin, edge by edge on the board's
 * clock; any other line is watched as the voltage of its net. The channel is
 * named after the analyzer's `channelNames` (Wokwi's attribute), or D0 to D7.
 *
 * The canvas attaches a part on mount and again after every wire edit, so the
 * channels follow the wiring: those this part put on the panel leave it when
 * the part detaches, and a channel that was there before is left alone. The
 * panel opens the first time a given analyzer has something to show, and not
 * again, so that closing it is respected.
 *
 * Wokwi's analyzer writes a VCD file when the simulation stops; this one
 * shows the signals live and writes no file. Its trigger and buffer
 * attributes have no counterpart.
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { resolveProbe, probeChannelId } from '../probeResolve';
import { useSimulatorStore, scopeSeedFor } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { useOscilloscopeStore } from '../../store/useOscilloscopeStore';

export const LOGIC_ANALYZER_ID = 'logic-analyzer';
const CHANNELS = 8;

/** The name of channel `i`: the i-th of `channelNames`, or D<i>. */
export function logicAnalyzerChannelName(channelNames: unknown, i: number): string {
  const names = String(channelNames ?? '')
    .split(',')
    .map((n) => n.trim());
  return names[i] || `D${i}`;
}

/** Analyzers whose panel was opened already in this page. */
const shown = new Set<string>();

PartSimulationRegistry.register(LOGIC_ANALYZER_ID, {
  attachEvents: (element, _simulator, _getPin, componentId) => {
    const state = useSimulatorStore.getState();
    const pinNetMap = useElectricalStore.getState().pinNetMap;
    const osc = useOscilloscopeStore.getState();
    const before = new Set(osc.channels.map((c) => c.id));
    const mine: string[] = [];
    const channelNames = (element as { channelNames?: unknown }).channelNames;

    for (let i = 0; i < CHANNELS; i++) {
      const pad = `D${i}`;
      const wire = state.wires.find(
        (w) =>
          (w.start.componentId === componentId && w.start.pinName === pad) ||
          (w.end.componentId === componentId && w.end.pinName === pad),
      );
      if (!wire) continue;
      const target = resolveProbe(wire, { state, pinNetMap });
      if (!target) continue;
      const id = probeChannelId(target);
      const label = logicAnalyzerChannelName(channelNames, i);
      if (target.kind === 'digital') {
        osc.addChannel(target.boardId, target.pin, label, target.amplitudeV, scopeSeedFor(target.boardId, target.pin));
      } else {
        osc.addNetChannel(target.netName, label, target.probe);
      }
      if (!before.has(id)) mine.push(id);
    }

    if (mine.length > 0 && !shown.has(componentId)) {
      shown.add(componentId);
      osc.openOscilloscope();
    }

    return () => {
      const now = useOscilloscopeStore.getState();
      for (const id of mine) {
        if (now.channels.some((c) => c.id === id)) now.removeChannel(id);
      }
    };
  },
});
