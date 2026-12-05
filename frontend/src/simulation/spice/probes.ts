/**
 * Measurement probes (voltmeters, ammeters, scope probes).
 *
 * Probes are Velxio components with `metadataId` starting with `instr-`.
 * They do NOT contribute SPICE cards themselves (so `componentToSpice`
 * returns null for them). Instead, they read the already-solved result
 * via net names derived from the same Union-Find used in NetlistBuilder.
 *
 * The ammeter is special: it *does* inject a "V_name_sense 0" voltage
 * source (0 V) in series with one of its pins so ngspice reports a
 * branch current for it. Phase 8.5 MVP: emit the sense source by extending
 * componentToSpice with an ammeter mapper.
 */
import type { ComponentForSpice, ElectricalSolveResult, TimeWaveforms } from './types';
import type { Wire } from '../../types/wire';
import { UnionFind } from './unionFind';
import { auxRailNetName, isAuxRailNet } from './boardPinGroups';
import { GROUND_PIN_RE, VCC_PIN_RE } from './NetlistBuilder';
import { subtract, readSpan, spanStats, type SpanStats } from './waveformStats';
import { senseBranchKey } from './branchKey';

export type ProbeKind = 'voltmeter' | 'ammeter' | 'multimeter';

/**
 * Time-domain statistics computed from a `.tran` waveform.
 * Present only when the probed net has AC content.
 *
 * The meter shows the RMS of the whole signal, DC included, over its swing
 * (peak to peak) and its DC, under the legend "AC+DC" (meterLegend). The
 * swing is the AC part on its own: on an amplifier's collector (4.83 V of
 * bias under a 0.615 V sine) the old "pk" was the largest |v|, 5.44 V, and
 * the screen had no figure a gain could be worked out from, while its "AC V"
 * legend promised a bench meter's AC-coupled reading (velxio/velxio-prod#125).
 */
export interface ProbeAcStats {
  /** Root-mean-square of the whole signal, AC and DC together. */
  rms: number;
  /** DC component (mean). */
  dc: number;
  /** Largest magnitude, measured from 0 V (or 0 A). */
  peak: number;
  /** Peak to peak: the largest minus the smallest value, which a DC offset does not change. */
  peakToPeak: number;
  /** Pre-formatted "RMS X.XX V" / "RMS X.XX mA" line. */
  rmsDisplay: string;
  /** Pre-formatted "pp X.XX V" line. */
  peakToPeakDisplay: string;
  /** Pre-formatted "DC X.XX V" line. */
  dcDisplay: string;
}

export interface ProbeReading {
  kind: ProbeKind;
  /** Primary numeric value (volts for voltmeter, amps for ammeter). */
  value: number;
  /** Pretty string for UI display (legacy single-line). */
  display: string;
  /** Unit label shown next to the value. */
  unit: 'V' | 'mV' | 'µV' | 'A' | 'mA' | 'µA' | 'nA' | 'Ω' | 'kΩ' | 'MΩ' | '—';
  /** Whether the reading is stale / invalid. */
  stale: boolean;
  /** Time-domain statistics when the probed net has AC content. */
  ac?: ProbeAcStats;
}

/** True if a component is an instrument (doesn't stamp SPICE cards itself). */
export function isInstrument(metadataId: string): boolean {
  return metadataId.startsWith('instr-');
}

/**
 * Volts for a display: µV below 1 mV, mV below 1 V, V above, like the hover
 * labels. The µV band used to stop at 1 µV, so 1.10 µV read "0.00 mV" while
 * a smaller 0.90 µV read "0.90 µV" (velxio/velxio-prod#129).
 */
function formatV(v: number): { value: number; unit: ProbeReading['unit']; display: string } {
  const abs = Math.abs(v);
  if (abs < 1e-3) return { value: v * 1e6, unit: 'µV', display: `${(v * 1e6).toFixed(2)} µV` };
  if (abs < 1) return { value: v * 1e3, unit: 'mV', display: `${(v * 1e3).toFixed(2)} mV` };
  return { value: v, unit: 'V', display: `${v.toFixed(3)} V` };
}

