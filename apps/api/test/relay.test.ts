import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { CAP_BYTES, createRelay, CREDENTIAL_TTL_S, projectedBytes, setRelay, UNSEEN_S, WORST_BYTES_PER_S } from '../src/calls/relay';
import { loadEnv } from '../src/env';
import { resetRateLimits } from '../src/rateLimit';

// The Cloudflare relay and its monthly cap (ADR-0046), against a stand-in for Cloudflare and a clock the tests move.
const GB = 1e9;
const config = { accountId: 'acc', keyId: 'key', keySecret: 'k1secret', analyticsToken: 'analytics' };
const STUN_ONLY = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] };
let clock = Date.UTC(2026, 11, 24, 12);

/** What Cloudflare holds. `usage` is the answer to a usage query: bytes, or any other body to test bad answers. */
const cf = { usage: 0 as unknown, usageStatus: 200, issueStatus: 201, issued: 0, calls: [] as Array<{ url: string; auth: string; body: unknown }> };
const rows = (bytes: number) => (bytes ? [{ sum: { egressBytes: bytes } }] : []);
const answer = (turn: number, sfu = 0): unknown => ({ data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: rows(turn), callsUsageAdaptiveGroups: rows(sfu) }] } }, errors: null });

const fetchStub = (async (input: string, init: RequestInit) => {
  cf.calls.push({ url: input, auth: new Headers(init.headers).get('authorization')!, body: init.body ? JSON.parse(init.body as string) : null });
  if (input.endsWith('/graphql')) return Response.json(typeof cf.usage === 'number' ? answer(cf.usage) : cf.usage, { status: cf.usageStatus });
  if (cf.issueStatus !== 201) return new Response('no', { status: cf.issueStatus });
  const username = `user/${++cf.issued}`;
  return Response.json({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp', 'https://not-ice'], username, credential: 'pw', extra: 1 }] }, { status: 201 });
}) as unknown as typeof fetch;
const makeRelay = (ipv4 = async () => '192.0.2.7') => createRelay(config, { fetch: fetchStub, now: () => clock, ipv4 });
const usageReads = () => cf.calls.filter((c) => c.url.endsWith('/graphql')).length;

beforeEach(() => {
  Object.assign(cf, { usage: 0, usageStatus: 200, issueStatus: 201, issued: 0, calls: [] });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  setRelay(undefined);
  resetRateLimits();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('handing out credentials', () => {
  it('gives a ten-minute credential below the cap, with its life', async () => {
    const ice = await makeRelay().ice();
    expect(ice).toEqual({ ttl: 600, iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:192.0.2.7:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'user/1', credential: 'pw' }] });
    const [usage, issue] = cf.calls;
    expect(usage).toMatchObject({ url: 'https://api.cloudflare.com/client/v4/graphql', auth: 'Bearer analytics', body: { variables: { account: 'acc', from: '2026-11-24T00:00:00Z', to: '2026-12-24T12:00:00Z' } } });
    expect(issue).toEqual({ url: 'https://rtc.live.cloudflare.com/v1/turn/keys/key/credentials/generate-ice-servers', auth: 'Bearer k1secret', body: { ttl: 600 } });
  });

  it('keeps the relay by name when its IPv4 address cannot be looked up', async () => {
    const { iceServers } = await makeRelay(() => Promise.reject(new Error('no DNS'))).ice();
    expect(iceServers[1]!.urls).toEqual(['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp']);
  });

  it('stops at 765 GB read, 990 GB less fifteen minutes at the worst rate', async () => {
    cf.usage = 764.9 * GB;
    expect((await makeRelay().ice()).ttl).toBe(600);
    cf.usage = 765 * GB;
    expect(await makeRelay().ice()).toEqual(STUN_ONLY);
    cf.usage = answer(500 * GB, 265 * GB); // the SFU shares the allowance
    expect(await makeRelay().ice()).toEqual(STUN_ONLY);
    expect(cf.issued).toBe(1);
  });

  it.each([
    ['an error status', () => (cf.usageStatus = 500)],
    ['a figure that comes with a GraphQL error', () => (cf.usage = { ...(answer(GB) as object), errors: [{ message: 'partial result' }] })],
    ['an account the token cannot see', () => (cf.usage = { data: { viewer: { accounts: [] } } })],
    ['a missing byte count', () => (cf.usage = { data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [{ sum: {} }], callsUsageAdaptiveGroups: [] }] } } })],
    ['without the figures of one product', () => (cf.usage = { data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [] }] } } })],
    ['a negative byte count', () => (cf.usage = answer(-1))],
  ])('gives no credential when the first usage reading is %s', async (_name, breakIt) => {
    breakIt();
    expect(await makeRelay().ice()).toEqual(STUN_ONLY);
    expect(cf.issued).toBe(0);
  });

  it('asks for one usage reading for calls at the same moment, and none within a minute', async () => {
    const relay = makeRelay();
    await Promise.all([relay.ice(), relay.ice(), relay.ice()]);
    clock += 59_000;
    await relay.ice();
    expect(usageReads()).toBe(1);
    clock += 2_000;
    await relay.ice();
    expect(usageReads()).toBe(2);
    // Cloudflare answers a repeated question from a cache, so no two readings may be the same one.
    const nonces = cf.calls.filter((c) => c.url.endsWith('/graphql')).map((c) => (c.body as { variables: { nonce: string } }).variables.nonce);
    expect(new Set(nonces).size).toBe(2);
    expect((cf.calls[0]!.body as { query: string }).query).toContain('username_neq: $nonce');
  });

  it('answers STUN only when Cloudflare gives no credential, or an answer without one', async () => {
    cf.issueStatus = 500;
    expect(await makeRelay().ice()).toEqual(STUN_ONLY);
    const noTurn = createRelay(config, { now: () => clock, fetch: (async (url: string) => Response.json(String(url).endsWith('/graphql') ? answer(0) : { iceServers: STUN_ONLY.iceServers })) as unknown as typeof fetch });
    expect(await noTurn.ice()).toEqual(STUN_ONLY);
  });

  it('counts time without a reading as traffic at the worst rate', async () => {
    const relay = makeRelay();
    await relay.ice();
    cf.usageStatus = 503;
    clock += 50 * 60_000;
    expect((await relay.ice()).ttl).toBe(600);
    clock += 2 * 60_000;
    expect(await relay.ice()).toEqual(STUN_ONLY);
    cf.usageStatus = 200;
    expect((await relay.ice()).ttl).toBe(600);
  });
});

