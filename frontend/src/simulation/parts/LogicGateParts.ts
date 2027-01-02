/**
 * LogicGateParts.ts — Simulation logic for logic gate components.
 *
 * All gates listen to their input pins via pinManager.onPinChange,
 * compute the boolean output, and drive the Y pin accordingly.
 *
 * 2-input gates: A, B → Y
 * NOT gate:      A    → Y
 */

import { busRegistry } from '../buses/registry';
import { PartSimulationRegistry } from './PartSimulationRegistry';
import type { PartSimulationLogic } from './PartSimulationRegistry';

/** The pads a gate or a flip-flop drives. It listens on every other one. */
const OUTPUTS: ReadonlySet<string> = new Set(['Y', 'Q', 'Qbar']);
const drives = (pad: string): boolean => OUTPUTS.has(pad);

/**
 * Register a gate, and have the buses know its pads. No bus carries them: a
 * gate hears its inputs on its board and drives its output there. So a gate on
 * a line of a hardware UART, SPI or I2C sees no signal, and its board says so
 * when the line is used (buses/plainPads).
 */
function register(metadataId: string, pads: readonly string[], logic: PartSimulationLogic): void {
  PartSimulationRegistry.register(metadataId, {
    ...logic,
    attachEvents: (element, simulator, getPin, componentId, getPinResolver) => {
      const detach = logic.attachEvents!(element, simulator, getPin, componentId, getPinResolver);
      const forget = busRegistry.notePlainPads({ componentId, pads, drives });
      return () => {
        forget();
        detach();
      };
    },
  });
}

// ─── Helper ───────────────────────────────────────────────────────────────────

function twoInputGate(compute: (a: boolean, b: boolean) => boolean): PartSimulationLogic {
  return {
    attachEvents: (element, simulator, getPin, _componentId, getPinResolver) => {
      const pinY = getPin('Y');
      if (pinY === null) return () => {};

      // Phase 5 migration: prefer the PinResolver path so gate inputs
      // downstream of an active device (e.g. a sensor through a
      // transistor) read via SPICE thresholds + the board logic family
      // (Phase 3) instead of relying on direct pinManager state.
      // The output side keeps using setPinState — digital propagation
      // between gates is still pinManager's job.
      const useResolver = typeof getPinResolver === 'function';
      let stateA = false;
      let stateB = false;
      const update = () => simulator.setPinState(pinY, compute(stateA, stateB));

      const unsubs: Array<() => void> = [];
      if (useResolver) {
        const resA = getPinResolver!('A');
        const resB = getPinResolver!('B');
        if (!resA || !resB) return () => {};
        stateA = resA.getCurrentState() === 'HIGH';
        stateB = resB.getCurrentState() === 'HIGH';
        unsubs.push(
          resA.onChange((state) => {
            stateA = state === 'HIGH';
            update();
          }),
          resB.onChange((state) => {
            stateB = state === 'HIGH';
            update();
          }),
        );
      } else {
        const pinA = getPin('A');
        const pinB = getPin('B');
        if (pinA === null || pinB === null) return () => {};
        unsubs.push(
          simulator.pinManager.onPinChange(pinA, (_: number, s: boolean) => {
            stateA = s;
            update();
          }),
          simulator.pinManager.onPinChange(pinB, (_: number, s: boolean) => {
            stateB = s;
            update();
          }),
        );
      }

      update(); // Drive Y immediately with initial state

      return () => unsubs.forEach((u) => u());
    },
  };
}

// ─── AND ──────────────────────────────────────────────────────────────────────
register(
  'logic-gate-and',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => a && b),
);

// ─── NAND ─────────────────────────────────────────────────────────────────────
register(
  'logic-gate-nand',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => !(a && b)),
);

// ─── OR ───────────────────────────────────────────────────────────────────────
register(
  'logic-gate-or',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => a || b),
);

// ─── NOR ──────────────────────────────────────────────────────────────────────
register(
  'logic-gate-nor',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => !(a || b)),
);

// ─── XOR ──────────────────────────────────────────────────────────────────────
register(
  'logic-gate-xor',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => a !== b),
);

// ─── XNOR ─────────────────────────────────────────────────────────────────────
register(
  'logic-gate-xnor',
  ['A', 'B', 'Y'],
  twoInputGate((a, b) => a === b),
);

// ─── Multi-input gates (3 / 4 inputs) ─────────────────────────────────────────