function formatI(i: number): { value: number; unit: ProbeReading['unit']; display: string } {
  const abs = Math.abs(i);
  if (abs < 1e-9) return { value: 0, unit: 'nA', display: `0 nA` };
  if (abs < 1e-6) return { value: i * 1e9, unit: 'nA', display: `${(i * 1e9).toFixed(1)} nA` };
  if (abs < 1e-3) return { value: i * 1e6, unit: 'µA', display: `${(i * 1e6).toFixed(2)} µA` };
  if (abs < 1) return { value: i * 1e3, unit: 'mA', display: `${(i * 1e3).toFixed(2)} mA` };
  return { value: i, unit: 'A', display: `${i.toFixed(3)} A` };
}

/**
 * Build a pin → net lookup identical to what NetlistBuilder uses. Used by
 * probe readings so we can map `voltmeter:Vin` / `voltmeter:Vout` etc. to
 * actual net names in the solve result.
 */
export function buildPinNetLookup(
  wires: Wire[],
  groundPins: Array<{ componentId: string; pinName: string }>,
  vccPins: Array<{ componentId: string; pinName: string }>,
  auxPins: Array<{ componentId: string; pinName: string; volts: number }> = [],
): (componentId: string, pinName: string) => string | null {
  const uf = new UnionFind();
  for (const w of wires) {
    const a = `${w.start.componentId}:${w.start.pinName}`;
    const b = `${w.end.componentId}:${w.end.pinName}`;
    uf.union(a, b);
  }
  // Mirror NetlistBuilder step 2: ANY pin named like a ground / supply pin
  // anchors its net, not just the board's. A board-less circuit (9 V cell ->
  // 7805 -> divider) has no entry in `groundPins` at all, and its return net
  // is pinned to "0" solely by the regulator's GND pin. Skipping that here
  // shifted every auto-generated name by one (n0/n1/n2 vs the solver's
  // 0/n0/n1) and the probe read two unrelated nodes.
  // Instrument terminals ("V+", "V-", "A+", "A-") are excluded by the regexes
  // themselves, matching NetlistBuilder's skipCanonicalization().
  for (const w of wires) {
    for (const endpoint of [w.start, w.end]) {
      const key = `${endpoint.componentId}:${endpoint.pinName}`;
      if (GROUND_PIN_RE.test(endpoint.pinName)) uf.setCanonical(key, '0');
      else if (VCC_PIN_RE.test(endpoint.pinName)) uf.setCanonical(key, 'vcc_rail');
    }
  }
  for (const g of groundPins) uf.setCanonical(`${g.componentId}:${g.pinName}`, '0');
  for (const v of vccPins) uf.setCanonical(`${v.componentId}:${v.pinName}`, 'vcc_rail');
  for (const a of auxPins) {
    uf.setCanonical(`${a.componentId}:${a.pinName}`, auxRailNetName(a.volts));
  }
  // Build deterministic net names matching NetlistBuilder's scheme (n0, n1, …)
  const reps = [...uf.nets()].sort();
  const netNames = new Map<string, string>();
  let counter = 0;
  for (const rep of reps) {
    if (rep === '0' || rep === 'vcc_rail' || isAuxRailNet(rep)) netNames.set(rep, rep);
    else netNames.set(rep, `n${counter++}`);
  }
  return (componentId, pinName) => {
    const key = `${componentId}:${pinName}`;
    if (!uf.has(key)) return null;
    return netNames.get(uf.find(key)) ?? null;
  };
}

/** Below this peak-to-peak a waveform is DC for a meter (V or A). */
const AC_EPSILON = 1e-4;

/**
 * A meter's statistics of a transient waveform: time-weighted, over the
 * span it reads (whole periods of the slowest source, after settling), or
 * undefined when the waveform is flat there. A plain average of ngspice's
 * points weighted the moments where it crowds its time steps: the default
 * 1 kHz, 1 V generator read RMS 692.6 mV and DC -91 mV, an RC driven by a
 * square wave 393 µA for 157 µA (velxio/velxio-prod#100).
 */
