/**
 * A Pico whose program restarts it (velxio/velxio-prod#680).
 *
 * The watchdog when it has run out, its TRIGGER bit and SYSRESETREQ all end in
 * a chip as after power on that runs on in the same run, with what the RP2040
 * keeps over such a restart (datasheet 2.12 to 2.14 and 4.7). Around the chip
 * nothing starts over: not the board's time, not the levels on its pads.
 *
 * The program below counts its boots in RAM and then does what a list there
 * says: a word to an address, one after the other, until an address of 0 at
 * which it spins. Where it is in the list stands in RAM too, so the next boot
 * goes on after the store that ended the one before. It has a second entry,
 * which makes the count 100.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator, rpPadLevel } from '../simulation/RP2040Simulator';

const BOOTS = 0x20000800;
const PLACE = BOOTS + 4;
const WORD = BOOTS + 8;
const LIST = 0x20001000;

const PROGRAM = [
  0x4807, //        ldr   r0, =BOOTS
  0x6801, //        ldr   r1, [r0]
  0xe001, //        b     count
  0x4806, // other: ldr   r0, =BOOTS
  0x2163, //        movs  r1, #99
  0x3101, // count: adds  r1, #1
  0x6001, //        str   r1, [r0]
  0x6842, //        ldr   r2, [r0, #4]
  0xca18, // next:  ldmia r2!, {r3, r4}
  0x6042, //        str   r2, [r0, #4]
  0x2b00, //        cmp   r3, #0
  0xd001, //        beq   done
  0x601c, //        str   r4, [r3]
  0xe7f9, //        b     next
  0xe7fe, // done:  b     done
  0xbf00,
  BOOTS & 0xffff,
  BOOTS >>> 16,
];
const OTHER = 0x10000007;

const PSM_WDSEL = 0x40010008;
/** What the SDK's watchdog_reboot() selects: all but the two oscillators. */
const ALL_BUT_OSCILLATORS = 0x1fffc;
const WATCHDOG = 0x40058000;
const TRIGGER_AND_NO_ENABLE = 0x80000000;
const ENABLE = 1 << 30;
const LOAD = WATCHDOG + 4;
const REASON = WATCHDOG + 8;
const SCRATCH = WATCHDOG + 0xc;
const AIRCR = 0xe000ed0c;
const SYSRESETREQ = 0x05fa0004;
const TIMERAWL = 0x40054028;
const UART0_CR = 0x40034030;
const OUT_SET = 0xd0000014;
const OE = 0xd0000020;
const OE_SET = 0xd0000024;
const IN = 0xd0000004;
const FUNCSEL = (pin: number) => 0x40014004 + 8 * pin;
const SIO = 5;
const PAD = (pin: number) => 0x4001c004 + 4 * pin;
/** The input buffer on, no pull. */
const INPUT = 0x42;

type Store = [address: number, value: number];
const END: Store = [0, 0];
const SELECT: Store = [PSM_WDSEL, ALL_BUT_OSCILLATORS];
/** LOAD counts down twice in a microsecond (RP2040-E1). */
const runOut = (ms: number): Store[] => [SELECT, [LOAD, ms * 2000], [WATCHDOG, ENABLE], END];
const TRIGGER: Store[] = [SELECT, [WATCHDOG, TRIGGER_AND_NO_ENABLE]];
const CORE: Store[] = [[AIRCR, SYSRESETREQ]];
const WAYS: Array<[string, Store[], number]> = [
  ['its watchdog has run out', runOut(1), 1],
  ['it writes the trigger bit of the watchdog', TRIGGER, 2],
  ['it writes SYSRESETREQ', CORE, 0],
];

/** Pin `pin` driven high. */
const high = (pin: number): Store[] => [
  [OUT_SET, 1 << pin],
  [OE_SET, 1 << pin],
  [FUNCSEL(pin), SIO],
];

