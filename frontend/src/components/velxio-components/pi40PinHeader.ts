/**
 * Shared 40-pin GPIO header layout used by every Raspberry Pi from the
 * 1B+ onwards (Zero W, 1B+, 2, 3, 4, 5).  Same physical positions, same
 * BCM GPIO assignment, same naming convention — so wires drawn against
 * a Pi 3 example transfer to a Pi 4 or Pi 5 board without re-routing.
 *
 * Coordinates are in CSS pixels relative to the board element's top-left.
 * Every Pi draws its header at a different place on its own artwork, so the
 * geometry is a parameter: pass the header origin, the column pitch and the
 * two row offsets AS MEASURED ON THE ART, and get pin tips that land on the
 * drawn pads.
 *
 * Every Pi art is drawn with the header along the top edge, the way the
 * official board diagrams show it (USB and Ethernet on the right; on a Zero,
 * the SD card on the left). Seen that way pin 1 (3V3) is the left-most
 * column, the ODD pins (3V3, GPIO2, GPIO3...) are the row toward the middle
 * of the board and the EVEN pins (5V, 5V, GND, GPIO14...) run along the
 * board edge. The rows are named for that, not "top" and "bottom", so a
 * new art cannot put them back the wrong way round (issue #427: every Pi
 * showed 5V on the inner row, mirrored against the hardware).
 *
 * Names follow the Pi 3 wrapper convention (BCM GPIO numbers like
 * "GPIO14" plus power/ground labels) so example wires using those names
 * resolve to the same physical position on every Pi model.
 */

export interface PinInfo {
  name: string;
  x: number;
  y: number;
  signals: string[];
}

export interface Pi40HeaderGeometry {
  /** x of pin 1 / pin 2 (column 0), in CSS pixels. */
  xStart: number;
  /** Column pitch in CSS pixels — 2.54 mm scaled by the art's own scale. */
  xStep: number;
  /** y of the row along the board edge: the even pins, 5V / 5V / GND... */
  yEdge: number;
  /** y of the row toward the middle of the board: the odd pins, 3V3 / GPIO2... */
  yInner: number;
}

/** The 250x160 footprint the first Velxio Pi element was drawn at. */
const DEFAULT_GEOMETRY: Pi40HeaderGeometry = {
  xStart: 20,
  xStep: 10,
  yEdge: 10,
  yInner: 20,
};

const PI_PIN_NAMES: Record<number, string> = {
  1: '3V3',     2: '5V',
  3: 'GPIO2',   4: '5V',
  5: 'GPIO3',   6: 'GND',
  7: 'GPIO4',   8: 'GPIO14',
  9: 'GND',    10: 'GPIO15',
  11: 'GPIO17', 12: 'GPIO18',
  13: 'GPIO27', 14: 'GND',
  15: 'GPIO22', 16: 'GPIO23',
  17: '3V3',   18: 'GPIO24',
  19: 'GPIO10', 20: 'GND',
  21: 'GPIO9',  22: 'GPIO25',
  23: 'GPIO11', 24: 'GPIO8',
  25: 'GND',   26: 'GPIO7',
  27: 'ID_SD', 28: 'ID_SC',
  29: 'GPIO5',  30: 'GND',
  31: 'GPIO6',  32: 'GPIO12',
  33: 'GPIO13', 34: 'GND',
  35: 'GPIO19', 36: 'GPIO16',
  37: 'GPIO26', 38: 'GPIO20',
  39: 'GND',   40: 'GPIO21',
};

export function buildPi40PinHeader(
  geometry: Pi40HeaderGeometry = DEFAULT_GEOMETRY,
): PinInfo[] {
  const { xStart, xStep, yEdge, yInner } = geometry;
  const pins: PinInfo[] = [];
  for (let col = 0; col < 20; col++) {
    const oddPin = col * 2 + 1;   // inner row
    const evenPin = col * 2 + 2;  // edge row
    const px = xStart + col * xStep;
    pins.push({
      name: PI_PIN_NAMES[oddPin] ?? `P${oddPin}`,
      x: px,
      y: yInner,
      signals: [],
    });
    pins.push({
      name: PI_PIN_NAMES[evenPin] ?? `P${evenPin}`,
      x: px,
      y: yEdge,
      signals: [],
    });
  }
  return pins;
}
