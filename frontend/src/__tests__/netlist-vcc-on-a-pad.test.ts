/**
 * A part whose VCC is on a pin of the board (velxio/velxio-prod#651).
 *
 * Powering a sensor from a GPIO, to switch it off between two readings, is an
 * everyday circuit: digitalWrite(PWR, HIGH), analogRead(SIG), digitalWrite(PWR,
 * LOW). NetlistBuilder read the part's pin name as a hint and put its net on
 * the supply rail, so the sensor read the same with the pin LOW, and the pin
 * fought the rail through its 25 ohm. The part runs from the pin now.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore, type StoreSnapshot } from '../simulation/spice/storeAdapter';
import { clearChipDrives, setChipPinDrive } from '../simulation/customChips/chipPinDrives';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import type { PinSourceState } from '../simulation/spice/types';
import type { BoardKind } from '../types/board';
import { runNetlist } from './helpers/testSolver';

type End = [id: string, pin: string];

const pot = { id: 'pot', metadataId: 'potentiometer', properties: { value: 512 } };
const HIGH = (v: number): PinSourceState => ({ type: 'digital', v });
const LOW: PinSourceState = { type: 'digital', v: 0 };

/** The canvas of the store: one board, `bd`, with these pads driven. */
function canvas(
  boardKind: BoardKind,
  components: StoreSnapshot['components'],
  ends: Array<[End, End]>,
  pinStates: Record<string, PinSourceState> = {},
) {
  const wires = ends.map(([a, b], i) => ({
    id: `w${i}`,
    start: { componentId: a[0], pinName: a[1] },
    end: { componentId: b[0], pinName: b[1] },
  }));
  return buildInputFromStore({
    components,
    wires,
    boards: [{ id: 'bd', boardKind, pinStates }],
  } as unknown as StoreSnapshot);
}

/** What a pad of the board solves at. */
async function volts(input: ReturnType<typeof canvas>, pad: string) {
  const { netlist, pinNetMap } = buildNetlist(input);
  return (await runNetlist(netlist)).dcValue(`v(${pinNetMap.get(`bd:${pad}`)})`);
}

/** A pot with its VCC on `power`, through `between` when there is something. */
const potOn = (
  power: string,
  signal: string,
  ground: string,
  between?: { id: string; in: string; out: string },
) =>
  [
    ...(between
      ? [
          [
            ['bd', power],
            [between.id, between.in],
          ],
          [
            [between.id, between.out],
            ['pot', 'VCC'],
          ],
        ]
      : [
          [
            ['bd', power],
            ['pot', 'VCC'],
          ],
        ]),
    [
      ['bd', signal],
      ['pot', 'SIG'],
    ],
    [
      ['bd', ground],
      ['pot', 'GND'],
    ],
  ] as Array<[End, End]>;

