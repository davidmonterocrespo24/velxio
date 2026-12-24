/**
 * Per-board pin classification: which pin names should be canonicalized
 * to the ground net ("0"), the Vcc rail, or a per-voltage aux rail, plus
 * the default supply voltage.
 *
 * Extend this table as new boards are added.
 */
import type { BoardKind } from '../../types/board';
import { getProBoard } from '../../lib/proBoardRegistry';
import { FAMILIES } from '../LogicFamilies';

export interface BoardPinGroup {
  /**
   * The board's logic supply (V): what its pins drive HIGH and its internal
   * pull-ups go to. A board that takes 5 V in and runs its pins at 3.3 V (an
   * ESP32, a Raspberry Pi) is 3.3 V here, with its 5 V pads in `aux`.
   */
  vcc: number;
  /** Pin names treated as ground. */
  gnd: string[];
  /** Pin names treated as the Vcc rail. */
  vcc_pins: string[];
  /**
   * Supply pins that sit at a DIFFERENT voltage than the main rail — the
   * VIN / 5V pins of a 3.3 V board, or the 3.3 V pin of a 5 V Arduino.
   * They get their own per-voltage net (`aux_rail_5` / `aux_rail_3v3`)
   * driven at `volts`, instead of collapsing onto `vcc_rail` and being
   * clamped to the board's logic voltage.
   */
  aux?: { volts: number; pins: string[] };
  /**
   * Supply pins where the board, or a bare chip, takes its power in rather
   * than gives it out, with the range of voltages it runs from: a bare
   * chip's VCC, the 5 V pin a board's 3.3 V regulator is fed from. The
   * netlist puts one that is on a rail there on another board's supply where
   * that feeds it, and holds it on its rail otherwise, a battery or a bench
   * supply on it too (the simulated MCU runs at the rail's voltage); the
   * circuit check reads this to say what a supply wired there does on
   * hardware, and where to wire one that is on another pin. Every other
   * supply pin is the output of the board's own regulator or USB supply. A
   * 3.3 V board's VIN / 5V (an `aux` rail above `vcc`) is an input by that
   * alone and needs no entry, unless the board takes its power in elsewhere:
   * a Nucleo's 5V pad is an output, and its inputs, VIN and E5V, are on no
   * rail.
   */
  powerInputs?: Record<string, PowerInputRange>;
  /**
   * Pins that load their net to ground inside the chip, pin name -> ohms: an
   * ADC's external reference input (an ATmega's AREF, 32 kOhm). The netlist
   * stamps the load on a wired pin; the pin is not a supply pin.
   */
  pinLoads?: Record<string, number>;
  /**
   * The output pins' driver (velxio/velxio-prod#140): the netlist puts each
   * driven pin's source behind `ohms`, and the run checks the pins' currents
   * against the chip's ratings (simulation/verify/pinCurrent.ts). Absent, a
   * pin is an ideal source and nothing checks it: the boards whose datasheet
   * figures this table does not carry yet.
   */
  pinDrive?: PinDrive;
  /** The chip's analog outputs, on a board with no `pinDrive` to carry them (dacDriveOf). */
  dac?: DacDrive;
  /**
   * What a GPIO pad takes at most: the datasheet's absolute maximum for an
   * I/O pin (VCC + 0.5 V on an ATmega or an ATtiny, IOVDD + 0.5 V on the
   * RP2040), with the chip and the rule the circuit check's warning names
   * when the circuit puts more on a GPIO (verify/gpioOverVoltage). An
   * Espressif chip needs no entry (VDD + 0.3 V, from its family). Absent
   * otherwise, nothing is checked: an STM32's 5 V-tolerant (FT) pads sit
   * beside pads that are not, and telling them apart takes per-pin data.
   */
  gpioMax?: GpioPadMax;
  /** The chip's reset pin, on a board whose simulator can be held in reset. */
  reset?: ResetPin;
}

/**
 * The reset pin of a board's chip, active LOW. The netlist stamps its pull-up
 * on a wired pad, and the simulator is told the level the circuit gives it
 * (connectResetPinsToMcu). A board that names none has its reset pad drawn and
 * nothing behind it.
 */
export interface ResetPin {
  /** The pads that bring it out: one line of the board. */
  pins: string[];
  /** What holds it HIGH with nothing wired, ohms to the logic supply: the chip's pull-up, beside the board's resistor where it has one. */
  pullUpOhms: number;
}

