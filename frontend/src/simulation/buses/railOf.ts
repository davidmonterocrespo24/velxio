/** Ground or supply, from a board pad name. Anything else (RESET, EN) is neither. */
export function railOf(padName: string | undefined): 'gnd' | 'vcc' | null {
  if (!padName) return null;
  const n = padName.toUpperCase().replace(/[\s_.-]/g, '');
  if (/^(GND|VSS|AGND|DGND|PGND|G)\d*$/.test(n) || n.includes('GND')) return 'gnd';
  if (/(VCC|VDD|3V3|33V|5V|VIN|VBUS|VUSB|VSYS|VBAT|IOREF|VREF|AREF|3V|VDDIO)/.test(n)) return 'vcc';
  return null;
}
