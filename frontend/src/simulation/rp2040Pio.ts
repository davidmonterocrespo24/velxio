import type { FIFO, RPPIO, StateMachine } from 'rp2040js';
import type { Rp2040Clock } from './rp2040Clock';

/** Times are in 1/256 of a cycle here: a clock divider has 8 bits of fraction, and none is ever rounded away. */
const PARTS = 256;

// Registers of a block. Each machine has six from SM0_CLKDIV on, and these offsets into them.
const CTRL = 0x00;
const INSTR_MEM0 = 0x48;
const SM0_CLKDIV = 0xc8;
const SM3_PINCTRL = 0x124;
const SM_BYTES = 0x18;
const CLKDIV = 0x00;
const SHIFTCTRL = 0x08;
const INSTR = 0x10;

// The CTRL of a pin holds its input override. STATUS and CTRL of the 30 pins come first in the bank.
const IO_BANK0 = 0x40014000;
const GPIO29_CTRL = 0xec;

const EXECCTRL_SIDE_EN = 1 << 30;
const EXECCTRL_EXEC_STALLED = 1 << 31;
/** `nop` as it is assembled, `mov y, y`, without its delay and side-set. */
const NOP = 0xa042;
/** The engine's WaitType.IRQ, which it does not export. */
const WAIT_IRQ = 4;

/** Turns of a loop: what each takes, in ticks and off X and Y, and the pins that it looks at, a bit for each. */
interface Loop {
  turns: number;
  ticks: number;
  x: number;
  y: number;
  pins: number;
}

/** True if an instruction looks at an IRQ flag or moves one, or runs another that may. */
function usesFlags(opcode: number): boolean {
  switch (opcode >>> 13) {
    case 1: // wait irq
      return (opcode & 0x60) === 0x40;
    case 3: // out exec
      return (opcode & 0xe0) === 0xe0;
    case 5: // mov exec
      return (opcode & 0xe0) === 0x80;
    case 6: // irq
      return true;
    default:
      return false;
  }
}

/** True if the side-set of an instruction leaves the pins as they are. */
function pinsStay(sm: StateMachine, opcode: number): boolean {
  const { pio, sidesetCount } = sm;
  const field = (opcode >> 8) & 0x1f;
  const optional = (sm.execCtrl & EXECCTRL_SIDE_EN) !== 0;
  if (sidesetCount === 0 || (optional && (field & 0x10) === 0)) return true;
  const { pinValues, pinDirections } = pio;
  sm.setSideset(field >> (5 - sidesetCount), optional ? sidesetCount - 1 : sidesetCount);
  const stay = pio.pinValues === pinValues && pio.pinDirections === pinDirections;
  pio.pinValues = pinValues;
  pio.pinDirections = pinDirections;
  return stay;
}

/**
 * The loop of jumps that a machine is at the top of, or null if it does
 * anything else on its way back here.
 *
 * A PIO program waits by jumping: `jmp x--` to itself, `jmp !x` until the CPU
 * sends something, three jumps for each step of a servo's pulse. A turn moves
 * nothing but X and Y, by one at most, so every turn goes the way of this one
 * until the counter that a condition looks at gets to it.
 */
function workOut(sm: StateMachine): Loop | null {
  const { instructions } = sm.pio;
  let { pc } = sm;
  let x = sm.x >>> 0;
  let y = sm.y >>> 0;
  let ticks = 0;
  let pins = 0;
  // The least that a condition found in X, in Y and in X - Y, and the most in X - Y.
  let leastX = Infinity;
  let leastY = Infinity;
  let leastGap = Infinity;
  let mostGap = 0;
  for (let n = 0; n < instructions.length; n++) {
    const opcode = instructions[pc];
    const jump = opcode >>> 13 === 0;
    if ((!jump && (opcode & 0xe0ff) !== NOP) || !pinsStay(sm, opcode)) return null;
    let taken = false;
    if (jump) {
      const condition = (opcode >> 5) & 7;
      switch (condition) {
        case 1: // !x
          taken = x === 0;
          leastX = Math.min(leastX, x);
          break;
        case 2: // x--
          taken = x !== 0;
          leastX = Math.min(leastX, x);
          x = (x - 1) >>> 0;
          break;
        case 3: // !y
          taken = y === 0;
          leastY = Math.min(leastY, y);
          break;
        case 4: // y--
          taken = y !== 0;
          leastY = Math.min(leastY, y);
          y = (y - 1) >>> 0;
          break;
        case 5: {
          // x!=y
          const gap = (x - y) >>> 0;
          taken = gap !== 0;
          leastGap = Math.min(leastGap, gap);
          mostGap = Math.max(mostGap, gap);
          break;
        }
        default: // always, pin, !osre
          taken = sm.jmpCondition(condition);
          if (condition === 6) pins = 1 << sm.jmpPin;
      }
    }
    ticks += 1 + ((opcode >> 8) & 0x1f & ((1 << (5 - sm.sidesetCount)) - 1));
    if (taken) pc = opcode & 0x1f;
    else pc = pc === sm.wrapTop ? sm.wrapBottom : (pc + 1) & 0x1f;
    if (pc !== sm.pc) continue;

    const offX = (sm.x - x) >>> 0;
    const offY = (sm.y - y) >>> 0;
    if (offX > 1 || offY > 1) return null;
    let turns = Math.min(offX ? leastX : Infinity, offY ? leastY : Infinity);
    if (offX !== offY && leastGap === 0) turns = 0;
    else if (offX > offY) turns = Math.min(turns, leastGap);
    else if (offY > offX) turns = Math.min(turns, 2 ** 32 - mostGap);
    // A condition that found its counter at zero finds something else next time.
    return { turns: Math.max(1, turns), ticks, x: offX, y: offY, pins };
  }
  return null;
}

