import { assemble } from 'avr8js/dist/esm/utils/assembler';

/** The Intel HEX image of a program in AVR assembly, from address 0. */
export function avrProgram(source: string): string {
  const { bytes, errors } = assemble(source);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const record = (address: number, type: number, data: number[]): string => {
    const fields = [data.length, address >> 8, address & 0xff, type, ...data];
    const sum = -fields.reduce((a, b) => a + b, 0) & 0xff;
    return `:${[...fields, sum].map((b) => b.toString(16).padStart(2, '0')).join('')}\n`.toUpperCase();
  };
  let image = '';
  for (let at = 0; at < bytes.length; at += 16)
    image += record(at, 0, [...bytes.slice(at, at + 16)]);
  return image + record(0, 1, []);
}