function steadyStats(tw: TimeWaveforms, samples: readonly number[]): SpanStats | undefined {
  const span = readSpan(tw.time, tw.period);
  const stats = span ? spanStats(tw.time, samples, span) : null;
  if (!stats || stats.max - stats.min <= AC_EPSILON) return undefined;
  return stats;
}

function buildAcStatsV(stats: SpanStats): ProbeAcStats {
  const r = stats.rms;
  const dc = stats.mean;
  const pp = stats.max - stats.min;
  return {
    rms: r,
    dc,
    peak: stats.peak,
    peakToPeak: pp,
    rmsDisplay: `RMS ${formatV(r).display}`,
    peakToPeakDisplay: `pp ${formatV(pp).display}`,
    dcDisplay: `DC ${formatV(dc).display}`,
  };
}

function buildAcStatsI(stats: SpanStats): ProbeAcStats {
  const r = stats.rms;
  const dc = stats.mean;
  const pp = stats.max - stats.min;
  return {
    rms: r,
    dc,
    peak: stats.peak,
    peakToPeak: pp,
    rmsDisplay: `RMS ${formatI(r).display}`,
    peakToPeakDisplay: `pp ${formatI(pp).display}`,
    dcDisplay: `DC ${formatI(dc).display}`,
  };
}

/**
 * The legend in a meter's corner: what its main figure is. A DC reading, or
 * with AC content the RMS of the whole signal, AC and DC together, as a
 * true-RMS meter reads in its AC+DC mode. A bench meter's AC mode would block
 * the DC, and the old "AC V" over an AC+DC figure read 4.85 V where such a
 * meter reads 0.435 V (velxio/velxio-prod#125).
 */
export function meterLegend(reading: ProbeReading): string {
  const unit = reading.kind === 'ammeter' ? 'A' : 'V';
  return reading.ac ? `AC+DC ${unit}` : `DC ${unit}`;
}

/** Shown when the solver rejected the circuit (ngspice error in the store). */
/**
 * What a DC meter reads over a publish window: the time-weighted mean of
 * the states the pads went through. A real meter integrates; a reading
 * that jumped between the levels of a software PWM, or showed whichever
 * state the solver happened to land on, is not a reading. Without a window
 * of more than one state, the instantaneous map as published.
 */
export function averageOverWindow(
  window: { states: ReadonlyArray<{ weight: number }> } | undefined,
  pick: (state: { weight: number }) => Record<string, number>,
  instant: Record<string, number>,
): Record<string, number> {
  if (!window || window.states.length < 2) return instant;
  const out: Record<string, number> = {};
  let total = 0;
  for (const st of window.states) total += st.weight;
  if (!(total > 0)) return instant;
  for (const st of window.states) {
    const values = pick(st);
    for (const key of Object.keys(values)) {
      const v = values[key];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      out[key] = (out[key] ?? 0) + (st.weight / total) * v;
    }
  }
  return out;
}

export const SOLVER_ERROR_DISPLAY = '— solver error';
/** Shown when the probe's nets exist but no solve has reported them yet. */
export const NO_READING_DISPLAY = '— no reading';