/** A Pico that is to do what `list` says. */
function pico(...list: Store[]) {
  const sim = new RP2040Simulator(new PinManager());
  sim.loadBinary(btoa(String.fromCharCode(...PROGRAM.flatMap((op) => [op & 0xff, op >> 8]))));
  const chip = () => sim.getMCU()!;
  const read = (address: number) => chip().readUint32(address);
  chip().writeUint32(PLACE, LIST);
  [...list, END].flat().forEach((word, i) => chip().writeUint32(LIST + 4 * i, word));
  // One that fires again and again within one tick would never give the test back.
  const watchdog = chip().peripherals[0x40058] as unknown as { onWatchdogTrigger(): void };
  const heard = watchdog.onWatchdogTrigger;
  let fired = 0;
  watchdog.onWatchdogTrigger = () => {
    if (++fired > 10) throw new Error('the watchdog fires without end');
    heard();
  };
  // In short frames: what a restart leaves of one is in the next as well.
  const run = (ms: number) => {
    for (let left = ms * 125_000; left > 0; ) {
      const { cyclesAdvanced } = sim.runFrameForTime(Math.min(0.05, left / 125_000));
      if (cyclesAdvanced === 0) throw new Error('the board stands still');
      left -= cyclesAdvanced;
    }
  };
  return { sim, chip, read, run };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a Pico that its own program restarts', () => {
  it.each(WAYS)('starts over when %s, and runs on', (_, way, reason) => {
    const { read, run } = pico(...way, [WORD, 123]);
    run(5);
    expect([read(BOOTS), read(WORD)]).toEqual([2, 123]);
    expect(read(REASON)).toBe(reason);
  });

  it.each(WAYS)(
    'keeps its memories and the scratch registers when %s, and nothing else',
    (_, way) => {
      const { chip, read, run } = pico(
        [SCRATCH, 11],
        [SCRATCH + 4 * 7, 77],
        [UART0_CR, 0x301],
        ...high(4),
        ...way,
      );
      const uart = read(UART0_CR);
      chip().flash[0x100000] = 42; // as the program itself may have written it
      run(5);
      expect(read(BOOTS)).toBe(2);
      expect(chip().flash[0x100000]).toBe(42);
      expect([read(SCRATCH), read(SCRATCH + 4 * 7)]).toEqual([11, 77]);
      expect([read(UART0_CR), read(OE)]).toEqual([uart, 0]);
    },
  );

  it('counts its own time from the restart on', () => {
    const { read, run } = pico(...runOut(3));
    run(10);
    expect(read(TIMERAWL) / 1000).toBeCloseTo(7, 1);
  });

  it('is left alone by a watchdog that is to reset nothing, and by a wrong key', () => {
    const { read, run } = pico(
      [PSM_WDSEL, 0],
      [WATCHDOG, TRIGGER_AND_NO_ENABLE],
      [AIRCR, 4],
      [WORD, 123],
    );
    run(5);
    expect([read(BOOTS), read(WORD), read(REASON)]).toEqual([1, 123, 2]);
  });

  it('has a watchdog that counts on when the core alone is restarted, and rests when it has fired', () => {
    const { sim, read, run } = pico(...runOut(4).slice(0, -1), ...CORE);
    run(3.9);
    expect([read(BOOTS), read(REASON)]).toEqual([2, 0]);
    run(0.2);
    expect([read(BOOTS), read(REASON)]).toEqual([3, 1]);
    run(20);
    expect(read(BOOTS)).toBe(3);
    expect(sim.getCurrentCycles() / 125_000).toBeCloseTo(24.1, 0);
  });

  it.each(WAYS)(
    'starts at the vector of watchdog_reboot(pc, sp) when %s, but only once',
    (_, way) => {
      const { chip, read, run } = pico(
        [SCRATCH + 4 * 4, 0xb007c0d3],
        [SCRATCH + 4 * 5, OTHER ^ 0x4ff83f2d],
        [SCRATCH + 4 * 6, 0x20030000],
        [SCRATCH + 4 * 7, OTHER],
        ...way,
        ...runOut(10),
      );
      run(5);
      expect([read(BOOTS), chip().core.SP, read(SCRATCH + 4 * 4)]).toEqual([100, 0x20030000, 0]);
      run(10);
      expect(read(BOOTS)).toBe(101);
      expect(chip().core.SP).not.toBe(0x20030000);
    },
  );

  it('gives the page its turn at every restart, and has the rest of the frame after it', () => {
    const { sim, read } = pico(...CORE, ...CORE, ...CORE);
    const frames = [1, 2, 3, 4].map(() => {
      const { cyclesAdvanced } = sim.runFrameForTime(1);
      return [read(BOOTS), Math.round(cyclesAdvanced / 125_000)];
    });
    expect(frames).toEqual([
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 4],
    ]);
  });

  it('starts from nothing when it is switched off and on', () => {
    const { sim, chip, read, run } = pico([SCRATCH, 11], ...TRIGGER);
    chip().flash[0x100000] = 42;
    run(2);
    sim.reset();
    expect([read(BOOTS), read(SCRATCH), read(REASON), chip().flash[0x100000]]).toEqual([
      0, 0, 0, 0xff,
    ]);
    expect(sim.getCurrentCycles()).toBe(0);
    // A restart that was under way when it happened is not carried out any more.
    chip().writeUint32(...SELECT);
    chip().writeUint32(WATCHDOG, TRIGGER_AND_NO_ENABLE);
    const mcu = chip();
    sim.reset();
    const fresh = chip();
    expect(fresh).not.toBe(mcu);
    sim.runFrameForTime(1);
    expect(chip()).toBe(fresh);
    expect(sim.guestHeld).toBe(false);
  });
});