/** A FIFO of another depth, and empty. The object stays: the radio of a Pico W listens on it. */
function resize(fifo: FIFO, words: number): void {
  Object.assign(fifo, { buffer: new Uint32Array(words), start: 0 });
  fifo.reset();
}

/** A state machine on the ticks of its clock divider. */
class Machine {
  /** When there is something for it to do: never while it is off, stalled, or in a loop without an end. */
  due = Infinity;
  private readonly sm: StateMachine;
  private readonly block: Block;
  /** The tick of its next instruction, or of the last time it looked at the one it is stalled on. */
  private next = 0;
  /** From one tick to the next, and the first tick at that rate. */
  private period = PARTS;
  private first = 0;
  private loop: Loop | null = null;
  /** Nothing has moved since its last jump back but its registers, by its own doing or another's. */
  private idle = false;
  /** Its tick at that jump and its registers, if that was so of the turn before as well. */
  private seen: number[] | null = null;
  /** It is running an instruction, so a stall it comes to is its own to look at. */
  private busy = false;
  /** The instruction it is stalled on came through SMx_INSTR, not from the program. */
  private forced = false;

  constructor(sm: StateMachine, block: Block) {
    this.sm = sm;
    this.block = block;
    const { checkWait, readFIFO, restart, writeFIFO, writeUint32 } = sm;

    // The engine asks wherever a stall may be over, and goes on from there. The
    // chip looks at the next tick of the machine, and not at all while it is
    // off, but for an instruction that came through SMx_INSTR.
    sm.checkWait = () => {
      if (!sm.waiting) return;
      if (!this.busy && sm.enabled) {
        if (this.due === Infinity) this.wake();
        return;
      }
      if (!this.busy && !this.forced) return;
      const { pc } = sm;
      checkWait.call(sm);
      if (sm.waiting) return;
      if (this.forced) sm.pc = pc;
      this.forced = false;
      // `wait 1 irq` has taken its flag down, and the engine tells nobody.
      if (sm.waitType === WAIT_IRQ && sm.waitPolarity) sm.pio.irqUpdated();
    };
    sm.readFIFO = () => {
      this.stir();
      return readFIFO.call(sm);
    };
    sm.writeFIFO = (value) => {
      this.stir();
      writeFIFO.call(sm, value);
    };
    sm.restart = () => {
      restart.call(sm);
      this.release();
      this.next = this.tick;
    };
    sm.clkDivRestart = () => this.divide(this.block.end - PARTS + this.period);
    sm.writeUint32 = (offset, value) => {
      const { tick } = this;
      if (offset === SHIFTCTRL) this.join(value >>> 30);
      if (offset !== INSTR) {
        writeUint32.call(sm, offset, value);
        // The tick that is on its way comes when it would have.
        if (offset === CLKDIV) this.divide(tick, sm.clockDivInt || 0x10000, sm.clockDivFrac);
        return;
      }
      // Runs at once, instead of whatever the machine was stalled on or sitting out.
      const { cycles } = sm;
      this.release();
      this.forced = true;
      this.busy = true;
      writeUint32.call(sm, offset, value);
      this.busy = false;
      this.forced = sm.waiting;
      this.next = sm.waiting ? tick : tick + (sm.cycles - cycles - 1) * this.period;
    };
  }

