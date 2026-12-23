/**
 * connectResetPinsToMcu: a board stays in reset while the circuit has its
 * reset pin LOW, and its program starts when the circuit lets go (a system
 * reset: RM0008 7.1.1, velxio/velxio-prod#362).
 *
 * The pin is no GPIO, so connectDigitalInputsToMcu passes over its pads. A
 * board names them with their pull-up (BoardPinGroup.reset), the netlist stamps
 * the pull-up, and the level of the net goes to the simulator's `setResetPin`,
 * which keeps it between two runs: a chip held LOW from before Run does not
 * start. A simulator without one has its reset pad drawn and nothing behind it.
 *
 * Another board's sketch can take the line LOW and back in one frame, all of it
 * before the solve that follows. That is one of the states of the solve's
 * window, and a reset all the same.
 */
import { getBoardSimulator, useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore, type SolveWindow } from '../../store/useElectricalStore';
import { boardInputSwitch } from '../LogicFamilies';
import { boardPinGroupFor } from './boardPinGroups';

export function connectResetPinsToMcu(): () => void {
  // The level each simulator was last told, HIGH until then.
  const told = new WeakMap<object, boolean>();

  /** `window` is that of a solve not seen before. */
  function follow(window?: SolveWindow) {
    const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
    for (const board of useSimulatorStore.getState().boards) {
      const { reset } = boardPinGroupFor(board.boardKind);
      const sim = getBoardSimulator(board.id) as { setResetPin?: (level: boolean) => void } | null;
      if (!reset || !sim?.setResetPin) continue;
      const wired = reset.pins.find((pin) => pinNetMap.has(`${board.id}:${pin}`));
      const net = wired && pinNetMap.get(`${board.id}:${wired}`);
      // It switches at the levels of the board's other pins: 0.8 V and 2 V on
      // an STM32 (DS5319 table 39). Between the two, or with no voltage for its
      // net, it is as it was; with no wire on it, its pull-up has it.
      const { rise, fall } = boardInputSwitch(board.boardKind);
      // Ground is the deck's reference: a solve has no voltage for it.
      const volts = !net ? rise : net === '0' ? 0 : nodeVoltages[net];
      const was = told.get(sim) ?? true;
      const is = volts >= rise || (was && !(volts <= fall));
      const dipped = !!net && !!window?.states.some((state) => state.nodeVoltages[net] <= fall);
      if (was && (dipped || !is)) sim.setResetPin(false);
      if (is && (dipped || !was)) sim.setResetPin(true);
      told.set(sim, is);
    }
  }

  const unsubResult = useElectricalStore.subscribe((state, prev) => {
    if (state.window !== prev.window) follow(state.window);
    else if (state.nodeVoltages !== prev.nodeVoltages) follow();
  });
  // A board can get a new simulator with the circuit as it was.
  const unsubBoards = useSimulatorStore.subscribe((state, prev) => {
    if (state.boards !== prev.boards) follow();
  });
  follow();
  return () => {
    unsubResult();
    unsubBoards();
  };
}
