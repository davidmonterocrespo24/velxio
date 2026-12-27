/** An Intel HEX image of these AVR instruction words, from address 0. */
export function avrImage(words: number[]): string {
  const bytes = words.flatMap((w) => [w & 0xff, w >> 8]);
  const record = [bytes.length, 0, 0, 0, ...bytes];
  const sum = -record.reduce((a, b) => a + b, 0) & 0xff;
  const hex = [...record, sum].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `:${hex.toUpperCase()}\n:00000001FF\n`;
}
