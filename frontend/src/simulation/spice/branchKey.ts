/**
 * The key a solve publishes a voltage source's current under.
 *
 * ngspice folds every name to lower case, and both the live service
 * (CircuitSimulationService) and the Run check (circuitVerifier) store the
 * currents exactly as ngspice returns them. A reader that builds the name
 * from a part's id has to fold it the same way. Before, a project whose ids
 * were `D1`, `A1` or `V1` (every project of the book) lit no LED, read no
 * ammeter and passed the current checks unseen (velxio/velxio-prod#244).
 */
export function branchKey(sourceName: string): string {
  return sourceName.toLowerCase();
}

/** The current of a part's 0 V sense source, `V_<id>_sense` (LED, ammeter). */
export function senseBranchKey(componentId: string): string {
  return branchKey(`v_${componentId}_sense`);
}
