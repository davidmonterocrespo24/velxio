/**
 * The nets of a circuit the scope's picker offers when there is no board
 * (velxio/velxio-prod#274). With no board, "+ Add Channel" opened an empty
 * list while the empty scope said to use it; the only way in was a
 * right-click on a wire. Each net shows the name a probed wire gets on the
 * scope ("n3") and the first part pin on it ("n3 · R1.2 +1"); the title
 * lists every pin. An id the canvas minted (`resistor_1731000000000_a1b2c3d4e`)
 * shows as its part type.
 */
import { isBreadboard } from '../utils/breadboardNets';
import { GROUND_NET } from './probeResolve';

export interface NetChoice {
  netName: string;
  label: string;
  /** Every part pin on the net. */
  title: string;
  /** The pin the channel follows when an edit renumbers the nets. */
  probe: { componentId: string; pinName: string };
}

export function circuitNetChoices(
  pinNetMap: ReadonlyMap<string, string>,
  components: ReadonlyArray<{ id: string; metadataId: string }>,
): NetChoice[] {
  const meta = new Map(components.map((c) => [c.id, c.metadataId] as const));
  const byNet = new Map<string, Array<{ componentId: string; pinName: string }>>();
  for (const [key, net] of pinNetMap) {
    if (net === GROUND_NET) continue;
    const cut = key.indexOf(':');
    if (cut <= 0) continue;
    const componentId = key.slice(0, cut);
    const m = meta.get(componentId);
    // Boards and breadboard holes are not parts a net is named by.
    if (m === undefined || isBreadboard(m)) continue;
    const pins = byNet.get(net) ?? [];
    pins.push({ componentId, pinName: key.slice(cut + 1) });
    byNet.set(net, pins);
  }
  const out: NetChoice[] = [];
  for (const [netName, pins] of byNet) {
    const refs = pins.map((p) => `${shortId(p.componentId)}.${p.pinName}`);
    const label = `${netName} · ${refs[0]}${refs.length > 1 ? ` +${refs.length - 1}` : ''}`;
    out.push({ netName, label, title: refs.join(', '), probe: pins[0]! });
  }
  return out.sort((a, b) => a.netName.localeCompare(b.netName, undefined, { numeric: true }));
}

/** "R1" stays "R1"; an id the canvas minted shows as its part type. */
function shortId(id: string): string {
  return id.length <= 10 ? id : (id.split('_')[0] ?? id);
}
