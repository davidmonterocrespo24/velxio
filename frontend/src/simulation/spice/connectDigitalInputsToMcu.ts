/**
 * connectDigitalInputsToMcu — drive ESP32 digital input pins from the
 * solved circuit, so `digitalRead()` reflects the REAL wiring.
 *
 * The ESP32 runs in backend QEMU; its GPIO input register is fed only by
 * whatever the host injects via `esp32_gpio_in`. Historically a button was
 * faked by the part layer (BasicParts seeds the pin HIGH and toggles it on
 * press) — which ignores the actual circuit, so a mis-wired button still
 * "worked". This connector replaces that for ESP32: after every SPICE solve
 * it thresholds each input pin's net voltage and pushes the logic level into
 * QEMU. Now the internal pull-up (modelled as a netlist resistor), the button
 * switch, the GND connection and any short are all honoured — a button wired
 * to the wrong terminal reads stuck-LOW, exactly like real silicon.
 *
 * Mirrors `connectAnalogInputsToMcu` (ADC path) and `connectChipInputsToSolve`
 * (custom-chip path): it knows ONLY the electrical store shape.
 *
 * Only pins the MCU is NOT actively driving as outputs are injected, so we
 * never fight a `digitalWrite`. Every simulator that opts in with
 * `spiceDrivenInputs` takes this path — AVR, RP2040, STM32 and the ESP32
 * bridges all do today.
 *
 * TWO kinds of pin are left alone, and the reason is the same for both: some
 * parts have no electrical model at all, so the solved node says nothing about
 * what they are doing.
 *  - pins a PART drives itself (simulation/partPinOwnership): an HC-SR04's
 *    ECHO pulse, a DHT22's frame, a rotary encoder's edges;
 *  - pins the board's own bridge reports as sensor-owned (`ownsPin`), which is
 *    what a backend- or engine-emulated sensor registers.
 * The older `sourcedNets` gate below tried to cover this by skipping nets no
 * component sits on, and that works right up until the user wires the sensor
 * the way real hardware needs it — a pull-up, or the level divider a 5 V
 * HC-SR04 needs to talk to a 3.3 V pad. Then the net IS component-backed, it
 * solves at whatever the passives say (~0 V, since nothing models the sensor's
 * output), and this connector pins the very line the sensor is answering on.
 *
 * A third kind has the part's level and not the solve's: a pad a chip of this
 * tab drives (customChips/busNets). The netlist has no card for a chip pin on a
 * board's pad, so the solve gives such a pad the level it would have without
 * the chip, and pushing that put an edge on the line no one drove. The chip's
 * level is put back instead, and the solve's is kept for the day the chip lets
 * go (setCircuitLevels).
 *
 * A fourth is on one line with another board pad. The link between the two
 * (Interconnect) brings it each edge at its moment, and the solve what holds
 * the line at rest: a level is pushed here only once no edge is on its way,
 * and only if it is the one the other pad's output has by now (behindTheLink).
 * A line that a chip or a part drives at the other pad is the link's
 * altogether. So it is with a pad on the wire of a UART: the deck has the
 * UART's TX at rest, and its frames come as edges.
 *
 * A fifth the program reads just after it moved another pin of its board, and
 * the read-back has the level of it for that very moment (readBack/). The solve
 * has it as it was some milliseconds before.
 *
 * A pad that was fed, here or by such a part, and nothing drives any more (its
 * wire was deleted, or the contact it hangs from opened) is let go of once,
 * after a solve in which nothing holds it: the simulator takes it back to the
 * pad's own pull (`releasePinState`; see releasedPads.ts).
 */
import { useSimulatorStore, getBoardSimulator, getBoardPinManager } from '../../store/useSimulatorStore';
import { busRegistry } from '../buses/registry';
import { edgesDue, joinedPads, levelsHanded, LINK_MAX_AHEAD_S } from '../Interconnect';
import { isPadTaken, isPartOwnedPin } from '../partPinOwnership';
import { isServedPad, onPadsGivenBack } from '../readBack/servedPads';
import { fromSolve } from '../solvedLevels';
import { boardPinHeld, circuitLevel, drivenFromAfar, setCircuitLevels } from '../customChips/busNets';
import { useElectricalStore } from '../../store/useElectricalStore';
import { deckDrives, gpioOfPad, padSourceName } from './deckPads';
import { isRailNet } from './NetlistBuilder';
import { boardInputSwitch } from '../LogicFamilies';
import { noteStraps, strapOf, takePullSeed } from '../pullSeeds';
import { FedPads, hasVoltages, undrivenPads } from './releasedPads';

