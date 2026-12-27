/**
 * What a gallery example teaches about its wiring, read from its data alone:
 * its boards, its parts, its wires and its program.
 *
 * People copy our examples pad by pad, and nothing noticed when one was wrong
 * (2026-12-22): three Pico examples had their sensor on other pads than their
 * program and their text said, seven had LEDs that no line of the program
 * drives, three motor drivers had no supply, and five buzzers were the wrong
 * way round. None of that stops a run: the simulator does not ask a sensor
 * where it gets its power, and an LED nobody drives is only dark.
 *
 * It is a reader, not a compiler. Any number that stands where a pin can stand
 * counts as named, so a fault may pass unseen; what it does report is meant to
 * be one, and the few exceptions are listed by the tests that use it.
 */
import type { ExampleProject } from '../../data/examples';
import { boardPadsOnNode, partPinsOnNode, type TraceState } from '../../simulation/PinTrace';
import '../../simulation/buses/boardPinTables';
import { getBoardPinFunctions } from '../../simulation/buses/pinFunctions';
import { GROUND_PIN_RE } from '../../simulation/spice/NetlistBuilder';
import type { PowerPins } from '../../simulation/verify/partPowerPins';
import { isPiBoardKind, onboardLedsFor } from '../../types/board';
import { boardPinToNumber } from '../../utils/boardPinMapping';
import {
  exampleIsBoardless,
  isBoardComponentType,
  stripBrandPrefix,
} from '../../utils/exampleToBuildNetlistInput';

export type WiringFaultKind =
  /** A wire on a board pad that the board's program never names. */
  | 'pad-not-in-program'
  /** The program has a pin of this name, and gives it another number. */
  | 'other-pad-in-program'
  /** A part that talks to a board, with no wire on any of its supply pins. */
  | 'no-supply'
  /** The same, with no wire on any of its ground pins. */
  | 'no-ground'
  /** The black lead on a supply, or the red one on ground. */
  | 'buzzer-backwards';

export interface WiringFault {
  /** "<example> <part> <kind>": what a list of accepted faults is keyed by. */
  key: string;
  kind: WiringFaultKind;
  detail: string;
}

interface BoardOf {
  id: string;
  kind: string;
  code: string;
  python: boolean;
}

interface ExampleCanvas {
  boards: BoardOf[];
  state: TraceState;
}

type End = { componentId: string; pinName: string };

/** The page and the scripts that come with some projects (a 3D scene's) run in the tab: they are no part of the program. */
const sources = (files: ReadonlyArray<{ name: string; content: string }>): string =>
  files
    .filter((f) => !/\.(html|m?js)$/i.test(f.name))
    .map((f) => f.content)
    .join('\n');

/** The canvas the loader makes of an example, with what each board runs. */
export function exampleCanvas(example: ExampleProject): ExampleCanvas {
  const parts = (example.components ?? []).filter((c) => !isBoardComponentType(c.type));
  const partIds = new Set(parts.map((c) => c.id));
  const boards: BoardOf[] = [];
  if (example.boards?.length) {
    // The first of a kind goes by the kind, the second by `<kind>-2` (loadExample.ts).
    const count = new Map<string, number>();
    for (const b of example.boards) {
      const n = (count.get(b.boardKind) ?? 0) + 1;
      count.set(b.boardKind, n);
      const files = b.files ?? Object.entries(b.vfsFiles ?? {}).map(([name, content]) => ({ name, content }));
      boards.push({
        id: n === 1 ? b.boardKind : `${b.boardKind}-${n}`,
        kind: b.boardKind,
        code: files.length ? sources(files) : (b.code ?? ''),
        python: files.length ? files.some((f) => f.name.endsWith('.py')) : isPiBoardKind(b.boardKind),
      });
    }
  } else if (!exampleIsBoardless(example)) {
    const legacy = (example.components ?? []).find((c) => isBoardComponentType(c.type));
    boards.push({
      id: 'board',
      kind: example.boardType ?? (legacy ? stripBrandPrefix(legacy.type) : 'arduino-uno'),
      code: example.files?.length ? sources(example.files) : (example.code ?? ''),
      python: example.languageMode === 'micropython',
    });
  }
  // One board: a wire names it by whatever id the example was written with.
  const only = example.boards?.length ? null : boards[0]?.id;
  const end = (e: End): End => ({
    componentId: only && !partIds.has(e.componentId) ? only : e.componentId,
    pinName: e.pinName,
  });
  const state = {
    boards: boards.map((b) => ({ id: b.id, boardKind: b.kind })),
    components: parts.map((c) => ({ id: c.id, metadataId: stripBrandPrefix(c.type), properties: c.properties ?? {} })),
    wires: (example.wires ?? []).map((w) => ({ id: w.id, start: end(w.start), end: end(w.end) })),
  };
  return { boards, state: state as unknown as TraceState };
}

