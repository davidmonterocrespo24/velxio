/**
 * digitalGateController — Phase 2 of project/digital-gate-engine/.
 *
 * Mounts the digital gate engine into the live app: when the engine is on (the
 * default; `?digitalgates=off` turns it off) and the board-less circuit is
 * all-digital, it builds the network from the store,
 * settles it on the multichip-bus kernel, and pushes the resolved levels onto
 * the real `wokwi-led` DOM elements. ngspice is told to skip all-digital
 * circuits (CircuitSimulationService guard) so the two motors do not fight.
 *
 * The network is built ONCE and kept alive; a switch toggle applies
 * incrementally via setSwitch (NOT a rebuild). That is essential for SEQUENTIAL
 * circuits — rebuilding resets flip-flop state, so a counter would never count.
 * A rebuild happens only on a structural change (components added/removed, wires
 * changed), a new setting on a signal generator, whose waveform the network is
 * built with, or a 7-segment display turned to its other common or to another
 * digit count. A pushbutton pressed and a DIP switch flipped are applied to
 * the network as it stands, as a switch toggle is. With the engine off it is a no-op; mixed/analog circuits never
 * qualify as all-digital and stay on ngspice.
 *
 * A generator whose level moves (a square, a sine across the threshold) is a
 * clock: while the circuit is not frozen (the toolbar's Stop sets the
 * electrical store's `paused`), every animation frame runs the network on by
 * the time the frame took, at most MAX_FRAME_S, and the LEDs show the share of
 * that time they were lit (velxio/velxio-prod#146).
 */
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { PinManager } from '../PinManager';
import { resetBusNets } from '../customChips/busNets';
import {
  buildDigitalNetwork,
  contactsOf,
  dcSupplyLevel,
  digitalGatesEnabled,
  isAllDigital,
  SEGMENT_VISIBLE_SHARE,
  type DigitalNetwork,
  type DigitalComponent,
} from './digitalGateEngine';
import { PROPERTY_CHANGE_EVENT, type PropertyChangeDetail } from '../parts/partUtils';
import { recordGateOutputs } from './latchHandoff';
import { logicGateLinks } from '../spice/componentToSpice';

interface LedEl extends HTMLElement {
  value?: boolean;
  brightness?: number;
}
interface SevenSegmentEl extends HTMLElement {
  values?: number[];
  colon?: boolean;
  colonValue?: boolean;
}

const kind = (c: DigitalComponent) => String(c.metadataId ?? c.type ?? '').replace(/^velxio-/, '').replace(/^wokwi-/, '');

/** The longest step one frame may take: a tab coming back from the
 *  background does not replay its absence in one go. */
const MAX_FRAME_S = 0.1;

/** The settings a source's level is built from: a generator's waveform
 *  (generatorWave); the bench supply's mode and the level its voltage is,
 *  not the voltage, so typing 5, 9, 12 into it does not rebuild the network
 *  (and reset its flip-flops) for a rail that stays HIGH. */
const generatorSettings = (c: DigitalComponent): string => {
  const p = c.properties ?? {};
  if (kind(c) === 'power-supply') return `${String(p.mode ?? 'dc').toLowerCase()}/${dcSupplyLevel(p)}`;
  return [p.waveform, p.frequency, p.amplitude, p.offset].map((v) => String(v ?? '')).join('/');
};
const isSource = (c: DigitalComponent): boolean => kind(c) === 'signal-generator' || kind(c) === 'power-supply';
/** What a 7-segment display is built with: which end its common is, and how
 *  many digits it has. */
const displaySettings = (c: DigitalComponent): string =>
  `${String(c.properties?.common ?? 'cathode').trim().toLowerCase()}/${String(c.properties?.digits ?? 1)}`;
const isDisplay = (c: DigitalComponent): boolean => kind(c) === '7segment';

type End = { componentId: string; pinName: string };
/** Where every wire goes, by its two ends. A part moved to other holes of a
 *  breadboard keeps its wires' count and changes their ends: counted only,
 *  the network kept evaluating the strip the part had left. */
