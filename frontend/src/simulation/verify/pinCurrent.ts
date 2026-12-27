/**
 * The current each driven pin of a board carries, against what its chip
 * allows (velxio/velxio-prod#140).
 *
 * A board pin that drives a load is its source behind the pin's output
 * impedance (NetlistBuilder, BoardPinGroup.pinDrive), so the solved branch
 * current of `V_<board>_<pin>` is the pin's current. Nothing read it: pin 13
 * HIGH into 120 ohm drew 41.7 mA from an ideal pin, above the ATmega328P's
 * 40 mA absolute maximum, and a pin driven HIGH into GND got no source at all.
 * A chip's datasheet gives three limits (ATmega328P section 28.1/28.2):
 *   - the current the output levels are specified at (20 mA): above it the
 *     pin is not guaranteed to hold its level, a warning;
 *   - the absolute maximum per I/O pin (40 mA): above it the pin can be
 *     damaged, an error;
 *   - the absolute maximum through the VCC and GND pins (200 mA): the sum of
 *     the pins sourcing current, and of those sinking it, an error.
 * An STM32's gives more (PinDrive): a second current, with relaxed levels,
 * three pins that carry less than the rest, and on some chips a limit for
 * all the I/O pins together (velxio/velxio-prod#364).
 *
 * A pin that a DAC holds counts in the sum, but the two limits of a pin are not
 * for it. Its output is an amplifier's, and the data sheet gives the least load
 * it is specified with (DacDrive), far lighter than what a digital output
 * carries: past it the voltage is off.
 *
 * Pure: the run's monitor (parts/runtimeBurnout) feeds it each solve. The
 * pre-flight does not, because it forces every wired pin HIGH and an input
 * closed to GND through a switch would read as a short.
 */
import { boardInputSwitch } from '../LogicFamilies';
import type { PinVolts } from '../PinManager';
import { boardPinGroupFor, dacDriveOf, type DacDrive } from '../spice/boardPinGroups';
import { dacPinVolts } from '../spice/dacOutput';
import { sanitizeSpiceId } from '../spice/NetlistBuilder';
import { boardPinToNumber } from '../../utils/boardPinMapping';
import type { BoardKind } from '../../types/board';

export interface PinCurrentFinding {
  boardId: string;
  /** The pin, or undefined for what all the pins carry together. */
  pinName?: string;
  /** The current, A: positive out of the pin (sourcing), negative into it (sinking). */
  amps: number;
  severity: 'warning' | 'error';
  message: string;
}

const mA = (a: number) => `${(Math.abs(a) * 1000).toFixed(1)} mA`;

/** What is wrong with the current of a pin that a DAC holds at `output`. */
function dacWarning(amps: number, output: PinVolts, vcc: number, dac: DacDrive): string | null {
  const mostA = vcc / dac.minLoadOhms;
  if (Math.abs(amps) <= mostA) return null;
  const [at, wanted] = [dacPinVolts(output.volts, amps, vcc, dac), output.volts].map((v) =>
    v.toFixed(2),
  );
  return (
    `, more than the ${mA(mostA)} the ${dac.chip}'s DAC is specified for, a load of ${dac.minLoadOhms} ohms or ` +
    `more. The DAC puts an analog voltage on this pin and is far weaker than a digital output: ` +
    (at === wanted
      ? `the ${wanted} V may be off. `
      : `the pin is at about ${at} V, not at ${wanted} V. `) +
    `Drive the load through a transistor or an op-amp, or use a pin without a DAC, where analogWrite() makes PWM.`
  );
}

/**
 * What the solved currents of the boards' driven pins break.
 *
 * `branchCurrents` is keyed by lower-case source name, the shape the solver
 * publishes; SPICE counts a branch current into the source's + node, so a pin
 * that sources current into its load reads negative. `dacAt` says what an
 * analog output of the board puts on a pin (PinManager.getPinVolts).
 */