function nInputGate(
  inputNames: string[],
  compute: (inputs: boolean[]) => boolean,
): PartSimulationLogic {
  return {
    attachEvents: (element, simulator, getPin, _componentId, getPinResolver) => {
      const pinY = getPin('Y');
      if (pinY === null) return () => {};

      const useResolver = typeof getPinResolver === 'function';
      const states = inputNames.map(() => false);
      const update = () => simulator.setPinState(pinY, compute(states));
      const unsubs: Array<() => void> = [];

      if (useResolver) {
        const resolvers = inputNames.map((n) => getPinResolver!(n));
        if (resolvers.some((r) => r === null)) return () => {};
        resolvers.forEach((r, i) => {
          states[i] = r!.getCurrentState() === 'HIGH';
          unsubs.push(
            r!.onChange((state) => {
              states[i] = state === 'HIGH';
              update();
            }),
          );
        });
      } else {
        const inputPins = inputNames.map((n) => getPin(n));
        if (inputPins.some((p) => p === null)) return () => {};
        inputPins.forEach((p, i) => {
          unsubs.push(
            simulator.pinManager.onPinChange(p!, (_: number, s: boolean) => {
              states[i] = s;
              update();
            }),
          );
        });
      }

      update();

      return () => unsubs.forEach((u) => u());
    },
  };
}

const allTrue = (xs: boolean[]) => xs.every(Boolean);
const anyTrue = (xs: boolean[]) => xs.some(Boolean);
const notAll = (xs: boolean[]) => !allTrue(xs);
const notAny = (xs: boolean[]) => !anyTrue(xs);

// ─── Flip-flops (edge-triggered, digital-sim only) ────────────────────────────
// SPICE mode cannot simulate real edge detection at DC; these components are
// therefore digital-only and do not emit a SPICE mapper.
//
// Each FF samples its data inputs on the rising edge of CLK. Q and Qbar are
// driven synchronously.

function edgeTriggeredFF(
  dataPins: string[],
  initial: boolean,
  sample: (state: boolean, inputs: boolean[]) => boolean,
  /**
   * Asynchronous inputs, active high, that hold the output whatever the
   * clock does: R holds Q low, S holds it high, and R wins over S. A pad that
   * is not wired reads low, so a flip-flop with only its R used works.
   */
  asyncPins: readonly ('S' | 'R')[] = [],
): PartSimulationLogic {
  return {
    attachEvents: (element, simulator, getPin, _componentId, getPinResolver) => {
      const qPin = getPin('Q');
      const qbarPin = getPin('Qbar');
      if (qPin === null || qbarPin === null) return () => {};

      const useResolver = typeof getPinResolver === 'function';
      let prevClk = false;
      let q = initial;
      const dataStates = dataPins.map(() => false);

      const emit = () => {
        simulator.setPinState(qPin, q);
        simulator.setPinState(qbarPin, !q);
      };

      const unsubs: Array<() => void> = [];

      // The asynchronous inputs: while one is high the output is held, and a
      // clock edge changes nothing.
      const held = { S: false, R: false };
      const forced = (): boolean | null => (held.R ? false : held.S ? true : null);
      const applyForced = () => {
        const f = forced();
        if (f !== null && f !== q) {
          q = f;
          emit();
        }
      };
      for (const name of asyncPins) {
        const res = useResolver ? getPinResolver!(name) : null;
        if (res) {
          held[name] = res.getCurrentState() === 'HIGH';
          unsubs.push(
            res.onChange((state) => {
              held[name] = state === 'HIGH';
              applyForced();
            }),
          );
          continue;
        }
        const pin = getPin(name);
        if (pin === null) continue;
        unsubs.push(
          simulator.pinManager.onPinChange(pin, (_: number, s: boolean) => {
            held[name] = s;
            applyForced();
          }),
        );
      }
      const f0 = forced();
      if (f0 !== null) q = f0;

      if (useResolver) {
        const resClk = getPinResolver!('CLK');
        const resData = dataPins.map((n) => getPinResolver!(n));
        if (!resClk || resData.some((r) => r === null)) return () => {};
        prevClk = resClk.getCurrentState() === 'HIGH';
        resData.forEach((r, i) => {
          dataStates[i] = r!.getCurrentState() === 'HIGH';
        });
        unsubs.push(
          resClk.onChange((state) => {
            const s = state === 'HIGH';
            if (!prevClk && s && forced() === null) {
              q = sample(q, dataStates);
              emit();
            }
            prevClk = s;
          }),
        );
        resData.forEach((r, i) => {
          unsubs.push(
            r!.onChange((state) => {
              dataStates[i] = state === 'HIGH';
            }),
          );
        });
      } else {
        const clkPin = getPin('CLK');
        const dataPinIds = dataPins.map((n) => getPin(n));
        if (clkPin === null || dataPinIds.some((p) => p === null)) return () => {};
        unsubs.push(
          simulator.pinManager.onPinChange(clkPin, (_: number, s: boolean) => {
            if (!prevClk && s && forced() === null) {
              q = sample(q, dataStates);
              emit();
            }
            prevClk = s;
          }),
        );
        dataPinIds.forEach((p, i) => {
          unsubs.push(
            simulator.pinManager.onPinChange(p!, (_: number, s: boolean) => {
              dataStates[i] = s;
            }),
          );
        });
      }

      emit(); // Drive initial Q / Qbar

      return () => unsubs.forEach((u) => u());
    },
  };
}

