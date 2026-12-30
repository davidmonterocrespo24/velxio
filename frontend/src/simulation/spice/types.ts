/**
 * Types shared between NetlistBuilder, componentToSpice, and store integration.
 *
 * These are deliberately **narrow** re-shapes of the Velxio store types so
 * that the SPICE subsystem does not couple to the full simulator state shape.
 */
import type { DacDrive } from './boardPinGroups';

export interface ComponentForSpice {
  id: string;
  metadataId: string;
  properties: Record<string, unknown>;
}

export interface WireForSpice {
  id: string;
  start: { componentId: string; pinName: string };
  end: { componentId: string; pinName: string };
  /**
   * Wire length in centimetres.  When set, the NetlistBuilder treats
   * the wire as a resistor (~0.01 Ω per cm copper) instead of an
   * ideal short.  Endpoints land in separate SPICE nets joined by a
   * `R_wire_<id>` card so voltage drop on long buses is modelled.
   *
   * Phase 4 of the mixed-mode simulator project.  Wires without
   * `length_cm` keep the legacy perfect-conductor union-find
   * behaviour — backwards compatible until UI starts emitting it.
   */
  length_cm?: number;
}

/** One board instance contributes GPIO pin sources. */
export interface BoardForSpice {
  /** Stable unique board id (used as prefix in net names). */
  id: string;
  /** Board kind (e.g. 'arduino-uno', 'esp32') — used to look up over-voltage
   *  ratings in the verifier. Optional: older callers may omit it. */
  boardKind?: string;
  /** Supply voltage of this board, V. */
  vcc: number;
  /**
   * Pin states snapshot.
   *   type === 'digital' → 0 / 5 V applied
   *   type === 'pwm'     → quasi-static DC equivalent: duty · vcc
   *   type === 'input'   → no source stamped (pin is high-impedance)
   */
  pins: Record<string, PinSourceState>;
  /**
   * The wired pads that are pins of the chip, driven at the moment or not. A
   * part whose VCC pin is on one runs from that pin and from nothing else.
   */
  gpioPads?: string[];
  /** Names of pins that should be treated as ground (e.g., "GND", "GND.1"). */
  groundPinNames?: string[];
  /** Names of pins that should be treated as VCC rail. */
  vccPinNames?: string[];
  /**
   * Supply pins at a DIFFERENT voltage than `vcc` (the VIN / 5V pins of a
   * 3.3 V board, the 3.3 V pin of a 5 V Arduino). Canonicalized to a
   * per-voltage `aux_rail_*` net driven at `auxVolts` instead of `vcc_rail`.
   */
  auxPinNames?: string[];
  /** Voltage of the aux rail (V). Required for `auxPinNames` to take effect. */
  auxVolts?: number;
  /** Supply pads that give nothing at the moment (simulation/supplyCuts.ts): no rail is on them, by their name or by a part's. */
  deadPads?: readonly string[];
  /**
   * Supply pins where the board or a bare chip takes its power in, with the
   * voltages it runs from (BoardPinGroup.powerInputs). The netlist holds one
   * on its rail where no other board's supply feeds it (outranksSupply).
   */
  powerInputs?: Record<string, { min: number; max: number }>;
  /**
   * Pins that load their net to ground inside the chip, pin name -> ohms
   * (BoardPinGroup.pinLoads): an ATmega's AREF.
   */
  pinLoads?: Record<string, number>;
  /**
   * Series output impedance of a driven pin, ohms (BoardPinGroup.pinDrive):
   * the pin's source sits behind it. Absent, the pin is an ideal source.
   */
  pinOutputOhms?: number;
  /** What the chip's analog outputs can carry (PinDrive.dac). */
  dac?: DacDrive;
  /**
   * The wired pads that are one line of the board, in lists of two or more
   * (samePads()): one net, with one driver and one internal pull.
   */
  samePads?: string[][];
  /** The chip's reset pin (BoardPinGroup.reset): pulled up on a wired pad. */
  reset?: { pins: string[]; pullUpOhms: number };
  /**
   * The board's own resistors on the lines a wire lands on, each at one pad of
   * its line (wiredPadLoads()): where they take it with nothing else on it,
   * and through how many ohms.
   */
  padLoads?: Array<{ pin: string; volts: number; ohms: number }>;
}

export type PinSourceState =
  | { type: 'digital'; v: 0 | 5 | 3.3 | number }
  | { type: 'pwm'; duty: number }
  // An analog output of the chip, a channel of its DAC, at `v` volts.
  | { type: 'analog'; v: number; buffered: boolean }
  // An input pin. `pull` carries the MCU's internal pull config (from
  // INPUT_PULLUP / INPUT_PULLDOWN): 0/undefined = none, 1 = pull-up,
  // 2 = pull-down. The NetlistBuilder stamps a weak resistor to the rail so
  // the idle level is correct; without it a button-to-GND input reads LOW.
  | { type: 'input'; pull?: 0 | 1 | 2 };

