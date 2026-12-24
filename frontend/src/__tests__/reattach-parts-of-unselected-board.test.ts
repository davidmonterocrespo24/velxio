/**
 * Loading a program builds a board's MCU anew, with an ADC that has no level
 * on any channel. A part that sets its level once at attach time (a joystick
 * at rest, a potentiometer) only reaches the new MCU if it attaches again, and
 * DynamicComponent re-attaches every part when hexEpoch moves. That has to
 * happen for every board that gets a program, not only the selected one: with
 * two boards and the first one selected, Run all left a joystick on the second
 * board reading 0 V until it was moved (#453).
 *
 * Two Unos of the real store; the joystick is mounted the way the canvas
 * mounts it: attached to the simulator of the board its pins are wired to,
 * and attached again whenever hexEpoch moves.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});

import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts';

const HEX = readFileSync(
  fileURLToPath(new URL('./fixtures/avr-blink/avr-blink.ino.hex', import.meta.url)),
  'utf-8',
);
const HEX_SECOND = readFileSync(
  fileURLToPath(
    new URL('./fixtures/avr-serial-no-begin/avr-serial-no-begin.ino.hex', import.meta.url),
  ),
  'utf-8',
);

// Uno: A0 and A1 are pins 14 and 15, ADC channels 0 and 1.
const JOYSTICK_PINS: Record<string, number> = { VERT: 14, HORZ: 15 };

const teardown: Array<() => void> = [];

afterEach(() => {
  while (teardown.length) teardown.pop()!();
  const st = useSimulatorStore.getState();
  for (const b of [...st.boards]) st.removeBoard(b.id);
  st.setComponents([]);
});

describe('Run all with two boards (#453)', () => {
  it('re-attaches the parts of a board that is not selected when its program loads', () => {
    const st = useSimulatorStore.getState();
    st.addBoard('arduino-uno', 0, 0, 'uno-first');
    st.addBoard('arduino-uno', 300, 0, 'uno-second');
    st.setActiveBoardId('uno-first');
    st.setComponents([
      { id: 'stick', metadataId: 'analog-joystick', x: 0, y: 0, properties: {} },
    ] as never);

    // DynamicComponent: attach to the board the pins are wired to, and again
    // every time hexEpoch moves.
    let cleanup: (() => void) | void;
    const attach = () => {
      cleanup?.();
      cleanup = PartSimulationRegistry.get('analog-joystick')!.attachEvents!(
        new EventTarget() as unknown as HTMLElement,
        getBoardSimulator('uno-second') as never,
        (pin: string) => JOYSTICK_PINS[pin] ?? null,
        'stick',
      );
    };
    attach();
    let epoch = useSimulatorStore.getState().hexEpoch;
    teardown.push(
      useSimulatorStore.subscribe((s) => {
        if (s.hexEpoch === epoch) return;
        epoch = s.hexEpoch;
        attach();
      }),
    );
    teardown.push(() => cleanup?.());

    // Run all: every board gets its program, the first one still selected.
    st.compileBoardProgram('uno-first', HEX);
    st.compileBoardProgram('uno-second', HEX_SECOND);

    const adc = (getBoardSimulator('uno-second') as unknown as AVRSimulator).getADC()!;
    // At rest the joystick sits at the centre: VCC / 2 on both axes.
    expect(adc.channelValues[0]).toBeCloseTo(2.5, 1);
    expect(adc.channelValues[1]).toBeCloseTo(2.5, 1);

    // compiledHex still follows the selected board.
    expect(useSimulatorStore.getState().activeBoardId).toBe('uno-first');
    expect(useSimulatorStore.getState().compiledHex).toBe(HEX);
  });
});
