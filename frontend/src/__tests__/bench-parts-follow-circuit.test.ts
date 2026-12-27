// @vitest-environment jsdom
/**
 * The parts read the circuit on a canvas with no board, and only there.
 *
 * bench-parts-circuit.test.ts solves the decks; this is the other half: what
 * each part shows for the currents a solve publishes. A buzzer sounds its
 * note from its sounding current and stops when the current goes or the
 * circuit is frozen; a 7-segment display lights the segments whose dies
 * conduct; a DIP switch says where its levers stand when one is flipped by
 * hand. With a board on the canvas the buzzer and the display follow the
 * board's pins, as before; the DIP switch tells the canvas there too.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/BasicParts';
import '../simulation/parts/ChipParts';
import '../simulation/parts/ComplexParts';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { PinManager } from '../simulation/PinManager';
import { useElectricalStore } from '../store/useElectricalStore';
import { PROPERTY_CHANGE_EVENT, type PropertyChangeDetail } from '../simulation/parts/partUtils';
import { BUZZER_SOUND_A, BUZZER_TONE_HZ, sevenSegmentSenseKey } from '../simulation/benchParts';
import { elementValueOf } from '../simulation/spice/valueFields';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';

type Note = { kind: 'start' | 'stop'; freq?: number };
let notes: Note[] = [];
let audioStartsSuspended = false;
/** Whether the browser takes the event in hand for a gesture: resume()
 *  called from one it does not take changes nothing. */