/** Electrical analyses the solver can perform. */
export type AnalysisMode =
  | {
      kind: 'op';
      /** See the transient's `switchSettleS`. */
      switchSettleS?: number;
    }
  | {
      kind: 'tran';
      step: string;
      stop: string;
      /** Period (s) of the slowest periodic source, when the window was sized
       *  from one: meters average over whole periods of it (waveformStats). */
      period?: number;
      /**
       * True when a source in the circuit moves on its own (a signal
       * generator's sine or square, a supply in AC mode: periodicSourceHz):
       * the waveform is the circuit, whatever level the board pads hold, so
       * every pad state is solved as this same transient. Absent when the
       * transient only exists for a step response or for the oscilloscope;
       * those pad states are operating points.
       */
      timeVarying?: boolean;
      /**
       * Store only the circuit's steady state: the netlist builder runs it
       * first for about seven of its largest time constants (settleTime.ts),
       * and `stop` is then the length of the stored window. In the analysis a
       * built netlist returns, `stop` is the end of the run and `start` the
       * start of the window, and a deck that holds a diode has a finer `step`
       * (settledStepS; velxio/velxio-prod#143).
       */
      settle?: boolean;
      /**
       * The step, in `step`'s form, that the window's and the start-up's
       * budgets of steps are counted in, when `step` is finer than it for the
       * integration's sake alone: a deck that can resonate runs at a
       * hundredth of its fastest period instead of a twentieth
       * (velxio/velxio-prod#121), and its window and start-up last as long
       * as any other deck's. Absent: `step`.
       */
      budgetStep?: string;
      /**
       * ngspice's TSTART: the run is computed from t = 0 but stored from here
       * on. The time axis the readers get (TimeWaveforms) starts at 0 anyway:
       * the service takes `start` off it.
       */
      start?: string;
      /**
       * For a step response (a capacitor or an inductor and a driven pad, no
       * moving source): about how long the circuit takes to settle, five of
       * its largest R*C or L/R, unclamped. The deck's own capture is clamped
       * to MAX_TRAN_STOP_S; a step the circuit service runs from a carried
       * state starts at twice this, and runs longer while the circuit has
       * not settled: an estimate, short of a coil's own series resistor or
       * of resistors in series (velxio/velxio-prod#153).
       */
      settleS?: number;
      /**
       * For a circuit with no source that moves by itself, a capacitor or an
       * inductor and a contact worked by hand (a pushbutton, a slide switch:
       * isHandSwitch): about how long it takes to settle after a press or a
       * flip, sized as `settleS`. The deck is solved as it would be without
       * it; a rebuild that changes only such contacts runs the step the
       * change leaves the circuit in, from the state it is in, and the
       * meters, the LEDs and the parts follow that step in time, with no
       * board on the canvas as with one (velxio/velxio-prod#107).
       */
      switchSettleS?: number;
    }
  | { kind: 'ac'; type?: 'dec' | 'oct' | 'lin'; points?: number; fstart?: number; fstop?: number };

/**
 * What a circuit remembers between solves: the state each part with memory
 * ended its last solve in. A deck built with it starts every such part there
 * instead of from scratch (velxio/velxio-prod#109).
 */
export interface CircuitMemory {
  /** Component id -> whether its armature is operated (a relay pulled in). */
  switches?: ReadonlyMap<string, boolean>;
  /** "componentId:pinName" of a latch gate's output (velxio/velxio-prod#147)
   *  or of the OUT of an op-amp on positive feedback (#134) -> its volts. */
  nodes?: ReadonlyMap<string, number>;
  /**
   * The level another engine left on a latch gate's output, 0 or 1, for a
   * latch `nodes` does not know: the digital gate engine's, when a circuit
   * it ran moves to ngspice (a voltmeter added, velxio/velxio-prod#250).
   */
  handoff?: (key: string) => 0 | 1 | undefined;
}

/**
 * A net a logic gate on a feedback loop drives (one side of an SR latch), or
 * the OUT of an op-amp on positive feedback (a Schmitt trigger): the deck
 * seeds it with .nodeset, and the loop settles in the state the seeds
 * describe. `key` is the driving gate's or op-amp's output pin, which
 * survives a rebuild that renames the net.
 */
export interface NodeMemoryCell {
  key: string;
  net: string;
  /** Between the two states (a gate's logic threshold, the middle of an
   *  op-amp's supply): a solve that ends on the other side of it from
   *  `seed` has flipped the loop. */
  threshold: number;
  seed: number;
  /** Other nets the deck seeds with the same volts: an op-amp's IN+, when
   *  the seed is where its OUT was at the last solve (velxio/velxio-prod#134). */
  alsoSeeded?: readonly string[];
}

