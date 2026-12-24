/**
 * connectChipInputsToSolve — feed solved net voltages back into custom-chip
 * INPUT pins, so a chip can read buttons / switches / sensors with no board.
 *
 * A custom chip already drives its OUTPUT pins into the netlist (chipPinDrives
 * -> SPICE voltage sources -> LEDs light). The INPUT direction was missing: a
 * chip pin wired to a pushbutton / switch / sensor had its net solved by
 * ngspice, but NOTHING wrote that net's state back to the PinManager key the
 * chip reads via `vx_pin_read`. So a chip could light LEDs board-less but never
 * read an input without an Arduino driving the pin.
 *
 * After every solve we look up each wired chip pin's net voltage, threshold it
 * to HIGH/LOW, and `triggerPinChange()` the chip's synthetic pin — which both
 * updates `getPinState` (polling reads) and fires the chip's `onPinChange` edge
 * handlers. Pins the chip is actively DRIVING are skipped so we never fight its
 * own outputs. This is the input counterpart of the chip-output SPICE path and
 * is solver-agnostic — it reads only the electrical store shape.
 *
 * A catalog part that runs a chip model (customChips/chipBackedParts) gets the
 * same feed on its pads: a 74HC595 with MR tied to VCC sees the rail rise.
 *
 * The key is on the PinManager of the board the chip lives on (chipSeats). A
 * pin wired to another board has every edge from its line (buses/digitalLines)
 * at its moment, and the solve is a frame behind: it says only where the line
 * rests with nobody driving it, and gives the pin that level when nobody does.
 */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { busRegistry } from '../buses/registry';
import { drivenFromAfar, setKeyLevel } from '../customChips/busNets';
import { chipSeat } from '../customChips/chipSeats';
import { syntheticChipPin } from '../customChips/syntheticPins';
import type { PinManager } from '../PinManager';
import { deckDrives } from './deckPads';
import { getChipDrivenPins } from '../customChips/chipPinDrives';
import { chipInputLevel, chipSupplyVolts } from '../customChips/padVolts';
import { CUSTOM_CHIP_ID, chipBackedPart, chipBackedPinPads } from '../customChips/chipBackedParts';

/** Pin names declared by a chip.json (entries may be strings or {name,...}). */
function chipPinNames(chipJsonStr: string): string[] {
  try {
    const obj = JSON.parse(chipJsonStr);
    if (Array.isArray(obj.pins)) {
      return obj.pins
        .map((p: unknown) =>
          typeof p === 'string' ? p : String((p as { name?: string } | null)?.name ?? ''),
        )
        .filter(Boolean);
    }
  } catch {
    /* malformed chip.json — no readable pins */
  }
  return [];
}

/**
 * Each chip pin of `comp` with the pad it is, [chip pin, pad]: a custom
 * chip's chip.json pins (each its own pad), or a chip-backed part's pins
 * under its pad names. Empty for any other part.
 */
export function chipInputPads(comp: {
  metadataId: string;
  properties?: Record<string, unknown>;
}): Array<[string, string]> {
  if (comp.metadataId === CUSTOM_CHIP_ID) {
    const props = (comp.properties ?? {}) as Record<string, unknown>;
    return chipPinNames(String(props.chipJson ?? '{}')).map((name): [string, string] => [name, name]);
  }
  const spec = chipBackedPart(comp.metadataId);
  return spec ? chipBackedPinPads(spec) : [];
}

export function connectChipInputsToSolve(): () => void {
  // Last logic level written per synthetic pin, so we only emit real edges
  // (and so the hysteresis band can hold the previous level).
  const lastState = new Map<number, boolean>();
  // The PinManager those levels went to, by chip: another has none of them.
  const wroteTo = new Map<string, PinManager>();

  function writeChipInputs() {
    const { nodeVoltages, pinNetMap, sourcedNets, voltageSources } = useElectricalStore.getState();
    const sim = useSimulatorStore.getState();
    const inDeck = deckDrives(sim.boards, pinNetMap, voltageSources);

    for (const comp of sim.components) {
      const pads = chipInputPads(comp);
      if (pads.length === 0) continue;
      const { boardId, pinManager } = chipSeat(comp.id) ?? { boardId: null, pinManager: sim.pinManager };
      if (!pinManager) continue;
      if (wroteTo.get(comp.id) !== pinManager) {
        wroteTo.set(comp.id, pinManager);
        for (const [, pinName] of pads) lastState.delete(syntheticChipPin(comp.id, pinName));
      }
      // Pins the chip is currently driving as outputs — never overwrite those.
      // The registry keys them by chip pin name.
      const driven = new Set(getChipDrivenPins(comp.id).map((d) => d.pin));
      const supply = chipSupplyVolts(comp.id);

      for (const [chipPin, pinName] of pads) {
        if (driven.has(chipPin)) continue;
        // The net and the synthetic pin are the PAD's: the host keys a pin
        // no board pin reaches by syntheticChipPin(component, pad), the same
        // key the wire walk mints for that pad.
        const net = pinNetMap.get(`${comp.id}:${pinName}`);
        if (!net) continue;
        const v = nodeVoltages[net];
        if (v == null) continue;
        // Not a level: ngspice hands back NaN for every node of a transient
        // step that did not converge, and it fails both threshold tests, so it
        // used to fall through to the default below and take every chip input
        // down at once. Same guard as the MCU path (issue #333).
        if (!Number.isFinite(v)) continue;

        const synth = syntheticChipPin(comp.id, pinName);
        const prev = lastState.get(synth);
        // Inside the band: hold. The MCU path also declines to invent a level
        // when there is no history, but a custom chip's pins are not the same
        // case — nothing reported a problem with the old default here, and a
        // chip that expects its inputs to start low at power-on would notice
        // the difference. The proven defect is the non-finite one above.
        const next = chipInputLevel(v, prev, supply) ?? false;
        if (boardId !== null && busRegistry.onLine(boardId, synth)) {
          const driven = busRegistry.linePads(boardId, synth).some(inDeck);
          const holds = sourcedNets.has(net);
          if (!driven) setKeyLevel(pinManager, synth, holds ? next : undefined);
          if (driven || !holds || busRegistry.lineEdgesDue(boardId, synth) || drivenFromAfar(pinManager, synth)) {
            lastState.delete(synth);
            continue;
          }
        }
        if (prev === next) continue;
        lastState.set(synth, next);
        pinManager.triggerPinChange(synth, next);
      }
    }
  }

  const unsub = useElectricalStore.subscribe((state, prev) => {
    if (state.nodeVoltages !== prev.nodeVoltages) writeChipInputs();
  });
  // Forget what was pushed when the run is torn down and rebuilt. Stop and
  // Reset are cold boots: PinManager.hardResetPinStates() wipes the synthetic
  // chip pins, so a cache that still remembers a HIGH would skip re-emitting
  // it and the chip would come back up seeing a level nobody is holding.
  // Same reason the MCU connector clears its cache on a boards change.
  const unsubBoards = useSimulatorStore.subscribe((state, prev) => {
    if (state.boards !== prev.boards || state.hexEpoch !== prev.hexEpoch) lastState.clear();
  });
  // Initial pass for examples that pre-populate the store before mount.
  writeChipInputs();
  return () => {
    unsub();
    unsubBoards();
  };
}
