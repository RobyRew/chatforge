import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { MLS_SUITE, type ClientFrame, type ServerFrame } from '@chatforge/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createMlsProvider } from '@chatforge/crypto/mls';
import { MemoryAdminRepo } from '../src/admin/memoryRepo';
import { setAdminRepo } from '../src/admin/repo';
import { createApp } from '../src/app';
import { createChatGateway } from '../src/chat/gateway';
import { MemoryChatRepo } from '../src/chat/memoryRepo';
import { setChatRepo } from '../src/chat/repo';

const repo = new MemoryChatRepo();
setChatRepo(repo); // the REST chat module reads this singleton
setAdminRepo(new MemoryAdminRepo()); // resolveUser computes permissions via this repo (no DB)

const A = 'u_owner'; // bearer 'owner-token' (seeded role: owner)
const B = 'u_user'; // bearer 'user-token' (seeded role: user)
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');
const fromB64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

let server: ReturnType<typeof serve>;
let port: number;

beforeAll(async () => {
  const app = createApp();
  const started = await new Promise<{ s: ReturnType<typeof serve>; port: number }>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve({ s, port: info.port }));
  });
  server = started.s;
  port = started.port;
  createChatGateway({
    server: server as unknown as Server,
    repo,
    authenticate: async (req) => new URL(req.url ?? '', 'http://x').searchParams.get('token'),
  });
});

afterAll(() => {
  (server as unknown as { close?: () => void }).close?.();
});