/** Node "0" is ground by definition and never appears in nodeVoltages. */
function nodeVoltageOf(solve: ElectricalSolveResult, net: string): number | undefined {
  if (net === '0') return 0;
  const v = solve.nodeVoltages[net];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function noReading(kind: ProbeKind, solve: ElectricalSolveResult): ProbeReading {
  return {
    kind,
    value: 0,
    unit: '—',
    display: solve.error ? SOLVER_ERROR_DISPLAY : NO_READING_DISPLAY,
    stale: true,
  };
}

export function readVoltmeter(
  comp: ComponentForSpice,
  netLookup: (componentId: string, pinName: string) => string | null,
  solve: ElectricalSolveResult,
  timeWaveforms?: TimeWaveforms,
): ProbeReading {
  const plusNet = netLookup(comp.id, 'V+');
  const minusNet = netLookup(comp.id, 'V-');
  if (!plusNet || !minusNet) {
    return {
      kind: 'voltmeter',
      value: 0,
      unit: '—',
      display: '— probe not connected',
      stale: true,
    };
  }
  // A net the solver did not report is NOT 0 V. It means there is no
  // operating point to read: ngspice rejected the deck (two ideal sources
  // fighting over one node -> "singular matrix"), or no solve has landed
  // yet. Printing "0.00 µV" there looks like a measurement — the 2026-09-05
  // report was a 9 V cell "reading 0 V" while the whole canvas was unsolved
  // because a regulator output was wired into the board's 5V pin.
  // Both probe nets on ground still "read 0 V" through nodeVoltageOf, and on a
  // dead solve that is the one net the solver does not have to report. A
  // signal generator wired onto its own GND (ngspice: "shorted VSRC") put the
  // meter on ground with an error in the store and it printed 0.00 uV again
  // (velxio.dev, 2026-09-06). No voltages at all plus an error is a dead
  // solve whatever the probe touches.
  if (solve.error && Object.keys(solve.nodeVoltages).length === 0) {
    return noReading('voltmeter', solve);
  }
  const vp = nodeVoltageOf(solve, plusNet);
  const vm = nodeVoltageOf(solve, minusNet);
  if (vp === undefined || vm === undefined) return noReading('voltmeter', solve);
  const diff = vp - vm;
  const fmt = formatV(diff);

  let ac: ProbeAcStats | undefined;
  if (timeWaveforms) {
    const plusSamples = timeWaveforms.nodes.get(plusNet);
    // Ground ('0') has no waveform: each lead's own net decides. Testing the
    // plus net here dropped the minus waveform whenever V+ sat on ground, and
    // the meter printed the last sample under "DC V" (velxio/velxio-prod#116).
    const minusSamples = minusNet === '0' ? undefined : timeWaveforms.nodes.get(minusNet);
    const plusArr = plusSamples ?? (plusNet === '0' ? [] : undefined);
    const minusArr = minusSamples ?? (minusNet === '0' ? [] : undefined);
    if (plusArr !== undefined && minusArr !== undefined) {
      // subtract() tolerates a zero-length array and returns []; guard with a length check.
      const diffSamples =
        plusArr.length === 0
          ? minusArr.map((v) => -v)
          : minusArr.length === 0
            ? [...plusArr]
            : subtract(plusArr, minusArr);
      const stats = steadyStats(timeWaveforms, diffSamples);
      if (stats) ac = buildAcStatsV(stats);
    }
  }

  return {
    kind: 'voltmeter',
    value: fmt.value,
    unit: fmt.unit,
    display: ac ? ac.rmsDisplay : fmt.display,
    stale: !solve.converged,
    ac,
  };
}

export function readAmmeter(
  comp: ComponentForSpice,
  solve: ElectricalSolveResult,
  timeWaveforms?: TimeWaveforms,
): ProbeReading {
  const key = senseBranchKey(comp.id);
  const i = solve.branchCurrents[key];
  if (i == null || !Number.isFinite(i)) {
    // Same rule as the voltmeter: a missing branch after a solver error is
    // "no solution", not 0 A. Without an error it is the sense source that
    // never made it into the netlist (probe not wired into a loop).
    if (solve.error) return noReading('ammeter', solve);
    return { kind: 'ammeter', value: 0, unit: '—', display: '— no sense reading', stale: true };
  }
  // Sign convention: like a bench DMM with the red lead on A+, a positive
  // reading means current ENTERS the A+ terminal. That is already ngspice's
  // sign for `V_<id>_sense A+ mid` (current flowing in at the source's +
  // node and out at its − node is positive), so the raw value passes
  // through. Negating it here made the ordinary series wiring
  // (source -> A+ -> load -> A-) display a negative current.
  const signed = i;
  const fmt = formatI(signed);

  let ac: ProbeAcStats | undefined;
  if (timeWaveforms) {
    const raw = timeWaveforms.branches.get(key);
    const stats = raw ? steadyStats(timeWaveforms, raw) : undefined;
    if (stats) ac = buildAcStatsI(stats);
  }

  return {
    kind: 'ammeter',
    value: fmt.value,
    unit: fmt.unit,
    display: ac ? ac.rmsDisplay : fmt.display,
    stale: !solve.converged,
    ac,
  };
}
