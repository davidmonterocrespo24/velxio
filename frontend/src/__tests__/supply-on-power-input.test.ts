/**
 * What the supply-on-rail warning says depends on what the pin is (the
 * book-ab2s review's second note on velxio/velxio-prod#96).
 *
 * Velxio holds every board supply pin on an ideal rail, so a bench supply at
 * another voltage there sits at its current limit, and the check names that
 * as a fight with the rail (a warning). The words assumed every such pin is a
 * regulator's output, which is true of an ESP32's 3V3, and wrong for:
 *  - an ATtiny85's VCC, a bare chip's power input: it runs from 2.7 V to
 *    5.5 V, so a 3.7 V supply (a Li-ion cell) powers it, and "the board's
 *    own supply holds at 5 V ... Set it to 5 V, or remove it" is false;
 *  - an STM32 board's 5V pin, the input its 3.3 V regulator is fed from,
 *    which Velxio used to put on the 3.3 V rail: 5 V there is how the board
 *    is powered, not a back-feed to "set to 3.3 V".
 * The pin's role comes from the board's (or chip's) pin data, never from its
 * name: a power input declares the range it runs from.
 */
import { describe, it, expect } from 'vitest';
import { buildPreflightSnapshot, type PreflightState } from '../simulation/verify/verifyFromStore';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { boardPinGroupFor } from '../simulation/spice/boardPinGroups';
import { registerProBoards, type ProBoardDef } from '../lib/proBoardRegistry';

const wire = (id: string, a: string, b: string) => {
  const [ac, ap] = a.split(':');
  const [bc, bp] = b.split(':');
  return { id, start: { componentId: ac!, pinName: ap! }, end: { componentId: bc!, pinName: bp! } };
};

const supply = (voltage: number) => ({
  id: 'ps',
  metadataId: 'power-supply',
  properties: { mode: 'dc', voltage, frequency: 50, currentLimit: 1 },
});

function onPin(boardKind: string, boardId: string, pin: string, voltage: number, gnd = 'GND'): PreflightState {
  return {
    components: [supply(voltage)],
    wires: [wire('w0', `ps:SIG`, `${boardId}:${pin}`), wire('w1', 'ps:GND', `${boardId}:${gnd}`)],
    boards: [{ id: boardId, boardKind }],
  };
}

async function supplyFindings(state: PreflightState) {
  const { snap, synthesizedPins } = buildPreflightSnapshot(state);
  const result = await verifyCircuit(buildInputFromStore(snap), { synthesizedPins });
  return { result, mine: [...result.errors, ...result.warnings].filter((f) => f.componentId === 'ps') };
}

describe("a supply on an ATtiny85's VCC, the chip's power input", () => {
  it('3.7 V (a Li-ion cell) powers the chip: said so, and never "set it to 5 V"', async () => {
    const { result, mine } = await supplyFindings(onPin('attiny85', 'attiny85', 'VCC', 3.7));
    expect(result.errors).toEqual([]);
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    const text = mine[0]!.message;
    expect(text).toContain('VCC');
    expect(text).toMatch(/power input/);
    expect(text).toContain('2.7 V to 5.5 V');
    expect(text).toMatch(/powers attiny85 at 3\.7 V/);
    expect(text).not.toMatch(/Set it to 5 V|remove it|cannot sink|back-feed|own supply/);
  });

  it('9 V is above the range it runs from and its 6 V maximum', async () => {
    const { mine } = await supplyFindings(onPin('attiny85', 'attiny85', 'VCC', 9));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/above/);
    expect(mine[0]!.message).toContain('6 V maximum');
    expect(mine[0]!.message).toMatch(/Set it between 2\.7 V and 5\.5 V/);
    expect(mine[0]!.message).not.toMatch(/back-feed|Set it to 5 V/);
  });

  it('2 V is below it: the chip would not run', async () => {
    const { mine } = await supplyFindings(onPin('attiny85', 'attiny85', 'VCC', 2));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/below/);
    expect(mine[0]!.message).toMatch(/would not run/);
    expect(mine[0]!.message).not.toMatch(/cannot sink|Set it to 5 V/);
  });

  it('5 V, the voltage the simulation runs it at, says nothing', async () => {
    expect((await supplyFindings(onPin('attiny85', 'attiny85', 'VCC', 5))).mine).toEqual([]);
  });
});

describe("a supply on an STM32 board's 5V pin, its regulator's input", () => {
  it('5 V, what the pin has from the USB, says nothing', async () => {
    const { result, mine } = await supplyFindings(onPin('stm32-bluepill', 'bp', '5V', 5));
    expect(result.errors).toEqual([]);
    expect(mine).toEqual([]);
  });

  it('4 V is below the 5 V of the USB, which holds it off; never "set it to 3.3 V"', async () => {
    const { result, mine } = await supplyFindings(onPin('stm32-bluepill', 'bp', '5V', 4));
    expect(result.errors).toEqual([]);
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toContain('5V pin of bp');
    expect(mine[0]!.message).toMatch(/cannot sink current/);
    expect(mine[0]!.message).not.toMatch(/Set it to 3\.3 V|back-feed/);
  });

  it('9 V is above what its regulator takes: the board would burn', async () => {
    const { result, mine } = await supplyFindings(onPin('stm32-bluepill', 'bp', '5V', 9));
    expect(mine).toEqual([]);
    expect(result.warnings.map((f) => [f.code, f.componentId])).toEqual([['over-voltage', 'bp']]);
    expect(result.warnings[0]!.message).toMatch(/9\.0 V wired to its 5V pin/);
  });

  it('names the pin the supply is wired to when the 3V3 pin is wired too', async () => {
    const state: PreflightState = {
      components: [supply(4), { id: 'r1', metadataId: 'resistor', properties: { value: '10k' } }],
      wires: [
        wire('w0', 'r1:1', 'bp:3V3'),
        wire('w1', 'r1:2', 'bp:GND'),
        wire('w2', 'ps:SIG', 'bp:5V'),
        wire('w3', 'ps:GND', 'bp:GND'),
      ],
      boards: [{ id: 'bp', boardKind: 'stm32-bluepill' }],
    };
    const { mine } = await supplyFindings(state);
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toContain('5V pin of bp');
    expect(mine[0]!.message).not.toContain('3V3 pin');
  });

  it("the 3V3 pin stays the regulator's output: 5 V there back-feeds it", async () => {
    const { mine } = await supplyFindings(onPin('stm32-bluepill', 'bp', '3V3', 5));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/back-feed/);
  });
});