/** A board's output pins as their datasheet gives them. */
export interface PinDrive {
  /** Series output impedance of one pin, ohms. */
  ohms: number;
  /** The current a pin's output levels are specified at, A: above it, a warning. */
  ratedA: number;
  /**
   * The current a pin may carry with those levels relaxed, A, where the
   * datasheet gives one above `ratedA` (an STM32's 20 mA over its 8): up to
   * it the warning says that the level sags, not that the pin is overloaded.
   */
  relaxedA?: number;
  /** Absolute maximum DC current of one I/O pin, A: above it, an error. */
  absMaxA: number;
  /** Absolute maximum current through the chip's supply and ground pins, A: the pins' total each way. */
  supplyMaxA: number;
  /**
   * Absolute maximum of all the I/O pins together, A, each way, where the
   * datasheet gives one below `supplyMaxA` (an STM32F411's 120 mA of 160):
   * the pins' total is held to it instead.
   */
  ioMaxA?: number;
  /** The pins that carry less than the rest: their GPIO numbers, their names and their limit, A. */
  weakPins?: { gpios: readonly number[]; names: string; maxA: number };
  /** The chip's analog outputs, where it has a DAC (dacDriveOf). */
  dac?: DacDrive;
  /** The chip, for the messages. */
  chip: string;
}

/**
 * The outputs of a chip's DAC as its datasheet gives them. The output buffer
 * is an amplifier: it holds the pin at the converter's voltage, with next to
 * no impedance of its own, for as long as its last stage can carry the load,
 * and comes no closer to a rail than what the load draws leaves in that stage.
 */
export interface DacDrive {
  /** The least load the buffer is specified with, ohms: under it, a warning. */
  minLoadOhms: number;
  /** The buffer's last stage, ohms to either rail. */
  stageOhms: number;
  /** The output's impedance with the buffer off, ohms, where the program can turn it off. */
  bareOhms?: number;
  /** The chip, for the messages. */
  chip: string;
}

/**
 * What the analog outputs of a board's chip can carry. Undefined for a chip
 * with none, and for one whose data sheet does not say: its output is then an
 * ideal source, as a pin with no `pinDrive` is.
 */
export function dacDriveOf({ dac, pinDrive }: BoardPinGroup): DacDrive | undefined {
  return dac ?? pinDrive?.dac;
}

/**
 * ATmega328P and ATmega2560 at 5 V. Absolute maximum ratings: 40 mA per I/O
 * pin and 200 mA through the VCC and GND pins (ATmega328P datasheet 7810D
 * section 28.1, ATmega2560 section 31.1); the DC characteristics are
 * specified at 20 mA (VOH >= 4.1 V, VOL <= 0.8 V, section 28.2). A pin sags
 * about 0.5 V at 20 mA (DS40002061B Figure 31-355), about 25 ohms, the AVR
 * family's output impedance in LogicFamilies.
 */
const atmegaDrive = (chip: string): PinDrive => ({
  // Read when used, not when this table is built: LogicFamilies reads this
  // module's boardPinGroupFor, so either can be imported first.
  get ohms() {
    return FAMILIES.AVR_HC.output_impedance_ohm;
  },
  ratedA: 0.02,
  absMaxA: 0.04,
  supplyMaxA: 0.2,
  chip,
});

/** PC13, PC14 and PC15 (port * 16 + pin) of an STM32: up to 3 mA. */
const STM32_WEAK_PINS: PinDrive['weakPins'] = { gpios: [45, 46, 47], names: 'PC13, PC14 and PC15', maxA: 0.003 };

/**
 * An STM32's output pins at 3.3 V. The datasheets of these chips agree on a
 * pin ("Output driving current" and "Output voltage characteristics"):
 *   - 8 mA with VOL <= 0.4 V and VOH >= VDD - 0.4 V, so 50 ohms: the worst
 *     they allow, with no curve to read a typical part from;
 *   - 20 mA with those levels relaxed to 1.3 V;
 *   - 25 mA absolute maximum;
 *   - 3 mA on PC13, PC14 and PC15, which the chip feeds through its power
 *     switch. Their output levels are not given: solved as the other pins.
 * They differ in what the pins may carry together: `supplyMaxA` is the total
 * through VDD or VSS and `ioMaxA` the sum of all the I/O pins, which only
 * some give. The chip's own consumption counts towards the first; the check
 * does not know it and leaves it out.
 */
