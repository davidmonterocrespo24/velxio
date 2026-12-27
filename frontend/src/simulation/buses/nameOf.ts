/** What a note to the user calls a device: its label, or the id it has on the canvas. */
export const nameOf = (desc: { owner: string; label?: string }): string => desc.label ?? desc.owner;
