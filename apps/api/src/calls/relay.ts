import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { IceConfig } from '@chatforge/types';
import { loadEnv, type CloudflareRelayEnv } from '../env';

/**
 * Calls over Cloudflare Realtime TURN, under a monthly traffic cap (ADR-0046).
 *
 * Cloudflare bills relay traffic above 1,000 GB a month and has no spending limit of its own. This module is the
 * limit: it hands out relay credentials that live ten minutes, and only while the account's usage leaves room under the
 * cap. A call renews its credential as it goes; when the renewals stop, whatever still runs ends within those ten
 * minutes, and Cloudflare does not bill traffic past an expiry.
 */
const GB = 1e9;
export const CAP_BYTES = 990 * GB;
/** The rate the relay is assumed to run at while nothing is known: 2 Gbit/s, about a thousand video calls at once. */
export const WORST_BYTES_PER_S = 0.25 * GB;
/**
 * A credential's life: how long traffic can go on after the last one is handed out. Short, because expiry is the only
 * cut-off that holds. Revoking one answered 204, and it went on relaying and opening connections for over four minutes.
 */
export const CREDENTIAL_TTL_S = 10 * 60;
/** How far a usage reading may lag behind the traffic. Two and a half minutes were measured (Cloudflare's FAQ: 30 s). */
const REPORTING_DELAY_S = 5 * 60;
/** Traffic the newest reading cannot show yet: what is not reported, and what a credential handed out now may carry. */
export const UNSEEN_S = REPORTING_DELAY_S + CREDENTIAL_TTL_S;
/** Days read (UTC), today included. A billing month is at most 31 days, so whichever day it starts on lies within them. */
const WINDOW_DAYS = 31;
const READING_FRESH_MS = 60_000;

/** The two products that share the free 1,000 GB: the TURN relay, and the SFU, which ChatForge does not use. */
const DATASETS = { callsTurnUsageAdaptiveGroups: 'username', callsUsageAdaptiveGroups: 'sessionId' } as const;
/**
 * Cloudflare answers a repeated question from a cache, for minutes, and a range that merely ends later counts as the
 * same question. `$nonce` excludes a random name nobody has, which changes nothing in the sum and makes each reading new.
 */
const USAGE_QUERY = `query relayUsage($account: string!, $from: Time!, $to: Time!, $nonce: string!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      ${Object.entries(DATASETS)
        .map(([dataset, name]) => `${dataset}(limit: 1, filter: { datetime_geq: $from, datetime_leq: $to, ${name}_neq: $nonce }) { sum { egressBytes } }`)
        .join('\n      ')}
    }
  }
}`;

const RELAY_HOST = 'turn.cloudflare.com';

/** STUN only tells a browser its own public address. Cloudflare does not bill it, so it stays on past the cap. */
const STUN_ONLY: IceConfig = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] };

export interface Relay {
  /** ICE servers for one call: STUN and, below the cap, a relay credential with its life in seconds. */
  ice(): Promise<IceConfig>;
}

/** What the relay may have carried by `now`, given a reading of `used` bytes taken at `readAt`. */
export function projectedBytes(used: number, readAt: number, now: number): number {
  return used + WORST_BYTES_PER_S * (Math.max(0, now - readAt) / 1000 + UNSEEN_S);
}

