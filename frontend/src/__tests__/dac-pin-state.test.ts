/**
 * What the app keeps of a pin that an analog output of its chip (a channel of
 * its DAC) drives, and who hears of it: the deck, the circuit service, what
 * listens to levels, and the read-back of the pads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import { applyPinDac } from '../simulation/pinDac';
import { PinManager, type PinVolts } from '../simulation/PinManager';
import { PageReadBack, type ReadBackDesk } from '../simulation/readBack/seat';
import type { PadUse } from '../simulation/readBack/PadReadBack';
import { setElectricalResolveHook } from '../simulation/spice/electricalResolveHook';
import type { CircuitSimulationService } from '../simulation/spice/CircuitSimulationService';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { connectMcuEdgesToService } from '../simulation/spice/connectMcuEdgesToService';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';

const DAC = 4;
const volts = (v: number, buffered = true): PinVolts => ({ volts: v, buffered });

/** The decks that were asked for. */
let decks = 0;
beforeEach(() => {
  decks = 0;
  setElectricalResolveHook(() => decks++);
});
afterEach(() => setElectricalResolveHook(null));
const asked = () => {
  const n = decks;
  decks = 0;
  return n;
};

describe('the pin manager', () => {
  let pm: PinManager;
  let heard: Array<number | null>;
  beforeEach(() => {
    pm = new PinManager();
    heard = [];
    pm.onPinVoltsChange(DAC, (_pin, output) => heard.push(output && output.volts));
  });

  it('asks for a new deck as an output comes on, goes off or loses its buffer, and at no new voltage', () => {
    pm.setPinVolts(DAC, volts(1));
    expect(asked()).toBe(1);
    pm.setPinVolts(DAC, volts(2));
    pm.setPinVolts(DAC, volts(2));
    expect(asked()).toBe(0);
    expect(pm.getPinVolts(DAC)).toEqual(volts(2));
    pm.setPinVolts(DAC, volts(2, false));
    expect(asked()).toBe(1);
    pm.setPinVolts(DAC, null);
    pm.setPinVolts(DAC, null);
    expect(asked()).toBe(1);
    expect(pm.getPinVolts(DAC)).toBeNull();
    expect(heard).toEqual([1, 2, 2, null]);
  });

  it('has it as no digital output, and not at all while the pin is one', () => {
    pm.setPinVolts(DAC, volts(1));
    expect(pm.getOutputPins().has(DAC)).toBe(false);
    expect(pm.analogOutputPins()).toEqual([DAC]);
    asked();
    pm.setPinDirection(DAC, 1);
    expect(pm.getPinVolts(DAC)).toBeNull();
    expect(pm.analogOutputPins()).toEqual([]);
    pm.setPinDirection(DAC, 0);
    expect(pm.getPinVolts(DAC)).toEqual(volts(1));
    expect(asked()).toBe(2);
  });

  it('a reset takes it off and says so, to the deck too', () => {
    pm.setPinVolts(DAC, volts(1));
    asked();
    pm.hardResetPinStates();
    expect(pm.getPinVolts(DAC)).toBeNull();
    expect(heard).toEqual([1, null]);
    expect(asked()).toBe(1);
    pm.hardResetPinStates();
    expect(asked()).toBe(0);
  });
});

describe('what listens to the level of the pin', () => {
  it('has the one that an input of the board reads at its volts, with its two thresholds', () => {
    const pm = new PinManager();
    const levels: string[] = [];
    pm.onPinChange(DAC, (_pin, level, source) => levels.push(`${level} ${source}`));
    const out = (v: number | null) =>
      applyPinDac(pm, 'esp32', { gpio: DAC, volts: v, buffered: true });
    // HIGH from 2.0 V, LOW again at 0.8 V.
    for (const v of [1.5, 2.1, 1.5, 0.7, 1.5, 3.2]) out(v);
    expect(levels.splice(0)).toEqual(['true external', 'false external', 'true external']);
    out(null);
    expect(levels.splice(0)).toEqual(['false external']);
    expect(pm.getOutputPins().size).toBe(0);
  });

  it("has the program's own while the pin is a digital output", () => {
    const pm = new PinManager();
    pm.setPinDirection(DAC, 1);
    pm.triggerPinChange(DAC, true, 'mcu');
    applyPinDac(pm, 'esp32', { gpio: DAC, volts: 0.1, buffered: true });
    expect(pm.getPinState(DAC)).toBe(true);
    pm.setPinDirection(DAC, 0);
    expect(pm.getPinVolts(DAC)).toEqual(volts(0.1));
    pm.setPinDirection(DAC, 1);
    applyPinDac(pm, 'esp32', { gpio: DAC, volts: null, buffered: false });
    expect(pm.getPinState(DAC)).toBe(true);
  });
});

