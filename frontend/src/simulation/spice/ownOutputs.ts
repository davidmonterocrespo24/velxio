/**
 * ownOutputs: the nets of a board that one of its own analog outputs (a DAC)
 * holds at its own voltage, whatever that is.
 *
 * The sketch that checks a DAC wires it to an ADC pad and converts in the line
 * after the write. A solve answers with the voltage the output had when the
 * solve began, a few frames ago, and before the first one that has the output
 * in it, with none. The engine knows the one it has at every conversion, so on
 * such a net the pad is left to it (connectAnalogInputsToMcu).
 *
 * There are two kinds:
 *  - one with nothing on it but pads of the board, none of them a digital
 *    output. The wires say so, and it holds from the first line of setup();
 *  - one with more on it that takes no current from the output, a meter or
 *    the input of a chip, by the last solve.
 * Where something loads the output its voltage is the solve's to say.
 */
import { boardPinToNumber } from '../../utils/boardPinMapping';
import { isBreadboard } from '../../utils/breadboardNets';
import { isJunction } from '../../utils/junction';
import type { BoardKind } from '../../types/board';
import type { PinManager } from '../PinManager';
import { boardPinGroupFor } from './boardPinGroups';
import { dacUnloaded } from './dacOutput';
import { sanitizeSpiceId } from './NetlistBuilder';

/** What a simulator whose chip has a DAC offers. */
export interface AnalogOutputs {
  pinManager?: PinManager;
  /** The pins the chip can have an analog output on. */
  analogOutputs?: readonly number[];
  /**
   * From now on, and until it is given a voltage or cleared, a conversion on
   * the ADC pad `pin` reads what the pad `output` of the chip is at by then.
   */
  followAnalogOutput?(pin: number, output: number): boolean;
}

/** Those nets of `board`, each with the pin of its output. */
export function ownOutputs(
  board: { id: string; boardKind: BoardKind },
  { pinManager, analogOutputs }: AnalogOutputs,
  solve: { pinNetMap: ReadonlyMap<string, string>; branchCurrents: Readonly<Record<string, number>> },
  components: ReadonlyArray<{ id: string; metadataId: string }>,
): Map<string, number> {
  const held = new Map<string, number>();
  if (!analogOutputs?.length || !pinManager) return held;
  const { pinDrive } = boardPinGroupFor(board.boardKind);
  const wiring = new Set(
    components.filter((c) => isBreadboard(c.metadataId) || isJunction(c.metadataId)).map((c) => c.id),
  );
  /** The nets with something else on them than the board's inputs and analog outputs. */
  const shared = new Set<string>();
  for (const [pad, net] of solve.pinNetMap) {
    const colon = pad.indexOf(':');
    const owner = pad.slice(0, colon);
    if (owner !== board.id) {
      if (!wiring.has(owner)) shared.add(net);
      continue;
    }
    const pinName = pad.slice(colon + 1);
    const pin = boardPinToNumber(board.boardKind, pinName);
    if (pin === null || pin < 0 || pinManager.getPinDirection(pin) === 1) {
      shared.add(net);
      continue;
    }
    if (!analogOutputs.includes(pin)) continue;
    const output = pinManager.getPinVolts(pin);
    const amps = solve.branchCurrents[`v_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`.toLowerCase()];
    // No current is no answer: that solve did not have the output in it.
    const free = output !== null && amps !== undefined && dacUnloaded(amps, pinDrive?.dac, output.buffered);
    if (free || !held.has(net)) held.set(net, pin);
    if (free) shared.delete(net);
  }
  for (const net of shared) held.delete(net);
  return held;
}