describe('what is around a Pico that restarts', () => {
  it.each(WAYS)('has a time that goes on when %s', (_, way) => {
    const { sim, read, run } = pico(...way);
    const { clock } = sim.getBusBinding();
    const seen: Array<[string, number]> = [];
    const at = () => sim.getCurrentCycles();
    sim.pinManager.onPinChange(7, (_pin, level) => seen.push([`GP7 ${level}`, at()]));
    sim.schedulePinChange(7, true, 400_000);
    clock!.at(300_000, () => seen.push(['timer', at()]));
    const off = clock!.at(350_000, () => seen.push(['cancelled', at()]));
    run(2);
    expect(read(BOOTS)).toBe(2);
    off();
    expect(at()).toBeGreaterThanOrEqual(250_000);
    expect(sim.getCurrentNanos()).toBe(at() * 8);
    expect(sim.scopeClockMs()).toBeCloseTo(at() / 125_000, 6);
    run(2);
    expect(seen.map(([what]) => what)).toEqual(['timer', 'GP7 true']);
    expect(seen[0][1] - 300_000).toBeLessThan(200);
    expect(seen[1][1] - 400_000).toBeLessThan(200);
  });

  it('hears the pads that the chip lets go of, and no edge of the others', () => {
    const pins = [4, 5, 6, 8];
    const { sim, read, run } = pico(
      ...high(4),
      ...high(5),
      [FUNCSEL(6), SIO],
      [OE_SET, 1 << 6],
      ...runOut(2),
      ...pins.map((pin): Store => [PAD(pin), INPUT]),
    );
    run(1);
    // The outside holds 5, 6 and 8 high: a pin that was high already, one that was driven low, and an input.
    for (const pin of [5, 6, 8]) sim.setPinState(pin, true);
    const levels: string[] = [];
    const drives: string[] = [];
    for (const pin of pins) {
      sim.pinManager.onPinChange(pin, (_, level) => levels.push(`${pin} ${level}`));
      sim.pinManager.onPadChange(pin, (pad) => drives.push(`${pin} ${pad.drive}`));
    }
    run(2);
    expect(read(BOOTS)).toBe(2);
    expect(levels).toEqual(['4 false', '6 true']);
    expect(drives.slice(0, 3)).toEqual(['4 z', '5 z', '6 z']);
    expect(pins.map((pin) => (read(IN) >>> pin) & 1)).toEqual([0, 1, 1, 1]);
    expect(sim.pinManager.getOutputPins().size).toBe(0);
  });

  it('gives nothing back that the circuit had from the program before', () => {
    const inputs = [4, 5].map((pin): Store => [PAD(pin), INPUT]);
    const { sim, read, run } = pico(...inputs, ...high(4), ...runOut(1), ...inputs);
    // GP5 on a wire to GP4.
    const seat = sim.seatReadBack({
      groups: () => [],
      chips: () => '',
      taken: () => false,
      ask: () => {},
      served: () => {},
    });
    const known = [['hz', { levels: [true, true], volts: [3.3, 3.3] }]] as const;
    seat.plan([{ id: 'wire', pins: [4, 5], chips: false, circuit: 1, known }]);
    run(0.5);
    expect((read(IN) >>> 4) & 3).toBe(3);
    run(1);
    expect([read(BOOTS), (read(IN) >>> 4) & 3]).toEqual([2, 0]);
  });

  it('has the line of a sensor at rest, and a Pico that is switched off and on too', () => {
    const { sim, chip, read, run } = pico(...runOut(1));
    sim.lineHub().attach({ sensor_type: 'dht22', pin: 4, temperature: 21, humidity: 40 });
    const line = () => rpPadLevel(chip().gpio[4]);
    run(3);
    expect([read(BOOTS), line()]).toEqual([2, true]);
    sim.reset();
    expect(line()).toBe(true);
  });

  it('tells the buses once, and leaves the voltages on the pads of the converter', () => {
    const { sim, chip, run } = pico(...runOut(1));
    const heard = vi.fn();
    sim.getBusBinding().setResetHandler!(heard);
    sim.setADCValue(1, 1234);
    const voltages = chip().adc.channelValues;
    run(3);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(chip().adc.channelValues).toBe(voltages);
    expect(voltages.slice(0, 5)).toEqual([2048, 1234, 2048, 2048, 876]);
  });

  it('shows the scope a pad that falls', () => {
    const { sim, run } = pico(...high(4), ...runOut(1));
    const samples: Array<[number, boolean]> = [];
    sim.onPinChangeWithTime = (pin, level, ms) => {
      if (pin === 4) samples.push([Math.round(ms), level]);
    };
    run(3);
    expect(samples.slice(-2)).toEqual([
      [0, true],
      [1, false],
    ]);
  });
});