/** The program without its comments, and of its strings only the ones that can name a pin ("GP5", "LED"). */
function programText(board: BoardOf): string {
  const text = board.python
    ? board.code.replace(/("""|''')[\s\S]*?\1/g, ' ').replace(/#[^\n]*/g, ' ')
    : board.code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  return text.replace(/(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g, (_all, _quote, inner: string) =>
    /^\w{1,12}$/.test(inner) ? ` ${inner} ` : ' ',
  );
}

/**
 * A number where a pin can stand: a value given to a name, an argument, an
 * item of a list. The 10 of `if (n < 10)` or of `n / 10` is not one, nor what
 * a delay waits.
 */
const PIN_NUMBER = /(?<=(?:[(,{[:]|(?<![=<>!+\-*/%&|^])=|\breturn|#define[ \t]+\w+)\s*\(?\s*)(?:0x[0-9a-f]+|\d+)(?=\s*(?:[),}\];:]|$))/gim;
const WAITS = /\b(?:delay|delayMicroseconds|vTaskDelay|sleep|sleep_ms|sleep_us)\s*\([^()]*\)/g;
/** A name that says "pin" on some board. */
const PIN_NAME = /^(?:[DAP]\d+|P[A-K]\d+|GPIO\d+|GP\d+)$/;

/**
 * The board pins a program names, or null when it names one this board's
 * mapping cannot read: nothing can be said of that program.
 */
export function pinsNamed(board: BoardOf): Set<number> | null {
  const text = programText(board).replace(WAITS, ' ');
  const out = new Set<number>();
  const pad = (name: string) => {
    const pin = boardPinToNumber(board.kind, name);
    if (pin !== null && pin >= 0) out.add(pin);
    return pin;
  };
  for (const m of text.matchAll(PIN_NUMBER)) out.add(Number(m[0]));
  for (const m of text.matchAll(/\b(?:GPIO_NUM_|GPIO|GP|IO|pin)(\d+)\b/gi)) out.add(Number(m[1]));
  for (const word of new Set(text.match(/\b[A-Za-z_]\w*\b/g) ?? [])) {
    if (word === 'LED_BUILTIN' || word === 'LED') {
      for (const led of onboardLedsFor(board.kind)) if (led.kind === 'gpio') out.add(led.pin);
      continue;
    }
    // PIN_D0 of a Zephyr variant is its D0.
    const name = word.replace(/^PIN_/, '');
    if (pad(name) !== null || !PIN_NAME.test(name)) continue;
    // A name the program made up itself (a note, a macro of its own) is no pad.
    if (!new RegExp(`(?:#define[ \\t]+|[\\w>*]\\s+)${word}\\b(?!\\s*\\()|\\b${word}\\s*=`).test(text)) return null;
  }
  // `for (int i = 2; i <= 6; i++) pinMode(i, OUTPUT)`: every pin of the loop.
  for (const m of text.matchAll(/for\s*\(\s*(?:\w+\s+)?(\w+)\s*=\s*(\d+)\s*;\s*\1\s*(<=?)\s*(\d+)\s*;/g)) {
    if (!new RegExp(`\\b(?:pinMode|digitalWrite|digitalRead)\\s*\\(\\s*${m[1]}\\s*[,)]`).test(text)) continue;
    for (let p = Number(m[2]); p < Number(m[4]) + (m[3] === '<=' ? 1 : 0) && p < 100; p++) out.add(p);
  }
  // The ADC is asked by channel as well: analogRead(0) is A0 on an AVR, ADC(0) is GP26 on a Pico.
  const channels = [...out].filter((n) => n < 16);
  if (/\banalogRead\s*\(/.test(text)) for (const n of channels) pad(`A${n}`);
  if (/\bADC\s*\(/.test(text) && /pico|rp2/.test(board.kind)) for (const n of channels) if (n < 4) out.add(26 + n);
  return out;
}

/** The pads a program's buses take when it gives them none: what `Wire.begin()` means on this board. */
function pinsOfBuses(board: BoardOf): Set<number> {
  const text = programText(board);
  const out = new Set<number>();
  // A library takes the board's Wire and SPI without the sketch naming either.
  const libraries = /#include\s*[<"]|^\s*(?:from|import)\s/m.test(board.code);
  for (const c of getBoardPinFunctions(board.kind)?.controllers ?? []) {
    const names = c.arduino ?? [];
    const named = names.some((n) => new RegExp(`\\b${n}\\b`).test(text));
    const byLibrary = libraries && (board.python || names.includes('Wire') || names.includes('SPI'));
    if (!named && !byLibrary) continue;
    for (const pins of Object.values(c.defaultPins)) for (const p of [pins].flat()) out.add(p);
  }
  return out;
}

/**
 * What a program calls its pins: the numbers it gives a name whose words, "pin"
 * aside, are one word. TRIG_PIN, trigPin and TRIG all say `trig`; TFT_CS and
 * PWM_L say which of several, and are left alone.
 */
function pinsByWord(board: BoardOf): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  const text = programText(board);
  const values = [
    ...text.matchAll(/#define[ \t]+(\w+)[ \t]+(\d+)\b/g),
    ...text.matchAll(/\b([A-Za-z_]\w*)\s*(?<![=<>!+\-*/%&|^])=\s*(?:(?:machine\.)?Pin\s*\(\s*)?(\d+)\s*[;,)\n]/g),
  ];
  for (const [, name, value] of values) {
    const words = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[_\d]+/).filter(Boolean);
    const rest = words.filter((w) => w !== 'pin' && w !== 'gpio');
    // A bare lower-case name can be anything (`out = 0`).
    if (rest.length !== 1 || (rest.length === words.length && name !== name.toUpperCase())) continue;
    out.set(rest[0], (out.get(rest[0]) ?? new Set()).add(Number(value)));
  }
  return out;
}

/** Parts that speak on no bus: alone on a bus's own pad, they are not what the bus is for. */
const NO_BUS =
  /^(?:led|rgb-led|led-bar-graph|pushbutton(?:-6mm)?|buzzer|slide-switch|dip-switch-8|tilt-switch|relay|(?:slide-)?potentiometer|resistor(?:-us)?|capacitor(?:-electrolytic)?|diode.*|bjt-.*|mosfet-.*)$/;

/** Everything wrong with the wiring of one example. */
export function exampleWiringFaults(
  example: ExampleProject,
  powerPinsOf: (metadataId: string, properties: Record<string, unknown>) => PowerPins | null,
): WiringFault[] {
  const { boards, state } = exampleCanvas(example);
  const out: WiringFault[] = [];
  const seen = new Set<string>();
  const say = (part: string, kind: WiringFaultKind, detail: string) => {
    const key = `${example.id} ${part} ${kind}`;
    if (seen.has(key + detail)) return;
    seen.add(key + detail);
    out.push({ key, kind, detail });
  };
  const partOf = new Map(state.components.map((c) => [c.id, c]));

  for (const board of boards) {
    if (!board.code.trim()) continue;
    const named = pinsNamed(board);
    if (!named) continue;
    const buses = pinsOfBuses(board);
    const byWord = pinsByWord(board);
    for (const w of state.wires) {
      for (const [here, far] of [[w.start, w.end], [w.end, w.start]] as const) {
        if (here.componentId !== board.id || far.componentId === board.id) continue;
        const pin = boardPinToNumber(board.kind, here.pinName);
        if (pin === null || pin < 0) continue;
        const type = partOf.get(far.componentId)?.metadataId ?? 'board';
        // A shield carries the board's pads by their own names: all of them, used or not.
        if (boardPinToNumber(board.kind, far.pinName) === pin) continue;
        const onBus = () =>
          buses.has(pin) &&
          partPinsOnNode(state, far.componentId, far.pinName).pins.some((p) => !p.metadataId || !NO_BUS.test(p.metadataId));
        if (!named.has(pin) && !onBus()) {
          say(far.componentId, 'pad-not-in-program', `${type} ${far.pinName} on ${here.pinName}`);
          continue;
        }
        const word = far.pinName.toLowerCase().replace(/[^a-z]/g, '');
        // A module's TX goes to the program's RX.
        if (word === 'tx' || word === 'rx') continue;
        // A DHT22 calls its one data pin SDA, and is on no I2C bus.
        if (word === 'sda' && !state.wires.some((x) => [x.start, x.end].some((e) => e.componentId === far.componentId && /^scl$/i.test(e.pinName)))) continue;
        const said = byWord.get(word);
        if (said && !said.has(pin)) {
          say(far.componentId, 'other-pad-in-program', `${type} ${far.pinName} on ${here.pinName}, the program says ${[...said].join(' or ')}`);
        }
      }
    }
  }

  for (const c of state.components) {
    const pins = [...new Set(state.wires.flatMap((w) => [w.start, w.end]).filter((e) => e.componentId === c.id).map((e) => e.pinName))];
    const rails = (pin: string) => boardPadsOnNode(state, c.id, pin).rails.map((r) => r.railName ?? '');
    const isGround = (name: string) => GROUND_PIN_RE.test(name);

    if (c.metadataId === 'buzzer') {
      if (rails('2').some(isGround)) say(c.id, 'buzzer-backwards', 'the red lead (2) is on ground');
      else if (rails('1').some((r) => !isGround(r))) say(c.id, 'buzzer-backwards', 'the black lead (1) is on a supply');
      continue;
    }
    const power = powerPinsOf(c.metadataId, c.properties);
    if (!power) continue;
    const talks = pins.some(
      (p) => !power.supply.includes(p) && !power.ground.includes(p) && boardPadsOnNode(state, c.id, p).gpio.length > 0,
    );
    if (!talks) continue;
    const fed = (group: readonly string[]) =>
      group.some((p) => {
        if (!pins.includes(p)) return false;
        const node = partPinsOnNode(state, c.id, p);
        return node.boardPad || node.pins.length > 1;
      });
    if (!fed(power.supply)) say(c.id, 'no-supply', `${c.metadataId}: ${power.supply.join(', ')}`);
    if (!fed(power.ground)) say(c.id, 'no-ground', `${c.metadataId}: ${power.ground.join(', ')}`);
  }
  return out;
}