export function pinCurrentFindings(
  boards: ReadonlyArray<{ id: string; boardKind: string }>,
  branchCurrents: Readonly<Record<string, number>>,
  pinNetMap: ReadonlyMap<string, string>,
  dacAt: (boardId: string, pin: number) => PinVolts | null = () => null,
): PinCurrentFinding[] {
  const out: PinCurrentFinding[] = [];
  for (const board of boards) {
    const group = boardPinGroupFor(board.boardKind as BoardKind);
    const { pinDrive: drive, vcc } = group;
    const dac = dacDriveOf(group);
    if (!drive && !dac) continue;
    const reads = boardInputSwitch(board.boardKind);
    const prefix = `${board.id}:`;
    // A chip pin the board brings out on two pads ('PA5' and 'PA5.1') is a
    // source on each in the netlist: the pin carries their sum.
    const pins = new Map<string, { pinName: string; gpio: number | null; amps: number }>();
    for (const key of pinNetMap.keys()) {
      if (!key.startsWith(prefix)) continue;
      const pinName = key.slice(prefix.length);
      const branch = branchCurrents[`v_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`.toLowerCase()];
      if (branch === undefined || !Number.isFinite(branch)) continue;
      const gpio = boardPinToNumber(board.boardKind, pinName);
      const id = gpio !== null && gpio >= 0 ? String(gpio) : pinName;
      const pin = pins.get(id);
      if (pin) pin.amps -= branch;
      else pins.set(id, { pinName, gpio, amps: -branch });
    }
    let sourced = 0;
    let sunk = 0;
    for (const { pinName, gpio, amps } of pins.values()) {
      if (amps > 0) sourced += amps;
      else sunk -= amps;
      const carries = `Pin ${pinName} of ${board.id} is ${amps > 0 ? 'sourcing' : 'sinking'} ${mA(amps)}`;
      const finding = { boardId: board.id, pinName, amps };
      const output = gpio === null ? null : dacAt(board.id, gpio);
      if (output) {
        const warning = dac && dacWarning(amps, output, vcc, dac);
        if (warning) out.push({ ...finding, severity: 'warning', message: carries + warning });
        continue;
      }
      if (!drive) continue;
      const size = Math.abs(amps);
      const weak = gpio !== null && drive.weakPins?.gpios.includes(gpio) ? drive.weakPins : undefined;
      if (size <= (weak?.maxA ?? drive.ratedA)) continue;
      if (size > drive.absMaxA) {
        out.push({
          ...finding,
          severity: 'error',
          message:
            `${carries}, above the ${drive.chip}'s ${mA(drive.absMaxA)} absolute maximum per I/O pin: on a ` +
            `real board the pin can be damaged. Add a series resistor, or drive the load through a transistor.`,
        });
      } else if (weak) {
        out.push({
          ...finding,
          severity: 'warning',
          message:
            `${carries}, above the ${mA(weak.maxA)} the ${drive.chip} allows on ${weak.names}: it feeds them ` +
            `through its power switch, and they are not made to drive an LED. Use another pin, or drive the ` +
            `load through a transistor.`,
        });
      } else {
        const drop = size * drive.ohms;
        const level = amps > 0 ? vcc - drop : drop;
        const relaxed = drive.relaxedA !== undefined && size <= drive.relaxedA ? drive.relaxedA : undefined;
        const misread = amps > 0 ? level < reads.rise : level > reads.fall;
        out.push({
          ...finding,
          severity: 'warning',
          message:
            `${carries}, more than the ${mA(drive.ratedA)} the ${drive.chip}'s output levels are specified at: ` +
            `the pin ${amps > 0 ? 'sags' : 'rises'} to about ${level.toFixed(2)} V (its output resistance is about ` +
            `${drive.ohms} ohms)` +
            (relaxed === undefined ? ` and runs above its rated current. ` : `. The chip allows up to ${mA(relaxed)}. `) +
            (misread ? `An input on the same net may no longer read it as ${amps > 0 ? 'HIGH' : 'LOW'}. ` : '') +
            `A larger series resistor keeps it below ${mA(drive.ratedA)}; a motor or a relay needs a ` +
            `transistor or a driver.`,
        });
      }
    }
    if (!drive) continue;
    const totalMaxA = drive.ioMaxA ?? drive.supplyMaxA;
    for (const [total, way, rail] of [
      [sourced, 'sourcing', 'supply'],
      [sunk, 'sinking', 'ground'],
    ] as const) {
      if (total <= totalMaxA) continue;
      out.push({
        boardId: board.id,
        amps: way === 'sourcing' ? total : -total,
        severity: 'error',
        message:
          `The pins of ${board.id} are ${way} ${mA(total)} in total, above the ${mA(totalMaxA)} the ` +
          `${drive.chip}'s ${drive.ioMaxA === undefined ? `${rail} pins` : 'I/O pins together'} may carry. ` +
          `Drive some of the loads through transistors.`,
      });
    }
  }
  return out;
}