  /** The first tick after the cycle that runs. */
  private get tick(): number {
    const { next, period } = this;
    const tick = next - Math.floor((next - this.block.end) / period) * period;
    return Math.max(this.first, tick);
  }

  /** Its ticks come from `first` on, one every `int` cycles and `frac` parts. What it sits out stays as many ticks. */
  private divide(first: number, int?: number, frac = 0): void {
    const rest = Math.max(0, (this.next - this.tick) / this.period);
    if (int) this.period = int * PARTS + frac;
    this.first = first;
    this.next = first + rest * this.period;
  }

  /** Out of the stall it is in, with nothing done. */
  private release(): void {
    this.sm.waiting = false;
    this.sm.execCtrl &= ~EXECCTRL_EXEC_STALLED;
    this.forced = false;
  }

  /** It is due. */
  step(): void {
    const { sm, loop } = this;
    const { pc, pio } = sm;
    if (loop) this.turn(loop, loop.turns);
    const opcode = pio.instructions[pc];
    const { pinDirections, pinValues } = pio;
    this.execute();
    if (
      sm.waiting ||
      pio.pinValues !== pinValues ||
      pio.pinDirections !== pinDirections ||
      usesFlags(opcode)
    )
      this.idle = false;
    this.due = sm.waiting ? Infinity : this.next;
    if (!sm.waiting && sm.pc <= pc) this.loop = workOut(sm) ?? this.idleTurn();
    if (this.loop) this.due += this.loop.turns * this.loop.ticks * this.period;
  }

  /**
   * The loop it has just gone round, if that turn left everything as it was. A
   * program that polls, for an encoder or a chip select, goes round like this
   * until a pin or a FIFO moves.
   */
  private idleTurn(): Loop | null {
    const { sm, idle, next, seen } = this;
    this.idle = true;
    this.seen = idle
      ? [
          next,
          sm.pc,
          sm.x,
          sm.y,
          sm.inputShiftReg,
          sm.inputShiftCount,
          sm.outputShiftReg,
          sm.outputShiftCount,
          sm.rxFIFO.itemCount,
          sm.txFIFO.itemCount,
        ]
      : null;
    if (!seen || !this.seen?.every((value, i) => i === 0 || value === seen[i])) return null;
    return { turns: Infinity, ticks: (next - seen[0]) / this.period, x: 0, y: 0, pins: -1 };
  }

  /** The instruction it is at, or another look at the one it is stalled on. */
  private execute(): void {
    const { sm } = this;
    let { cycles } = sm;
    this.busy = true;
    if (sm.waiting) {
      sm.checkWait();
      cycles--; // the engine has counted the instruction, but not this tick of it
    } else {
      sm.updatePC = true;
      sm.executeInstruction(sm.pio.instructions[sm.pc]);
      if (sm.updatePC) sm.nextPC();
    }
    this.busy = false;
    if (!sm.waiting) this.next += (sm.cycles - cycles) * this.period;
  }

  /** So many turns of the loop have gone by. */
  private turn(loop: Loop, turns: number): void {
    const { sm } = this;
    sm.x = (sm.x - loop.x * turns) >>> 0;
    sm.y = (sm.y - loop.y * turns) >>> 0;
    this.next += turns * loop.ticks * this.period;
    this.loop = null;
  }

  /** Puts its registers where they are in this cycle, before they are read or changed. */
  settle(): void {
    const { loop } = this;
    this.idle = false;
    if (!loop) return;
    const { end } = this.block;
    const gone = Math.max(0, Math.floor((end - 1 - this.next) / (loop.ticks * this.period)));
    this.turn(loop, Math.min(gone, loop.turns));
    this.due = this.next;
    while (this.due < end) this.step();
    this.settle(); // the turn may have a loop of its own in it
  }

  /** The same before something moves that a loop looks at: these pins, or its FIFOs. */
  stir(pins = -1): void {
    this.idle = false;
    if (!this.loop || (this.loop.pins & pins) === 0) return;
    this.settle();
    this.block.arm();
  }

  /** It looks, or goes on, at its next tick. */
  private wake(): void {
    this.next = Math.max(this.next, this.tick);
    this.due = this.next;
    this.block.arm();
  }

  /** The registers of its block have been written. */
  refresh(): void {
    if (!this.sm.enabled) this.due = Infinity;
    else if (this.due !== this.next) this.wake();
  }

