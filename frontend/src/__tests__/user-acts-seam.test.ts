/**
 * The way from what a user does on a drawing to the part's simulation
 * (simulation/parts/userActs.ts): straight through as it is, and an overlay's
 * once one is installed. The remote's repeats and the dial's pulses go by it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import type { PartSimulationLogic } from '../simulation/parts/PartSimulationRegistry';
import { installUserActs, userActs, type UserActs } from '../simulation/parts/userActs';
import '../simulation/parts/BasicParts';
import '../simulation/parts/ProtocolParts';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  installUserActs(null);
  vi.useRealTimers();
});

/** A drawing that only has listeners. */
function drawing() {
  const heard = new Map<string, (ev: unknown) => void>();
  return {
    addEventListener: (type: string, listener: (ev: unknown) => void) => void heard.set(type, listener),
    removeEventListener: (type: string) => void heard.delete(type),
    say: (type: string, detail: unknown = {}) => heard.get(type)?.({ type, detail }),
  };
}
type AttachArgs = Parameters<NonNullable<PartSimulationLogic['attachEvents']>>;

describe('the acts of a user, with nothing installed', () => {
  it('attach a part as it is, and detach it by what it returned', () => {
    const detach = vi.fn();
    const attachEvents = vi.fn(() => detach);
    const part = [{}, {}, () => 4, 'btn', undefined] as unknown as AttachArgs;
    const off = userActs.attach('uno', { attachEvents }, part);
    expect(attachEvents.mock.calls).toEqual([part]);
    expect(off).toBe(detach);
  });

  it('are done at once, and a drawing is never ahead of the circuit', () => {
    const run = vi.fn();
    userActs.act('btn', run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(userActs.ahead('btn', 'pressed')).toBe(false);
  });

  it('go on by the browser’s timers', () => {
    const told: string[] = [];
    userActs.after(() => told.push('once'), 60);
    userActs.after(() => told.push('never'), 60)();
    const end = userActs.every(() => told.push('again'), 100);
    vi.advanceTimersByTime(59);
    expect(told).toEqual([]);
    vi.advanceTimersByTime(241);
    end();
    vi.advanceTimersByTime(1000);
    expect(told).toEqual(['once', 'again', 'again', 'again']);
  });
});

describe('an overlay that has taken the way over', () => {
  const own: UserActs = {
    attach: vi.fn(() => () => {}),
    act: vi.fn(),
    ahead: vi.fn(() => true),
    after: vi.fn(() => () => {}),
    every: vi.fn(() => () => {}),
  };

  it('is asked instead, until it is taken away', () => {
    installUserActs(own);
    expect(userActs).toBe(own);
    expect(userActs.ahead('btn', 'pressed')).toBe(true);
    installUserActs(null);
    expect(userActs.ahead('btn', 'pressed')).toBe(false);
  });

  it('counts the repeats of a remote that is held, and the pulses of a dial', () => {
    installUserActs(own);
    const remote = drawing();
    PartSimulationRegistry.get('ir-remote')!.attachEvents!(remote as never, {} as never, () => null, 'remote');
    const silent = vi.spyOn(console, 'warn').mockImplementation(() => {});
    remote.say('button-press', { irCode: 0x45 });
    silent.mockRestore();
    expect(vi.mocked(own.every).mock.calls).toEqual([[expect.any(Function), 108]]);

    const levels: Array<[number, boolean]> = [];
    const dial = drawing();
    const board = { setPinState: (pin: number, level: boolean) => void levels.push([pin, level]) };
    PartSimulationRegistry.get('rotary-dialer')!.attachEvents!(dial as never, board as never, (name) => (name === 'DIAL' ? 2 : 3), 'dial');
    levels.length = 0;
    dial.say('dial-end', { digit: 1 });
    const after = vi.mocked(own.after).mock.calls;
    // Each pulse is asked for when the one before it is over.
    for (let i = 0; i < after.length; i++) after[i][0]();
    expect(after.map(([, ms]) => ms)).toEqual([100, 60, 60]);
    expect(levels).toEqual([[3, false], [3, true], [2, true]]);
    // Nothing is left to the browser.
    expect(vi.getTimerCount()).toBe(0);
  });
});