export function createRelay(config: CloudflareRelayEnv, { fetch = globalThis.fetch, now = Date.now, ipv4 = relayIpv4 }: { fetch?: typeof globalThis.fetch; now?: () => number; ipv4?: () => Promise<string> } = {}): Relay {
  let reading: { used: number; at: number } | null = null;
  let pending: Promise<void> | null = null;

  const readUsage = async (): Promise<void> => {
    const at = now();
    const from = `${new Date(at - (WINDOW_DAYS - 1) * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
    const to = `${new Date(at).toISOString().slice(0, 19)}Z`;
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.analyticsToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: USAGE_QUERY, variables: { account: config.accountId, from, to, nonce: randomUUID() } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`usage query answered ${res.status}`);
    reading = { used: egressOf(await res.json()), at };
  };
  /** Read the usage; a failure keeps the previous reading, which weighs more the older it gets. */
  const refresh = (): Promise<void> =>
    (pending ??= readUsage()
      .catch((err: unknown) => log('usage could not be read', err))
      .finally(() => (pending = null)));

  const underCap = (): boolean => reading !== null && projectedBytes(reading.used, reading.at, now()) < CAP_BYTES;

  const issue = async (): Promise<IceConfig> => {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(config.keyId)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.keySecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: CREDENTIAL_TTL_S }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`the credential request answered ${res.status}`);
    return { iceServers: udpOverIpv4(serversOf(await res.json()), await ipv4().catch(() => null)), ttl: CREDENTIAL_TTL_S };
  };

  return {
    async ice() {
      if (!reading || now() - reading.at > READING_FRESH_MS) await refresh();
      if (!underCap()) {
        log(`closed at ${reading ? `${(reading.used / GB).toFixed(1)} GB read` : 'an unknown usage'}`);
        return STUN_ONLY;
      }
      try {
        return await issue();
      } catch (err) {
        log('no credential', err);
        return STUN_ONLY;
      }
    },
  };
}

/** Egress bytes in a usage answer. Anything unexpected throws: only a product with no rows at all has used nothing. */
function egressOf(body: unknown): number {
  type Rows = Array<{ sum?: { egressBytes?: unknown } }>;
  const { data, errors } = body as { data?: { viewer?: { accounts?: Array<Partial<Record<keyof typeof DATASETS, Rows>>> } }; errors?: Array<{ message?: string }> | null };
  if (errors?.length) throw new Error(`usage query refused: ${errors[0]?.message ?? 'no reason given'}`);
  return (Object.keys(DATASETS) as Array<keyof typeof DATASETS>).reduce((total, dataset) => {
    const rows = data?.viewer?.accounts?.[0]?.[dataset];
    if (!Array.isArray(rows)) throw new Error(`usage answer has no ${dataset} for this account`);
    const bytes = rows.length ? rows[0]?.sum?.egressBytes : 0;
    if (typeof bytes !== 'number' || !(bytes >= 0)) throw new Error('usage answer holds no byte count');
    return total + bytes;
  }, 0);
}

/** The ICE servers in a credential answer, keeping only the fields and URL schemes a browser needs. */
function serversOf(body: unknown): IceConfig['iceServers'] {
  const list = (body as { iceServers?: unknown }).iceServers;
  const servers = (Array.isArray(list) ? list : []).flatMap((s: { urls?: unknown; username?: unknown; credential?: unknown }) => {
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u): u is string => typeof u === 'string' && /^(stun|turn)s?:/.test(u));
    if (!urls.length) return [];
    return [typeof s.username === 'string' && typeof s.credential === 'string' ? { urls, username: s.username, credential: s.credential } : { urls }];
  });
  if (!servers.some((s) => s.username)) throw new Error('the credential answer holds no relay credential');
  return servers;
}

const relayIpv4 = async (): Promise<string> => (await lookup(RELAY_HOST, { family: 4 })).address;

/**
 * Name the UDP relay by its IPv4 address. Browsers wrap a call's encryption handshake in packets of 1,236 bytes: over
 * IPv6 that is more than a VPN tunnel with the usual 1,280-byte limit lets through, ICE's own small checks still pass,
 * and the call stays at "connecting". Over IPv4 they fit. The TCP and TLS addresses keep the name, for networks
 * without IPv4 too.
 */
function udpOverIpv4(servers: IceConfig['iceServers'], address: string | null): IceConfig['iceServers'] {
  if (!address) return servers;
  return servers.map((s) => ({ ...s, urls: s.urls.map((u) => (u.startsWith(`turn:${RELAY_HOST}:`) && u.endsWith('transport=udp') ? u.replace(RELAY_HOST, address) : u)) }));
}

function log(what: string, err?: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(`[calls] relay: ${what}${err === undefined ? '' : `: ${err instanceof Error ? err.message : String(err)}`}`);
}

let relay: Relay | null | undefined;

/** The relay the environment configures, or null. */
export function getRelay(): Relay | null {
  if (relay === undefined) {
    const config = loadEnv().cloudflareRelay;
    relay = config ? createRelay(config) : null;
  }
  return relay;
}

/** For tests. `undefined` goes back to the environment's. */
export function setRelay(next: Relay | null | undefined): void {
  relay = next;
}
