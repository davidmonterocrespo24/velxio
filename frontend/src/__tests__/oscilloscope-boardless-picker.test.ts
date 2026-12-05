// @vitest-environment jsdom
/**
 * With no board, "+ Add Channel" offers the circuit's nets
 * (velxio/velxio-prod#274): it opened an empty list while the empty scope
 * said to use it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { circuitNetChoices } from '../simulation/scopeNetChoices';
import { Oscilloscope } from '../components/simulator/Oscilloscope';
import { useOscilloscopeStore } from '../store/useOscilloscopeStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const parts = [
  { id: 'G1', metadataId: 'signal-generator' },
  { id: 'R1', metadataId: 'resistor' },
  { id: 'capacitor_1731000000000_a1b2c3d4e', metadataId: 'capacitor' },
  { id: 'bb1', metadataId: 'breadboard' },
];
const pinNetMap = new Map([
  ['G1:SIG', 'n1'],
  ['R1:1', 'n1'],
  ['R1:2', 'n2'],
  ['capacitor_1731000000000_a1b2c3d4e:1', 'n2'],
  ['bb1:1a', 'n2'],
  ['G1:GND', '0'],
  ['capacitor_1731000000000_a1b2c3d4e:2', '0'],
]);

describe('the scope picker without a board (#274)', () => {
  it('lists each net but ground, by its name and first part pin', () => {
    const choices = circuitNetChoices(pinNetMap, parts);
    expect(choices.map((c) => c.label)).toEqual(['n1 · G1.SIG +1', 'n2 · R1.2 +1']);
    expect(choices[1]!.title).toBe('R1.2, capacitor.1');
    expect(choices[0]!.probe).toEqual({ componentId: 'G1', pinName: 'SIG' });
  });

  describe('in the panel', () => {
    beforeEach(() => {
      document.body.innerHTML = '';
      useOscilloscopeStore.getState().resetChannels();
      useSimulatorStore.setState({ boards: [], components: parts.map((p) => ({ ...p, x: 0, y: 0, properties: {} })) as never });
      useElectricalStore.setState({ pinNetMap });
    });

    it('offers the nets, and a click adds an analog channel that follows the pin', () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      act(() => createRoot(host).render(React.createElement(Oscilloscope)));
      expect(host.textContent).toContain('pick a net of the circuit');
      const add = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith('+'))!;
      act(() => add.click());
      const net = [...document.querySelectorAll('.osc-pin-btn')].find((b) => b.textContent === 'n2 · R1.2 +1');
      expect(net, document.body.innerHTML.slice(0, 400)).toBeDefined();
      act(() => (net as HTMLButtonElement).click());
      const ch = useOscilloscopeStore.getState().channels;
      expect(ch).toHaveLength(1);
      expect(ch[0]).toMatchObject({ kind: 'analog', netName: 'n2', label: 'n2 · R1.2 +1' });
    });
  });
});
