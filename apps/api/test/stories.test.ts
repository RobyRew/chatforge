import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, ConversationSummary, ServerFrame } from '@chatforge/types';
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

// Stories (ADR-0044): one story conversation per person, only its owner posts, the audience stays apart.
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());
setBlobRepo(new MemoryBlobRepo());

const OWNER = 'u_owner'; // owner-token
const FAN = 'u_user'; // user-token: saved the owner
const PAL = 'u_pal'; // shares a group with the owner
const STRANGER = 'u_str';
for (const [id, token] of [
  [PAL, 'pal-token'],
  [STRANGER, 'str-token'],
] as const) {
  stores.users.set(id, { id, email: `${id}@chatforge.local`, role: 'user', status: 'active', createdAt: Date.now() });
  stores.sessions.set(token, id);
}
const TOKENS: Record<string, string> = { [OWNER]: 'owner-token', [FAN]: 'user-token', [PAL]: 'pal-token', [STRANGER]: 'str-token' };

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
  await repo.saveContact(FAN, OWNER, null);
  await repo.createGroup(OWNER, 'Family', [PAL]);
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
const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;
const summary = async (who: string, id: string): Promise<ConversationSummary | undefined> => (await repo.listConversations(who)).find((c) => c.id === id);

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
      if (Date.now() > end) throw new Error('timeout waiting for frame');
      await delay(15);
    }
  };
  return { ws, frames, ready, waitFor, send: (f: ClientFrame) => ws.send(JSON.stringify(f)), close: () => ws.close() };
}

let story = '';

describe('the story conversation', () => {
  it('is made once per person, lasts a day per message, and keeps its timer', async () => {
    const first = await rest('/api/chat/stories', 'POST', undefined, OWNER);
    expect(first.status).toBe(201);
    story = (await json<{ conversationId: string }>(first)).conversationId;
    const again = await rest('/api/chat/stories', 'POST', undefined, OWNER);
    expect(again.status).toBe(200);
    expect((await json<{ conversationId: string }>(again)).conversationId).toBe(story);
    expect(await summary(OWNER, story)).toMatchObject({ kind: 'story', createdBy: OWNER, messageTtl: 86_400 });
    expect((await rest(`/api/chat/conversations/${story}/ttl`, 'PUT', { seconds: 3600 }, OWNER)).status).toBe(400);
  });

  it('lets in only people connected to the owner, once, and never across a block', async () => {
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: STRANGER }, OWNER)).status).toBe(403);
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: FAN }, OWNER)).status).toBe(201);
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: FAN }, OWNER)).status).toBe(409);
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: PAL }, OWNER)).status).toBe(201);
    await repo.block(STRANGER, OWNER);
    await repo.saveContact(STRANGER, OWNER, null);
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: STRANGER }, OWNER)).status).toBe(403);
    // Someone else's story cannot be filled by me.
    expect((await rest('/api/chat/stories/viewers', 'POST', { userId: OWNER }, FAN)).status).toBe(404);
  });
});

describe('posting and viewing', () => {
  it('takes posts from the owner only and sends them to the audience, without a push', async () => {
    const o = client(OWNER);
    const f = client(FAN);
    await Promise.all([o.ready, f.ready]);
    f.send({ t: 'send', conversationId: story, ciphertext: 'bm9wZQ==', clientId: 'v1' });
    await f.waitFor((x) => x.t === 'refused' && x.clientId === 'v1' && x.reason === 'admins_only');
    o.send({ t: 'send', conversationId: story, ciphertext: 'cG9zdA==', clientId: 'p1' });
    const delivered = await o.waitFor((x) => x.t === 'delivered' && x.clientId === 'p1');
    expect((delivered as { expiresAt?: number }).expiresAt).toBeGreaterThan(Date.now() + 86_000_000);
    await f.waitFor((x) => x.t === 'message' && x.conversationId === story);
    o.close();
    f.close();
  });

  it('keeps the audience apart: a viewer sees only the owner, and their receipts reach only the owner', async () => {
    expect((await summary(FAN, story))!.peers.map((p) => p.id)).toEqual([OWNER]);
    expect((await summary(OWNER, story))!.peers.map((p) => p.id).sort()).toEqual([FAN, PAL].sort());
    expect(await repo.conversationPeers(FAN)).not.toContain(PAL);
    expect(await repo.conversationPeers(PAL)).not.toContain(FAN);
    const o = client(OWNER);
    const f = client(FAN);
    const p = client(PAL);
    await Promise.all([o.ready, f.ready, p.ready]);
    f.send({ t: 'read', conversationId: story, seq: 1 });
    await o.waitFor((x) => x.t === 'read' && x.conversationId === story && x.userId === FAN);
    await delay(100);
    expect(p.frames.some((x) => x.t === 'read' && x.conversationId === story)).toBe(false);
    expect((await summary(OWNER, story))!.reads[FAN]).toBe(1);
    expect(Object.keys((await summary(PAL, story))!.reads)).toEqual([OWNER]);
    expect(Object.keys((await summary(PAL, story))!.delivered)).not.toContain(FAN);
    o.close();
    f.close();
    p.close();
  });

  it('removes a viewer from the audience', async () => {
    expect((await rest(`/api/chat/stories/viewers/${PAL}`, 'DELETE', undefined, OWNER)).status).toBe(200);
    expect(await summary(PAL, story)).toBeUndefined();
    expect((await rest(`/api/chat/stories/viewers/${PAL}`, 'DELETE', undefined, OWNER)).status).toBe(404);
  });
});

describe('story settings', () => {
  it('stores who sees my stories and refuses anything else', async () => {
    expect(await json(await rest('/api/chat/stories/settings', 'GET', undefined, OWNER))).toEqual({ settings: { audience: 'contacts', list: [] } });
    const res = await rest('/api/chat/stories/settings', 'PUT', { audience: 'except', list: [FAN, FAN] }, OWNER);
    expect(await json(res)).toEqual({ settings: { audience: 'except', list: [FAN] } });
    expect((await rest('/api/chat/stories/settings', 'PUT', { audience: 'everyone', list: [] }, OWNER)).status).toBe(400);
  });
});