const stm32Drive = (chip: string, supplyMaxA: number, ioMaxA?: number): PinDrive => ({
  ohms: 50,
  ratedA: 0.008,
  relaxedA: 0.02,
  absMaxA: 0.025,
  supplyMaxA,
  ...(ioMaxA === undefined ? {} : { ioMaxA }),
  weakPins: STM32_WEAK_PINS,
  chip,
});

/**
 * The DAC of an STM32F2 or F4 ("DAC electrical characteristics": DS6329 table
 * 68, DS8626 table 74). Its buffer is specified with a load of 5 kOhm or more,
 * and gets within 0.2 V of either rail there: 0.2 V at (3.3 - 0.2) V / 5 kOhm,
 * 320 ohms, the worst they allow, as for the pins above. AN4566 (1.1) calls
 * its impedance "almost zero thanks to the feedback loop". With the buffer off
 * the converter's own resistors are in the way, 15 kOhm at most and typically
 * 12.5 (AN4566, 2.3).
 */
const stm32Dac = (chip: string): DacDrive => ({
  minLoadOhms: 5_000,
  stageOhms: 320,
  bareOhms: 12_500,
  chip,
});

/** The pin drive of each STM32 a board here or in an overlay carries ("Current characteristics" of its datasheet). */
export const STM32_PIN_DRIVE = {
  /** DS5319, table 7. */
  F103: stm32Drive('STM32F103', 0.15),
  /** DS6329, table 12. */
  F205: { ...stm32Drive('STM32F205', 0.12), dac: stm32Dac('STM32F205') },
  /** DS9716 (F401xB/xC) and DS10086 (F401xD/xE), table 12 of each. */
  F401: stm32Drive('STM32F401', 0.16, 0.12),
  /** DS8626, table 12, for both. */
  F405: { ...stm32Drive('STM32F405', 0.24), dac: stm32Dac('STM32F405') },
  F407: { ...stm32Drive('STM32F407', 0.24), dac: stm32Dac('STM32F407') },
  /** DS10314, table 12. */
  F411: stm32Drive('STM32F411', 0.16, 0.12),
} as const satisfies Record<string, PinDrive>;

/**
 * NRST of an STM32: 40 kOhm inside the chip on all of them, 30 to 50 ("NRST
 * pin characteristics": DS5319 table 39, DS8626 table 51, DS6329 table 49,
 * DS10086 table 57, DS10314 table 56).
 */
export const STM32_RESET: ResetPin = { pins: ['NRST', 'NRST.1'], pullUpOhms: 40_000 };

/** A board's GPIO limit (BoardPinGroup.gpioMax). */
export interface GpioPadMax {
  /** Volts. */
  volts: number;
  /** The chip whose pads these are: "ATmega328P". */
  chip: string;
  /** How its datasheet gives the limit: "VCC + 0.5 V". */
  rule: string;
}

/** An ATmega's or an ATtiny's pins: VCC + 0.5 V on a 5 V board. */
const avrPads = (chip: string): GpioPadMax => ({ volts: 5.5, chip, rule: 'VCC + 0.5 V' });
/** The RP2040's pins: IOVDD + 0.5 V with its IO on 3.3 V; none is 5 V tolerant. */
const RP2040_PADS: GpioPadMax = { volts: 3.8, chip: 'RP2040', rule: 'IOVDD + 0.5 V' };

/** The supply voltages a power input runs from, V (datasheet operating range). */
export interface PowerInputRange {
  min: number;
  max: number;
}

/**
 * SPICE net name for the aux supply rail at a given voltage.
 * 5 → "aux_rail_5", 3.3 → "aux_rail_3v3". Boards sharing a voltage share
 * the net, mirroring how all main supply pins share "vcc_rail".
 */
export function auxRailNetName(volts: number): string {
  return `aux_rail_${String(volts).replace('.', 'v')}`;
}

/**
 * SPICE net of a board's logic supply. The boards at the first one's voltage
 * share "vcc_rail"; any other has its regulator's rail to itself, as on the
 * bench, where two boards share the wires between them and nothing else:
 * "aux_rail_3v3_b2" for a 3.3 V board beside an Uno.
 */
export function logicRailNetName(board: { id: string; vcc: number }, first: { vcc: number } | undefined): string {
  if (!first || board.vcc === first.vcc) return 'vcc_rail';
  return `${auxRailNetName(board.vcc)}_${board.id.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`;
}

