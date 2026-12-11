import type { WifiStatus } from '../types/board';

/**
 * The addresses in the serial monitor's text that open the board through the
 * IoT gateway.
 *
 * ESP32 (QEMU slirp) hands out 192.168.4.x; the Pico W virtual net and the
 * in-browser engines hand out 10.13.37.x. Both reach their emulated server
 * through the same /api/gateway proxy. The http:// prefix is optional:
 * Arduino sketches tend to print full URLs, but MicroPython's idiom is the
 * bare ifconfig()[0] ("Open: 192.168.4.15"). The trailing check keeps a
 * longer address like 192.168.4.15.99 from half-matching. Group 1 is the
 * host number, group 2 the path.
 */
const IP_REGEX = /(?:http:\/\/)?(?:192\.168\.4|10\.13\.37)\.(\d{1,3})(?!\d|\.\d)(\/[^\s]*)?/g;

export function gatewayLinkMatches(text: string, wifi: WifiStatus | undefined): RegExpMatchArray[] {
  // Only once the board joined a network as a station. A sketch that calls
  // WiFi.softAP() is the access point (the ESP32's SoftAP default is
  // 192.168.4.1, the very subnet above), and the bridge the proxy looks up
  // is registered on 'got_ip', which only a station reaches.
  if (wifi?.status !== 'got_ip') return [];
  const host = (m: RegExpMatchArray) => m[0].replace(/^http:\/\//, '').replace(/\/.*$/, '');
  // The board's own address only: the router and the DNS server (10.13.37.1)
  // are not the board (velxio/velxio-prod#305). When the engine did not say
  // which address it got, leave out the router's .1 at least.
  return [...text.matchAll(IP_REGEX)].filter((m) => (wifi.ip ? host(m) === wifi.ip : m[1] !== '1'));
}
