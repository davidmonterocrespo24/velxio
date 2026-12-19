/**
 * outputStage: a CMOS logic output as the silicon has it.
 *
 * A gate's output (the logic gate parts and the 74HC packages) and a chip's
 * driven pad (a custom chip, a chip-backed part such as the 74HC595) used to
 * be an ideal voltage source on the pin. An LED with no series resistor on
 * one drew whatever the diode law gave: a saved project had segment A of a
 * 7-segment display carrying 527 mA from a 74HC output, and the Circuit check
 * named that figure. A real output is a pair of MOSFETs: near its level it is
 * a resistance.
 *
 * The resistance. TI SN74HC00 (SCLS181H, 6.5, typical at 25 C): VOH 4.3 V
 * at -4 mA from VCC 4.5 V and 5.8 V at -5.2 mA from 6 V, 50 and 38 ohm. The
 * output sinks a little harder (VOL 0.17 V at 4 mA from 4.5 V, 42 ohm); the
 * source side is taken for both ways, being what an LED to ground meets. A
 * MOSFET's resistance goes as 1 / (VCC - VT); with VT = 1 V the two points
 * give 44 and 48 ohm at 5 V, so 45 ohm at 5 V, 78 at 3.3 V. A bus-driver
 * output (TI SN74HC595 QA-QH: VOH 4.3 V at -6 mA from 4.5 V, 33 ohm) is
 * 30 ohm at 5 V.
 *
 * Why it is a resistance and no more. Pulled far from its level a MOSFET
 * saturates, so past its 25 mA rating a real output gives less than this one:
 * a red LED with no resistor on a 5 V output carries about 64 mA here, and a
 * dead short 111 mA. The first version had that limit, a behavioural current
 * of Isat tanh(dV / (Isat R)), and it broke circuits that solved: saturated,
 * it has no slope, and a pin that only feeds other gates' inputs has nothing
 * else to hold it, so on a clock's edge Newton's method had no next step. Of
 * 160 random circuits of two to ten gates on a square generator it stopped 69
 * at their first edge; this one stops none, nor did the ideal source (review
 * of 2026-12-12). What it gives up is the figure of an output already over
 * its rating, which the Circuit check names either way.
 *
 * Written as the card `R_<id>_ro`. The passes that read a deck's resistors
 * know it (the start-up's time constants, the walk for floating nets), and on
 * a feedback loop it is what lets .nodeset place a latch in a state
 * (componentToSpice, gateOutput). Where the part's supply is a node of the
 * circuit (a 74HC package with its VCC pin wired) the card is the figure at
 * the nominal supply and `B_<id>_rsup` carries the difference at the supply
 * the circuit solves to: a conductance that follows the supply, so a package
 * on 3.3 V drives as one, and one with no supply next to nothing (3.6 kohm).
 *
 * The current comes from the logic level's source, which sits on node 0, and
 * not from the part's VCC pin: a supply that powers the package does not see
 * what its outputs deliver.
 */

/** An output's strength. */
export interface LogicOutputDrive {
  /** Its resistance near its level with VCC = 5 V, ohms. */
  ohmsAt5V: number;
}

/** A 74HC standard output (TI SN74HC00): 45 ohm at 5 V. */
export const HC_STANDARD_OUTPUT: LogicOutputDrive = { ohmsAt5V: 45 };

/** A 74HC bus-driver output (TI SN74HC595 QA-QH): 30 ohm at 5 V. */
export const HC_BUS_OUTPUT: LogicOutputDrive = { ohmsAt5V: 30 };

/** The threshold of the output transistors, volts: the supply below which they drive nothing. */
const OUTPUT_VT = 1;

/** The overdrive left to an unpowered part, volts, so its resistance stays finite (3600 ohm). */
const MIN_OVERDRIVE = 0.05;

/** A figure for a card at 6 significant digits. */
function num(v: number): string {
  return String(Number(v.toPrecision(6)));
}

/** The stage's resistance at a supply of `vcc` volts, ohms. */
export function outputStageOhms(drive: LogicOutputDrive, vcc: number): number {
  return (drive.ohmsAt5V * (5 - OUTPUT_VT)) / Math.max(vcc - OUTPUT_VT, MIN_OVERDRIVE);
}

/**
 * The cards of an output stage from the logic level on node `inner`
 * (`<id>_yi` for a gate, `<id>_o` for a chip's pad) to the pin's net `pin`.
 * `supply` is the part's supply: a number, or an expression of the circuit's
 * nodes (a package's `V(vcc)-V(gnd)`); `nominal` the volts the resistance
 * card is written for when it is an expression.
 */
export function outputStageCards(
  id: string,
  inner: string,
  pin: string,
  supply: number | string,
  nominal: number,
  drive: LogicOutputDrive = HC_STANDARD_OUTPUT,
): string[] {
  const ohms = num(outputStageOhms(drive, typeof supply === 'number' ? supply : nominal));
  const card = `R_${id}_ro ${inner} ${pin} ${ohms}`;
  if (typeof supply === 'number') return [card];
  // 1 / R = overdrive / (R5 (5 - VT)), less the card's own.
  const siemens = `max(${supply}-${OUTPUT_VT},${MIN_OVERDRIVE})/${num(drive.ohmsAt5V * (5 - OUTPUT_VT))}`;
  return [card, `B_${id}_rsup ${inner} ${pin} I = (V(${inner})-V(${pin}))*(${siemens} - ${num(1 / Number(ohms))})`];
}

/**
 * The inner node and the pin of an output stage's resistance, or null for any
 * other line. The Circuit check reads a logic output as the source it holds
 * its pin with (circuitVerifier, parseSourceCards). The inner node carries
 * the card's own name, so a resistor a person called "ro" is not taken for
 * one.
 */
export function outputStageNodes(line: string): [string, string] | null {
  const m = /^R_(\S+)_ro\s+(\1_(?:yi|o))\s+(\S+)\s/i.exec(line.trim());
  return m ? [m[2]!, m[3]!] : null;
}