/**
 * A board whose 5 V pads are not where it takes power in: an ST Nucleo's. Its
 * 5V pad is an output (UM1724 7.5.4) and U5V is the ST-LINK's USB, while an
 * outside supply goes to VIN (7 to 12 V) or E5V (4.75 to 5.25 V), which are
 * on no rail of the board. The warning took every pad of the 5 V rail for an
 * input and sent the supply to "5V or U5V" (velxio/velxio-prod#447).
 */
describe('a board that declares where it takes its power in', () => {
  const KIND = 'power-input-board';
  registerProBoards([
    {
      kind: KIND,
      label: 'Power Input Board',
      description: '',
      fqbn: null,
      tag: `velxio-${KIND}`,
      size: { w: 10, h: 10 },
      power: {
        vcc: 3.3,
        gnd: ['GND'],
        vcc_pins: ['3V3'],
        aux: { volts: 5, pins: ['5V', '5V.1', 'U5V'] },
        powerInputs: { VIN: { min: 7, max: 12 }, E5V: { min: 4.75, max: 5.25 } },
      },
    } as ProBoardDef,
  ]);

  it('its 3V3 pin sends a supply to those pins, each with the range it takes, and not to its 5 V pads', async () => {
    const { mine } = await supplyFindings(onPin(KIND, 'nu', '3V3', 5));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/back-feed/);
    expect(mine[0]!.message).toContain(
      "or wire it to nu's VIN (7 V to 12 V) or E5V (4.75 V to 5.25 V) pin, where it powers the board",
    );
    expect(mine[0]!.message).not.toMatch(/U5V|5V pin or|5V or/);
  });

  it('a supply below the 5 V of its 5V pad is not told to go above it', async () => {
    const { mine } = await supplyFindings(onPin(KIND, 'nu', '5V', 4));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/cannot sink current/);
    expect(mine[0]!.message).not.toMatch(/Set it above/);
    expect(mine[0]!.message).toContain("wire it to nu's VIN (7 V to 12 V) or E5V (4.75 V to 5.25 V) pin");
  });

  it('5 V on its 5V pad says nothing, and neither does a supply in range on VIN or E5V', async () => {
    for (const [pin, volts] of [['5V', 5], ['VIN', 9], ['E5V', 5]] as const) {
      const { result, mine } = await supplyFindings(onPin(KIND, 'nu', pin, volts));
      expect([...result.errors, ...mine], `${volts} V on ${pin}`).toEqual([]);
    }
  });
});

describe("the hint names only pins that take the supply's voltage", () => {
  it("12 V on a Blue Pill's 3V3 is not sent to the 5V pin, whose maximum is 6 V", async () => {
    const at = async (volts: number) => (await supplyFindings(onPin('stm32-bluepill', 'bp', '3V3', volts))).mine[0]!.message;
    expect(await at(12)).toMatch(/back-feed/);
    expect(await at(12)).not.toMatch(/bp's 5V pin/);
    expect(await at(12)).toMatch(/Set it to 3\.3 V\.$/);
    // 5 V is what the pin is for: named, as before.
    expect(await at(5)).toContain("or wire it to bp's 5V pin, where it powers the board");
  });
});

describe('the role is the pin data, not the board name', () => {
  it('the ATtiny85 declares its power input; a board with a regulator declares none on its rail', () => {
    expect(boardPinGroupFor('attiny85').powerInputs?.VCC).toEqual({ min: 2.7, max: 5.5 });
    expect(boardPinGroupFor('stm32-bluepill').powerInputs).toBeUndefined();
    expect(boardPinGroupFor('esp32').powerInputs).toBeUndefined();
  });

  it("an ESP32's 3V3 declared a power input by hand takes the input words", async () => {
    const state = onPin('esp32', 'esp32', '3V3', 3);
    const input = buildInputFromStore(buildPreflightSnapshot(state).snap);
    input.boards[0]!.powerInputs = { '3V3': { min: 3.0, max: 3.6 } };
    const result = await verifyCircuit(input);
    const mine = result.warnings.filter((f) => f.componentId === 'ps');
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/power input/);
    expect(mine[0]!.message).not.toMatch(/cannot sink/);
  });

  it("an Uno's 5V pin, which the board drives from USB, keeps the regulator words", async () => {
    const { mine } = await supplyFindings(onPin('arduino-uno', 'uno', '5V', 3.7, 'GND.1'));
    expect(mine.map((f) => f.code)).toEqual(['supply-on-rail']);
    expect(mine[0]!.message).toMatch(/cannot sink/);
  });
});