describe('the cap under the worst traffic assumed', () => {
  // Someone asks for a credential every 30 seconds and runs the relay flat out while any of them lives; readings show the
  // traffic of five minutes ago. `blindAfter` makes the usage unreadable from that second on.
  it.each([
    ['from empty', 0, Infinity],
    ['close to the stop', 764 * GB, Infinity],
    ['with the usage unreadable after ten minutes', 200 * GB, 600],
    ['with the usage unreadable near the stop', 700 * GB, 60],
  ])('keeps the month under 990 GB, %s', async (_name, start, blindAfter) => {
    const relay = makeRelay();
    let carried = start;
    let aliveUntil = 0;
    const history: number[] = [];
    let s = 0;
    for (; s < 3 * 3600; s += 30) {
      history.push(carried);
      cf.usage = history[Math.max(0, history.length - 11)]!;
      cf.usageStatus = s >= blindAfter ? 503 : 200;
      if ((await relay.ice()).ttl) aliveUntil = clock + CREDENTIAL_TTL_S * 1000;
      if (clock >= aliveUntil) break;
      clock += 30_000;
      carried += WORST_BYTES_PER_S * 30;
    }
    expect(s).toBeLessThan(3 * 3600);
    expect(carried).toBeLessThanOrEqual(CAP_BYTES);
    expect(carried).toBeGreaterThan(850 * GB);
  });

  it('projects from the age of the reading, and never backwards', () => {
    expect(projectedBytes(0, 1000, 1000)).toBe(WORST_BYTES_PER_S * UNSEEN_S);
    expect(projectedBytes(5, 1000, 61_000)).toBe(5 + WORST_BYTES_PER_S * (UNSEEN_S + 60));
    expect(projectedBytes(5, 61_000, 1000)).toBe(5 + WORST_BYTES_PER_S * UNSEEN_S);
  });
});

describe('GET /api/chat/ice with the relay', () => {
  it('answers a signed-in person only, uncached, and limits how many they may ask for', async () => {
    setRelay(makeRelay());
    const app = createApp();
    const ask = (token?: string) => app.request('/api/chat/ice', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    expect((await ask()).status).toBe(401);
    expect(cf.issued).toBe(0);
    const res = await ask('owner-token');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ ttl: 600, iceServers: [{}, { username: 'user/1' }] });
    for (let i = 1; i < 60; i++) expect((await ask('owner-token')).status).toBe(200);
    expect((await ask('owner-token')).status).toBe(429);
    expect((await ask('user-token')).status).toBe(200);
  });

  it('is off unless all four settings are there', () => {
    const names = { CF_ACCOUNT_ID: 'a', CF_TURN_KEY_ID: 'b', CF_TURN_KEY_SECRET: 'c', CF_ANALYTICS_TOKEN: 'd' };
    for (const [k, v] of Object.entries(names)) vi.stubEnv(k, v);
    expect(loadEnv().cloudflareRelay).toEqual({ accountId: 'a', keyId: 'b', keySecret: 'c', analyticsToken: 'd' });
    for (const k of Object.keys(names)) {
      vi.stubEnv(k, '');
      expect(loadEnv().cloudflareRelay).toBeNull();
      vi.stubEnv(k, 'x');
    }
  });
});
