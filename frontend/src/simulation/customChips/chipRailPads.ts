/**
 * chipRailPads — the chip pads a board's supply or ground pad holds, known
 * from the wiring before the circuit is solved.
 *
 * A chip pin that no board GPIO reaches is keyed by its synthetic pin, and the
 * circuit solve publishes that pin's level (connectChipInputsToSolve). Every
 * Run wipes the synthetic pins (PinManager.hardResetPinStates), and the run's
 * first solve lands some milliseconds of guest time after the firmware's
 * first instruction. Until then a pin wired straight to 5 V read 0. So what
 * the firmware did in setup() reached a chip whose active-low clear or
 * enable, tied to VCC, still read as asserted: a Verilog 74HC595 with SRCLR
 * on 5 V cleared every bit a shiftOut() in setup() sent it, and its LEDs
 * stayed dark. Whether a run lost it depended on which came first, the solve
 * or the firmware. The C 74HC595 in the gallery escaped only because it never
 * reads SRCLR's level (sn74hc595.c says why).
 *
 * A pad that wiring alone joins to a board's supply or ground pad is at that
 * rail from power-on, whatever the solve finds later; the wiring is a wire, a
 * breadboard strip or a socket. The host sets the pad's pin before the chip
 * starts, so the chip's setup reads the rail. The solve publishes the same
 * level later, which changes nothing: PinManager tells no one about a pin
 * set to the level it already has. Some pads are left to the solve, as
 * before: one reached through a part (a pull-up, a divider, a switch); one
 * on a node that a GPIO is on, or two rails that disagree; one on a board
 * pad that is no supply (RESET, AREF); and one on a rail that reads by the
 * chip's supply, which no board declares today (levelAtAnySupply).
 */
import { boardPadsOnNode } from '../PinTrace';
import type { TraceState } from '../PinTrace';
import { boardPinGroupFor } from '../spice/boardPinGroups';
import { GROUND_PIN_RE, VCC_PIN_RE } from '../spice/NetlistBuilder';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { chipInputLevel } from './padVolts';
import { isSyntheticChipPin } from './syntheticPins';

/**
 * The voltage a board's pad holds, as the netlist canonicalizes it (step 2 of
 * NetlistBuilder): 0 for a ground pad, the aux rail's voltage for an aux
 * supply pad, and the main rail's voltage for a VCC pad. Every board's VCC pads
 * are one net there, at the first board's voltage. Null for a pad that is no
 * supply or ground (RESET, AREF, IOREF, an unlisted VIN), or a board that is
 * not on the canvas.
 */
export function boardPadVolts(state: TraceState, boardId: string, pad: string): number | null {
  const board = state.boards.find((b) => b.id === boardId);
  if (!board) return null;
  const group = boardPinGroupFor(board.boardKind);
  if (group.gnd.includes(pad) || GROUND_PIN_RE.test(pad)) return 0;
  if (group.aux?.pins.includes(pad)) return group.aux.volts;
  if (group.vcc_pins.includes(pad) || VCC_PIN_RE.test(pad)) {
    const first = state.boards[0];
    return first ? boardPinGroupFor(first.boardKind).vcc : group.vcc;
  }
  return null;
}

/** Below this a chip has no supply (chipSupplyVolts takes none under it). */
const LOWEST_SUPPLY = 0.5;
/** chipInputLevel scales its thresholds with the supply up to this, no further. */
const FULL_SCALE_SUPPLY = 5;

/**
 * The level a chip input reads at `volts` whatever the chip's supply, or null
 * when the supply decides it. Before the first solve the supply is a guess
 * (chipSupplyVolts falls back to the logic rail, then 5 V), so a level read
 * under it could flip when the solve lands. chipInputLevel's thresholds only
 * rise with the supply, so a level read the same at both ends of the range
 * is read the same at every supply between. 0 V reads low and a 3.3 V or
 * 5 V rail reads high: every rail a board declares today.
 */
export function levelAtAnySupply(volts: number): boolean | null {
  const low = chipInputLevel(volts, undefined, LOWEST_SUPPLY);
  const high = chipInputLevel(volts, undefined, FULL_SCALE_SUPPLY);
  return low !== undefined && low === high ? low : null;
}

/**
 * The level a board's rail holds a chip pad at from power-on. Null when the
 * wiring alone does not say: no board rail on the pad's own node, a GPIO
 * there, a rail that is no supply, two rails at different voltages (a short,
 * which the solve reports), or a rail whose level depends on the chip's
 * supply (levelAtAnySupply).
 */
export function railLevelOfPad(state: TraceState, componentId: string, pad: string): boolean | null {
  const { gpio, rails } = boardPadsOnNode(state, componentId, pad);
  if (gpio.length > 0) return null;
  let volts: number | null = null;
  for (const rail of rails) {
    if (!rail.boardId || !rail.railName) return null;
    const v = boardPadVolts(state, rail.boardId, rail.railName);
    if (v === null) return null;
    if (volts !== null && v !== volts) return null;
    volts = v;
  }
  return volts === null ? null : levelAtAnySupply(volts);
}

/** What seedRailPads needs of a PinManager (the board-less stub has less). */
interface PinLevels {
  getPinState?: (pin: number) => boolean;
  triggerPinChange?: (pin: number, state: boolean) => void;
}

/**
 * Set the pin of each of the chip's pads that a board's rail holds
 * (railLevelOfPad) to that rail's level, before the chip reads it. `pads`
 * holds [chip pin, pad] pairs, and `wires` the key the host resolved each
 * chip pin to. Only a synthetic pin is set, since that is the one waiting
 * for the solve; a board pin is the board's to drive.
 */
export function seedRailPads(
  pinManager: PinLevels | null | undefined,
  componentId: string,
  pads: ReadonlyArray<readonly [string, string]>,
  wires: ReadonlyMap<string, number>,
  state: TraceState = useSimulatorStore.getState(),
): void {
  if (typeof pinManager?.triggerPinChange !== 'function') return;
  for (const [pin, pad] of pads) {
    const key = wires.get(pin);
    if (key === undefined || !isSyntheticChipPin(key)) continue;
    const level = railLevelOfPad(state, componentId, pad);
    if (level === null) continue;
    if (typeof pinManager.getPinState === 'function' && pinManager.getPinState(key) === level) continue;
    pinManager.triggerPinChange(key, level);
  }
}