function rest(path: string, method: string, body: unknown, token: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function client(userId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${userId}`);
  const frames: ServerFrame[] = [];
  const waiters: Array<{ pred: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void; timer: ReturnType<typeof setTimeout> }> = [];
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString()) as ServerFrame;
    frames.push(f);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.pred(f)) {
        clearTimeout(w.timer);
        w.resolve(f);
        waiters.splice(i, 1);
      }
    }
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const waitFor = (pred: (f: ServerFrame) => boolean, ms = 2000): Promise<ServerFrame> => {
    const found = frames.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for frame')), ms);
      waiters.push({ pred, resolve, timer });
    });
  };
  return {
    ws,
    ready,
    waitFor,
    send: (frame: ClientFrame) => ws.send(JSON.stringify(frame)),
    close: () => ws.close(),
  };
}

/**
 * A DM from someone B has not saved is a message request on B's side (ADR-0039): B shares no presence or receipts
 * until accepting. These tests are about relaying, so B accepts first.
 */
async function acceptAsB(conversationId: string): Promise<void> {
  const res = await rest(`/api/chat/conversations/${conversationId}/settings`, 'PATCH', { accepted: true }, 'user-token');
  expect(res.status).toBe(200);
}

describe('chat gateway (in-process, MemoryChatRepo)', () => {
  it('relays messages + delivered + typing + read + presence over a DM', async () => {
    const res = await rest('/api/chat/conversations', 'POST', { userId: B }, 'owner-token');
    expect(res.status).toBe(200);
    const { conversationId } = (await res.json()) as { conversationId: string };
    expect(conversationId).toBeTruthy();
    await acceptAsB(conversationId);

    const a = client(A);
    await a.ready;
    await delay(50); // let A register before B's presence broadcast

    const b = client(B);
    await b.ready;

    await a.waitFor((f) => f.t === 'presence' && f.userId === B && f.online);

    a.send({ t: 'sub', conversationId });
    b.send({ t: 'sub', conversationId });

    a.send({ t: 'send', conversationId, ciphertext: 'Y2lwaGVy', clientId: 'c1' });
    expect(await b.waitFor((f) => f.t === 'message')).toMatchObject({
      conversationId,
      senderId: A,
      seq: 1,
      ciphertext: 'Y2lwaGVy',
    });
    expect(await a.waitFor((f) => f.t === 'delivered')).toMatchObject({ clientId: 'c1', seq: 1 });

    a.send({ t: 'typing', conversationId });
    await b.waitFor((f) => f.t === 'typing' && f.userId === A);

    b.send({ t: 'read', conversationId, seq: 1 });
    await a.waitFor((f) => f.t === 'read' && f.userId === B && f.seq === 1);

    const stored = await repo.listMessages(conversationId);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.ciphertext).toBe('Y2lwaGVy');

    b.close();
    await a.waitFor((f) => f.t === 'presence' && f.userId === B && !f.online);
    a.close();
  });

  it("tells a client that connects later its peer's current state when it subscribes", async () => {
    const { conversationId } = (await (await rest('/api/chat/conversations', 'POST', { userId: B }, 'owner-token')).json()) as {
      conversationId: string;
    };
    await acceptAsB(conversationId);

    // B is already connected before A arrives, so A never sees a presence *change* for B.
    const b = client(B);
    await b.ready;
    await delay(30);

    const a1 = client(A);
    await a1.ready;
    a1.send({ t: 'sub', conversationId });
    expect(await a1.waitFor((f) => f.t === 'presence' && f.userId === B)).toMatchObject({ online: true, state: 'online' });
    a1.close();

    b.send({ t: 'active', away: true });
    await delay(30);
    const a2 = client(A);
    await a2.ready;
    a2.send({ t: 'sub', conversationId });
    expect(await a2.waitFor((f) => f.t === 'presence' && f.userId === B)).toMatchObject({ online: true, state: 'away' });
    a2.close();

    b.close();
    await delay(50);
    const a3 = client(A);
    await a3.ready;
    a3.send({ t: 'sub', conversationId });
    const offline = await a3.waitFor((f) => f.t === 'presence' && f.userId === B);
    expect(offline).toMatchObject({ online: false, state: 'offline' });
    expect(offline.t === 'presence' && typeof offline.lastSeenAt).toBe('number');
    a3.close();
  });

  it('keeps a quiet read from the other members but records it, and relays delivery receipts', async () => {
    const { conversationId } = (await (await rest('/api/chat/conversations', 'POST', { userId: B }, 'owner-token')).json()) as {
      conversationId: string;
    };
    await acceptAsB(conversationId);
    const a = client(A);
    const b = client(B);
    await Promise.all([a.ready, b.ready]);
    a.send({ t: 'send', conversationId, ciphertext: 'cXVpZXQ=', clientId: 'q1' });
    const msg = await b.waitFor((f) => f.t === 'message' && f.conversationId === conversationId);
    const seq = msg.t === 'message' ? msg.seq : 0;

    const receiptBefore = (await repo.listConversations(A)).find((c) => c.id === conversationId)!.reads[B] ?? 0;
    expect(receiptBefore).toBeLessThan(seq);

    b.send({ t: 'recv', conversationId, seq });
    expect(await a.waitFor((f) => f.t === 'recv' && f.conversationId === conversationId)).toMatchObject({ userId: B, seq });

    b.send({ t: 'read', conversationId, seq, quiet: true });
    await delay(120);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    // No read frame reached A for this conversation…
    await expect(a.waitFor((f) => f.t === 'read' && f.conversationId === conversationId, 150)).rejects.toThrow('timeout');
    // …but B's own read position moved, and A's view of B's receipt did not.
    const forB = (await repo.listConversations(B)).find((c) => c.id === conversationId)!;
    const forA = (await repo.listConversations(A)).find((c) => c.id === conversationId)!;
    expect(forB.lastReadSeq).toBe(seq);
    expect(forA.reads[B]).toBe(receiptBefore);
    expect(forA.delivered[B]).toBe(seq);

    b.send({ t: 'read', conversationId, seq });
    await a.waitFor((f) => f.t === 'read' && f.conversationId === conversationId && f.userId === B);
    expect((await repo.listConversations(A)).find((c) => c.id === conversationId)!.reads[B]).toBe(seq);
    a.close();
    b.close();
  });

  it('closes an unauthenticated socket with 1008', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(1008);
  });

  it('rejects a malformed frame', async () => {
    const a = client(A);
    await a.ready;
    a.ws.send('not json');
    await a.waitFor((f) => f.t === 'error');
    a.close();
  });
});

describe('MLS bootstrap + E2E over the gateway (CH-3)', () => {
  async function json<T>(res: Response): Promise<T> {
    return (await res.json()) as T;
  }

  it('publishes/claims KeyPackages, relays a Welcome, and exchanges a real MLS message', async () => {
    const mls = await createMlsProvider();
    const aliceKp = await mls.generateKeyPackage(utf8(A));
    const bobKp = await mls.generateKeyPackage(utf8(B));

    // Bob publishes his public KeyPackage; the pool reflects it.
    expect((await rest('/api/chat/keypackages', 'POST', { deviceId: 'bob-1', keyPackages: [b64(bobKp.publicPackage)] }, 'user-token')).status).toBe(200);
    expect((await json<{ count: number }>(await rest('/api/chat/keypackages', 'GET', undefined, 'user-token'))).count).toBe(1);

    // Alice opens the DM (CH-2) and claims Bob's KeyPackage (consumed → pool back to 0).
    const conversationId = (await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: B }, 'owner-token'))).conversationId;
    const claimRes = await rest('/api/chat/keypackages/claim', 'POST', { userId: B }, 'owner-token');
    expect(claimRes.status).toBe(200);
    const claimed = await json<{ keyPackage: string }>(claimRes);
    expect((await json<{ count: number }>(await rest('/api/chat/keypackages', 'GET', undefined, 'user-token'))).count).toBe(0);

    // Alice builds the MLS group (conversationId = MLS groupId) and relays the Welcome to Bob.
    const invite = await mls.startDm(utf8(conversationId), aliceKp, fromB64(claimed.keyPackage));
    let aliceState = invite.groupState;
    expect((await rest('/api/chat/welcomes', 'POST', { conversationId, recipientId: B, welcome: b64(invite.welcome) }, 'owner-token')).status).toBe(200);

    // Bob fetches the pending Welcome and joins from it.
    const pending = await json<{ welcomes: Array<{ id: string; conversationId: string; senderId: string; welcome: string }> }>(
      await rest('/api/chat/welcomes', 'GET', undefined, 'user-token'),
    );
    expect(pending.welcomes).toHaveLength(1);
    const welcome = pending.welcomes[0]!;
    expect(welcome.conversationId).toBe(conversationId);
    expect(welcome.senderId).toBe(A);
    const bobState = await mls.joinGroup(fromB64(welcome.welcome), bobKp);

    // Alice MLS-encrypts a message and relays the opaque ciphertext over the CH-2 WS gateway.
    const a = client(A);
    await a.ready;
    await delay(30);
    const bSock = client(B);
    await bSock.ready;
    a.send({ t: 'sub', conversationId });
    bSock.send({ t: 'sub', conversationId });

    const out = await mls.encrypt(aliceState, utf8('the eagle lands at noon'));
    aliceState = out.groupState;
    const ciphertext = b64(out.ciphertext);
    a.send({ t: 'send', conversationId, ciphertext, clientId: 'm1' });

    // Bob receives the relayed ciphertext frame and decrypts it locally back to plaintext.
    const frame = await bSock.waitFor((f) => f.t === 'message' && 'ciphertext' in f && f.ciphertext === ciphertext);
    if (frame.t !== 'message') throw new Error('expected a message frame');
    const dec = await mls.decrypt(bobState, fromB64(frame.ciphertext));
    if (dec.type !== 'application') throw new Error('expected an application message');
    expect(new TextDecoder().decode(dec.plaintext)).toBe('the eagle lands at noon');

    // The server persisted ONLY the opaque ciphertext — the plaintext never reaches it.
    const stored = (await repo.listMessages(conversationId)).find((m) => m.ciphertext === ciphertext);
    expect(stored).toBeTruthy();
    expect(Buffer.from(stored!.ciphertext, 'base64').toString('utf8').includes('eagle')).toBe(false);

    // Bob acks the Welcome → no longer pending.
    expect((await rest(`/api/chat/welcomes/${welcome.id}`, 'DELETE', undefined, 'user-token')).status).toBe(200);
    expect((await json<{ welcomes: unknown[] }>(await rest('/api/chat/welcomes', 'GET', undefined, 'user-token'))).welcomes).toHaveLength(0);

    a.close();
    bSock.close();
  });

  it('returns 409 when claiming a user with no published KeyPackage', async () => {
    // No test publishes a KeyPackage for A (u_owner), so the pool is empty.
    expect((await rest('/api/chat/keypackages/claim', 'POST', { userId: A }, 'user-token')).status).toBe(409);
  });
});

describe('message history paging (afterSeq)', () => {
  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
  const seqs = (ms: Array<{ seq: number }>): number[] => ms.map((m) => m.seq);
  const page = async (id: string, query: string): Promise<Response> =>
    rest(`/api/chat/conversations/${id}/messages${query}`, 'GET', undefined, 'user-token');

  it('pages forward from a cursor, oldest first, and still returns the newest page without one', async () => {
    const { id } = await repo.createGroup(A, 'paging', [B]);
    for (let i = 1; i <= 5; i++) await repo.appendMessage(id, A, `c${i}`);

    const first = await json<{ messages: Array<{ seq: number }> }>(await page(id, '?afterSeq=2&limit=2'));
    expect(seqs(first.messages)).toEqual([3, 4]);
    expect(seqs((await json<{ messages: Array<{ seq: number }> }>(await page(id, '?afterSeq=4&limit=2'))).messages)).toEqual([5]);
    expect(seqs((await json<{ messages: Array<{ seq: number }> }>(await page(id, '?afterSeq=5'))).messages)).toEqual([]);

    expect(seqs((await json<{ messages: Array<{ seq: number }> }>(await page(id, ''))).messages)).toEqual([1, 2, 3, 4, 5]);
    expect(seqs((await json<{ messages: Array<{ seq: number }> }>(await page(id, '?limit=2'))).messages)).toEqual([4, 5]);
    expect(seqs((await json<{ messages: Array<{ seq: number }> }>(await page(id, '?beforeSeq=3'))).messages)).toEqual([1, 2]);
  });

  it('clamps limit to 200 and rejects malformed numbers', async () => {
    const { id } = await repo.createGroup(A, 'clamp', [B]);
    for (let i = 1; i <= 205; i++) await repo.appendMessage(id, A, `m${i}`);

    const all = await json<{ messages: Array<{ seq: number }> }>(await page(id, '?afterSeq=0&limit=100000'));
    expect(all.messages).toHaveLength(200);
    expect(all.messages[0]!.seq).toBe(1);
    expect(all.messages[199]!.seq).toBe(200);

    for (const bad of ['?limit=abc', '?afterSeq=-1', '?afterSeq=1.5', '?beforeSeq=1e3', '?afterSeq=99999999999']) {
      expect((await page(id, bad)).status).toBe(400);
    }
  });
});

describe('withdrawing KeyPackages (a browser deleting its chat data)', () => {
  const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

  it("deletes only the caller's unclaimed KeyPackages", async () => {
    const mine = await rest('/api/chat/keypackages', 'POST', { deviceId: 'web', keyPackages: ['a2V5MQ==', 'a2V5Mg=='] }, 'user-token');
    expect(mine.status).toBe(200);
    await rest('/api/chat/keypackages', 'POST', { deviceId: 'web', keyPackages: ['b3duZXI='] }, 'owner-token');

    const res = await rest('/api/chat/keypackages', 'DELETE', undefined, 'user-token');
    expect(res.status).toBe(200);
    expect((await json<{ withdrawn: number }>(res)).withdrawn).toBe(2);
    expect((await json<{ count: number }>(await rest('/api/chat/keypackages', 'GET', undefined, 'user-token'))).count).toBe(0);
    expect((await json<{ count: number }>(await rest('/api/chat/keypackages', 'GET', undefined, 'owner-token'))).count).toBe(1);

    // Leave the shared repo as the other tests expect it: no KeyPackage for the owner.
    await rest('/api/chat/keypackages', 'DELETE', undefined, 'owner-token');
  });

  it('keeps cipher suites apart: a claim gets a KeyPackage of its own suite or none, and clients that name none mean the classical one', async () => {
    const count = async (q: string) => (await json<{ count: number }>(await rest(`/api/chat/keypackages${q}`, 'GET', undefined, 'user-token'))).count;
    const claim = (suite?: number) => rest('/api/chat/keypackages/claim-devices', 'POST', { userId: B, ...(suite ? { suite } : {}) }, 'owner-token');
    await rest('/api/chat/keypackages', 'POST', { keyPackages: ['b2xk'] }, 'user-token');
    expect((await claim(MLS_SUITE)).status).toBe(409);
    await rest('/api/chat/keypackages', 'POST', { keyPackages: ['cHEx', 'cHEy'], suite: MLS_SUITE }, 'user-token');
    expect([await count(''), await count(`?suite=${MLS_SUITE}`)]).toEqual([1, 2]);

    const got = await json<{ packages: Array<{ keyPackage: string }> }>(await claim(MLS_SUITE));
    expect(got.packages.map((p) => p.keyPackage)).toEqual(['cHEx']);
    // Withdrawing one suite leaves the other; without one, everything goes.
    expect((await json<{ withdrawn: number }>(await rest('/api/chat/keypackages?suite=1', 'DELETE', undefined, 'user-token'))).withdrawn).toBe(1);
    expect((await claim()).status).toBe(409);
    expect((await json<{ withdrawn: number }>(await rest('/api/chat/keypackages', 'DELETE', undefined, 'user-token'))).withdrawn).toBe(1);
  });
});