// Each board switches at its own input levels, with a hysteresis band so a
// node hovering near the midpoint doesn't chatter (boardInputSwitch): about
// 2.6 / 2.1 V on a 5 V ATmega, 2.0 / 0.8 V on the 3.3 V boards. A pulled-up
// idle input sits at the rail and a pressed button pulls it to ~0 V, so the
// band is rarely entered.

/**
 * Whether a solve's `level` for a pad is out of date, or knows nothing of the
 * line: another board pad on it is driven by a part the netlist has no card
 * for, or by its program and is at another level by now. A PWM output has no
 * level of its own, and the solve makes one of its wave.
 */
function behindTheLink(boardId: string, gpio: number, level: boolean): boolean {
  return [...joinedPads(boardId, gpio), ...busRegistry.linePads(boardId, gpio)].some((pad) => {
    const pm = getBoardPinManager(pad.boardId);
    if (!pm) return false;
    if (isPartOwnedPin(pad.boardId, pad.pin) || boardPinHeld(pm, pad.pin)?.driven) return true;
    const { drive } = pm.peekPad(pad.pin) ?? {};
    if (drive === 'z' || !pm.getOutputPins().has(pad.pin) || pm.getPwmValue(pad.pin) > 0)
      return false;
    return pm.getPinState(pad.pin) !== level;
  });
}

let review: (() => void) | null = null;

/**
 * Put what the last solve says on the boards' inputs once more, with no new
 * solve: the pads that are driven are not the ones of that pass any more (a
 * pad was let go of, its pull came on), and the deck that was solved has them
 * as they are now, so nothing is solved again (CircuitSimulationService.tick).
 */
export function reviewDigitalInputs(): void {
  review?.();
}

