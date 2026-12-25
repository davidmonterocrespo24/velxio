/**
 * dacOutput: the output of a chip's DAC as the deck has it, between the
 * converter's source and the pin (PinDrive.dac has the chip's figures).
 *
 * With the output buffer on, the pin is held at the converter's voltage while
 * the buffer's last stage can carry the load, and follows that stage's
 * resistance to the rail from there on. As one resistor the two cannot be had
 * together: small enough for the 10 kOhm divider that reads the right voltage
 * on a bench, it lights an LED no such output can light, and at what the stage
 * is it takes 3 % off the divider. So the deck has the small one, and beside
 * it what the stage cannot give of the current that one would carry.
 *
 * Both pieces are lines and one of the two always has a slope, so an operating
 * point is as easy to find as with the resistor alone. A stage that limits its
 * current outright has none past the limit, and broke decks (outputStage.ts).
 */
import type { DacDrive } from './boardPinGroups';

/**
 * What the feedback leaves of the buffer's own impedance, ohms: "almost zero"
 * (AN4566 1.1). At the smallest load an STM32's buffer is specified with it
 * takes less than one step of 12 bits.
 */
const BUFFERED_OHMS = 1;

/** What an output nothing loads may be off its converter's voltage by, V: one step of 12 bits. */
const FREE_WITHIN_V = 8e-4;

/** What the converter is behind with its buffer off, on a chip that can turn it off. */
const bareOhms = (dac: DacDrive | undefined, buffered: boolean): number | undefined =>
  buffered ? undefined : dac?.bareOhms;

/**
 * The cards from the converter's source on node `pad` to the pin's net. `vcc`
 * is the supply of the buffer's last stage. One whose figures are not known
 * (`dac` undefined) carries any load.
 */
export function dacOutputCards(
  id: string,
  pad: string,
  net: string,
  vcc: number,
  dac: DacDrive | undefined,
  buffered: boolean,
): string[] {
  const bare = bareOhms(dac, buffered);
  const ohms = bare ?? BUFFERED_OHMS;
  const cards = [`R_${id}_out ${pad} ${net} ${ohms}`];
  if (!dac || bare !== undefined) return cards;
  const held = `(V(${pad})-V(${net}))/${ohms}`;
  const most = `(${vcc}-V(${net}))/${dac.stageOhms}`;
  const least = `(0-V(${net}))/${dac.stageOhms}`;
  cards.push(
    `B_${id}_stage ${pad} ${net} I = min(0, ${most} - ${held}) + max(0, ${least} - ${held})`,
  );
  return cards;
}

/**
 * Whether the pin is at the converter's voltage wherever that goes: what it
 * gives now, `amps`, would not take it off that anywhere up to the rails.
 */
export function dacUnloaded(amps: number, dac: DacDrive | undefined, buffered: boolean): boolean {
  const ohms = bareOhms(dac, buffered) ?? dac?.stageOhms ?? BUFFERED_OHMS;
  return Math.abs(amps) * ohms <= FREE_WITHIN_V;
}

/**
 * The volts a buffered output is at while it gives `amps` (negative: takes
 * them), for a converter at `volts`: those, or as close to a rail as its last
 * stage gets it.
 */
export function dacPinVolts(volts: number, amps: number, vcc: number, dac: DacDrive): number {
  return Math.max(Math.min(volts, vcc - amps * dac.stageOhms), -amps * dac.stageOhms);
}
