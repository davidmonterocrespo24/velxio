import type { AVRADC, AVREEPROM, AVRTimer, AVRTWI, AVRUSI, CPU } from 'avr8js';
import type { AVRInterruptConfig } from 'avr8js/dist/esm/cpu/cpu';
import type { AvrTimerInternals } from './avrPhasePwm';

/**
 * The interrupt flags of the AVR's peripherals as the chip keeps them, over
 * the hooks of avr8js 0.21.1. Section numbers are those of the ATmega328P
 * datasheet, DS40002061B; the ATmega2560's and the ATtiny85's say the same.
 *
 * A flag that an event sets is cleared by the hardware on entering its vector,
 * or by the program writing a one to it (section 7.7). SBI and CBI "will only
 * operate on the specified bit, and can therefore be used on registers
 * containing such Status Flags" (section 8.5): `TIFR1 |= _BV(OCF1A)`, which
 * compiles to an SBI, leaves the other flags alone. avr8js gives a write hook
 * the whole register with the bit set, and the bit in `mask`, so the ones an
 * instruction writes are `value & mask`. An IN, an ORI and an OUT write back
 * every one they read, and that clears them all on the chip too
 * (velxio/velxio-prod#551).
 *
 * The other interrupts have no event to remember: they ask for as long as
 * their condition lasts, and entering the vector does not end it. Those are
 * avr8js's `constant` interrupts (velxio/velxio-prod#535).
 *
 * The USART's flags are in AvrUartPort, with the rest of its registers.
 */

/** TIFRn and TIMSKn. avr8js stores what is written to TIFRn, and forgets channel C in both. */
export function chipTimerFlags(timer: AVRTimer): AVRTimer {
  const { cpu, config, hasOCRC, OVF, OCFA, OCFB, OCFC } = timer as unknown as AvrTimerInternals;
  const flags = hasOCRC ? [OVF, OCFA, OCFB, OCFC] : [OVF, OCFA, OCFB];
  cpu.writeHooks[config.TIFR] = (value, _old, _addr, mask) => {
    for (const flag of flags) cpu.clearInterruptByFlag(flag, value & mask);
    return true;
  };
  cpu.writeHooks[config.TIMSK] = (value) => {
    for (const flag of flags) cpu.updateInterruptEnable(flag, value);
  };
  return timer;
}

/** EIFR and PCIFR. For after the last port of the chip, since each one that is made hooks them anew. */
export function chipPinFlags(cpu: CPU, { EIFR, PCIFR }: { EIFR: number; PCIFR: number }): void {
  for (const register of [EIFR, PCIFR]) {
    const stock = cpu.writeHooks[register];
    cpu.writeHooks[register] = (value, old, addr, mask) => stock(value & mask, old, addr, mask);
  }
}

const ADIF = 0x10;

/** ADCSRA. avr8js stores the ADIF that is written, so the one that clears it on the chip sets it. */
export function chipAdcFlags(adc: AVRADC): AVRADC {
  const { cpu, config, ADC } = adc as unknown as {
    cpu: CPU;
    config: { ADCSRA: number };
    ADC: AVRInterruptConfig;
  };
  const stock = cpu.writeHooks[config.ADCSRA];
  cpu.writeHooks[config.ADCSRA] = (value, old, addr, mask) => {
    cpu.clearInterruptByFlag(ADC, value & mask);
    stock((value & ~ADIF) | (cpu.data[addr] & ADIF), old, addr, mask);
    return true;
  };
  return adc;
}

const EERE = 0x01;
const EEPE = 0x02;
const EEMPE = 0x04;

/**
 * EECR. The ready interrupt is "a constant interrupt when EEPE is cleared"
 * (section 8.6.3), and EEPE is cleared by the hardware alone, when the write is
 * over. avr8js keeps that interrupt pending through a write, drops it for good
 * on a read, and takes the EEPE and EEMPE that an SBI on another bit has read
 * for a new order to write, whose refusal ends the write under way.
 */
export function chipEepromFlags(eeprom: AVREEPROM): AVREEPROM {
  const { cpu, config, EER } = eeprom as unknown as {
    cpu: CPU;
    config: { EECR: number };
    EER: AVRInterruptConfig;
  };
  const stock = cpu.writeHooks[config.EECR];
  cpu.writeHooks[config.EECR] = (value, old, addr, mask) => {
    stock(value & (mask | ~(EERE | EEPE | EEMPE)), old, addr, mask);
    const eecr = (cpu.data[addr] |= old & EEPE);
    if (eecr & EEPE) cpu.clearInterrupt(EER, false);
    else cpu.updateInterruptEnable(EER, eecr);
    return true;
  };
  return eeprom;
}

const TWINT = 0x80;

/**
 * TWCR. TWINT "is not automatically cleared by hardware when executing the
 * interrupt routine" (section 22.9.2), only by a one, and it "is NOT set after
 * a STOP condition has been sent" (section 22.6). avr8js clears it on entering
 * the vector and with a zero, and sets it after a STOP and out of reset.
 */
export function chipTwiFlags(twi: AVRTWI): AVRTWI {
  const { cpu, config, TWI } = twi as unknown as {
    cpu: CPU;
    config: { TWCR: number };
    TWI: AVRInterruptConfig;
  };
  TWI.constant = true;
  cpu.clearInterrupt(TWI);
  const stockStop = twi.completeStop;
  twi.completeStop = () => {
    stockStop.call(twi);
    cpu.clearInterrupt(TWI);
  };
  const stock = cpu.writeHooks[config.TWCR];
  cpu.writeHooks[config.TWCR] = (value, old, addr, mask) => {
    stock(value, old, addr, mask);
    if (old & ~value & TWINT) cpu.setInterruptFlag(TWI);
    return true;
  };
  return twi;
}

/** The ATtiny85's USISR (its datasheet 2586Q, section 15.5.3), and the counter in its low half. */
const USISR = 0x2e;
const USICNT = 0x0f;

/** Both flags of the USI "will only be cleared by writing a logical one"; avr8js clears them on entering the vector. */
export function chipUsiFlags(usi: AVRUSI, cpu: CPU): AVRUSI {
  const { START, OVF } = usi as unknown as Record<'START' | 'OVF', AVRInterruptConfig>;
  START.constant = true;
  OVF.constant = true;
  const stock = cpu.writeHooks[USISR];
  cpu.writeHooks[USISR] = (value, old, addr, mask) =>
    stock(value & (mask | USICNT), old, addr, mask);
  return usi;
}