export function connectDigitalInputsToMcu(): () => void {
  // Last logic level pushed per `${boardId}:${gpio}`, so we only emit edges
  // and the hysteresis band can hold the previous level. This connector is
  // the sole writer of ESP32 input pins, so the cache tracks QEMU's state.
  const lastLevel = new Map<string, boolean>();
  // The same for the level of a chip or a module, put back below.
  const lastHeld = new Map<string, boolean>();
  // The pads that hold a level pushed here, or a part's. Not lastLevel, which
  // is forgotten whenever the boards change while the simulators keep their
  // levels.
  const fed = new FedPads();
  // How many levels the links had handed each pad when it was last looked at:
  // more by now, and it need not be at lastLevel any more.
  const handed = new Map<string, number>();
  // The pads that had edges on their way are looked at again after them.
  let later: ReturnType<typeof setTimeout> | null = null;

  function injectDigitalInputs() {
    const { nodeVoltages, pinNetMap, sourcedNets, voltageSources, netHold } = useElectricalStore.getState();
    const sources = new Set(voltageSources ?? []);
    const canvas = useSimulatorStore.getState();
    const { boards } = canvas;
    const solved = hasVoltages(nodeVoltages);
    const inDeck = deckDrives(boards, pinNetMap, voltageSources);
    for (const board of boards) {
      const sim = getBoardSimulator(board.id) as
        | {
            setPinState?: (pin: number, state: boolean) => void;
            /** Optional seam: nothing drives the pad, which goes back to its own pull or floats. */
            releasePinState?: (pin: number) => void;
            spiceDrivenInputs?: boolean;
            /** Optional seam: pins the simulator/bridge drives itself. */
            ownsPin?: (pin: number) => boolean;
            /** Optional seam: parts that run in the board's worker, and drive its pads from there. */
            hostsPart?: (componentId: string) => boolean;
          }
        | null;
      if (!sim) continue;
      const pm = getBoardPinManager(board.id);
      const driven = pm ? pm.getOutputPins() : new Set<number>();
      const prefix = `${board.id}:`;
      const { rise: vHigh, fall: vLow } = boardInputSwitch(board.boardKind);
      const gpioOf = (pinName: string): number => gpioOfPad(board.boardKind, pinName);
      const hasOwnSource = (pinName: string): boolean => sources.has(padSourceName(board.id, pinName));
      // What the solve makes of each pad, whoever has the line meanwhile.
      const circuit = new Map<number, boolean | null>();
      // The pads the circuit holds whatever pull they turn on (pullSeeds).
      const straps = new Map<number, boolean>();
      /** A solve with the pad's own output in it says nothing of the rest: what was known of it stays. */
      const keepKnown = (gpio: number): void => {
        const level = pm ? circuitLevel(pm, gpio) : undefined;
        if (level !== undefined) circuit.set(gpio, level);
        const strap = strapOf(sim, gpio);
        if (strap !== undefined && !straps.has(gpio) && nothingDrives(gpio))
          straps.set(gpio, strap);
      };
      const { nothingDrives } = undrivenPads(
        board.id,
        gpioOf,
        pinNetMap,
        canvas,
        (id) => sim.hostsPart?.(id) ?? false,
      );
      /** The pad's own pull has the net and nothing else, so its pad knows the level by itself. */
      const isOwnPull = (gpio: number, net: string): boolean =>
        netHold?.get(net) === 'pull' && nothingDrives(gpio);
      if (!sim.spiceDrivenInputs || typeof sim.setPinState !== 'function') {
        // The guest of a Raspberry Pi is given no level, but its SPI asks what
        // MISO is at (boardPinLevel).
        if (!solved || !pm) continue;
        for (const [key, net] of pinNetMap) {
          if (!key.startsWith(prefix) || !sourcedNets.has(net)) continue;
          const pinName = key.slice(prefix.length);
          const gpio = gpioOf(pinName);
          if (gpio < 0) continue;
          if (driven.has(gpio) || hasOwnSource(pinName)) {
            keepKnown(gpio);
            continue;
          }
          if (netHold?.get(net) === 'open' || isOwnPull(gpio, net)) continue;
          const v = net === '0' ? 0 : nodeVoltages[net];
          if (!(v >= vHigh || v <= vLow)) continue;
          const level = v >= vHigh;
          circuit.set(gpio, level);
          // The wire has the pull that the pad had, or what a button takes for its
          // level. An edge of another board is there before a solve has it.
          if (isRailNet(net) || nothingDrives(gpio))
            fromSolve(() => pm.triggerPinChange(gpio, level, 'external'));
        }
        setCircuitLevels(pm, circuit);
        continue;
      }
      const isOwned = (gpio: number): boolean => isPadTaken(board.id, sim, gpio);
      const heldOn = (gpio: number) => (pm ? boardPinHeld(pm, gpio) : undefined);
      /** A chip or a module of this tab has the line: the guest reads that. */
      const hold = (gpio: number, level: boolean): void => {
        const key = `${board.id}:${gpio}`;
        fed.add(sim, gpio);
        // As for a part's pad: once it lets go the next solve is news.
        lastLevel.delete(key);
        if (pm && drivenFromAfar(pm, gpio)) {
          // What another board does to the line lands by itself, at its moment.
          lastHeld.delete(key);
          return;
        }
        if (lastHeld.get(key) === level) return;
        lastHeld.set(key, level);
        // The line of the pad has it already, from who holds it.
        if (busRegistry.onLine(board.id, gpio)) fromSolve(() => sim.setPinState!(gpio, level));
        else sim.setPinState!(gpio, level);
      };
      // The pads with a source on them in this solve, their own stale one too.
      const live = new Set<number>();
      for (const [key, net] of pinNetMap) {
        if (!key.startsWith(prefix)) continue;
        const pinName = key.slice(prefix.length);
        const gpio = gpioOf(pinName);
        if (gpio < 0) continue;
        // Ground is the deck's reference: a solve has no voltage for it.
        const v = net === '0' ? 0 : nodeVoltages[net];
        if (isRailNet(net) && (v >= vHigh || v <= vLow)) straps.set(gpio, v >= vHigh);
        const stateKey = `${board.id}:${gpio}`;
        // On a line over several boards, the output of any of them is in the
        // solve as the pad's own would be.
        const line = busRegistry.onLine(board.id, gpio);
        const lineDriven = line && [{ boardId: board.id, pin: gpio }, ...busRegistry.linePads(board.id, gpio)].some(inDeck);
        if (lineDriven) keepKnown(gpio);
        /** The solve's word on the pad, for when whoever drives it lets go. */
        const says = (level: boolean | null): void => {
          if (!lineDriven) circuit.set(gpio, level);
        };
        if (driven.has(gpio)) {
          keepKnown(gpio); // the MCU drives this pin (digitalWrite)
          continue;
        }
        if (isServedPad(board.id, gpio)) {
          live.add(gpio);
          fed.add(sim, gpio);
          continue;
        }
        // A deck that still carries this pad's OWN source is stale: the pad
        // was an output when the netlist was built and has since been reset
        // (Stop, Reset) or released (pinMode(INPUT)). Its net solves at the
        // level the pad itself last drove, and pushing that back in would
        // make the firmware read its own ghost. Measured on the Grove relay
        // example: Stop with the contact closed re-latched the relay and the
        // motor ran at full speed with the board powered off. Forget the
        // memory too, so the first honest solve after the rebuild is emitted
        // even if it agrees with what was pushed before.
        if (hasOwnSource(pinName)) {
          lastLevel.delete(stateKey);
          live.add(gpio);
          keepKnown(gpio);
          continue;
        }
        // The select line of a board that is the SPI slave of another has every
        // edge from the bus, at its moment; a solve has it a frame late.
        if (busRegistry.padDriver(board.id, gpio) !== null) {
          lastLevel.delete(stateKey);
          live.add(gpio);
          fed.add(sim, gpio);
          continue;
        }
        // A part that models this line ITSELF (an HC-SR04's ECHO pulse, a
        // DHT22's frame, an encoder's edges) owns it — see partPinOwnership.
        // The `sourcedNets` gate below cannot protect those: the moment the
        // user adds the pull-up or the level divider real hardware needs, the
        // net is component-backed and solves at whatever the passives say,
        // which is not what the part is driving.
        // Of a line over several boards it is asked all the same where that
        // rests: a chip that let go of its pin owns it still.
        const owned = isOwned(gpio);
        if (owned) {
          // Forget what we last pushed here. While the part drove the line the
          // guest's level was whatever the part made it, so the moment the
          // part lets go (rewire, unmount, detach) the next solve must emit
          // even if the circuit happens to agree with our stale memory.
          lastLevel.delete(stateKey);
          fed.add(sim, gpio);
          if (!line) continue;
        }
        const chip = owned ? undefined : heldOn(gpio);
        if (chip?.driven) hold(gpio, chip.level);
        // Only drive pins whose net is backed by a real source/element (rail,
        // pull, button switch, divider, cross-board output, …). A net that is
        // only floating (an event-driven part like a rotary encoder / keypad
        // that has no SPICE model) is left to the part layer, which seeds the
        // pin directly — otherwise its ~0 V floating read would force it LOW
        // and fight the part. This is what makes it safe to enable
        // spiceDrivenInputs on the AVR (which has many such part-driven pins).
        if (!sourcedNets.has(net)) continue;
        const n = levelsHanded(board.id, gpio) + busRegistry.lineLandings(board.id, gpio);
        if (n !== (handed.get(stateKey) ?? 0)) {
          handed.set(stateKey, n);
          lastLevel.delete(stateKey);
        }
        // An open contact holds nothing, and the 0 V of its net are the
        // deck's own pull-down. Pushed as a level they read as a button
        // pressed, from the moment the sketch turns the pad's pull-up on
        // until a solve has it. Such a pad is let go of below; one with no
        // pull to go to would stay at the level the contact had, and reads
        // LOW as it opens.
        if (solved && netHold?.get(net) === 'open' && nothingDrives(gpio)) {
          if (!pm?.getPinPull(gpio)) {
            says(null);
            if (!owned && !chip && fed.has(sim, gpio) && lastLevel.get(stateKey) !== false) {
              fromSolve(() => sim.setPinState!(gpio, false));
            }
          }
          continue;
        }
        live.add(gpio);
        if (v == null) continue;
        // A number the solver could not produce is not a level. ngspice hands
        // back NaN / Infinity for a node whose transient step never converged,
        // and a circuit full of relay coils gives it plenty of chances: an
        // ideal switch, a flyback diode and 20 mH is a stiff little system. A
        // NaN fails both threshold tests, so it used to fall through to the
        // `prev ?? false` below and every input pin on the board went LOW in
        // the same pass — which reads exactly like several buttons pressed at
        // once, out of nowhere, and recovering by itself (issue #333). Hold
        // what the pin already had and wait for a solve that means something.
        if (!Number.isFinite(v)) continue;
        const prev = lastLevel.get(stateKey);
        // The simulator set this pin to its pull's level itself when the pull
        // came on (pullSeeds): the circuit's first word on it is decided from
        // where the pin was, LOW for a pin with no history (it rises from
        // 0 V), and pushed even if the memory already says so (#259).
        const seed = owned ? undefined : takePullSeed(sim, gpio);
        const from = seed === undefined ? prev : (prev ?? false);
        let next: boolean;
        if (v >= vHigh) next = true;
        else if (v <= vLow) next = false;
        else if (from !== undefined) next = from; // inside the band — hold
        // A node sitting in the undefined band with no history is not
        // something to have an opinion about: real silicon reads it as
        // whatever its own input stage decides, and inventing a LOW here
        // pushed a falling edge into the guest that no circuit asked for.
        else continue;
        // The pull may have been turned over since the solve.
        says(isOwnPull(gpio, net) ? null : next);
        if (owned) continue;
        if (netHold?.get(net) === 'firm') straps.set(gpio, next);
        if (chip?.driven) continue;
        // The resistor of a module is on the pad's digital net too (busNets), or
        // in the pad model of the board's worker: the level it gives is news
        // only to a pad that has had another from here.
        if (chip?.level === next && !fed.has(sim, gpio)) continue;
        const due =
          edgesDue(board.id, gpio) ||
          busRegistry.lineEdgesDue(board.id, gpio) ||
          busRegistry.uartFrameDue(board.id, gpio);
        if (due || behindTheLink(board.id, gpio, next)) {
          lastLevel.delete(stateKey);
          if (due && board.running) {
            later ??= setTimeout(() => {
              later = null;
              injectDigitalInputs();
            }, LINK_MAX_AHEAD_S * 1000);
          }
          continue;
        }
        if (prev === next && (seed ?? next) === next) continue;
        lastLevel.set(stateKey, next);
        lastHeld.delete(stateKey);
        fed.add(sim, gpio);
        fromSolve(() => sim.setPinState!(gpio, next));
      }
      if (!solved) continue;
      noteStraps(sim, straps);
      if (pm) setCircuitLevels(pm, circuit);
      for (const gpio of fed.of(sim)) {
        // One the sketch drives is asked about again when it reads it, and one
        // a part drives when the part is off it.
        if (live.has(gpio) || driven.has(gpio) || isOwned(gpio)) continue;
        const held = heldOn(gpio);
        if (held) {
          hold(gpio, held.level);
          continue;
        }
        if (!nothingDrives(gpio)) continue;
        fed.delete(sim, gpio);
        // The same level is news again when a wire brings it back.
        lastLevel.delete(`${board.id}:${gpio}`);
        lastHeld.delete(`${board.id}:${gpio}`);
        fromSolve(() => sim.releasePinState?.(gpio));
      }
    }
  }

  const unsubResult = useElectricalStore.subscribe((state, prev) => {
    if (state.nodeVoltages !== prev.nodeVoltages) injectDigitalInputs();
  });
  // Reset the cache when boards change (Run / Reset spawns a fresh QEMU whose
  // GPIO inputs default LOW, so we must re-emit even unchanged levels).
  //
  // A board that starts gets the levels the circuit already solved, before
  // its first instruction: its simulator exists by the time it is marked
  // running, and its first frame has not run. A sketch that reads a DIP
  // switch or a slide switch once, in setup(), used to read the pin before
  // the first solve after Run had set it: a closed lever from 5 V read 0
  // (review of 2026-12-12). What is pushed here is not remembered: an engine
  // that is still connecting (a backend QEMU) drops it, and the next solve
  // sends every level again, as it did.
  const unsubBoards = useSimulatorStore.subscribe((state, prev) => {
    if (state.boards === prev.boards) return;
    const forget = () => {
      lastLevel.clear();
      lastHeld.clear();
    };
    forget();
    const wasRunning = new Set((prev.boards ?? []).filter((b) => b.running).map((b) => b.id));
    if (state.boards.some((b) => b.running && !wasRunning.has(b.id))) {
      injectDigitalInputs();
      forget();
    }
  });
  // A pad the read-back had is not at what was pushed here before.
  const unsubGivenBack = onPadsGivenBack((boardId, pins) => {
    for (const pin of pins) {
      lastLevel.delete(`${boardId}:${pin}`);
      lastHeld.delete(`${boardId}:${pin}`);
    }
    injectDigitalInputs();
  });
  // Initial pass for examples that pre-populate the store before mount.
  injectDigitalInputs();
  review = injectDigitalInputs;
  return () => {
    if (review === injectDigitalInputs) review = null;
    unsubResult();
    unsubBoards();
    unsubGivenBack();
    if (later !== null) clearTimeout(later);
  };
}
