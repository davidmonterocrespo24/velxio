/**
 * The serial monitor links the board's own address to the IoT gateway, not
 * the router's (velxio/velxio-prod#305).
 *
 * Any 10.13.37.x or 192.168.4.x got the "(Open IoT Gateway)" link, so in
 * practice 29.2 the "Gateway 10.13.37.1" and "DNS server 10.13.37.1" lines
 * offered to open the board at the router's address.
 */
import { describe, it, expect } from 'vitest';
import { gatewayLinkMatches } from '../utils/serialGatewayLinks';

const PRINTOUT = [
  'Connected to Velxio-GUEST',
  'IP address  10.13.37.2',
  'Gateway     10.13.37.1',
  'DNS server  10.13.37.1',
  'Open http://10.13.37.2/status',
].join('\n');

describe('serial monitor gateway links (#305)', () => {
  it('links only the address the board got', () => {
    const found = gatewayLinkMatches(PRINTOUT, { status: 'got_ip', ip: '10.13.37.2' }).map((m) => m[0]);
    expect(found).toEqual(['10.13.37.2', 'http://10.13.37.2/status']);
  });

  it('without the board address known, still leaves the router (.1) alone', () => {
    const found = gatewayLinkMatches(PRINTOUT, { status: 'got_ip' }).map((m) => m[0]);
    expect(found).toEqual(['10.13.37.2', 'http://10.13.37.2/status']);
  });

  it('links nothing before the board joined a network (a SoftAP sketch)', () => {
    expect(gatewayLinkMatches('AP at 192.168.4.1', { status: 'connected' })).toEqual([]);
    expect(gatewayLinkMatches('AP at 192.168.4.1', undefined)).toEqual([]);
  });

  it('keeps the ESP32 QEMU subnet working', () => {
    const found = gatewayLinkMatches('Open: 192.168.4.15', { status: 'got_ip', ip: '192.168.4.15' });
    expect(found.map((m) => m[0])).toEqual(['192.168.4.15']);
    expect(found[0][2]).toBeUndefined();
  });
});
