/**
 * registerChipBackedPart: a catalog part that runs a chip model gets
 * everything a custom chip gets from the four places that used to ask for the
 * 'custom-chip' id by name (customChips/chipBackedParts).
 *
 *  - the chip net index (chipNets): two of its chip pads wired to each other
 *    share one key, as two custom-chip pins do;
 *  - the solve's input feed (connectChipInputsToSolve): a solved level on one
 *    of its input pads reaches the key its host gave that pad;
 *  - the SPICE mapper: what the chip drives is a source on the net of the PAD,
 *    under the part's own pad name;
 *  - the store's sensor replay on attach: the part reads its attributes
 *    itself, so the replay leaves it alone.
 *
 * The part here is a made-up one with pads named apart from its chip pins
 * (the case the 74HC595 is: chip QH, element Q7S).
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { registerChipBackedPart } from '../simulation/parts/CustomChipPart';
import { isChipPart, isChipPad, chipBackedPart } from '../simulation/customChips/chipBackedParts';
import { isChipLikePad } from '../simulation/customChips/chipLikePads';
import {
  resolveChipNetKey,
  resetChipNetIndexForTest,
  setChipBusEnabledForTest,
  type ChipNetState,
} from '../simulation/customChips/chipNets';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { HC_STANDARD_OUTPUT, outputStageCards } from '../simulation/spice/outputStage';
import { setChipPinDrive, clearChipDrives } from '../simulation/customChips/chipPinDrives';
import { connectChipInputsToSolve } from '../simulation/spice/connectChipInputsToSolve';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';
import { PinManager } from '../simulation/PinManager';
import { useSimulatorStore, replayProjectSensorValuesOnAttach } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { registerSensorControls } from '../simulation/sensorControlConfig';
import { registerSensorUpdate, unregisterSensorUpdate } from '../simulation/SensorUpdateRegistry';

const PART = 'test-chip-backed-part';

beforeAll(() => {
  registerChipBackedPart(PART, {
    // Never instantiated here: these tests stop short of attaching the part.
    wasmBase64: 'AGFzbQEAAAA=',
    pins: ['DIN', 'CLK', 'DOUT', 'VCC', 'GND'],
    pinRename: { DIN: 'IN', DOUT: 'OUT' },
    outputs: ['OUT'],
  });
});

afterEach(() => {
  clearChipDrives('u1');
  clearChipDrives('u2');
  setChipBusEnabledForTest(null);
  resetChipNetIndexForTest();
  useElectricalStore.setState({ nodeVoltages: {}, pinNetMap: new Map() } as never);
});

const wire = (aId: string, aPin: string, bId: string, bPin: string) => ({
  start: { componentId: aId, pinName: aPin },
  end: { componentId: bId, pinName: bPin },
});

describe('the registry', () => {
  it('a chip-backed part is a chip part, its pads are the renamed chip pins, and only its outputs are chip-like', () => {
    expect(isChipPart(PART)).toBe(true);
    expect(isChipPart('custom-chip')).toBe(true);
    expect(isChipPart('resistor')).toBe(false);
    expect(chipBackedPart(PART)?.outputs).toEqual(['OUT']);
    // Pads by the part's names; the chip's own names for a renamed pin are not pads.
    expect(isChipPad(PART, 'IN')).toBe(true);
    expect(isChipPad(PART, 'CLK')).toBe(true);
    expect(isChipPad(PART, 'DIN')).toBe(false);
    // An input claimed as chip-like would take the key of the output wired to it.
    expect(isChipLikePad(PART, 'OUT')).toBe(true);
    expect(isChipLikePad(PART, 'IN')).toBe(false);
  });
});

describe('the chip net index', () => {
  it('the output of one chip-backed part wired to the input of another is one net with one key', () => {
    setChipBusEnabledForTest(true);
    const state: ChipNetState = {
      wires: [wire('u1', 'OUT', 'u2', 'IN')],
      components: [
        { id: 'u1', metadataId: PART },
        { id: 'u2', metadataId: PART },
      ],
      boards: [],
    };
    const a = resolveChipNetKey(state, 'u1', 'OUT');
    const b = resolveChipNetKey(state, 'u2', 'IN');
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it('a pad that is no chip pin of the part is no chip endpoint', () => {
    setChipBusEnabledForTest(true);
    const state: ChipNetState = {
      wires: [wire('u1', 'LED', 'u2', 'LED')],
      components: [
        { id: 'u1', metadataId: PART },
        { id: 'u2', metadataId: PART },
      ],
      boards: [],
    };
    expect(resolveChipNetKey(state, 'u1', 'LED')).toBeNull();
  });
});

describe('the SPICE mapper', () => {
  it('a driven chip pin is a source named by the chip pin, behind an output stage to the net of the pad it is', () => {
    setChipPinDrive('u1', 'DOUT', 5, 5);
    const nets: Record<string, string> = { OUT: 'n_out', IN: 'n_in' };
    const emission = componentToSpice(
      { id: 'u1', metadataId: PART, properties: {} },
      (pad) => nets[pad] ?? null,
      { vcc: 5 },
    );
    expect(emission?.cards).toEqual([
      'V_u1_DOUT u1_DOUT_o 0 DC 5',
      ...outputStageCards('u1_DOUT', 'u1_DOUT_o', 'n_out', 5, 5, HC_STANDARD_OUTPUT),
    ]);
    expect(emission?.drives).toEqual(['n_out']);
  });

  it('an analog level names no supply and is held on the net as it is', () => {
    setChipPinDrive('u1', 'DOUT', 1.2);
    const emission = componentToSpice(
      { id: 'u1', metadataId: PART, properties: {} },
      (pad) => ({ OUT: 'n_out' })[pad] ?? null,
      { vcc: 5 },
    );
    expect(emission?.cards).toEqual(['V_u1_DOUT n_out 0 DC 1.2']);
    expect(emission?.drives).toBeUndefined();
  });

  it('nothing driven, nothing emitted', () => {
    expect(
      componentToSpice({ id: 'u1', metadataId: PART, properties: {} }, () => 'n', { vcc: 5 }),
    ).toBeNull();
  });
});

describe('the solve feeds the inputs back', () => {
  it('a solved level on an input pad reaches the key the host gave that pad; a driven output is left alone', () => {
    const pm = new PinManager();
    const trigger = vi.spyOn(pm, 'triggerPinChange');
    const before = useSimulatorStore.getState().pinManager;
    useSimulatorStore.setState({
      pinManager: pm,
      components: [{ id: 'u1', metadataId: PART, x: 0, y: 0, properties: {} }],
    } as never);
    setChipPinDrive('u1', 'DOUT', 5);
    useElectricalStore.setState({
      nodeVoltages: { n_in: 5, n_out: 0 },
      pinNetMap: new Map([
        ['u1:IN', 'n_in'],
        ['u1:OUT', 'n_out'],
      ]),
    } as never);
    const stop = connectChipInputsToSolve();
    try {
      expect(trigger).toHaveBeenCalledWith(syntheticChipPin('u1', 'IN'), true);
      // DOUT is driven: its pad's solved 0 V must not fight the chip's own output.
      expect(trigger).not.toHaveBeenCalledWith(syntheticChipPin('u1', 'OUT'), false);
    } finally {
      stop();
      useSimulatorStore.setState({ components: [], pinManager: before } as never);
    }
  });
});

describe('the sensor replay on attach', () => {
  it('leaves a chip-backed part to read its own attributes', () => {
    registerSensorControls({
      [PART]: {
        title: 'Test part',
        controls: [
          { type: 'slider', key: 'level', label: 'Level', min: 0, max: 10, step: 1, unit: '', defaultValue: 3 },
        ],
        defaultValues: { level: 3 },
      },
    });
    useSimulatorStore.setState({
      components: [{ id: 'u1', metadataId: PART, x: 0, y: 0, properties: {} }],
    } as never);
    const update = vi.fn();
    registerSensorUpdate('u1', update);
    try {
      replayProjectSensorValuesOnAttach('u1');
      expect(update).not.toHaveBeenCalled();
    } finally {
      unregisterSensorUpdate('u1');
      useSimulatorStore.setState({ components: [] } as never);
    }
  });
});
