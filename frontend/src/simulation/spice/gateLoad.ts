/**
 * gateLoad — the input a logic gate on a feedback loop drives.
 *
 * Two gates wired into each other (an SR latch of two NANDs) are a loop of
 * B sources with no time in it: each output is the other's input at once. A
 * transient across edges that reach the loop together could then find no
 * next step, and ngspice gave up: the latch of velxio/velxio-prod#251 (S̄ from
 * a NAND of G1 and NOT G2, R̄ from an OR of the two, G1 at 50 Hz and G2 at
 * 100 Hz) stopped at 20 ms of 80 with "Timestep too small ... trouble with
 * node n2_yi". Slower generator edges did not help; a few picofarads on the
 * loop's nets did. A real gate's output always drives one: the input of the
 * gate it feeds (TI SN74HC00: Ci 3 pF typical). componentToSpice puts that
 * load on every net of a loop (gateOutput).
 *
 * Behind the gate's output stage (45 ohm at 5 V, outputStage.ts) it settles
 * in under a nanosecond (5 tau is 0.7 ns), so it is no time constant to wait
 * for: a step carries it as an initial condition (the latch starts where it
 * was) but never runs one for it, and the start-up of a
 * periodic deck does not count it (settleTime). This is how those passes
 * know the card: `Cin_<gate>`, the one capacitor card not named
 * `C_<part>`, so no part's capacitor is taken for it (a common-emitter
 * stage's input coupling capacitor is `C_cin`).
 */

/** The load's capacitance: a 74HC input's (TI SN74HC00, Ci typical). */
export const GATE_LOAD_FARADS = '3p';

/** The input load card of gate `id` on net `net`. */
export function gateLoadCard(id: string, net: string): string {
  return `Cin_${id} ${net} 0 ${GATE_LOAD_FARADS}`;
}

/** True for the name of a gate's input load card. */
export function isGateLoadCard(name: string): boolean {
  return /^cin_/i.test(name);
}