/** True if a net name is an aux supply rail (see auxRailNetName). */
export function isAuxRailNet(net: string): boolean {
  return net.startsWith('aux_rail_');
}

/** The volts an aux rail's name spells: "aux_rail_3v3", "aux_rail_3v3_b2" -> 3.3. */
export function auxRailNetVolts(net: string): number | undefined {
  const m = /^aux_rail_(\d+)(?:v(\d+))?(?:_\w+)?$/.exec(net);
  return m ? Number(`${m[1]}.${m[2] ?? 0}`) : undefined;
}

type AllBoardKinds = BoardKind | 'default';

/** The STM32 boards' rails; the chip on each one gives its pins' driver. */
const stm32Group = (pinDrive: PinDrive): BoardPinGroup => ({
  vcc: 3.3,
  // The Discovery's two headers have ten ground pads and five VDD ones; the
  // Olimex's EXT headers and JTAG box twelve grounds and four 3.3 V pads.
  gnd: [
    'GND', 'GND.1', 'GND.2', 'GND.3', 'GND.4', 'GND.5', 'GND.6', 'GND.7', 'GND.8', 'GND.9',
    'GND.10', 'GND.11', 'AGND',
  ],
  // IOREF: the Netduinos' power header carries the 3.3 V rail there too.
  vcc_pins: ['3V3', '3V3.1', '3V3.2', '3V3.3', '3V3.4', 'VBAT', 'VB', 'VDDA', 'IOREF'],
  // The USB 5 V side, which the board's 3.3 V regulator is fed from.
  aux: { volts: 5, pins: ['5V', '5V.1'] },
  pinDrive,
  reset: STM32_RESET,
});

/**
 * A Raspberry Pi: its GPIO header is 3.3 V, the pins, the pulls and the 3V3
 * pads alike, and its 5V pads are the USB supply it runs from.
 */
const RASPBERRY_PI: BoardPinGroup = {
  vcc: 3.3,
  gnd: ['GND'],
  vcc_pins: ['3V3'],
  aux: { volts: 5, pins: ['5V'] },
};

