/**
 * How the part dialogs name a catalog property and its list options.
 *
 * A property may carry a short `label` ("Current limit (A)") next to its
 * `description`, which then becomes the field's help text instead of its
 * label (velxio/velxio-prod#254). Option values are shown as they read, not
 * upper-cased: an I2C address is "0x76", not "0X76" (velxio/velxio-prod#263).
 */

export interface CatalogProperty {
  name: string;
  label?: string;
  description?: string;
}

export function propertyLabel(prop: CatalogProperty): { label: string; help?: string } {
  if (prop.label) return { label: prop.label, help: prop.description || undefined };
  return { label: prop.description || prop.name };
}

/** "dc" -> "DC", "sine" -> "Sine"; addresses and numbers as they are. */
export function optionLabel(opt: string): string {
  if (/^[a-z]{1,2}$/.test(opt)) return opt.toUpperCase();
  if (/^[a-z][a-z ]*$/.test(opt)) return opt.charAt(0).toUpperCase() + opt.slice(1);
  return opt;
}

/**
 * The options a list offers, with the project's own value added when the
 * catalog does not list it (a 10 W resistor saved by hand or by an older
 * catalog), so the field shows what the simulation uses
 * (velxio/velxio-prod#248).
 */
export function selectOptions(options: readonly string[], current: string): string[] {
  return current !== '' && !options.includes(current) ? [...options, current] : [...options];
}
