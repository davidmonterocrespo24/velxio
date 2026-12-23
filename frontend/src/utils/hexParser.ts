/**
 * Intel HEX Format Parser
 * Converts Intel HEX format to Uint8Array for AVR8 program memory
 *
 * Intel HEX format:
 * :LLAAAATT[DD...]CC
 *
 * LL = byte count
 * AAAA = address, its low 16 bits
 * TT = record type (00=data, 01=EOF, 02 and 04=what the addresses after it count from)
 * DD = data bytes
 * CC = checksum
 *
 * The address of a record reaches 64 KB. A program that goes further has a
 * record of type 02 (a segment: its 16 bytes from there on) or 04 (the upper
 * 16 bits) before the data of each next 64 KB: avr-objcopy writes a 02 in the
 * program of an ATmega2560.
 */

/**
 * The bytes a program has in the flash that starts at `base`, up to its last
 * one there. What it has past the `size` bytes of that flash (the EEPROM and
 * the fuses are far beyond it) is left out.
 */
export function hexToUint8Array(hexContent: string, size = Infinity, base = 0): Uint8Array {
  const dataRecords: Array<{ at: number; data: number[] }> = [];
  let length = 0;
  // What the 16 bits of an address count from.
  let from = 0;

  for (const line of hexContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(':')) continue;

    // Remove ':' and parse
    const bytes = trimmed.substring(1);

    // Parse record
    const byteCount = parseInt(bytes.substring(0, 2), 16);
    const address = parseInt(bytes.substring(2, 6), 16);
    const recordType = parseInt(bytes.substring(6, 8), 16);
    const data: number[] = [];
    for (let i = 0; i < byteCount; i++) {
      data.push(parseInt(bytes.substring(8 + i * 2, 10 + i * 2), 16));
    }

    // Type 00 = data record
    if (recordType === 0x00) {
      const at = from + address - base;
      if (at < 0 || at >= size) continue;
      dataRecords.push({ at, data });
      length = Math.max(length, Math.min(at + byteCount, size));
    }
    // Type 01 = end of file
    else if (recordType === 0x01) {
      break;
    }
    // Type 02 = extended segment address, type 04 = extended linear address
    else if (recordType === 0x02 || recordType === 0x04) {
      from = (data[0] * 256 + data[1]) * (recordType === 0x02 ? 16 : 65536);
    }
  }

  // Create array with enough space
  const result = new Uint8Array(length);

  // Fill with data
  for (const { at, data } of dataRecords) {
    for (let i = 0; i < data.length && at + i < length; i++) {
      result[at + i] = data[i];
    }
  }

  return result;
}

/**
 * Verify Intel HEX checksum
 */
export function verifyHexChecksum(line: string): boolean {
  if (!line.startsWith(':')) return false;

  const bytes = line.substring(1);
  let sum = 0;

  // Sum all bytes except checksum
  for (let i = 0; i < bytes.length - 2; i += 2) {
    sum += parseInt(bytes.substring(i, i + 2), 16);
  }

  // Get checksum
  const checksum = parseInt(bytes.substring(bytes.length - 2), 16);

  // Checksum = two's complement of sum
  return ((sum + checksum) & 0xff) === 0;
}
