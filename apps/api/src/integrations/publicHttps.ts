import { lookup, type LookupAddress } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

/**
 * HTTPS requests to an address a person typed in. The server sits next to its database, other containers and a tailnet,
 * so such a request must only ever reach the public internet: a name is resolved here, refused when any of its addresses
 * is not public, and the connection goes to the address that was checked. Redirects are not followed.
 */
const notPublic = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) notPublic.addSubnet(net, bits, 'ipv4');
// Of IPv6 only 2000::/3 is public at all; inside it, these lead elsewhere (Teredo and other protocol ranges, documentation, 6to4).
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) notPublic.addSubnet(net, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return !notPublic.check(address, 'ipv4');
  return v === 6 && globalV6.check(address, 'ipv6') && !notPublic.check(address, 'ipv6');
}

/** The host name in what someone typed (a name or an https address), or null when it is nothing this may connect to. */
export function publicHost(input: string): string | null {
  const s = input.trim();
  if (!s || s.length > 300) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  const host = u.hostname.replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || isIP(host) || host.length > 253) return null;
  return host;
}

const checkedLookup: NonNullable<RequestOptions['lookup']> = (host, options, done) => {
  lookup(host, { ...options, all: true }, (err, found: LookupAddress[]) => {
    const refused = err ?? (!found.length || found.some((a) => !isPublicAddress(a.address)) ? new Error('not a public address') : null);
    if (refused) done(refused, '', 0);
    else if (options.all) done(null, found);
    else done(null, found[0]!.address, found[0]!.family);
  });
};

/** `agent: false`: no shared connection pool, and no proxy from the environment, which would resolve the name itself. */
export function getPublic(host: string, path: string, headers: Record<string, string>, onResponse: (res: IncomingMessage) => void): ClientRequest {
  return request({ host, port: 443, path, method: 'GET', headers: { 'user-agent': 'ChatForge', ...headers }, agent: false, lookup: checkedLookup, maxHeaderSize: 16_384 }, onResponse).end();
}