const wiring = (wires: ReadonlyArray<{ start: End; end: End }>): string =>
  wires.map((w) => `${w.start.componentId}:${w.start.pinName}>${w.end.componentId}:${w.end.pinName}`).join(',');

export function mountDigitalGateEngine(): () => void {
  if (typeof window === 'undefined' || !digitalGatesEnabled()) return () => {};

  let disposed = false;
  let net: DigitalNetwork | null = null;
  let structuralSig = '';
  let raf = 0;
  let clockRaf = 0;
  let lastFrameMs: number | null = null;

  const sigOf = (st = useSimulatorStore.getState()) =>
    st.components.map((c) => c.id).join(',') + '|' + wiring(st.wires) + '|' +
    (st.boards.length === 0 ? 'bench' : 'board') + '|' +
    (st.components as DigitalComponent[])
      .filter((c) => isSource(c) || isDisplay(c))
      .map((c) => `${c.id}=${isDisplay(c) ? displaySettings(c) : generatorSettings(c)}`)
      .join(',');

  // What each LED was last painted with: a clock repaints every frame, and
  // an LED whose brightness did not move is left alone.
  const painted = new Map<string, number>();
  // Every gate output as it settled, for the analog engine to start a latch
  // from if the circuit moves to it (latchHandoff, velxio/velxio-prod#250).
  const recordOutputs = () => {
    if (!net?.ok) return;
    const st = useSimulatorStore.getState();
    const outputs = new Map<string, 0 | 1>();
    for (const c of st.components) {
      for (const gate of logicGateLinks(c.metadataId) ?? []) {
        const n = net.netOf(c.id, gate.output);
        if (n !== undefined) outputs.set(`${c.id}:${gate.output}`, net.readNet(n));
      }
    }
    recordGateOutputs(st.hydrationSeq, outputs);
  };
  const paint = () => {
    if (!net?.ok) return;
    recordOutputs();
    for (const id of net.ledIds) {
      const el = document.getElementById(id) as LedEl | null;
      if (!el) continue;
      // Under a clock an LED is as bright as the share of the frame it was lit.
      const brightness = net.hasClocks ? net.ledDuty(id) : net.readLed(id);
      // Left alone only while the element still shows it: the canvas
      // re-applies an LED's saved `value` and `brightness` when the LED is
      // edited, and a saved brightness of 1 is what an LED lit all the time
      // is painted with.
      if (
        net.hasClocks &&
        painted.get(id) === brightness &&
        el.brightness === brightness &&
        el.value === brightness > 0
      )
        continue;
      painted.set(id, brightness);
      el.value = brightness > 0;
      el.brightness = brightness;
    }
    // A display shows its segments as they stand now; under a clock, those
    // lit for a visible share of the frame, as an LED shows its share: a
    // scanned display has every digit lit, and a segment on a fast net does
    // not flicker with the frame it happens to be sampled in. Compared with
    // what the element holds, not with what was painted last: the canvas
    // re-applies a display's saved `values` when one of its properties is
    // edited.
    for (const id of net.sevenSegmentIds) {
      const el = document.getElementById(id) as SevenSegmentEl | null;
      if (!el) continue;
      const values = net.hasClocks
        ? net.segmentDuty(id).map((share) => (share >= SEGMENT_VISIBLE_SHARE ? 1 : 0))
        : net.readSevenSegment(id);
      const shown = Array.isArray(el.values) ? el.values : [];
      if (shown.length !== values.length || !shown.every((v, i) => (v ? 1 : 0) === values[i])) el.values = values;
      const colon = net.readColon(id);
      if (colon !== null && (el.colon !== true || el.colonValue !== colon)) {
        el.colon = true;
        el.colonValue = colon;
      }
    }
  };
  const schedulePaint = () => {
    if (disposed || raf) return;
    raf = requestAnimationFrame(() => { raf = 0; if (!disposed) paint(); });
  };

  // The clocks: one step per animation frame, by the frame's own time.
  const clockFrame = (frameMs: number) => {
    clockRaf = 0;
    if (disposed || !net?.ok || !net.hasClocks) return;
    const paused = useElectricalStore.getState().paused;
    if (!paused && lastFrameMs !== null) {
      const dt = Math.min(MAX_FRAME_S, Math.max(0, (frameMs - lastFrameMs) / 1000));
      if (dt > 0) {
        net.advance(net.now() + dt);
        paint();
      }
    }
    lastFrameMs = paused ? null : frameMs;
    clockRaf = requestAnimationFrame(clockFrame);
  };
  const startClocks = () => {
    if (clockRaf) cancelAnimationFrame(clockRaf);
    clockRaf = 0;
    lastFrameMs = null;
    if (net?.ok && net.hasClocks) clockRaf = requestAnimationFrame(clockFrame);
  };

  // Build once; keep the network (and its flip-flop state) alive.
  const rebuild = () => {
    const st = useSimulatorStore.getState();
    structuralSig = sigOf(st);
    if (!isAllDigital(st.components as never[], st.boards.length === 0)) { net = null; startClocks(); return; }
    resetBusNets();
    // With a board on the canvas the LEDs keep the rule they had (their
    // anode net alone): the network knows none of the board's pads.
    const built = buildDigitalNetwork(st.components as never[], st.wires as never[], new PinManager(), {
      ledsByAnodeAlone: st.boards.length > 0,
    });
    net = built.ok ? built : null;
    painted.clear();
    schedulePaint();
    startClocks();
  };

  // A switch toggle, a button press, a DIP switch flipped: applied
  // incrementally, so flip-flop state is preserved.
  const onProp = (evt: Event) => {
    if (!net?.ok) return;
    const { componentId, propName, value } = (evt as CustomEvent<PropertyChangeDetail>).detail;
    const c = useSimulatorStore.getState().components.find((x) => x.id === componentId) as DigitalComponent | undefined;
    if (!c) return;
    if (propName === 'value' && kind(c) === 'slide-switch') {
      net.setSwitch(componentId, Number(value) === 1 ? 1 : 0);
      schedulePaint();
      return;
    }
    // Where its contacts stand, read as the canvas will hold them once the
    // change lands (the store is written by another listener of this event).
    if (propName !== 'pressed' && propName !== 'values') return;
    const closed = contactsOf({ ...c, properties: { ...c.properties, [propName]: value } });
    if (!closed) return;
    net.setContacts(componentId, closed);
    schedulePaint();
  };

  // Where the contacts stand as the canvas holds them. A press or a flip by
  // hand arrives as the event above; an undo, the property dialog and the
  // agent write the store alone, and the network has to follow those too.
  // setContacts does nothing for a part that stands where it is told.
  const contactsFromStore = (components: ReadonlyArray<DigitalComponent>) => {
    if (!net?.ok) return;
    for (const c of components) {
      const closed = contactsOf(c);
      if (closed) net.setContacts(c.id, closed);
    }
  };

  window.addEventListener(PROPERTY_CHANGE_EVENT, onProp);
  // Rebuild only when the structure changes (load / add / remove / rewire) or a
  // generator gets a new setting — NOT on every property change, which would
  // wipe sequential state.
  const unsub = useSimulatorStore.subscribe((n, p) => {
    // A board put on a canvas, or the last one taken off it, changes whose
    // circuit it is (isAllDigital) with no part or wire touched.
    if (n.components !== p.components || n.wires !== p.wires || (n.boards.length === 0) !== (p.boards.length === 0)) {
      if (sigOf(n) !== structuralSig) {
        rebuild();
        return;
      }
      if (n.components !== p.components) contactsFromStore(n.components as DigitalComponent[]);
      // An edit that leaves the network as it is can still have changed what
      // an element shows: the canvas re-applies a part's saved properties to
      // its element (an LED's `value`, a display's `values`) when one of
      // them is edited. Put back what the network says. Not with a board on
      // the canvas: there an LED on a pin is lit by its own logic, and this
      // network, which knows no pin, would paint it dark at every edit.
      if (n.boards.length === 0) schedulePaint();
    }
  });

  rebuild(); // initial

  return () => {
    disposed = true;
    if (raf) cancelAnimationFrame(raf);
    if (clockRaf) cancelAnimationFrame(clockRaf);
    window.removeEventListener(PROPERTY_CHANGE_EVENT, onProp);
    unsub();
  };
}