let audioGestureCounts = true;
let audioContexts: MockAudioContext[] = [];
class MockAudioContext {
  // A page that just loaded: no sound before a first gesture.
  state = audioStartsSuspended ? 'suspended' : 'running';
  destination = {};
  currentTime = 0;
  resume = vi.fn(() => {
    if (audioGestureCounts) this.state = 'running';
    return Promise.resolve();
  });
  close = vi.fn();
  constructor() {
    audioContexts.push(this);
  }
  createOscillator() {
    const o = {
      type: '',
      frequency: { value: 440 },
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
      start: () => notes.push({ kind: 'start', freq: o.frequency.value }),
      stop: () => notes.push({ kind: 'stop' }),
    };
    return o;
  }
  createGain() {
    return { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
  }
}

const BOARD = { id: 'uno', boardKind: 'arduino-uno', running: false } as never;
const setBoards = (boards: never[]) => useSimulatorStore.setState({ boards } as never);
const solve = (branchCurrents: Record<string, number>) => useElectricalStore.setState({ branchCurrents });
const noPin = () => null;
/** The simulator a part is handed where no board runs it. */
const stub = {} as never;

let detach: (() => void) | undefined;
beforeEach(() => {
  notes = [];
  audioStartsSuspended = false;
  audioGestureCounts = true;
  audioContexts = [];
  vi.stubGlobal('AudioContext', MockAudioContext as unknown as typeof AudioContext);
  setBoards([]);
  useElectricalStore.setState({ branchCurrents: {}, timeWaveforms: undefined, paused: false } as never);
});
afterEach(() => {
  detach?.();
  detach = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('buzzer', () => {
  const attach = () => {
    const el = document.createElement('div') as unknown as HTMLElement & { hasSignal: boolean };
    el.hasSignal = false;
    detach = PartSimulationRegistry.get('buzzer')!.attachEvents!(el, stub, noPin, 'bz');
    return el;
  };
  const starts = () => notes.filter((n) => n.kind === 'start');

  it('sounds its own note from its sounding current, and stops below it', () => {
    const el = attach();
    solve({ v_bz_sense: BUZZER_SOUND_A * 0.9 });
    expect(el.hasSignal).toBe(false);
    expect(starts()).toHaveLength(0);
    solve({ v_bz_sense: BUZZER_SOUND_A * 2 });
    expect(el.hasSignal).toBe(true);
    expect(starts()).toEqual([{ kind: 'start', freq: BUZZER_TONE_HZ }]);
    solve({ v_bz_sense: BUZZER_SOUND_A * 2.1 });
    expect(starts()).toHaveLength(1);
    solve({ v_bz_sense: 0 });
    expect(el.hasSignal).toBe(false);
    expect(notes.at(-1)?.kind).toBe('stop');
  });

  it('sounds at once on a canvas that loads already solved', () => {
    solve({ v_bz_sense: 0.03 });
    expect(attach().hasSignal).toBe(true);
  });

  it('is silent while the circuit is frozen', () => {
    const el = attach();
    solve({ v_bz_sense: 0.03 });
    useElectricalStore.setState({ paused: true });
    expect(el.hasSignal).toBe(false);
    useElectricalStore.setState({ paused: false });
    expect(el.hasSignal).toBe(true);
  });

  it('puts its signal mark back when something else cleared it, without a second note', () => {
    const el = attach();
    solve({ v_bz_sense: 0.03 });
    // The canvas re-applies the saved `hasSignal` when a property is edited.
    el.hasSignal = false;
    solve({ v_bz_sense: 0.03 });
    expect(el.hasSignal).toBe(true);
    expect(starts()).toHaveLength(1);
  });

  /** A page that just loaded and was not touched: the context starts
   *  suspended and resume() is refused until a gesture. */
  const untouchedPage = () => {
    audioStartsSuspended = true;
    audioGestureCounts = false;
  };

  it('on a page that may not play yet, the first gesture lets the note out, and it listens no more', async () => {
    untouchedPage();
    attach();
    solve({ v_bz_sense: 0.03 });
    expect(starts()).toHaveLength(1);
    const ctx = audioContexts[0]!;
    expect(ctx.state).toBe('suspended');
    const before = ctx.resume.mock.calls.length;
    audioGestureCounts = true;
    window.dispatchEvent(new Event('click'));
    expect(ctx.resume.mock.calls.length).toBe(before + 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.state).toBe('running');
    window.dispatchEvent(new Event('keydown'));
    window.dispatchEvent(new Event('pointerup'));
    expect(ctx.resume.mock.calls.length).toBe(before + 1);
  });

  it('an event the browser takes for no gesture does not end the wait: a finger counts when it lifts', async () => {
    untouchedPage();
    attach();
    solve({ v_bz_sense: 0.03 });
    const ctx = audioContexts[0]!;
    const before = ctx.resume.mock.calls.length;
    // A finger going down is no gesture to the browser: resume() is refused.
    window.dispatchEvent(new Event('pointerdown'));
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.state).toBe('suspended');
    // Lifting it is one.
    audioGestureCounts = true;
    window.dispatchEvent(new Event('pointerup'));
    expect(ctx.resume.mock.calls.length).toBe(before + 2);
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.state).toBe('running');
  });

  it('a buzzer that went silent before the first gesture is not let out by it', () => {
    untouchedPage();
    attach();
    solve({ v_bz_sense: 0.03 });
    const ctx = audioContexts[0]!;
    solve({ v_bz_sense: 0 });
    const before = ctx.resume.mock.calls.length;
    audioGestureCounts = true;
    for (const type of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) window.dispatchEvent(new Event(type));
    expect(ctx.resume.mock.calls.length).toBe(before);
  });

  describe('with a chip on its lead and no board, the circuit alone sounds it', () => {
    type Level = 'HIGH' | 'LOW';
    const attachOnPad = () => {
      const listeners = new Set<(state: Level) => void>();
      const el = document.createElement('div') as unknown as HTMLElement & { hasSignal: boolean };
      el.hasSignal = false;
      const pinManager = new PinManager();
      detach = PartSimulationRegistry.get('buzzer')!.attachEvents!(
        el,
        { pinManager } as never,
        // Pin 1 traces to a chip's pad, which has a number of its own.
        (pin) => (pin === '1' ? 1000 : null),
        'bz',
        ((pin: string) =>
          pin === '1'
            ? {
                getCurrentState: () => 'LOW',
                onChange: (cb: (state: Level) => void) => {
                  listeners.add(cb);
                  return () => listeners.delete(cb);
                },
              }
            : null) as never,
      );
      return { el, pad: (state: Level) => [...listeners].forEach((cb) => cb(state)), pinManager };
    };

    it('the pad going HIGH starts no note of its own', () => {
      const { pad } = attachOnPad();
      pad('HIGH');
      expect(starts()).toHaveLength(0);
      // The solve that follows the pad sounds it, with the buzzer's note.
      solve({ v_bz_sense: 0.03 });
      expect(starts()).toEqual([{ kind: 'start', freq: BUZZER_TONE_HZ }]);
      pad('LOW');
      solve({ v_bz_sense: 0 });
      expect(notes.at(-1)?.kind).toBe('stop');
      pad('HIGH');
      expect(starts()).toHaveLength(1);
    });

    it('with a board the pad sounds it as it did', () => {
      setBoards([BOARD]);
      const { pad } = attachOnPad();
      pad('HIGH');
      expect(starts()).toHaveLength(1);
      expect(starts()[0]!.freq).not.toBe(BUZZER_TONE_HZ);
    });
  });

  describe('beside a generator, by the mean of the current it is switched with', () => {
    /** Four periods of a current switched on for `duty` of each. */
    const switched = (duty: number) => {
      const period = 1e-3;
      const perPeriod = 100;
      const time: number[] = [];
      const samples: number[] = [];
      for (let k = 0; k <= 4 * perPeriod; k++) {
        time.push((k * period) / perPeriod);
        samples.push((k % perPeriod) / perPeriod < duty ? 0.03 : 0);
      }
      useElectricalStore.setState({
        branchCurrents: { v_bz_sense: 0 },
        timeWaveforms: { time, period, nodes: new Map(), branches: new Map([['v_bz_sense', samples]]) },
      } as never);
    };

    it('on half the time from its rated voltage it sounds', () => {
      const el = attach();
      switched(0.5);
      expect(el.hasSignal).toBe(true);
    });

    it('on a tenth of the time it does not', () => {
      const el = attach();
      switched(0.1);
      expect(el.hasSignal).toBe(false);
    });
  });

  it('with a board, the mark the board set stays through a solve', () => {
    setBoards([BOARD]);
    const el = attach();
    el.hasSignal = true;
    solve({ v_bz_sense: 0 });
    expect(el.hasSignal).toBe(true);
  });

  it('with a board on the canvas the solve does not sound it', () => {
    setBoards([BOARD]);
    const el = attach();
    solve({ v_bz_sense: 0.03 });
    expect(el.hasSignal).toBe(false);
    expect(starts()).toHaveLength(0);
  });

  it('a board put on the canvas silences it', () => {
    const el = attach();
    solve({ v_bz_sense: 0.03 });
    setBoards([BOARD]);
    expect(el.hasSignal).toBe(false);
  });
});

describe('7-segment display', () => {
  const attach = (digits = 1) => {
    const el = document.createElement('div') as unknown as HTMLElement & { values: number[]; digits: number };
    el.digits = digits;
    el.values = [];
    detach = PartSimulationRegistry.get('7segment')!.attachEvents!(el, stub, noPin, 'seg');
    return el;
  };

  it('lights the segments whose dies conduct', () => {
    vi.useFakeTimers();
    const el = attach();
    solve({
      [sevenSegmentSenseKey('seg', 0, 'B')]: 0.012,
      [sevenSegmentSenseKey('seg', 0, 'C')]: -0.012,
      [sevenSegmentSenseKey('seg', 0, 'G')]: 1e-7,
    });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([0, 1, 1, 0, 0, 0, 0, 0]);
    solve({});
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('puts the lit segments back when something else blanked the element', () => {
    vi.useFakeTimers();
    const el = attach();
    const lit = { [sevenSegmentSenseKey('seg', 0, 'A')]: 0.012 };
    solve(lit);
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    // The canvas re-applies the saved (dark) `values` when a property of the
    // display is edited; the next solve finds the same currents.
    el.values = [0, 0, 0, 0, 0, 0, 0, 0];
    solve({ ...lit });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    // A save can hold `values` as text or not at all, and the canvas hands
    // the element what the save holds: no list of segments, so the lit ones
    // go back too.
    for (const notAList of ['', undefined, null]) {
      (el as unknown as { values: unknown }).values = notAList;
      solve({ ...lit });
      vi.advanceTimersByTime(20);
      expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    }
  });

  it('each digit by its own dies', () => {
    vi.useFakeTimers();
    const el = attach(2);
    solve({ [sevenSegmentSenseKey('seg', 1, 'A')]: 0.01 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('drawn with more digits than it has commons, every digit shows its one set of dies', () => {
    vi.useFakeTimers();
    const el = attach(6);
    solve({ [sevenSegmentSenseKey('seg', 0, 'A')]: 0.012 });
    vi.advanceTimersByTime(20);
    expect(el.values).toHaveLength(48);
    expect(el.values.map((v, i) => (v ? i : -1)).filter((i) => i >= 0)).toEqual([0, 8, 16, 24, 32, 40]);
  });

  it('a die the solver finds no stable current for burns it too', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    attach();
    solve({ [sevenSegmentSenseKey('seg', 0, 'D')]: NaN });
    expect(useSimulatorStore.getState().burntComponents.has('seg')).toBe(true);
    expect(warn.mock.calls.filter((c) => /segment D burnt out/.test(String(c[0])))).toHaveLength(1);
    useSimulatorStore.getState().clearBurntComponents();
    warn.mockRestore();
  });

  it('a segment with nothing limiting its current burns the display, said once', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    attach();
    solve({ [sevenSegmentSenseKey('seg', 0, 'B')]: 0.8 });
    solve({ [sevenSegmentSenseKey('seg', 0, 'B')]: 0.9 });
    expect(useSimulatorStore.getState().burntComponents.has('seg')).toBe(true);
    expect(warn.mock.calls.filter((c) => /segment B burnt out/.test(String(c[0])))).toHaveLength(1);
    useSimulatorStore.getState().clearBurntComponents();
    warn.mockRestore();
  });

  it('on a canvas the digital engine evaluates, the solve writes nothing: the engine paints it', () => {
    vi.useFakeTimers();
    // A flip-flop and this display, no board: the engine's circuit.
    useSimulatorStore.setState({
      components: [
        { id: 'ff', metadataId: 'flip-flop-d', x: 0, y: 0, properties: {} },
        { id: 'seg', metadataId: '7segment', x: 0, y: 0, properties: {} },
      ],
    } as never);
    const el = attach();
    solve({ [sevenSegmentSenseKey('seg', 0, 'A')]: 0.012 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([]);
    useSimulatorStore.setState({ components: [] } as never);
  });

  it('with a board on the canvas the solve writes nothing', () => {
    vi.useFakeTimers();
    setBoards([BOARD]);
    const el = attach();
    solve({ [sevenSegmentSenseKey('seg', 0, 'A')]: 0.012 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([]);
  });
});

describe('7-segment display as the page attaches it: a pin manager, and a resolver for every pin', () => {
  type Level = 'HIGH' | 'LOW' | 'FLOATING';
  type Line = { state: Level; listeners: Set<(state: Level) => void> };
  let lines = new Map<string, Line>();
  const line = (pin: string): Line => {
    let l = lines.get(pin);
    if (!l) lines.set(pin, (l = { state: 'FLOATING', listeners: new Set() }));
    return l;
  };
  /** What a chip's output on that pin does to it. */
  const drive = (pin: string, state: Level) => {
    const l = line(pin);
    l.state = state;
    for (const cb of [...l.listeners]) cb(state);
  };
  const resolverOf = (pin: string) => ({
    getCurrentState: () => line(pin).state,
    onChange: (cb: (state: Level) => void) => {
      line(pin).listeners.add(cb);
      return () => line(pin).listeners.delete(cb);
    },
  });
  beforeEach(() => {
    lines = new Map();
  });
  /** `traced`: the pin the canvas traces each display pin to (a chip's
   *  output has a number of its own); the commons are left open. `pm`: the
   *  board's pin manager, which carries a board pin's level as its resolver
   *  reads it. */
  const attach = (traced: Record<string, number> = {}, shown: number[] = [], pm = new PinManager()) => {
    const el = document.createElement('div') as unknown as HTMLElement & { values: number[]; digits: number };
    el.digits = 1;
    el.values = shown;
    detach = PartSimulationRegistry.get('7segment')!.attachEvents!(
      el,
      { pinManager: pm } as never,
      (pin) => traced[pin] ?? null,
      'seg',
      resolverOf as never,
    );
    return el;
  };
  const A_LIT = [1, 0, 0, 0, 0, 0, 0, 0];

  it('one a chip drives keeps what its pins show through a solve that does not hold it', () => {
    vi.useFakeTimers();
    line('A').state = 'HIGH';
    const el = attach({ A: syntheticChipPin('u1', 'Q0') });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
    // The netlist leaves such a display out: the solve has no die of it.
    solve({ v_led1_sense: 0.01 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
    drive('B', 'HIGH');
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
  });

  it('one the circuit holds is the circuit to show: its pins are recorded, and shown when it leaves the netlist', () => {
    vi.useFakeTimers();
    const el = attach();
    solve({ [sevenSegmentSenseKey('seg', 0, 'A')]: 0.012 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
    drive('B', 'HIGH');
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
    solve({});
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
  });

  it('on a canvas the digital engine evaluates, attaching leaves what the engine painted', () => {
    vi.useFakeTimers();
    useSimulatorStore.setState({
      components: [
        { id: 'ff', metadataId: 'flip-flop-d', x: 0, y: 0, properties: {} },
        { id: 'seg', metadataId: '7segment', x: 0, y: 0, properties: {} },
      ],
    } as never);
    const el = attach({}, [...A_LIT]);
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
    useSimulatorStore.setState({ components: [] } as never);
  });

  it('with a board its pins show it, whatever the solve holds', () => {
    vi.useFakeTimers();
    setBoards([BOARD]);
    line('A').state = 'HIGH';
    const pm = new PinManager();
    pm.triggerPinChange(9, true, 'mcu');
    const el = attach({ A: 9 }, [], pm);
    solve({ [sevenSegmentSenseKey('seg', 0, 'C')]: 0.012 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(A_LIT);
  });
});

describe('DIP switch', () => {
  const said: PropertyChangeDetail[] = [];
  const listen = (evt: Event) => said.push((evt as CustomEvent<PropertyChangeDetail>).detail);
  beforeEach(() => {
    said.length = 0;
    window.addEventListener(PROPERTY_CHANGE_EVENT, listen);
  });
  afterEach(() => {
    window.removeEventListener(PROPERTY_CHANGE_EVENT, listen);
    useSimulatorStore.setState({ components: [] } as never);
  });

  type DipEl = HTMLElement & { values: number[] };
  const OPEN = [0, 0, 0, 0, 0, 0, 0, 0];
  /** The canvas: it holds the part's `values`, and hands the element what
   *  elementValueOf makes of them (DynamicComponent). */
  const mount = (stored: unknown, sim: { setPinState: ReturnType<typeof vi.fn> } = { setPinState: vi.fn() }, pinOf: (name: string) => number | null = noPin) => {
    useSimulatorStore.setState({
      components: [{ id: 'dip', metadataId: 'dip-switch-8', x: 0, y: 0, properties: { values: stored } }],
    } as never);
    const el = document.createElement('div') as unknown as DipEl;
    el.values = elementValueOf('dip-switch-8', 'values', stored) as number[];
    detach = PartSimulationRegistry.get('dip-switch-8')!.attachEvents!(el, sim as never, pinOf, 'dip');
    return el;
  };
  /** A lever flipped by hand, as wokwi-dip-switch-8 does it (toggleSwitch):
   *  it writes into the array it holds and fires `switch-change`, no `input`
   *  and no `change`. */
  const flip = (el: DipEl, index: number) => {
    el.values[index] = el.values[index] ? 0 : 1;
    el.dispatchEvent(new Event('switch-change'));
  };

  it('a lever flipped by hand reaches the canvas', () => {
    const el = mount([...OPEN]);
    flip(el, 2);
    expect(said).toEqual([{ componentId: 'dip', propName: 'values', value: [0, 0, 1, 0, 0, 0, 0, 0] }]);
  });

  it('the element is handed an array of its own: a flip does not write into the project', () => {
    const stored = [...OPEN];
    const el = mount(stored);
    expect(el.values).not.toBe(stored);
    flip(el, 0);
    // The canvas takes a change only when it differs from what it holds: had
    // the flip written into the project's own array, it would see none.
    expect(stored).toEqual(OPEN);
    expect(String(said[0]?.value)).not.toBe(String(stored));
  });

  it('on a board that takes its inputs from the solve the part drives no pin, at attach or on a flip', () => {
    // The lever is a contact in the netlist with a board too, and the solve
    // gives its pin the level its wiring gives (a lever to GND with
    // INPUT_PULLUP reads LOW closed). Seeding the pin from the part would put
    // HIGH on a closed lever whatever its other side is wired to.
    setBoards([BOARD]);
    const sim = { setPinState: vi.fn(), spiceDrivenInputs: true };
    const el = mount([1, 0, 1, 0, 0, 0, 0, 0], sim, (name) => (name === '1A' || name === '1a' ? 4 : name === '3A' || name === '3a' ? 7 : null));
    flip(el, 2);
    expect(sim.setPinState).not.toHaveBeenCalled();
    expect(said).toEqual([{ componentId: 'dip', propName: 'values', value: [1, 0, 0, 0, 0, 0, 0, 0] }]);
  });

  it('on a board that does not take its inputs from the solve, the canvas keeps the lever and the pin is left as it was', () => {
    // A closed lever reads LOW on a pin whose switch goes to GND with
    // INPUT_PULLUP (most saved projects) and HIGH on one that goes to a
    // supply: the part does not know which, so a hand flip drives no pin.
    setBoards([BOARD]);
    const sim = { setPinState: vi.fn() };
    const el = mount([...OPEN], sim, (name) => (name === '3A' || name === '3a' ? 7 : null));
    sim.setPinState.mockClear();
    flip(el, 2);
    expect(sim.setPinState).not.toHaveBeenCalled();
    expect(said).toEqual([{ componentId: 'dip', propName: 'values', value: [0, 0, 1, 0, 0, 0, 0, 0] }]);
  });

  it('positions saved as text are read as the netlist reads them', () => {
    setBoards([BOARD]);
    const sim = { setPinState: vi.fn() };
    const el = mount('1,0,0,0,0,0,0,0', sim, (name) => (name === '1A' || name === '1a' ? 4 : null));
    expect(el.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(sim.setPinState).toHaveBeenCalledWith(4, true);
    flip(el, 1);
    expect(said).toEqual([{ componentId: 'dip', propName: 'values', value: [1, 1, 0, 0, 0, 0, 0, 0] }]);
  });

  it('the canvas is not told what it holds already, as an array or as text', () => {
    for (const stored of [[0, 0, 1, 0, 0, 0, 0, 0], '0,0,1,0,0,0,0,0', '0, 0, 1', '[0,0,1]']) {
      const el = mount(stored);
      el.dispatchEvent(new Event('input'));
      el.dispatchEvent(new Event('change'));
      detach?.();
      detach = undefined;
    }
    expect(said).toEqual([]);
  });
});
