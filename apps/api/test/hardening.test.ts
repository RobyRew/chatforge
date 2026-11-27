import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, ServerFrame } from '@chatforge/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { MemoryAdminRepo } from '../src/admin/memoryRepo';
import { setAdminRepo } from '../src/admin/repo';
import { createApp } from '../src/app';
import { createChatGateway } from '../src/chat/gateway';
import { MemoryChatRepo } from '../src/chat/memoryRepo';
import { setChatRepo } from '../src/chat/repo';
import { MemoryBlobRepo, setBlobRepo } from '../src/storage/blobRepo';
import { stores } from '../src/stores';

// Audit fixes of 2026-11-27: device-only sockets, Welcome relay rules, claim limits, idempotent sends.
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());
setBlobRepo(new MemoryBlobRepo());

const A = 'u_owner'; // owner-token
const B = 'u_user'; // user-token
const C = 'u_hc';
const D = 'u_hd';
for (const [id, token] of [
  [C, 'hc-token'],
  [D, 'hd-token'],
] as const) {
  stores.users.set(id, { id, email: `${id}@chatforge.local`, role: 'user', status: 'active', createdAt: Date.now() });
  stores.sessions.set(token, id);
}
const TOKENS: Record<string, string> = { [A]: 'owner-token', [B]: 'user-token', [C]: 'hc-token', [D]: 'hd-token' };
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let server: ReturnType<typeof serve>;
let port: number;

beforeAll(async () => {
  const app = createApp();
  const started = await new Promise<{ s: ReturnType<typeof serve>; port: number }>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve({ s, port: info.port }));
  });
  server = started.s;
  port = started.port;
  createChatGateway({ server: server as unknown as Server, repo, authenticate: async (req) => new URL(req.url ?? '', 'http://x').searchParams.get('token') });
});
afterAll(() => {
  (server as unknown as { close?: () => void }).close?.();
});

function rest(path: string, method: string, body: unknown, who: string, device?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}`, ...(device ? { 'x-cf-device': device } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
function client(userId: string, device?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${userId}`, device ? [`cf-device.${device}`] : []);
  const frames: ServerFrame[] = [];
  let closed: number | null = null;
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerFrame));
  ws.on('close', (code) => (closed = code));
  const ready = new Promise<void>((resolve) => ws.on('open', () => resolve()));
  const waitFor = async (pred: (f: ServerFrame) => boolean, ms = 1500): Promise<ServerFrame> => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(pred);
      if (f) return f;
      if (Date.now() > end) throw new Error('timeout waiting for frame');
      await delay(15);
    }
  };
  const waitClosed = async (ms = 1500): Promise<number> => {
    const end = Date.now() + ms;
    while (closed === null && Date.now() < end) await delay(15);
    return closed ?? -1;
  };
  return { ws, frames, ready, waitFor, waitClosed, send: (f: ClientFrame) => ws.send(JSON.stringify(f)), close: () => ws.close() };
}
async function device(who: string): Promise<string> {
  const b = await json<{ device: { id: string }; secret: string }>(await rest('/api/chat/devices', 'POST', { name: 'x' }, who));
  return `${b.device.id}.${b.secret}`;
}

describe('a device is required once the account has one', () => {
  it('refuses device-less sockets, Welcome reads and KeyPackage withdrawal', async () => {
    const before = client(D);
    await before.ready; // no devices yet: still accepted
    before.close();
    const dev = await device(D);
    const after = client(D);
    expect(await after.waitClosed()).toBe(4401);
    const ok = client(D, dev);
    await ok.ready;
    expect((await rest('/api/chat/welcomes', 'GET', undefined, D)).status).toBe(403);
    expect((await rest('/api/chat/welcomes', 'GET', undefined, D, dev)).status).toBe(200);
    expect((await rest('/api/chat/keypackages', 'DELETE', undefined, D)).status).toBe(409);
    ok.close();
  });
});

describe('Welcome relay', () => {
  it('lets admins and DM members relay, a plain member only to themselves, and never to someone who blocked them', async () => {
    const { conversationId: group } = await json<{ conversationId: string }>(
      await rest('/api/chat/groups', 'POST', { title: 'G', members: ['user@chatforge.local', `${C}@chatforge.local`] }, A),
    );
    const w = { conversationId: group, welcome: 'd2VsY29tZQ==' };
    expect((await rest('/api/chat/welcomes', 'POST', { ...w, recipientId: C }, B)).status).toBe(403); // plain member → other
    expect((await rest('/api/chat/welcomes', 'POST', { ...w, recipientId: B }, B)).status).toBe(200); // own devices
    expect((await rest('/api/chat/welcomes', 'POST', { ...w, recipientId: C }, A)).status).toBe(200); // owner
    const { conversationId: dm } = await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: C }, B));
    expect((await rest('/api/chat/welcomes', 'POST', { conversationId: dm, welcome: 'eA==', recipientId: C }, B)).status).toBe(200);
    await repo.block(C, B);
    expect((await rest('/api/chat/welcomes', 'POST', { conversationId: dm, welcome: 'eA==', recipientId: C }, B)).status).toBe(403);
  });
});

describe('abuse limits', () => {
  it('limits KeyPackage claims per target and answers a blocked claimer with "none"', async () => {
    await rest('/api/chat/keypackages', 'POST', { keyPackages: Array.from({ length: 30 }, (_, i) => `kp-${i}`) }, A);
    let last = 0;
    for (let i = 0; i < 13; i++) last = (await rest('/api/chat/keypackages/claim', 'POST', { userId: A }, C)).status;
    expect(last).toBe(429);
    await repo.block(A, B);
    expect((await rest('/api/chat/keypackages/claim-devices', 'POST', { userId: A }, B)).status).toBe(409);
  });

  it('stores a resent frame once, confirms it again and delivers it once', async () => {
    const { conversationId } = await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: A }, C));
    await rest(`/api/chat/conversations/${conversationId}/settings`, 'PATCH', { accepted: true }, A);
    const c = client(C);
    const a = client(A);
    await Promise.all([c.ready, a.ready]);
    c.send({ t: 'send', conversationId, ciphertext: 'b25jZQ==', clientId: 'same-1' });
    const first = await c.waitFor((f) => f.t === 'delivered' && f.clientId === 'same-1');
    c.frames.length = 0;
    c.send({ t: 'send', conversationId, ciphertext: 'b25jZQ==', clientId: 'same-1' });
    const again = await c.waitFor((f) => f.t === 'delivered' && f.clientId === 'same-1');
    expect((again as { seq: number }).seq).toBe((first as { seq: number }).seq);
    await delay(100);
    expect(a.frames.filter((f) => f.t === 'message' && f.conversationId === conversationId)).toHaveLength(1);
    expect((await repo.listMessages(conversationId)).filter((m) => m.ciphertext === 'b25jZQ==')).toHaveLength(1);
    c.close();
    a.close();
  });
});
