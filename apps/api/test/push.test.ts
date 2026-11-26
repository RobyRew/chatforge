import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, ServerFrame } from '@chatforge/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { MemoryAdminRepo } from '../src/admin/memoryRepo';
import { setAdminRepo } from '../src/admin/repo';
import { createApp } from '../src/app';
import { createChatGateway } from '../src/chat/gateway';
import { MemoryChatRepo } from '../src/chat/memoryRepo';
import { setChatRepo } from '../src/chat/repo';
import { setPushSender, type PushNote } from '../src/push/notify';
import { MemoryPushRepo, setPushRepo } from '../src/push/repo';
import { generateVapidKeys } from '../src/push/webpush';

// Web Push subscriptions and when the gateway sends one (ADR-0042). The HTTP send is stubbed.
const repo = new MemoryChatRepo();
const pushes = new MemoryPushRepo();
setChatRepo(repo);
setPushRepo(pushes);
setAdminRepo(new MemoryAdminRepo());

const A = 'u_owner';
const B = 'u_user';
const TOKENS: Record<string, string> = { [A]: 'owner-token', [B]: 'user-token' };
const sent: Array<{ endpoint: string; note: PushNote }> = [];
setPushSender(async (sub, note) => {
  sent.push({ endpoint: sub.endpoint, note });
  return sub.endpoint.endsWith('/gone') ? 410 : 201;
});
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const keys = generateVapidKeys();
// A real subscription key shape: a P-256 point and a 16-byte secret.
const SUB = { p256dh: generateVapidKeys().publicKey, auth: Buffer.from('0123456789abcdef').toString('base64url') };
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
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
});
beforeEach(() => {
  sent.length = 0;
});

const rest = (path: string, method: string, body: unknown, who: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[who]}` }, body: body === undefined ? undefined : JSON.stringify(body) });

function client(userId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${userId}`);
  const frames: ServerFrame[] = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerFrame));
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const waitFor = async (pred: (f: ServerFrame) => boolean, ms = 1500): Promise<ServerFrame> => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(pred);
      if (f) return f;
      if (Date.now() > end) throw new Error('timeout');
      await delay(15);
    }
  };
  return { ws, ready, waitFor, send: (f: ClientFrame) => ws.send(JSON.stringify(f)), close: () => ws.close() };
}

describe('push subscriptions', () => {
  it('is off without VAPID keys', async () => {
    expect(await (await rest('/api/push/key', 'GET', undefined, A)).json()).toEqual({ key: null });
    expect((await rest('/api/push/subscribe', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: SUB }, A)).status).toBe(503);
  });

  it('accepts only push-service endpoints and well-formed keys', async () => {
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:ops@example.test';
    expect(await (await rest('/api/push/key', 'GET', undefined, A)).json()).toEqual({ key: keys.publicKey });
    expect((await rest('/api/push/subscribe', 'POST', { endpoint: 'https://internal.example/x', keys: SUB }, B)).status).toBe(400);
    expect((await rest('/api/push/subscribe', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/b', keys: { p256dh: 'AAAA', auth: SUB.auth } }, B)).status).toBe(400);
    expect((await rest('/api/push/subscribe', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/b', keys: SUB }, B)).status).toBe(201);
    expect(await pushes.list(B)).toHaveLength(1);
  });
});

describe('when the gateway pushes', () => {
  it('pushes a message to a member with no connection, once per conversation in a while, and not for control frames', async () => {
    const { conversationId } = (await (await rest('/api/chat/conversations', 'POST', { userId: B }, A)).json()) as { conversationId: string };
    await rest(`/api/chat/conversations/${conversationId}/settings`, 'PATCH', { accepted: true }, B);
    const a = client(A);
    await a.ready;
    a.send({ t: 'send', conversationId, ciphertext: 'aGk=', clientId: 'p1' });
    await a.waitFor((f) => f.t === 'delivered' && f.clientId === 'p1');
    await delay(50);
    expect(sent).toEqual([{ endpoint: 'https://fcm.googleapis.com/fcm/send/b', note: { t: 'msg', c: conversationId } }]);
    a.send({ t: 'send', conversationId, ciphertext: 'YWdhaW4=', clientId: 'p2' });
    a.send({ t: 'send', conversationId, ciphertext: 'cmVhY3Q=', clientId: 'p3', control: true });
    await a.waitFor((f) => f.t === 'delivered' && f.clientId === 'p3');
    await delay(50);
    expect(sent).toHaveLength(1); // throttled, and the control frame never pushes
    a.close();
  });

  it('marks the push of a message sent without sound as silent', async () => {
    const { conversationId } = (await (await rest('/api/chat/groups', 'POST', { title: 'Quiet', members: ['user@chatforge.local'] }, A)).json()) as { conversationId: string };
    const before = sent.length;
    const a = client(A);
    await a.ready;
    a.send({ t: 'send', conversationId, ciphertext: 'c2ho', clientId: 'q1', silent: true });
    await a.waitFor((f) => f.t === 'delivered' && f.clientId === 'q1');
    await delay(50);
    expect(sent.slice(before)).toEqual([{ endpoint: 'https://fcm.googleapis.com/fcm/send/b', note: { t: 'msg', c: conversationId, s: 1 } }]);
    a.close();
  });

  it('does not push to someone online, or who muted the chat; rings an offline callee', async () => {
    const { conversationId } = (await (await rest('/api/chat/groups', 'POST', { title: 'Push', members: ['user@chatforge.local'] }, A)).json()) as { conversationId: string };
    const a = client(A);
    const b = client(B);
    await Promise.all([a.ready, b.ready]);
    a.send({ t: 'send', conversationId, ciphertext: 'b25saW5l', clientId: 'q1' });
    await b.waitFor((f) => f.t === 'message' && f.conversationId === conversationId);
    await delay(50);
    expect(sent).toHaveLength(0);
    b.close();
    await delay(80);
    await repo.updateMemberSettings(conversationId, B, { mutedUntil: Date.now() + 60_000 });
    a.send({ t: 'send', conversationId, ciphertext: 'bXV0ZWQ=', clientId: 'q2' });
    await a.waitFor((f) => f.t === 'delivered' && f.clientId === 'q2');
    await delay(50);
    expect(sent).toHaveLength(0);

    a.send({ t: 'signal', conversationId, to: B, data: 'c2Vh', ring: true });
    await delay(80);
    expect(sent).toEqual([{ endpoint: 'https://fcm.googleapis.com/fcm/send/b', note: { t: 'call', c: conversationId } }]);
    a.close();
  });

  it('forgets a subscription the push service reports gone', async () => {
    await rest('/api/push/subscribe', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/gone', keys: SUB }, A);
    const { notifyUser } = await import('../src/push/notify');
    await notifyUser(A, { t: 'call', c: 'x' });
    expect((await pushes.list(A)).map((s) => s.endpoint)).not.toContain('https://fcm.googleapis.com/fcm/send/gone');
  });
});
