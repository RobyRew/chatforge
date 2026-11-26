import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, DeviceDTO, ServerFrame } from '@chatforge/types';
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

// Linked devices (ADR-0045) over HTTP and the gateway, on the in-memory repositories.
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());
setBlobRepo(new MemoryBlobRepo());

const A = 'u_owner'; // owner-token
const B = 'u_user'; // user-token
const L = 'u_legacy';
stores.users.set(L, { id: L, email: 'legacy@chatforge.local', role: 'user', status: 'active', createdAt: Date.now() });
stores.sessions.set('legacy-token', L);
const TOKENS: Record<string, string> = { [A]: 'owner-token', [B]: 'user-token', [L]: 'legacy-token' };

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

interface Registered {
  token: string;
  id: string;
  approved: boolean;
  code?: string;
}
async function register(who: string, name: string): Promise<Registered> {
  const res = await rest('/api/chat/devices', 'POST', { name }, who);
  expect(res.status).toBe(201);
  const b = await json<{ device: { id: string; approved: boolean }; secret: string; code?: string }>(res);
  return { token: `${b.device.id}.${b.secret}`, id: b.device.id, approved: b.device.approved, ...(b.code ? { code: b.code } : {}) };
}

function client(userId: string, device?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${userId}`, device ? [`cf-device.${device}`] : []);
  const frames: ServerFrame[] = [];
  let closed: number | null = null;
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerFrame));
  ws.on('close', (code) => (closed = code));
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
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

let a1: Registered;
let a2: Registered;

describe('linking a device', () => {
  it('approves the first device at once and makes a later one wait with a code', async () => {
    a1 = await register(A, 'Laptop');
    expect(a1.approved).toBe(true);
    expect(a1.code).toBeUndefined();
    a2 = await register(A, 'Phone');
    expect(a2.approved).toBe(false);
    expect(a2.code).toMatch(/^\d{8}$/);
    const list = await json<{ devices: DeviceDTO[] }>(await rest('/api/chat/devices', 'GET', undefined, A, a2.token));
    expect(list.devices.map((d) => [d.name, d.approved, !!d.current])).toEqual([
      ['Laptop', true, false],
      ['Phone', false, true],
    ]);
    // Registering again from a device that already is one returns it.
    expect((await json<{ device: { id: string } }>(await rest('/api/chat/devices', 'POST', {}, A, a1.token))).device.id).toBe(a1.id);
  });

  it('approves only from an approved device, with the right code, and tells my sockets', async () => {
    expect((await rest('/api/chat/devices/approve', 'POST', { code: a2.code }, A, a2.token)).status).toBe(403);
    expect((await rest('/api/chat/devices/approve', 'POST', { code: a2.code }, A)).status).toBe(403);
    const sock = client(A, a1.token);
    await sock.ready;
    expect((await rest('/api/chat/devices/approve', 'POST', { code: '00000000' === a2.code ? '11111111' : '00000000' }, A, a1.token)).status).toBe(404);
    expect((await rest('/api/chat/devices/approve', 'POST', { code: a2.code }, A, a1.token)).status).toBe(200);
    await sock.waitFor((f) => f.t === 'devices');
    expect((await repo.approvedDeviceIds(A)).sort()).toEqual([a1.id, a2.id].sort());
    sock.close();
  });

  it('stops guessing after five wrong codes', async () => {
    const b1 = await register(B, 'B laptop');
    const b2 = await register(B, 'B phone');
    for (let i = 0; i < 5; i++) expect((await rest('/api/chat/devices/approve', 'POST', { code: '12345678' === b2.code ? '87654321' : '12345678' }, B, b1.token)).status).toBe(404);
    expect((await rest('/api/chat/devices/approve', 'POST', { code: b2.code }, B, b1.token)).status).toBe(429);
  });
});

describe('keys and welcomes per device', () => {
  it('hands out one KeyPackage per approved device, leaving out the asking one for my own account', async () => {
    expect((await rest('/api/chat/keypackages', 'POST', { keyPackages: ['a1-x', 'a1-y'] }, A, a1.token)).status).toBe(200);
    expect((await rest('/api/chat/keypackages', 'POST', { keyPackages: ['a2-x'] }, A, a2.token)).status).toBe(200);
    expect(await json(await rest('/api/chat/keypackages', 'GET', undefined, A, a1.token))).toEqual({ count: 2 });
    // Without a device, once the account has devices: refused (an old tab, or a removed device).
    expect((await rest('/api/chat/keypackages', 'POST', { keyPackages: ['nope'] }, A)).status).toBe(409);
    const forB = await json<{ packages: Array<{ deviceId: string; keyPackage: string }> }>(await rest('/api/chat/keypackages/claim-devices', 'POST', { userId: A }, B));
    expect(forB.packages.map((p) => p.keyPackage).sort()).toEqual(['a1-x', 'a2-x']);
    const mine = await json<{ packages: Array<{ deviceId: string; keyPackage: string }> }>(await rest('/api/chat/keypackages/claim-devices', 'POST', { userId: A }, A, a1.token));
    expect(mine.packages).toEqual([]); // a2's only package was taken above; a1 is the one asking
  });

  it('falls back to the one older KeyPackage of someone with no devices yet', async () => {
    expect((await rest('/api/chat/keypackages', 'POST', { keyPackages: ['legacy-kp'] }, L)).status).toBe(200);
    const res = await json<{ packages: Array<{ deviceId: string | null; keyPackage: string }> }>(await rest('/api/chat/keypackages/claim-devices', 'POST', { userId: L }, B));
    expect(res.packages).toEqual([{ deviceId: null, keyPackage: 'legacy-kp' }]);
  });

  it('delivers a Welcome to the device it was made for, and an older one to every device', async () => {
    const { conversationId } = await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: A }, B));
    await rest('/api/chat/welcomes', 'POST', { conversationId, recipientId: A, welcome: 'for-a2', recipientDeviceId: a2.id }, B);
    await rest('/api/chat/welcomes', 'POST', { conversationId, recipientId: A, welcome: 'for-any' }, B);
    expect((await rest('/api/chat/welcomes', 'POST', { conversationId, recipientId: A, welcome: 'x', recipientDeviceId: 'not-a-device' }, B)).status).toBe(400);
    const w = async (token: string): Promise<string[]> => (await json<{ welcomes: Array<{ welcome: string }> }>(await rest('/api/chat/welcomes', 'GET', undefined, A, token))).welcomes.map((x) => x.welcome).sort();
    expect(await w(a1.token)).toEqual(['for-any']);
    expect(await w(a2.token)).toEqual(['for-a2', 'for-any']);
  });
});

describe('devices on the socket', () => {
  it('records which device sent a message, and refuses pending, unknown and removed devices', async () => {
    const { conversationId } = await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: B }, A));
    await rest(`/api/chat/conversations/${conversationId}/settings`, 'PATCH', { accepted: true }, B);
    const one = client(A, a1.token);
    const two = client(A, a2.token);
    await Promise.all([one.ready, two.ready]);
    one.send({ t: 'send', conversationId, ciphertext: 'aGk=', clientId: 'd1' });
    await one.waitFor((f) => f.t === 'delivered' && f.clientId === 'd1');
    const seen = await two.waitFor((f) => f.t === 'message' && f.conversationId === conversationId);
    expect(seen).toMatchObject({ senderId: A, senderDevice: a1.id });
    expect((await repo.listMessages(conversationId)).at(-1)).toMatchObject({ senderDevice: a1.id });

    const pending = await register(A, 'Tablet');
    const p = client(A, pending.token);
    expect(await p.waitClosed()).toBe(4403);
    const bad = client(A, `${a1.id}.${'x'.repeat(43)}`);
    expect(await bad.waitClosed()).toBe(4401);

    expect((await rest(`/api/chat/devices/${a2.id}`, 'DELETE', undefined, A, a1.token)).status).toBe(200);
    expect(await two.waitClosed()).toBe(4401);
    expect((await json<{ devices: DeviceDTO[] }>(await rest('/api/chat/devices', 'GET', undefined, A, a1.token))).devices.map((d) => d.id)).not.toContain(a2.id);
    // History goes only to an approved device once the account has devices.
    expect((await rest(`/api/chat/conversations/${conversationId}/messages`, 'GET', undefined, A, a2.token)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${conversationId}/messages`, 'GET', undefined, A)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${conversationId}/messages`, 'GET', undefined, A, a1.token)).status).toBe(200);
    // The removed device no longer counts as a device at all.
    expect(await json(await rest('/api/chat/devices', 'GET', undefined, A, a2.token))).toMatchObject({ devices: expect.not.arrayContaining([expect.objectContaining({ current: true })]) });
    one.close();
  });

  it('lets one of my devices take the lock for adding another to a conversation, once', async () => {
    const { conversationId } = await json<{ conversationId: string }>(await rest('/api/chat/conversations', 'POST', { userId: B }, A));
    const a3 = await register(A, 'Desktop');
    await rest('/api/chat/devices/approve', 'POST', { code: a3.code }, A, a1.token);
    expect((await rest(`/api/chat/conversations/${conversationId}/device-adds/${a3.id}`, 'POST', undefined, A, a1.token)).status).toBe(201);
    expect((await rest(`/api/chat/conversations/${conversationId}/device-adds/${a3.id}`, 'POST', undefined, A, a1.token)).status).toBe(409);
    expect((await rest(`/api/chat/conversations/${conversationId}/device-adds/${a1.id}`, 'POST', undefined, B)).status).toBe(403);
    await rest(`/api/chat/conversations/${conversationId}/device-adds/${a3.id}`, 'DELETE', undefined, A, a1.token);
    expect((await rest(`/api/chat/conversations/${conversationId}/device-adds/${a3.id}`, 'POST', undefined, A, a1.token)).status).toBe(201);
  });
});
