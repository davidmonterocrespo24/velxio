/**
 * Store-driven pre-flight verification, shared by the Run button
 * (EditorToolbar) and any programmatic runner (extensions can gate their own
 * run paths on the same rules). Builds the worst-case snapshot and solves it.
 *
 * Returns null when there is nothing analysable yet or the solver failed to
 * converge; callers treat null as "don't block".
 */

import { useSimulatorStore } from '../../store/useSimulatorStore';
import { buildInputFromStore } from '../spice/storeAdapter';
import { boardPinGroupFor } from '../spice/boardPinGroups';
import { pinNameToArduinoPin } from '../spice/collectPinStates';
import { isInputOnlyPad } from '../../utils/boardPinMapping';
import type { BoardKind } from '../../store/useSimulatorStore';
import type { PinSourceState } from '../spice/types';
import type { StoreSnapshot } from '../spice/storeAdapter';
import type { Wire } from '../../types/wire';
import { buildNetlist } from '../spice/NetlistBuilder';
import { prewarmRunNetlist } from '../spice/runNetlist';
import {
  verifyCircuit,
  isSupplySourceId,
  occupiedSourcePairs,
  sourcePairKey,
  type VerificationResult,
} from './circuitVerifier';
import { ratedPartFromRegistry } from './partRatings';
import { powerPinsOfPart } from './partPowerPins';
import { boardSeatedOnSocketPad } from '../PinTrace';

/** The slice of the simulator store the pre-flight reads. */
export interface PreflightState {
  components: Array<{ id: string; metadataId: string; properties: Record<string, unknown> }>;
  wires: Array<{ id: string; start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } }>;
  boards: Array<{ id: string; boardKind: string }>;
}

export interface PreflightSnapshot {
  /** Exactly what buildInputFromStore takes; wires are normalised to the
   *  store's Wire shape (the netlist reads only id / start / end). */
  snap: StoreSnapshot;
  /** `${boardId}:${pinName}` of every board source the pre-flight invented. */
  synthesizedPins: Set<string>;
}

/**
 * The worst-case snapshot the Run button verifies: every wired digital pin
 * forced HIGH at the board's vcc. This is what we want because the user's
 * sketch WILL eventually do `digitalWrite(pin, HIGH)` (otherwise why is the
 * LED wired?). Testing idle state would never flag a missing series resistor
 * because the LED draws zero current when its pin is LOW.
 *
 * Caveat: pins wired only to inputs (e.g. a pull-up resistor + button) get
 * over-driven here too. The verifier rules are already tolerant: a properly
 * spec'd pull-up sees minimal current and does not trip overcurrent /
 * overpower. A circuit that would actually fault under HIGH is flagged.
 *
 * Exported so the gallery gate tests verify exactly what the button verifies.
 */
export function buildPreflightSnapshot(state: PreflightState): PreflightSnapshot {
  const synthesizedPins = new Set<string>();
  // Look BEFORE inventing: build the canvas once with no board sources at all
  // and read which node pairs a component ideal source already holds, and
  // which net each wired board pin sits on. A pin whose (net, ground) pair is
  // taken is an INPUT by construction (a Grove sensor module driving its SIG
  // pad, a logic gate's output into a pin the sketch reads): forcing it HIGH
  // would only manufacture the source-conflict the check then reports. That
  // is exactly what refused every Grove analog example on the XIAO for three
  // days (project/gallery-libraries-2026-09, cause G). Two GPIOs on one net
  // (a board-to-board link) get ONE synthesized source, not two fighting.
  // If the bare canvas cannot even be built, fall back to the old rule: the
  // verify below will fail the same way and the caller treats that as
  // "don't block".
  const bareWires: Wire[] = state.wires.map((w) => ({
    id: w.id,
    start: { componentId: w.start.componentId, pinName: w.start.pinName },
    end: { componentId: w.end.componentId, pinName: w.end.pinName },
    color: (w as { color?: string }).color ?? '#666',
    waypoints: (w as { waypoints?: Wire['waypoints'] }).waypoints ?? [],
  }));
  let occupied = new Set<string>();
  let pinNet = new Map<string, string>();
  let powered = new Map<string, string[]>();
  try {
    const bare = buildNetlist({
      ...buildInputFromStore({
        components: state.components,
        wires: bareWires,
        boards: state.boards.map((b) => ({ id: b.id, boardKind: b.boardKind as BoardKind, pinStates: {} })),
      }),
      analysis: { kind: 'op' },
    });
    occupied = occupiedSourcePairs(bare.netlist);
    pinNet = bare.pinNetMap;
    powered = bare.partPoweredNets;
  } catch {
    /* unbuildable: stamp as before */
  }
  const synthesizedNets = new Set<string>();
  const wires = bareWires;
  const boards: StoreSnapshot['boards'] = state.boards.map((b) => {
    const pinStates: Record<string, PinSourceState> = {};
    const group = boardPinGroupFor(b.boardKind as never);
    const wiredPinNames = new Set<string>();
    for (const w of state.wires) {
      if (w.start.componentId === b.id) wiredPinNames.add(w.start.pinName);
      if (w.end.componentId === b.id) wiredPinNames.add(w.end.pinName);
    }
    for (const pinName of wiredPinNames) {
      // The runtime's own name -> GPIO rule (collectPinStates), so the
      // check and the live netlist agree on what a GPIO is: rails and aux
      // pins answer -1, and so do 'AREF' / 'RESET' / 'TX'. It used to be
      // Number.parseInt here, which knew '0' but not the Uno's 'A0', the
      // STM32's 'PA1' or the Pico's 'GP0': every example on those names was
      // silently never checked (project/gallery-libraries-2026-09, D17).
      if (pinNameToArduinoPin(pinName, b.boardKind as BoardKind) < 0) continue;
      // A pad picked by its ANALOG name (the Uno's A0..A5, a Nano's A6/A7) is
      // wired to read: the worst case that justifies forcing an LED pin HIGH
      // ("why else is it wired?") points the other way for an ADC pad. Forced,
      // it shorts a 5 V source into whatever the probe measures (a 9 V rail
      // behind a Schottky read 2.3 A the day this rule widened, D17). These
      // names were never checked before the widening, so this is no loss.
      if (/^A\d+$/.test(pinName)) continue;
      // A pad the chip can only read (the classic ESP32's GPIO34-39, VP and
      // VN among them) has no output driver: no sketch can drive it HIGH, so
      // the worst case is the pad as it is. Forced, a cell measured on it was
      // a 3.3 V ideal source against the cell, a blocking "short circuit,
      // 12 A" no circuit could produce (velxio/velxio-prod#173).
      if (isInputOnlyPad(b.boardKind, pinName)) continue;
      const net = pinNet.get(`${b.id}:${pinName}`);
      if (net !== undefined) {
        // A board GPIO source is stamped as `V_<board>_<pin> <net> 0`, so the
        // pair it would occupy is (net, ground). Held already -> demote.
        if (occupied.has(sourcePairKey(net, '0'))) continue;
        // A part powers that net: a bench supply, a battery or a generator
        // wired to the pin (an analogRead of a supply, the common lab), with
        // its return on ground. The bench supply holds its pin behind 10 mΩ
        // and a battery behind its ESR, so the pair above never sees them;
        // forced HIGH, the pin fought the supply, which sat at its current
        // limit whatever the limit, and Run was blocked as an overload (a
        // battery as a short circuit). The pin is an input the part drives,
        // decided as a 3.3 V board's VIN is (NetlistBuilder, poweredBy). A
        // sketch that drives it anyway is named as a conflict by the check
        // (findPinDriveConflicts).
        if (powered.has(net)) continue;
        // One invented source per net: the second GPIO on a shared net is the
        // other end of a link, and two ideal sources there is a conflict the
        // real sketch would never produce (one side reads).
        if (synthesizedNets.has(net)) continue;
        synthesizedNets.add(net);
      }
      pinStates[pinName] = { type: 'digital', v: group.vcc };
      synthesizedPins.add(`${b.id}:${pinName}`);
    }
    return { id: b.id, boardKind: b.boardKind as BoardKind, pinStates };
  });
  return { snap: { components: state.components, wires, boards }, synthesizedPins };
}

