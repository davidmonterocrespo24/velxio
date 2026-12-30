/**
 * supplyCuts - a board whose program can switch off what feeds some of its supply pads. No board of this
 * repository has one: a private build answers for its own (setSupplyCuts), and without an answer every pad
 * gives what it gives. Leaf module.
 *
 * The circuit that runs is solved without the pads that give nothing and without the parts that have no
 * supply because of them (CircuitSimulationService, connectReadBack), and such a part is on no bus
 * (BusRegistry). The check before a run asks nobody: there a supply pad is one that the program switches on.
 *
 * Who answers says when the answer is another, as after any change that the canvas does not show:
 * partCircuitChanged() for the parts, busRegistry.netlistChanged() for the buses.
 */
export interface SupplyCuts {
  /** The supply pads of a board that give nothing at the moment, by name. */
  deadPads(boardId: string): readonly string[];
  /** A part has no supply because of them. */
  isDark(componentId: string): boolean;
}

const NONE: SupplyCuts = { deadPads: () => [], isDark: () => false };

let cuts = NONE;

export function setSupplyCuts(answers: SupplyCuts | null): void {
  cuts = answers ?? NONE;
}

export const deadPadsOf = (boardId: string): readonly string[] => cuts.deadPads(boardId);
export const isDark = (componentId: string): boolean => cuts.isDark(componentId);