describe('a part whose VCC is on a pin of the board', () => {
  afterEach(() => clearChipDrives('chip'));

  it.each([
    ['arduino-uno', '7', 'A0', 'GND.1', 5],
    ['esp32', '25', '34', 'GND', 3.3],
    ['raspberry-pi-pico', 'GP15', 'GP26', 'GND.1', 3.3],
  ] as const)(
    'runs from what the sketch puts there: %s',
    async (kind, power, signal, ground, vcc) => {
      const wires = potOn(power, signal, ground);
      const at = (pins?: Record<string, PinSourceState>) =>
        volts(canvas(kind, [pot], wires, pins), signal);
      expect(await at({ [power]: HIGH(vcc) })).toBeCloseTo(vcc / 2, 1);
      expect(await at({ [power]: LOW })).toBeCloseTo(0, 3);
      // Before pinMode(), and again after pinMode(power, INPUT).
      expect(await at()).toBeCloseTo(0, 3);
    },
  );

  it('is on the same net whatever the pin does', () => {
    const states: Array<Record<string, PinSourceState>> = [{}, { 7: LOW }, { 7: HIGH(5) }];
    const nets = states.map((pins) => {
      const { pinNetMap } = buildNetlist(
        canvas('arduino-uno', [pot], potOn('7', 'A0', 'GND.1'), pins),
      );
      return [...pinNetMap];
    });
    expect(nets[1]).toEqual(nets[0]);
    expect(nets[2]).toEqual(nets[0]);
  });

  it('with an ammeter in the wire that feeds it', async () => {
    const meter = { id: 'am', metadataId: 'instr-ammeter', properties: {} };
    const wires = potOn('7', 'A0', 'GND.1', { id: 'am', in: 'A+', out: 'A-' });
    const at = (pins?: Record<string, PinSourceState>) =>
      volts(canvas('arduino-uno', [pot, meter], wires, pins), 'A0');
    expect(await at({ 7: HIGH(5) })).toBeCloseTo(2.5, 1);
    expect(await at({ 7: LOW })).toBeCloseTo(0, 3);
  });

  it('keeps the rail where a button joins its VCC to a pin', async () => {
    // Buttons and a module on a breadboard rail nobody wired to 5V. The rail is
    // the guess that lets such a canvas run (#102), held or not.
    const parts = (pressed: boolean) => [
      pot,
      { id: 'btn', metadataId: 'pushbutton', properties: { pressed } },
      { id: 'r', metadataId: 'resistor', properties: { value: '10000' } },
    ];
    const wires: Array<[End, End]> = [
      [
        ['pot', 'VCC'],
        ['btn', '1.l'],
      ],
      [
        ['btn', '2.l'],
        ['bd', '7'],
      ],
      [
        ['r', '1'],
        ['bd', '7'],
      ],
      [
        ['r', '2'],
        ['bd', 'GND.1'],
      ],
      [
        ['pot', 'SIG'],
        ['bd', 'A0'],
      ],
      [
        ['pot', 'GND'],
        ['bd', 'GND.1'],
      ],
    ];
    for (const pressed of [false, true]) {
      const input = canvas('arduino-uno', parts(pressed), wires);
      expect(await volts(input, 'A0')).toBeCloseTo(2.5, 2);
      expect(await volts(input, '7')).toBeCloseTo(pressed ? 5 : 0, 2);
    }
  });

  it('puts no more than its own load on the pin, and Run finds nothing wrong', async () => {
    const input = canvas('arduino-uno', [pot], potOn('7', 'A0', 'GND.1'), { 7: HIGH(5) });
    const { netlist } = buildNetlist(input);
    // 5 V across the pot's 10 kOhm.
    expect(Math.abs((await runNetlist(netlist)).dcValue('i(v_bd_7)'))).toBeCloseTo(0.0005, 5);
    const check = await verifyCircuit(input);
    expect([...check.errors, ...check.warnings].map((e) => e.code)).toEqual([]);
  });

  it('takes the rail beside a pin that only reads its signal', async () => {
    // VCC pins wired to each other and to nothing else keep the rail (#102).
    const ntc = {
      id: 'ntc',
      metadataId: 'ntc-temperature-sensor',
      properties: { temperature: 25 },
    };
    const input = canvas(
      'arduino-uno',
      [pot, ntc],
      [
        [
          ['pot', 'VCC'],
          ['ntc', 'VCC'],
        ],
        [
          ['pot', 'SIG'],
          ['bd', 'A0'],
        ],
        [
          ['pot', 'GND'],
          ['bd', 'GND.1'],
        ],
        [
          ['ntc', 'GND'],
          ['bd', 'GND.1'],
        ],
      ],
    );
    expect(buildNetlist(input).pinNetMap.get('pot:VCC')).toBe('vcc_rail');
    expect(await volts(input, 'A0')).toBeCloseTo(2.5, 2);
  });

  it('stays on a supply of the board that shares the net, and on VIN', () => {
    const net = (pads: string[]) =>
      buildNetlist(
        canvas(
          'arduino-uno',
          [pot],
          pads.map((pad): [End, End] => [
            ['bd', pad],
            ['pot', 'VCC'],
          ]),
        ),
      ).pinNetMap.get('pot:VCC');
    expect(net(['5V', '7'])).toBe('vcc_rail');
    // VIN is no pin of the chip: what is on it is not the sketch's.
    expect(net(['VIN'])).toBe('vcc_rail');
  });

  it("is still fed by a chip's output that shares the net", () => {
    setChipPinDrive('chip', 'OUT', 5);
    const chip = { id: 'chip', metadataId: 'custom-chip', properties: {} };
    const { pinNetMap } = buildNetlist(
      canvas(
        'arduino-uno',
        [pot, chip],
        [
          [
            ['chip', 'OUT'],
            ['pot', 'VCC'],
          ],
          [
            ['pot', 'SIG'],
            ['bd', 'A0'],
          ],
        ],
      ),
    );
    expect(pinNetMap.get('pot:VCC')).not.toBe('vcc_rail');
  });
});
