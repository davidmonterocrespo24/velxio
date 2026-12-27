import { AVRSimulator } from '../../simulation/AVRSimulator';
import { PinManager } from '../../simulation/PinManager';
import { avrProgram } from './avrProgram';

export interface PinEdge {
  pin: number;
  high: boolean;
  cycle: number;
}

interface Cpu {
  cycles: number;
  pc: number;
  data: Uint8Array;
  readData(addr: number): number;
  writeData(addr: number, value: number, mask?: number): void;
}

/** A board that runs a program in AVR assembly, with the edges of its pins in CPU cycles and the text of its USARTs. */
export function avrBench(source: string, variant: 'uno' | 'mega' | 'tiny85' = 'uno') {
  const sim = new AVRSimulator(new PinManager(), variant);
  const edges: PinEdge[] = [];
  const sent = ['', '', '', ''];
  sim.onPinChangeWithTime = (pin, high, ms) =>
    edges.push({ pin, high, cycle: Math.round(ms * 16_000) });
  const { uartPorts } = sim as unknown as {
    uartPorts: Array<{ setTxHandler(handler: (byte: number) => void): void }>;
  };
  uartPorts.forEach((port, n) =>
    port.setTxHandler((byte) => (sent[n] += String.fromCharCode(byte))),
  );
  sim.loadHex(avrProgram(source));
  const cpu = (): Cpu => (sim as unknown as { cpu: Cpu }).cpu;
  return {
    sim,
    edges,
    sent,
    cpu,
    /** Runs for this many cycles, to the end of the instruction. */
    run(cycles: number): void {
      const end = cpu().cycles + cycles;
      while (cpu().cycles < end) sim.step();
    },
    /** Reads and writes registers between two instructions, as LDS and STS do. */
    peek: (addr: number): number => cpu().readData(addr),
    poke: (addr: number, value: number): void => cpu().writeData(addr, value),
    /** The high byte first, as the chip asks for. */
    poke16(addr: number, value: number): void {
      cpu().writeData(addr + 1, value >> 8);
      cpu().writeData(addr, value & 0xff);
    },
  };
}