export const BOARD_PIN_GROUPS: Record<AllBoardKinds, BoardPinGroup> = {
  default: { vcc: 5, gnd: ['GND', 'GND.1', 'GND.2'], vcc_pins: ['5V', 'VCC'] },

  // AREF is the ADC's external reference input, not a supply pin: with
  // analogReference(EXTERNAL) the ADC converts against the voltage wired
  // there (connectAnalogInputsToMcu), and the pin loads its net with the
  // reference's 32 kOhm input resistance (ATmega328P datasheet Table 29-15;
  // Arduino's analogReference: "an internal 32K resistor on the AREF pin").
  // It used to sit on the 5 V rail, which pinned a divider or a reference
  // wired there to the ideal 5 V source (velxio/velxio-prod#154).
  // An ATmega's pins take VCC + 0.5 V at most (datasheet, absolute maximum
  // ratings: "Voltage on any Pin except RESET").
  'arduino-uno': {
    vcc: 5,
    gnd: ['GND.1', 'GND.2', 'GND.3', 'GND'],
    // IOREF is the 5 V rail on the power header, for a shield to read.
    vcc_pins: ['5V', 'VCC', 'IOREF'],
    aux: { volts: 3.3, pins: ['3.3V'] },
    pinLoads: { AREF: 32_000 },
    pinDrive: atmegaDrive('ATmega328P'),
    gpioMax: avrPads('ATmega328P'),
  },
  'arduino-nano': {
    vcc: 5,
    gnd: ['GND.1', 'GND.2', 'GND'],
    // 5V.2 is on the ICSP header.
    vcc_pins: ['5V', '5V.2', 'VCC'],
    // The wokwi Nano names its 3.3 V pad '3.3V' (as the Uno does); with only
    // '3V3' listed the pad fell to the VCC fallback and sat at 5 V.
    aux: { volts: 3.3, pins: ['3.3V', '3V3'] },
    pinLoads: { AREF: 32_000 },
    pinDrive: atmegaDrive('ATmega328P'),
    gpioMax: avrPads('ATmega328P'),
  },
  'arduino-mega': {
    vcc: 5,
    gnd: ['GND.1', 'GND.2', 'GND.3', 'GND.4', 'GND'],
    // 5V.1 and 5V.2 head the double row of pins 22 to 53. VCC_PIN_RE knows no
    // numbered pad: one left out here is on no rail and reads 0 V.
    vcc_pins: ['5V', '5V.1', '5V.2', 'VCC', 'IOREF'],
    aux: { volts: 3.3, pins: ['3.3V'] },
    pinLoads: { AREF: 32_000 },
    pinDrive: atmegaDrive('ATmega2560'),
    gpioMax: avrPads('ATmega2560'),
  },
  // A bare chip: VCC is its only supply pin, and the ATtiny85 runs from
  // 2.7 V to 5.5 V (datasheet, operating voltage). Velxio runs it at 5 V.
  attiny85: {
    vcc: 5,
    gnd: ['GND'],
    vcc_pins: ['VCC'],
    powerInputs: { VCC: { min: 2.7, max: 5.5 } },
    gpioMax: avrPads('ATtiny85'),
  },

  // STM32 family — 3.3 V logic. Bluepill silkscreens repeat bare GND/3V3.
  'stm32-bluepill': stm32Group(STM32_PIN_DRIVE.F103),
  'stm32-bluepill-f103cb': stm32Group(STM32_PIN_DRIVE.F103),
  'stm32-blackpill': stm32Group(STM32_PIN_DRIVE.F411),
  'stm32-blackpill-f401': stm32Group(STM32_PIN_DRIVE.F401),
  // A diode follows its 3.3 V regulator, and "the 5V and 3V pins deliver a 5 V
  // or 3 V power supply" (UM1472 rev 9, 7.4): the chip's VDD and VDDA are 3.0 V.
  'stm32-f4-discovery': { ...stm32Group(STM32_PIN_DRIVE.F407), vcc: 3 },
  'stm32-olimex-h405': {
    ...stm32Group(STM32_PIN_DRIVE.F405),
    // R8, 10 kOhm, beside the chip's 40 (STM32-H405 rev. C schematic). TRST
    // (PB4) is a line of its own: the R-T jumper that joins the two is open as
    // the board ships (user's manual, 6.4.2).
    reset: { ...STM32_RESET, pullUpOhms: 8_000 },
  },
  'stm32-netduino-plus2': stm32Group(STM32_PIN_DRIVE.F405),
  'stm32-netduino2': stm32Group(STM32_PIN_DRIVE.F205),

  // ADC_VREF is the ADC reference, the 3.3 V supply through a filter.
  // The RP2040's pins take IOVDD + 0.5 V at most (datasheet, absolute
  // maximum ratings): none is 5 V tolerant.
  'raspberry-pi-pico': {
    vcc: 3.3,
    gnd: ['GND.1', 'GND.2', 'GND.3', 'GND'],
    vcc_pins: ['3V3', 'ADC_VREF'],
    aux: { volts: 5, pins: ['VBUS', 'VSYS'] },
    gpioMax: RP2040_PADS,
  },
  'pi-pico-w': {
    vcc: 3.3,
    gnd: ['GND.1', 'GND.2', 'GND.3', 'GND'],
    vcc_pins: ['3V3', 'ADC_VREF'],
    aux: { volts: 5, pins: ['VBUS', 'VSYS'] },
    gpioMax: RP2040_PADS,
  },
  // The older Pis share the 40-pin header's power layout with the Pi 3 (the
  // Pi 1's 26-pin header has the same names on the pins it keeps).
  'raspberry-pi-zero': RASPBERRY_PI,
  'raspberry-pi-1': RASPBERRY_PI,
  'raspberry-pi-2': RASPBERRY_PI,
  'raspberry-pi-3': RASPBERRY_PI,
  'raspberry-pi-4': RASPBERRY_PI,
  'raspberry-pi-5': RASPBERRY_PI,
  // No `dac` on the boards of the classic ESP32. Its two outputs, GPIO25 and
  // GPIO26 of 8 bits, are "integrated resistor strings and a buffer" (data
  // sheet 4.9.2, reference manual 31.4) that no program can turn off, and
  // neither book gives the buffer's impedance or the load it is good for.
  esp32: {
    vcc: 3.3,
    gnd: ['GND', 'GND.1', 'GND.2'],
    vcc_pins: ['3V3'],
    aux: { volts: 5, pins: ['VIN', '5V'] },
  },
  'esp32-devkit-c-v4': {
    vcc: 3.3,
    gnd: ['GND', 'GND.1', 'GND.2'],
    vcc_pins: ['3V3'],
    aux: { volts: 5, pins: ['VIN', '5V'] },
  },
  'esp32-cam': {
    vcc: 3.3,
    gnd: ['GND'],
    vcc_pins: ['3V3', 'VCC'],
    aux: { volts: 5, pins: ['5V', '5V.1'] },
  },
  'wemos-lolin32-lite': {
    vcc: 3.3,
    gnd: ['GND'],
    // The element silkscreens the rail "3V" (Esp32Element.ts PINS_WEMOS_LOLIN32);
    // "3V3" is kept for saved projects that named it that way.
    vcc_pins: ['3V', '3V3'],
    aux: { volts: 5, pins: ['5V'] },
  },
  'esp32-s3': {
    vcc: 3.3,
    gnd: ['GND', 'GND.1', 'GND.2'],
    vcc_pins: ['3V3', '3V3.1', '3V3.2'],
    aux: { volts: 5, pins: ['VIN', '5V'] },
  },
  'xiao-esp32-s3': { vcc: 3.3, gnd: ['GND'], vcc_pins: ['3V3'], aux: { volts: 5, pins: ['5V'] } },
  'arduino-nano-esp32': {
    vcc: 3.3,
    gnd: ['GND'],
    vcc_pins: ['3V3'],
    // The board's pads are VBUS (USB 5 V) and VIN; '5V' / 'VUSB' are kept for
    // projects wired by those names.
    aux: { volts: 5, pins: ['5V', 'VUSB', 'VBUS', 'VIN'] },
  },
  'esp32-c3': {
    vcc: 3.3,
    gnd: ['GND', 'GND.1', 'GND.2'],
    // The ESP32-C3-DevKitM-1 exposes its supply as two 3V3 and two 5V pins
    // (3V3.1/3V3.2, 5V.1/5V.2) — there is no bare "3V3"/"5V" pin. GND pins are
    // caught by GROUND_PIN_RE's numeric-suffix branch, but VCC_PIN_RE has no
    // such branch (a dual motor-supply pin like L293D VCC2 must NOT collapse
    // onto the shared rail), so the numbered supply pins must be listed here
    // explicitly or they float at 0 V and any switch pulled up to 3V3 reads LOW.
    vcc_pins: ['3V3', '3V3.1', '3V3.2'],
    aux: { volts: 5, pins: ['VIN', '5V', '5V.1', '5V.2'] },
  },
  'xiao-esp32-c3': { vcc: 3.3, gnd: ['GND'], vcc_pins: ['3V3'], aux: { volts: 5, pins: ['5V'] } },
  'aitewinrobot-esp32c3-supermini': {
    vcc: 3.3,
    gnd: ['GND'],
    vcc_pins: ['3V3'],
    aux: { volts: 5, pins: ['5V'] },
  },
};