  /**
   * FJOIN: one FIFO takes the words of the other, which is then full and empty
   * at once. A change of the bits empties both, and is how pio_sm_clear_fifos()
   * does it. The engine keeps two FIFOs of four and never empties them.
   */
  private join(joined: number): void {
    const { sm } = this;
    if (joined === sm.shiftCtrl >>> 30) return;
    resize(sm.txFIFO, [4, 8, 0, 0][joined]);
    resize(sm.rxFIFO, [4, 0, 8, 0][joined]);
    const dma = sm as unknown as { updateDMATx(): void; updateDMARx(): void };
    dma.updateDMATx();
    dma.updateDMARx();
    sm.pio.checkInterrupts();
  }
}

/** A PIO block: four machines, and an alarm for the first of them that is due. */
class Block {
  private readonly pio: RPPIO;
  private readonly clock: Rp2040Clock;
  readonly machines: Machine[];
  private readonly alarm: { schedule(nanos: number): void; cancel(): void };
  /** The cycle that the alarm is set for, and whether that one runs. */
  private at = Infinity;
  private running = false;

  constructor(pio: RPPIO, clock: Rp2040Clock) {
    this.pio = pio;
    this.clock = clock;
    this.machines = pio.machines.map((sm) => new Machine(sm, this));
    this.alarm = clock.mcu.clock.createAlarm(() => this.run());
    pio.run = () => {}; // the alarm does
    const { readUint32, writeUint32 } = pio;
    pio.writeUint32 = (offset, value) => {
      if (offset !== CTRL && (offset < INSTR_MEM0 || offset > SM3_PINCTRL)) {
        writeUint32.call(pio, offset, value);
        return;
      }
      for (const machine of this.machines) machine.settle();
      writeUint32.call(pio, offset, value);
      for (const machine of this.machines) machine.refresh();
      pio.checkChangedPins(); // by an instruction through SMx_INSTR
      this.arm();
    };
    pio.readUint32 = (offset) => {
      const machine = this.machines[Math.floor((offset - SM0_CLKDIV) / SM_BYTES)];
      if (machine) {
        machine.settle();
        this.arm();
      }
      return readUint32.call(pio, offset);
    };
  }

  /** Where the cycle that runs ends. */
  get end(): number {
    return ((this.running ? this.at : this.clock.cycle) + 1) * PARTS;
  }

  private run(): void {
    this.running = true;
    const { end } = this;
    for (const machine of this.machines) if (machine.due < end) machine.step();
    this.pio.checkChangedPins();
    this.running = false;
    this.arm();
  }

  /** Sets the alarm for the first machine that is due. */
  arm(): void {
    if (this.running) return;
    let due = Infinity;
    for (const machine of this.machines) due = Math.min(due, machine.due);
    this.at = Math.floor(due / PARTS);
    if (this.at === Infinity) this.alarm.cancel();
    else this.alarm.schedule(this.clock.nanosUntil(this.at));
  }
}

/**
 * Puts the PIO of an RP2040 on the clock of its chip.
 *
 * rp2040js knows what an instruction of a state machine does, not when: its
 * `RPPIO.run()` steps the four machines of a block together, switched on or
 * not, from a timer of the page, and the dividers and the delays are counted
 * but never waited for. On the chip each machine runs on the ticks of a divider
 * of its own, which nothing stops. Here it does so from an alarm on the
 * engine's clock, as the edges of the PWM do: what it does comes at its
 * nanosecond, whether the CPU executes, sleeps or has a wait skipped for it,
 * and no tick is lost or gained.
 *
 * A machine costs nothing while nothing comes of it. It sits out a delay or a
 * stall, and it goes in one go round a loop of jumps (`workOut`) and round one
 * that polls and finds nothing new (`idleTurn`).
 */
export function clockPio(clock: Rp2040Clock): void {
  const { mcu } = clock;
  const blocks = mcu.pio.map((pio) => new Block(pio, clock));
  const machines = blocks.flatMap((block) => block.machines);
  mcu.addClockListener(() => {
    for (const block of blocks) block.arm();
  });
  for (const gpio of mcu.gpio) {
    const { setInputValue } = gpio;
    gpio.setInputValue = (value) => {
      for (const machine of machines) machine.stir(1 << gpio.index);
      setInputValue.call(gpio, value);
    };
  }
  // An override turns what the PIO reads of a pin as a level does, and the engine tells nobody.
  const io = mcu.findPeripheral(IO_BANK0);
  const { writeUint32 } = io;
  io.writeUint32 = (offset, value) => {
    const ofPin = offset <= GPIO29_CTRL;
    if (ofPin) for (const machine of machines) machine.stir();
    writeUint32.call(io, offset, value);
    if (ofPin) for (const sm of mcu.pio.flatMap((pio) => pio.machines)) sm.checkWait();
  };
}
