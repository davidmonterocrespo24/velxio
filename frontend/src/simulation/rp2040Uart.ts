/**
 * The transmit interrupt of the RP2040's UARTs (velxio/velxio-prod#586).
 *
 * It rises when the transmit FIFO falls to its level because a byte has left,
 * and once the program has cleared it, it stays down until that happens again
 * (RP2040 datasheet 4.2.6.3). rp2040js raises it whenever it looks at the
 * interrupts of the UART, after the write that clears it too. So the handler
 * of a driver that has it on never came to an end: MicroPython's machine.UART().
 */
import type { RP2040 } from 'rp2040js';

const UARTDR = 0x0;
const UARTTXINTR = 1 << 5;

/** What the package's type of the UART keeps to itself. */
interface Interrupts {
  interruptStatus: number;
  interruptMask: number;
}

export function wireTransmitInterrupt(mcu: RP2040, uart: RP2040['uart'][number]): void {
  const interrupts = uart as unknown as Interrupts;
  uart.checkInterrupts = () =>
    mcu.setInterrupt(uart.irq, (interrupts.interruptStatus & interrupts.interruptMask) !== 0);
  const write = uart.writeUint32.bind(uart);
  uart.writeUint32 = (offset, value) => {
    write(offset, value);
    if (offset !== UARTDR) return;
    // The package has no transmit FIFO: a byte is gone as soon as it is written.
    interrupts.interruptStatus |= UARTTXINTR;
    uart.checkInterrupts();
  };
}