// D flip-flop: Q ← D on rising CLK
register(
  'flip-flop-d',
  ['CLK', 'D', 'Q', 'Qbar'],
  edgeTriggeredFF(['D'], false, (_q, [d]) => d),
);

// D flip-flops with asynchronous reset, and with set and reset (active high)
register(
  'flip-flop-dr',
  ['CLK', 'D', 'R', 'Q', 'Qbar'],
  edgeTriggeredFF(['D'], false, (_q, [d]) => d, ['R']),
);
register(
  'flip-flop-dsr',
  ['CLK', 'D', 'S', 'R', 'Q', 'Qbar'],
  edgeTriggeredFF(['D'], false, (_q, [d]) => d, ['S', 'R']),
);

// T flip-flop: Q ← Q ⊕ T on rising CLK (toggle when T=1)
register(
  'flip-flop-t',
  ['CLK', 'T', 'Q', 'Qbar'],
  edgeTriggeredFF(['T'], false, (q, [t]) => (t ? !q : q)),
);

// JK flip-flop:
//   J=0, K=0 → hold
//   J=1, K=0 → set (Q=1)
//   J=0, K=1 → reset (Q=0)
//   J=1, K=1 → toggle
register(
  'flip-flop-jk',
  ['CLK', 'J', 'K', 'Q', 'Qbar'],
  edgeTriggeredFF(['J', 'K'], false, (q, [j, k]) => {
    if (j && k) return !q;
    if (j) return true;
    if (k) return false;
    return q;
  }),
);

register('logic-gate-and-3', ['A', 'B', 'C', 'Y'], nInputGate(['A', 'B', 'C'], allTrue));
register('logic-gate-or-3', ['A', 'B', 'C', 'Y'], nInputGate(['A', 'B', 'C'], anyTrue));
register('logic-gate-nand-3', ['A', 'B', 'C', 'Y'], nInputGate(['A', 'B', 'C'], notAll));
register('logic-gate-nor-3', ['A', 'B', 'C', 'Y'], nInputGate(['A', 'B', 'C'], notAny));
register('logic-gate-and-4', ['A', 'B', 'C', 'D', 'Y'], nInputGate(['A', 'B', 'C', 'D'], allTrue));
register('logic-gate-or-4', ['A', 'B', 'C', 'D', 'Y'], nInputGate(['A', 'B', 'C', 'D'], anyTrue));
register('logic-gate-nand-4', ['A', 'B', 'C', 'D', 'Y'], nInputGate(['A', 'B', 'C', 'D'], notAll));
register('logic-gate-nor-4', ['A', 'B', 'C', 'D', 'Y'], nInputGate(['A', 'B', 'C', 'D'], notAny));

// ─── Buffer and 2:1 multiplexer ──────────────────────────────────────────────
// Buffer: Y = A. Multiplexer: Y = A while SEL is low, B while it is high.
register('logic-gate-buffer', ['A', 'Y'], nInputGate(['A'], ([a]) => a));
register('logic-gate-mux', ['A', 'B', 'SEL', 'Y'], nInputGate(['A', 'B', 'SEL'], ([a, b, sel]) => (sel ? b : a)));

// ─── NOT (inverter) ───────────────────────────────────────────────────────────
register('logic-gate-not', ['A', 'Y'], {
  attachEvents: (element, simulator, getPin, _componentId, getPinResolver) => {
    const pinY = getPin('Y');
    if (pinY === null) return () => {};

    if (typeof getPinResolver === 'function') {
      const resA = getPinResolver('A');
      if (!resA) return () => {};
      simulator.setPinState(pinY, resA.getCurrentState() !== 'HIGH');
      return resA.onChange((state) => {
        simulator.setPinState(pinY, state !== 'HIGH');
      });
    }

    const pinA = getPin('A');
    if (pinA === null) return () => {};

    const unsub = simulator.pinManager.onPinChange(pinA, (_: number, s: boolean) => {
      simulator.setPinState(pinY, !s);
    });

    simulator.setPinState(pinY, true); // NOT LOW = HIGH (initial LOW input → HIGH output)

    return unsub;
  },
});
