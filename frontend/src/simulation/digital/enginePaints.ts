/**
 * Whose the LEDs and the displays of the canvas are.
 *
 * A canvas with no board whose parts are all the digital gate engine's
 * (isAllDigital) is evaluated by that engine, and its controller paints the
 * LEDs and the 7-segment displays (digitalGateController). No solve runs for
 * such a canvas, so a part's own logic has nothing to read there, and what an
 * LED wrote from nothing was "dark". It used to write it all the same, each time the electrical store
 * published: a solve asked for before the canvas was the engine's (at the
 * editor's mount, or between two writes of a project's load) runs on it a
 * second or so after the engine has painted, and every LED the engine had
 * lit went dark until a switch was flipped. An LED on Qbar, lit at
 * power-up, was dark from the moment its project opened.
 *
 * With a board on the canvas the LEDs stay their own: there a pin lights
 * them, and the engine knows no pin.
 */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { digitalGatesEnabled, isAllDigital } from './digitalGateEngine';

let askedFor: unknown = null;
let askedBoardless = false;
let answer = false;

/** True while the digital gate engine is the one that paints the LEDs and
 *  the displays. */
export function digitalEnginePaints(): boolean {
  const { components, boards } = useSimulatorStore.getState();
  const boardless = boards.length === 0;
  // The store replaces `components` on every edit: the same array is the
  // same canvas, and an LED or a display asks at every publish.
  if (components !== askedFor || boardless !== askedBoardless) {
    askedFor = components;
    askedBoardless = boardless;
    answer = boardless && digitalGatesEnabled() && isAllDigital(components as never[], true);
  }
  return answer;
}
