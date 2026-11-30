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
 */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { syntheticChipPin } from '../customChips/syntheticPins';
import { getChipDrivenPins } from '../customChips/chipPinDrives';
import { CUSTOM_CHIP_ID, chipBackedPart, chipBackedPinPads } from '../customChips/chipBackedParts';

// 5V-logic thresholds with a hysteresis band so a node hovering near the
// midpoint doesn't chatter HIGH/LOW every solve. Digital inputs (a button to
// VCC with a pull-down) swing fully, so the band is rarely entered.
const V_HIGH = 3.0;
const V_LOW = 2.0;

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

  function writeChipInputs() {
    const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
    const sim = useSimulatorStore.getState();
    const pinManager = sim.pinManager;
    if (!pinManager) return;

    for (const comp of sim.components) {
      const pads = chipInputPads(comp);
      if (pads.length === 0) continue;
      // Pins the chip is currently driving as outputs — never overwrite those.
      // The registry keys them by chip pin name.
      const driven = new Set(getChipDrivenPins(comp.id).map((d) => d.pin));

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
        let next: boolean;
        if (v >= V_HIGH) next = true;
        else if (v <= V_LOW) next = false;
        // Inside the band: hold. The MCU path also declines to invent a level
        // when there is no history, but a custom chip's pins are not the same
        // case — nothing reported a problem with the old default here, and a
        // chip that expects its inputs to start low at power-on would notice
        // the difference. The proven defect is the non-finite one above.
        else next = prev ?? false;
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