describe('the circuit', () => {
  const ID = 'esp';
  const wire = (pinName: string) => ({
    start: { componentId: ID, pinName },
    end: { componentId: 'r', pinName: '1' },
  });
  let stop = () => {};
  beforeEach(() => useSimulatorStore.getState().addBoard('esp32' as never, 0, 0, ID));
  afterEach(() => {
    stop();
    stop = () => {};
    useSimulatorStore.getState().removeBoard(ID);
    useElectricalStore.getState().reset();
  });

  it('has the stronger of the drivers of a pin: a digital output, then the DAC, then a duty', () => {
    const pm = getBoardPinManager(ID)!;
    const state = () => collectPinStates(ID, 'esp32', [wire('25')])['25'];
    pm.updatePwm(25, 0.5);
    expect(state()).toEqual({ type: 'pwm', duty: 0.5 });
    // The DAC takes the pad from the GPIO matrix, and the LEDC goes on behind it.
    pm.setPinVolts(25, volts(1.2));
    expect(state()).toEqual({ type: 'analog', v: 1.2, buffered: true });
    pm.setPinVolts(25, null);
    expect(state()).toEqual({ type: 'pwm', duty: 0.5 });
    pm.setPinVolts(25, volts(1.2));
    pm.updatePwm(25, 0);
    pm.setPinDirection(25, 1);
    pm.triggerPinChange(25, true, 'mcu');
    expect(state()).toEqual({ type: 'digital', v: 3.3 });
  });

  it('takes each new voltage as an edge of the pad, and no level that a listener is told', () => {
    useElectricalStore.setState({
      pinNetMap: new Map([
        [`${ID}:25`, 'n0'],
        [`${ID}:26`, 'n1'],
      ]),
    } as never);
    const told: string[] = [];
    stop = connectMcuEdgesToService({
      handlePadVolts: async (board: string, pin: string, v: number) =>
        void told.push(`${board} ${pin} ${v}`),
      handleMcuEdge: async (board: string, pin: string, level: boolean) =>
        void told.push(`${board} ${pin} ${level}`),
      handlePadTaken: async (board: string, pin: string, level: boolean) =>
        void told.push(`${board} ${pin} taken ${level}`),
      notePadChange: () => {},
      tick: async () => {},
    } as unknown as CircuitSimulationService);
    const pm = getBoardPinManager(ID)!;
    const out = (v: number | null) =>
      applyPinDac(pm, 'esp32', { gpio: 25, volts: v, buffered: true });
    out(0.5);
    out(3);
    expect(told.splice(0)).toEqual(['esp 25 0.5', 'esp 25 3']);
    // It has the pad no longer: the next deck is without it.
    out(null);
    expect(told.splice(0).filter((s) => !s.endsWith('false'))).toEqual([]);
    // Behind a digital output nobody sees it: the pad is told as taken, and no voltage.
    pm.setPinDirection(25, 1);
    pm.setPinVolts(25, volts(2));
    expect(told).toEqual(['esp 25 taken false']);
  });
});

describe('the read-back of the pads', () => {
  it('gives a group up as a DAC comes on on one of its pads, and has it again after that', () => {
    vi.useFakeTimers();
    try {
      const pm = new PinManager();
      const uses = new Map<number, PadUse>([
        [DAC, 'z'],
        [5, 'z'],
      ]);
      const served: string[] = [];
      const desk: ReadBackDesk = {
        groups: () => [],
        chips: () => '',
        taken: () => false,
        served: (pins, on) => void served.push(`${pins.join()} ${on}`),
        ask: () => {},
      };
      const seat = new PageReadBack(pm, desk, {
        // The engine knows from its registers that its DAC has the pad.
        use: (pin) => (pm.getPinVolts(pin) ? null : uses.get(pin)!),
        put: () => {},
        hold: () => () => {},
        resume: () => {},
      });
      const known = ['lz', 'hz', 'zz'].map(
        (state) => [state, { levels: [true, true], volts: [3, 3] }] as const,
      );
      seat.plan([{ id: 'g', pins: [DAC, 5], chips: false, circuit: 1, known }]);
      const settle = () => seat.due && seat.settle();
      const drive = (use: PadUse) => {
        uses.set(DAC, use);
        pm.reportPad(DAC, use === 'l' ? 'low' : 'z', 0, 0);
        settle();
      };
      drive('l');
      expect(served.splice(0)).toEqual(['4,5 true']);

      drive('z');
      pm.setPinVolts(DAC, volts(1));
      settle();
      expect(served.splice(0)).toEqual(['4,5 false']);
      // A new voltage is nothing to it.
      pm.setPinVolts(DAC, volts(2));
      expect(seat.due).toBe(false);

      pm.setPinVolts(DAC, null);
      settle();
      drive('l');
      expect(served.splice(0)).toEqual(['4,5 true']);
      seat.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
