/**
 * useElectricalStore — Zustand slice for the WASM-ngspice mixed-mode
 * simulator's published results.
 *
 * SPICE runs through `CircuitSimulationService` (see
 * `simulation/spice/CircuitSimulationService.ts`).  The service calls
 * `setSolveResult()` after each solve to publish an atomic snapshot
 * into this store, which the 12 downstream consumers (LED handler,
 * Voltmeter, Ammeter, AnalogOverlay, ADC bridge, etc.) read.
 *
 * The store no longer owns the solver — it's a pure state container.
 * Pause is a UI control that stops re-solves on switch / property
 * changes (the engine still holds the last result so LEDs stay lit).
 */
import { create } from 'zustand';
import type { NetHold } from '../simulation/spice/NetlistBuilder';
import type { TimeWaveforms } from '../simulation/spice/types';

/**
 * One state the MCU pads held during the publish window, with the solve
 * for it and the share of the window it took. `weight`s sum to 1 over the
 * window's states.
 */
export interface SolveWindowState {
  weight: number;
  ms: number;
  /** Lower-case V-source name of each pad → volts it held in this state. */
  levels: Record<string, number>;
  nodeVoltages: Record<string, number>;
  branchCurrents: Record<string, number>;
  /** The state's own transient capture, when it was solved as one (a deck
   *  whose sources move by themselves); the scalars are its last sample. */
  timeWaveforms?: TimeWaveforms;
}

/**
 * The circuit over the last publish window as a time-weighted set of
 * states, next to the instantaneous `nodeVoltages` / `branchCurrents` of
 * the latest one. What the eye, a meter or a coil integrates reads this;
 * what reacts to a level (a logic input, a comparator) reads the
 * instantaneous fields. Absent on a publish made for a single state
 * (a rebuild, the first edge after idle), unless a hardware-PWM pad on a
 * static load is in it: that state is published as the HIGH and LOW states
 * the pad alternates between, weighted by its duty.
 */
export interface SolveWindow {
  ms: number;
  states: SolveWindowState[];
}

export interface ElectricalSnapshot {
  nodeVoltages: Record<string, number>;
  branchCurrents: Record<string, number>;
  window?: SolveWindow;
  pinNetMap: Map<string, string>;
  analysisMode: 'op' | 'tran' | 'ac';
  /** The transient capture of the published state, when it has one; see
   *  CircuitSimulationService's ElectricalSnapshot. */
  timeWaveforms?: TimeWaveforms;
  /** The step the circuit is taking since its pads last changed, a one-shot
   *  capture that ends at the operating point the scalar fields hold; read
   *  by the ADC bridge alone (see CircuitSimulationService's
   *  ElectricalSnapshot). */
  stepWaveforms?: TimeWaveforms;
  /** Seconds into a step being followed that the scalar fields were read
   *  at, when they are one of its moments rather than a state the circuit
   *  holds (a press on an RC, velxio/velxio-prod#107); see
   *  CircuitSimulationService's ElectricalSnapshot. */
  stepAtS?: number;
  /** The last capture the deck produced, for the oscilloscope only: it may
   *  describe an earlier state than the one published. */
  scopeWaveforms?: TimeWaveforms;
  converged: boolean;
  error: string | null;
  lastSolveMs: number;
  submittedNetlist: string;
  /** Nets backed by a real source/element (rail, GPIO V-source, pull, or any
   *  component card). connectDigitalInputsToMcu only drives MCU input pins
   *  whose net is here, so floating event-part pins aren't forced LOW. */
  sourcedNets: Set<string>;
  /** The V-source names of the deck this snapshot was solved with, lower
   *  case (`v_<board>_<pin>` for a board pad). connectDigitalInputsToMcu
   *  uses it to recognise a pad reading its own stale source. */
  voltageSources?: string[];
  /** How well each net is held (BuildNetlistResult.netHold).
   *  connectDigitalInputsToMcu tells the 0 V of an open contact and the level
   *  of a pad's own pull from the circuit's by it, and a level that no pull of
   *  the pad moves. */
  netHold?: ReadonlyMap<string, NetHold>;
}

interface ElectricalState extends ElectricalSnapshot {
  /**
   * When true, the service skips re-solves on canvas changes — the
   * last snapshot stays live so LEDs hold their value, but switch
   * toggles don't propagate.  Used by the editor's Run / Stop UI.
   */
  paused: boolean;
  setPaused: (paused: boolean) => void;
  /** Atomic publish of a fresh solve snapshot (called by the service). */
  setSolveResult: (snapshot: ElectricalSnapshot) => void;
  /** Wipe everything — used when loading a new project. */
  reset: () => void;
}

const EMPTY: ElectricalSnapshot = {
  nodeVoltages: {},
  branchCurrents: {},
  window: undefined,
  pinNetMap: new Map(),
  analysisMode: 'op',
  timeWaveforms: undefined,
  stepWaveforms: undefined,
  stepAtS: undefined,
  scopeWaveforms: undefined,
  converged: true,
  error: null,
  lastSolveMs: 0,
  submittedNetlist: '',
  sourcedNets: new Set(),
  voltageSources: [],
  netHold: undefined,
};

export const useElectricalStore = create<ElectricalState>((set) => ({
  ...EMPTY,
  paused: false,
  setPaused(paused) {
    set({ paused });
  },
  setSolveResult(snapshot) {
    set({ ...snapshot });
  },
  reset() {
    set({ ...EMPTY });
  },
}));