/**
 * A switch with hysteresis in the deck (a relay's armature): the node it
 * follows and where it changes state. A solve that ends with the control
 * above `on` leaves it operated, below `off` released, and in between in the
 * state it started in (`seed`, what the deck gave it).
 */
export interface SwitchMemoryCell {
  /** The component id. */
  id: string;
  /** The node whose voltage to ground the switch follows. */
  control: string;
  on: number;
  off: number;
  seed: boolean;
}

/** Everything the NetlistBuilder needs to emit a netlist. */
export interface BuildNetlistInput {
  components: ComponentForSpice[];
  wires: WireForSpice[];
  boards: BoardForSpice[];
  /**
   * Whether the canvas has no board, for the parts that are in the circuit
   * only on a bench (MapperContext.boardless). Absent: read from `boards`,
   * which is the whole canvas for every caller that builds from the store. A
   * caller that leaves the boards out of a canvas that has them (the
   * examples' helper) says so here.
   */
  boardless?: boolean;
  /**
   * Leave out what the chips put out (customChips/chipPinDrives): the circuit
   * that is there in every state of theirs (readBack/planGroups).
   */
  chipsOff?: boolean;
  analysis: AnalysisMode;
  /** Extra cards to append verbatim (e.g., `.options abstol=1n`). */
  extraCards?: string[];
  /** Where the parts with memory start (absent: from scratch). */
  memory?: CircuitMemory;
  /** False: the circuit without the resistors of the modules' own boards (simulation/modulePulls). */
  modulePulls?: boolean;
}

/**
 * Per-sample voltage/current vectors from a `.tran` analysis.
 *
 * Present only when `analysisMode === 'tran'`. All vectors share the same
 * `time` axis (seconds, monotonic, starts at 0). Downstream consumers (ADC
 * injection, LED brightness) interpolate `samples[t]` to the current AVR sim
 * time modulo the period to replay the waveform continuously.
 */
export interface TimeWaveforms {
  /** Monotonic time axis in seconds. */
  time: number[];
  /** Net name → voltage samples aligned with `time`. */
  nodes: Map<string, number[]>;
  /** Voltage-source name → current samples aligned with `time`. */
  branches: Map<string, number[]>;
  /**
   * Period (s) of the slowest periodic source the window was sized from
   * (a generator, a supply in AC mode), absent for a step response or a
   * scope's window on a DC circuit. Readers average over whole periods of it
   * (readSpan).
   */
  period?: number;
  /**
   * Present on a step response the circuit service ran from the state the
   * circuit was in when its pads changed (ElectricalSnapshot.stepWaveforms):
   * the capture is what the circuit does from that moment on, once. Its
   * t = 0 is `wallMs` (performance.now()) and, for each board listed in
   * `guestMs`, that board's own clock in milliseconds; past its last sample
   * the circuit is at the operating point the snapshot's scalar fields hold.
   * A reader samples it at the time since then (the ADC hooks), never modulo
   * its length, which turned a charge curve into a sawtooth. Absent: the
   * capture repeats (a periodic source, a scope window), or it is a flat
   * operating point (velxio/velxio-prod#153).
   */
  oneShot?: { wallMs: number; guestMs?: Record<string, number> };
}

/** Cooked solve results exposed to UI layers. */
export interface ElectricalSolveResult {
  /**
   * Net name → scalar voltage (V). Ground net is always 0.
   *
   * For `.op`: the operating-point value. For `.tran`: the **last** sample
   * (≈ steady state) so legacy consumers that read a single number still
   * see a plausible value. The instantaneous/periodic replay is available
   * through `timeWaveforms`.
   */
  nodeVoltages: Record<string, number>;
  /** Voltage source name → scalar current (A). Same semantics as `nodeVoltages`. */
  branchCurrents: Record<string, number>;
  /** Convergence flag. `false` means the result is suspect. */
  converged: boolean;
  /** Human-readable error or warning, if any. */
  error: string | null;
  /** ms spent on the ngspice call (excluding UI overhead). */
  solveMs: number;
  /** The netlist we submitted — useful for debugging in the UI. */
  submittedNetlist: string;
  /**
   * Maps "boardId:pinName" → SPICE net name, built from the same Union-Find
   * used to generate the netlist. Used by ADC injection to locate voltages.
   */
  pinNetMap: Map<string, string>;
  /** Which analysis produced this result. */
  analysisMode: 'op' | 'tran' | 'ac';
  /**
   * Periodic waveforms from a `.tran` analysis. Present only when
   * `analysisMode === 'tran'`; `undefined` for `.op` / `.ac`.
   */
  timeWaveforms?: TimeWaveforms;
}