/**
 * The pin classification for a board, including boards this table cannot name.
 *
 * BOARD_PIN_GROUPS is keyed by the BoardKind union, so an overlay board — whose
 * kind is a runtime string — could never appear in it and fell through to
 * `default`: a 5 V part whose only supply pad is called "5V". Every RP2350 and
 * ESP32-family board registered by the overlay was therefore solved at the
 * wrong rail. It shows up the moment anything analog is wired: a divider off
 * the 3V3 pad of a Pimoroni Pico Plus 2 W solved at 5 V, so a potentiometer at
 * half travel read 2.50 V instead of 1.65 V.
 *
 * A pro board declares its own supply pads through ProBoardDef.power.
 */
export function boardPinGroupFor(kind: string): BoardPinGroup {
  const known = BOARD_PIN_GROUPS[kind as AllBoardKinds];
  if (known) return known;
  const pro = getProBoard(kind)?.power;
  if (pro) return pro;
  return BOARD_PIN_GROUPS.default;
}

/**
 * Human form of an aux-rail tag: "5" -> "5 V", "3v3" -> "3.3 V" (the net name
 * spells the dot as "v"), "3v3_b2" -> "3.3 V" (logicRailNetName). Used by the
 * messages that name a rail to the user.
 */
export function railVolts(tag: string): string {
  const m = /^(\d+)(?:v(\d+))?(?:_\w+)?$/.exec(tag);
  if (!m) return `${tag} V`;
  return m[2] ? `${m[1]}.${m[2]} V` : `${m[1]} V`;
}