/**
 * Whether the canvas has anything the pre-flight can check: a board, or a
 * power source (a battery, the generator, the bench supply, or a part a
 * private build registered as one with registerSupplySource). With neither,
 * nothing drives a current and Run goes ahead unchecked. A board-less canvas
 * powered by a registered pack used to be one of those: every rule the pack
 * meets was skipped.
 */
export function preflightHasSubject(state: Pick<PreflightState, 'components' | 'boards'>): boolean {
  return state.boards.length > 0 || state.components.some((c) => isSupplySourceId(c.metadataId));
}

/**
 * Start the check's solver once the canvas holds something it would analyse
 * (preflightHasSubject), `delayMs` after that, while the user is still
 * editing: the first check of a page otherwise starts it, and sat on
 * "Checking circuit..." for 3.7 to 6.5 s on velxio.dev against 0.1 to
 * 0.3 s for the next ones (velxio/velxio-prod#283). Once per call; returns
 * the stop, which also cancels a start not yet made.
 */
export function prewarmCircuitCheckWhenNeeded(delayMs = 1500): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  const look = () => {
    if (started || timer !== null || !preflightHasSubject(useSimulatorStore.getState())) return;
    timer = setTimeout(() => {
      timer = null;
      started = true;
      unsubscribe();
      void prewarmRunNetlist();
    }, delayMs);
  };
  const unsubscribe = useSimulatorStore.subscribe(look);
  look();
  return () => {
    unsubscribe();
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}

export async function verifyCircuitFromStore(): Promise<VerificationResult | null> {
  try {
    const sim = useSimulatorStore.getState();
    // Skip if the circuit has not got anything analysable on it yet.
    if (!preflightHasSubject(sim)) return null;

    const { snap, synthesizedPins } = buildPreflightSnapshot({
      components: sim.components.map((c) => ({ id: c.id, metadataId: c.metadataId, properties: c.properties })),
      wires: sim.wires,
      boards: sim.boards.map((b) => ({ id: b.id, boardKind: b.boardKind })),
    });
    const input = buildInputFromStore(snap);
    // The transistors are held to the ratings in their metadata (#138). A
    // board plugged into a socket is on the socket's pads with no wire drawn.
    const result = await verifyCircuit(input, {
      synthesizedPins,
      ratingsOf: ratedPartFromRegistry,
      powerPinsOf: powerPinsOfPart,
      socketSeatedPad: (componentId, pinName) => boardSeatedOnSocketPad(sim, componentId, pinName) !== null,
    });
    // Concise outcome log: verification failing silently in production is
    // hard to spot otherwise (the rules read 0 A when currents are missing).
    console.log(
      '[verify]',
      JSON.stringify({
        errors: result.errors.map((e) => e.code),
        warnings: result.warnings.map((w) => w.code),
        solved: !!result.solve,
        branches: result.solve ? Object.keys(result.solve.branchCurrents) : null,
        nodes: result.solve ? Object.keys(result.solve.nodeVoltages) : null,
      }),
    );
    return result;
  } catch (err) {
    console.warn('[verifyCircuit] failed', err);
    return null;
  }
}
