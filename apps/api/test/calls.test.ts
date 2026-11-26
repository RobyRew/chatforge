import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, IceConfig, ServerFrame } from '@chatforge/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { MemoryAdminRepo } from '../src/admin/memoryRepo';
import { setAdminRepo } from '../src/admin/repo';
import { createApp } from '../src/app';
import { createChatGateway } from '../src/chat/gateway';
import { MemoryChatRepo } from '../src/chat/memoryRepo';
import { setChatRepo } from '../src/chat/repo';
import { stores } from '../src/stores';

// Call signaling relay and ICE configuration (ADR-0041).
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());

const A = 'u_owner';
const B = 'u_user';
const C = 'u_callc';
stores.users.set(C, { id: C, email: 'callc@chatforge.local', role: 'user', status: 'active', createdAt: Date.now() });
stores.sessions.set('callc-token', C);
const TOKENS: Record<string, string> = { [A]: 'owner-token', [B]: 'user-token', [C]: 'callc-token' };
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

function rest(path: string, method: string, body: unknown, who: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function client(userId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${userId}`);
  const frames: ServerFrame[] = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerFrame));
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const waitFor = async (pred: (f: ServerFrame) => boolean, ms = 1200): Promise<ServerFrame> => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(pred);
      if (f) return f;
      if (Date.now() > end) throw new Error('timeout waiting for frame');
      await delay(15);
    }
  };
  return { ws, frames, ready, waitFor, send: (f: ClientFrame) => ws.send(JSON.stringify(f)), close: () => ws.close() };
}

async function acceptedDm(from: string, to: string): Promise<string> {
  const { conversationId } = (await (await rest('/api/chat/conversations', 'POST', { userId: to }, from)).json()) as { conversationId: string };
  await rest(`/api/chat/conversations/${conversationId}/settings`, 'PATCH', { accepted: true }, to);
  return conversationId;
}

describe('call signaling relay', () => {
  it('relays a sealed signal to the target only and stores nothing', async () => {
    const id = await acceptedDm(A, B);
    const a = client(A);
    const b = client(B);
    const a2 = client(A); // my other tab
    await Promise.all([a.ready, b.ready, a2.ready]);
    a.send({ t: 'signal', conversationId: id, to: B, data: 'c2VhbGVk' });
    expect(await b.waitFor((f) => f.t === 'signal')).toEqual({ t: 'signal', conversationId: id, from: A, data: 'c2VhbGVk' });
    await expect(a2.waitFor((f) => f.t === 'signal', 200)).rejects.toThrow('timeout');
    expect(await repo.listMessages(id)).toHaveLength(0);

    // To myself: my other tabs hear it, the sending tab does not.
    a.send({ t: 'signal', conversationId: id, to: A, data: 'aGFuZGxlZA==' });
    await a2.waitFor((f) => f.t === 'signal' && f.data === 'aGFuZGxlZA==');
    await expect(a.waitFor((f) => f.t === 'signal' && f.data === 'aGFuZGxlZA==', 200)).rejects.toThrow('timeout');
    a.close();
    b.close();
    a2.close();
  });

  it('drops signals to a non-member, to someone who blocked the caller, and to an unanswered request', async () => {
    const id = await acceptedDm(A, B);
    const a = client(A);
    const b = client(B);
    const c = client(C);
    await Promise.all([a.ready, b.ready, c.ready]);
    a.send({ t: 'signal', conversationId: id, to: C, data: 'eA==' });
    await expect(c.waitFor((f) => f.t === 'signal', 200)).rejects.toThrow('timeout');

    await rest('/api/chat/blocks', 'POST', { userId: A }, B);
    a.send({ t: 'signal', conversationId: id, to: B, data: 'eQ==' });
    await expect(b.waitFor((f) => f.t === 'signal' && f.data === 'eQ==', 200)).rejects.toThrow('timeout');
    await rest(`/api/chat/blocks/${A}`, 'DELETE', undefined, B);

    const request = (await (await rest('/api/chat/conversations', 'POST', { userId: C }, B)).json()) as { conversationId: string };
    b.send({ t: 'signal', conversationId: request.conversationId, to: C, data: 'eg==' });
    await expect(c.waitFor((f) => f.t === 'signal', 200)).rejects.toThrow('timeout');
    a.close();
    b.close();
    c.close();
  });

  it('refuses an oversized signal', async () => {
    const id = await acceptedDm(A, B);
    const a = client(A);
    await a.ready;
    a.send({ t: 'signal', conversationId: id, to: B, data: 'x'.repeat(70_000) });
    await a.waitFor((f) => f.t === 'error');
    a.close();
  });
});

describe('ICE configuration', () => {
  it('offers no servers by default', async () => {
    const res = await rest('/api/chat/ice', 'GET', undefined, A);
    expect(((await res.json()) as IceConfig).iceServers).toEqual([]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('offers configured STUN and mints coturn REST credentials for TURN', async () => {
    process.env.STUN_URLS = 'stun:turn.example.test:3478, https://not-ice';
    process.env.TURN_URLS = 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349';
    process.env.TURN_SECRET = 'shh';
    try {
      const { iceServers } = (await (await rest('/api/chat/ice', 'GET', undefined, A)).json()) as IceConfig;
      expect(iceServers[0]).toEqual({ urls: ['stun:turn.example.test:3478'] });
      const turn = iceServers[1]!;
      expect(turn.urls).toEqual(['turn:turn.example.test:3478?transport=udp', 'turns:turn.example.test:5349']);
      const [expiry, user] = turn.username!.split(':');
      expect(user).toBe(A);
      expect(Number(expiry)).toBeGreaterThan(Date.now() / 1000 + 3600);
      expect(turn.credential).toBe(createHmac('sha1', 'shh').update(turn.username!).digest('base64'));
    } finally {
      delete process.env.STUN_URLS;
      delete process.env.TURN_URLS;
      delete process.env.TURN_SECRET;
    }
  });
});
