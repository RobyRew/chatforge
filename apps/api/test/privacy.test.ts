import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, ConversationSummary, ServerFrame } from '@chatforge/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { MemoryAdminRepo } from '../src/admin/memoryRepo';
import { setAdminRepo } from '../src/admin/repo';
import { createApp } from '../src/app';
import { sweepExpiredMessages } from '../src/chat/expiry';
import { createChatGateway } from '../src/chat/gateway';
import { MemoryChatRepo } from '../src/chat/memoryRepo';
import { setChatRepo } from '../src/chat/repo';
import { setListening } from '../src/integrations/listening';
import { MemoryBlobRepo, setBlobRepo } from '../src/storage/blobRepo';
import { stores } from '../src/stores';

// Chat management and privacy (ADR-0039) over HTTP and the gateway, on the in-memory repositories.
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());
setBlobRepo(new MemoryBlobRepo()); // the expiry sweeper reclaims attachments through it

const A = 'u_owner'; // owner-token
const B = 'u_user'; // user-token
const C = 'u_carol'; // carol-token
stores.users.set(C, { id: C, email: 'carol@chatforge.local', role: 'user', status: 'active', createdAt: Date.now() });
stores.sessions.set('carol-token', C);
const TOKENS: Record<string, string> = { [A]: 'owner-token', [B]: 'user-token', [C]: 'carol-token' };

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
const json = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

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

async function dm(from: string, to: string): Promise<string> {
  const res = await rest('/api/chat/conversations', 'POST', { userId: to }, from);
  return (await json<{ conversationId: string }>(res)).conversationId;
}
const summary = async (who: string, id: string): Promise<ConversationSummary> => (await repo.listConversations(who)).find((c) => c.id === id)!;

describe('member settings', () => {
  it('mutes, archives, pins and marks unread, only for the member who asked', async () => {
    const id = await dm(A, B);
    const forever = await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { mutedUntil: 'forever', archived: true, pinned: true, markedUnread: true }, A);
    expect(forever.status).toBe(200);
    const mine = (await summary(A, id)).settings!;
    expect(mine).toMatchObject({ archived: true, pinned: true, markedUnread: true });
    expect(mine.mutedUntil).toBeGreaterThan(Date.now() + 365 * 86_400_000);
    expect((await summary(B, id)).settings).toMatchObject({ archived: false, pinned: false, markedUnread: false, mutedUntil: null });

    // Reading clears "marked unread".
    await repo.setLastRead(id, A, 1);
    expect((await summary(A, id)).settings!.markedUnread).toBe(false);

    expect((await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { mutedUntil: Date.now() - 1000 }, A)).status).toBe(400);
    expect((await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { accepted: false }, A)).status).toBe(400);
    expect((await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { archived: true }, C)).status).toBe(404);
  });

  it('allows five pinned chats', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const extra = `u_pin${i}`;
      stores.users.set(extra, { id: extra, email: `pin${i}@x.local`, role: 'user', status: 'active', createdAt: Date.now() });
      ids.push((await repo.createDm(C, extra)).id);
    }
    for (const id of ids.slice(0, 5)) expect((await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { pinned: true }, C)).status).toBe(200);
    expect((await rest(`/api/chat/conversations/${ids[5]}/settings`, 'PATCH', { pinned: true }, C)).status).toBe(409);
    // Re-pinning one already pinned is not a sixth.
    expect((await rest(`/api/chat/conversations/${ids[0]}/settings`, 'PATCH', { pinned: true }, C)).status).toBe(200);
  });
});

describe('disappearing messages', () => {
  it('stores messages with the conversation timer and the sweeper blanks them and tells the members', async () => {
    const id = await dm(A, C);
    expect((await rest(`/api/chat/conversations/${id}/ttl`, 'PUT', { seconds: 10 }, A)).status).toBe(400);
    expect((await rest(`/api/chat/conversations/${id}/ttl`, 'PUT', { seconds: 300 }, C)).status).toBe(200);
    expect((await summary(A, id)).messageTtl).toBe(300);

    const a = client(A);
    const c = client(C);
    await Promise.all([a.ready, c.ready]);
    a.send({ t: 'send', conversationId: id, ciphertext: 'ZXhwaXJlcw==', clientId: 'e1' });
    const got = await c.waitFor((f) => f.t === 'message' && f.conversationId === id);
    expect(got.t === 'message' && got.expiresAt! - got.createdAt).toBe(300_000);

    // A change to the group's keys is kept: a member who was away longer than the timer needs it to read on.
    a.send({ t: 'send', conversationId: id, ciphertext: 'a2V5cw==', clientId: 'e2', control: true, keys: true });
    const keys = await c.waitFor((f) => f.t === 'message' && f.ciphertext === 'a2V5cw==');
    expect(keys.t === 'message' && keys.expiresAt).toBeUndefined();

    expect(await sweepExpiredMessages(repo, new Date(Date.now() + 299_000))).toBe(0);
    expect(await sweepExpiredMessages(repo, new Date(Date.now() + 301_000))).toBe(1);
    await c.waitFor((f) => f.t === 'deleted' && f.conversationId === id);
    const [stored] = await repo.listMessages(id);
    expect(stored).toMatchObject({ ciphertext: '' });
    expect(stored!.deletedAt).toBeTypeOf('number');

    expect((await rest(`/api/chat/conversations/${id}/ttl`, 'PUT', { seconds: null }, A)).status).toBe(200);
    expect((await summary(A, id)).messageTtl).toBeNull();
    a.close();
    c.close();
  });

  it('lets only the owner change a group timer', async () => {
    const res = await rest('/api/chat/groups', 'POST', { title: 'Timer', members: ['user@chatforge.local'] }, A);
    const { conversationId } = await json<{ conversationId: string }>(res);
    expect((await rest(`/api/chat/conversations/${conversationId}/ttl`, 'PUT', { seconds: 3600 }, B)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${conversationId}/ttl`, 'PUT', { seconds: 3600 }, A)).status).toBe(200);
  });
});

describe('blocking', () => {
  it('stores a blocked sender\'s DM without delivering it, and hides it from the blocker', async () => {
    const id = await dm(B, C);
    expect((await rest('/api/chat/blocks', 'POST', { userId: B }, C)).status).toBe(201);
    expect((await json<{ blocked: Array<{ id: string }> }>(await rest('/api/chat/blocks', 'GET', undefined, C))).blocked.map((x) => x.id)).toEqual([B]);

    const b = client(B);
    const c = client(C);
    await Promise.all([b.ready, c.ready]);
    b.send({ t: 'send', conversationId: id, ciphertext: 'YmxvY2tlZA==', clientId: 'b1' });
    await b.waitFor((f) => f.t === 'delivered' && f.clientId === 'b1');
    await expect(c.waitFor((f) => f.t === 'message' && f.conversationId === id, 200)).rejects.toThrow('timeout');
    expect(await repo.listMessages(id, { viewerId: C })).toHaveLength(0);
    expect(await repo.listMessages(id, { viewerId: B })).toHaveLength(1);

    // The blocked person stops getting the blocker's typing.
    c.send({ t: 'typing', conversationId: id });
    await expect(b.waitFor((f) => f.t === 'typing' && f.conversationId === id, 200)).rejects.toThrow('timeout');

    expect((await rest(`/api/chat/blocks/${B}`, 'DELETE', undefined, C)).status).toBe(200);
    expect((await rest(`/api/chat/blocks/${B}`, 'DELETE', undefined, C)).status).toBe(404);
    b.close();
    c.close();
  });

  it('keeps a blocked person from adding the blocker to a group', async () => {
    await rest('/api/chat/blocks', 'POST', { handle: 'owner@chatforge.local' }, B);
    const res = await rest('/api/chat/groups', 'POST', { title: 'Nope', members: ['user@chatforge.local'] }, A);
    expect(res.status).toBe(403);
    await rest(`/api/chat/blocks/${A}`, 'DELETE', undefined, B);
  });
});

describe('privacy', () => {
  it('shows a song to whoever sees the person online, to nobody else, and stops when that changes', async () => {
    const id = await dm(A, B);
    await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { accepted: true }, B);
    const song = { title: 'Vestige', artist: 'MIRAJ' };
    const songs = (c: ReturnType<typeof client>): unknown[] => c.frames.flatMap((f) => (f.t === 'listening' && f.userId === B ? [f.song] : []));
    const a = client(A);
    const b = client(B);
    await Promise.all([a.ready, b.ready]);
    await delay(60);
    setListening(B, song);
    setListening(B, { ...song }); // reported twice, sent once
    await a.waitFor((f) => f.t === 'listening');
    // Someone who connects later gets it with the presence.
    const a2 = client(A);
    await a2.ready;
    a2.send({ t: 'sub', conversationId: id });
    await a2.waitFor((f) => f.t === 'listening');

    await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'nobody' }, B);
    await delay(80);
    setListening(B, { title: 'Another', artist: '' });
    const a3 = client(A);
    await a3.ready;
    a3.send({ t: 'sub', conversationId: id });
    await a3.waitFor((f) => f.t === 'presence' && f.userId === B);
    await delay(80);
    expect([songs(a), songs(a2), songs(a3)]).toEqual([[song, null], [song, null], []]);

    await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'everyone' }, B);
    await delay(80);
    expect(songs(a).at(-1)).toMatchObject({ title: 'Another' });
    await rest('/api/chat/blocks', 'POST', { userId: A }, B);
    await delay(80);
    expect(songs(a).at(-1)).toBeNull();
    await rest(`/api/chat/blocks/${A}`, 'DELETE', undefined, B);
    setListening(B, null);
    for (const c of [a, a2, a3, b]) c.close();
  });

  it('hides presence from everyone, or from people not saved, as chosen', async () => {
    const id = await dm(A, B);
    // This DM began as a request on B's side; presence is shared only once B accepts it.
    await rest(`/api/chat/conversations/${id}/settings`, 'PATCH', { accepted: true }, B);
    expect((await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'nobody' }, B)).status).toBe(200);
    const b = client(B);
    await b.ready;
    await delay(30);
    const a = client(A);
    await a.ready;
    a.send({ t: 'sub', conversationId: id });
    const hidden = await a.waitFor((f) => f.t === 'presence' && f.userId === B);
    expect(hidden).toEqual({ t: 'presence', userId: B, online: false, state: 'offline' });

    await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'contacts' }, B);
    await rest('/api/chat/contacts', 'POST', { handle: 'owner@chatforge.local' }, B);
    a.frames.length = 0;
    a.send({ t: 'sub', conversationId: id });
    expect(await a.waitFor((f) => f.t === 'presence' && f.userId === B)).toMatchObject({ online: true });

    expect((await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'friends' }, B)).status).toBe(400);
    await rest('/api/chat/privacy', 'PATCH', { presenceVisibility: 'everyone' }, B);
    a.close();
    b.close();
  });

  it('refuses group invitations from non-contacts when asked to', async () => {
    await rest('/api/chat/privacy', 'PATCH', { groupAddPolicy: 'contacts' }, C);
    expect((await rest('/api/chat/groups', 'POST', { title: 'G', members: ['carol@chatforge.local'] }, A)).status).toBe(403);
    await rest('/api/chat/contacts', 'POST', { handle: 'owner@chatforge.local' }, C);
    expect((await rest('/api/chat/groups', 'POST', { title: 'G', members: ['carol@chatforge.local'] }, A)).status).toBe(201);
    await rest('/api/chat/privacy', 'PATCH', { groupAddPolicy: 'everyone' }, C);
  });

  it('enforces read receipts off on the server, whatever the client sends', async () => {
    const id = await dm(A, B);
    await rest('/api/chat/privacy', 'PATCH', { readReceipts: false }, B);
    const a = client(A);
    const b = client(B);
    await Promise.all([a.ready, b.ready]);
    a.send({ t: 'send', conversationId: id, ciphertext: 'cnI=', clientId: 'r1' });
    const m = await b.waitFor((f) => f.t === 'message' && f.conversationId === id);
    const seq = m.t === 'message' ? m.seq : 0;
    b.send({ t: 'read', conversationId: id, seq });
    await expect(a.waitFor((f) => f.t === 'read' && f.conversationId === id && f.seq === seq, 250)).rejects.toThrow('timeout');
    expect((await summary(B, id)).lastReadSeq).toBe(seq);
    await rest('/api/chat/privacy', 'PATCH', { readReceipts: true }, B);
    a.close();
    b.close();
  });
});

describe('message requests', () => {
  it('makes a DM from a stranger a request: nothing shared back until the reply accepts it', async () => {
    const stranger = 'u_stranger';
    stores.users.set(stranger, { id: stranger, email: 'stranger@x.local', role: 'user', status: 'active', createdAt: Date.now() });
    stores.sessions.set('stranger-token', stranger);
    TOKENS[stranger] = 'stranger-token';
    const id = await dm(stranger, B);
    expect((await summary(B, id)).settings!.accepted).toBe(false);
    expect((await summary(stranger, id)).settings!.accepted).toBe(true);

    const s = client(stranger);
    const b = client(B);
    await Promise.all([s.ready, b.ready]);
    s.send({ t: 'send', conversationId: id, ciphertext: 'aGk=', clientId: 's1' });
    const m = await b.waitFor((f) => f.t === 'message' && f.conversationId === id);
    const seq = m.t === 'message' ? m.seq : 0;
    b.send({ t: 'recv', conversationId: id, seq });
    b.send({ t: 'read', conversationId: id, seq });
    await expect(s.waitFor((f) => (f.t === 'read' || f.t === 'recv') && f.conversationId === id, 250)).rejects.toThrow('timeout');

    b.send({ t: 'send', conversationId: id, ciphertext: 'aGVsbG8=', clientId: 'b2' });
    await b.waitFor((f) => f.t === 'delivered' && f.clientId === 'b2');
    expect((await summary(B, id)).settings!.accepted).toBe(true);
    s.close();
    b.close();
  });

  it('does not make a request of a DM from someone saved, or from a group mate', async () => {
    const res = await rest('/api/chat/groups', 'POST', { title: 'Mates', members: ['carol@chatforge.local'] }, B);
    expect(res.status).toBe(201);
    const id = await dm(C, B);
    expect((await summary(B, id)).settings!.accepted).toBe(true);
  });
});

describe('reports', () => {
  it('stores a report with the evidence the reporter attached, optionally blocking, for reviewers only', async () => {
    const id = await dm(C, A);
    const res = await rest(
      '/api/chat/reports',
      'POST',
      { conversationId: id, userId: A, reason: 'spam', details: 'links', evidence: [{ senderId: A, text: 'buy now', ts: 1 }, { bad: true }], block: true },
      C,
    );
    expect(res.status).toBe(201);
    expect(await repo.isBlocked(C, A)).toBe(true);
    expect((await rest('/api/chat/reports', 'POST', { userId: A, reason: 'because' }, C)).status).toBe(400);
    expect((await rest('/api/chat/reports', 'POST', { userId: C, reason: 'spam' }, C)).status).toBe(400);

    expect((await rest('/api/admin/reports', 'GET', undefined, B)).status).toBe(403);
    const list = await json<{ reports: Array<{ id: string; reason: string; evidence: unknown[]; status: string }> }>(await rest('/api/admin/reports?status=open', 'GET', undefined, A));
    const report = list.reports.find((r) => r.reason === 'spam')!;
    expect(report.evidence).toEqual([{ senderId: A, text: 'buy now', ts: 1 }]);
    expect((await rest(`/api/admin/reports/${report.id}`, 'POST', { status: 'resolved', note: 'warned' }, A)).status).toBe(200);
    expect((await json<{ reports: unknown[] }>(await rest('/api/admin/reports?status=open', 'GET', undefined, A))).reports.find((r) => (r as { id: string }).id === report.id)).toBeUndefined();
  });
});

describe('chat folders', () => {
  const folder = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `F ${id}`, include: [], exclude: [], ...extra });

  it('stores the list whole, tells my other connections, and keeps it to me', async () => {
    expect(await json<{ folders: unknown[] }>(await rest('/api/chat/folders', 'GET', undefined, A))).toEqual({ folders: [] });
    const a = client(A);
    await a.ready;
    const list = [folder('work', { emoji: '💼', groups: true, excludeMuted: true }), folder('fam', { include: ['c1', 'c2'] })];
    const res = await rest('/api/chat/folders', 'PUT', { folders: list }, A);
    expect(res.status).toBe(200);
    await a.waitFor((f) => f.t === 'folders');
    expect((await json<{ folders: Array<{ id: string }> }>(await rest('/api/chat/folders', 'GET', undefined, A))).folders.map((f) => f.id)).toEqual(['work', 'fam']);
    expect(await json<{ folders: unknown[] }>(await rest('/api/chat/folders', 'GET', undefined, B))).toEqual({ folders: [] });
    a.close();
  });

  it('refuses too many folders, duplicate ids and bad fields', async () => {
    const many = Array.from({ length: 11 }, (_, i) => folder(`f${i}`));
    expect((await rest('/api/chat/folders', 'PUT', { folders: many }, A)).status).toBe(400);
    expect((await rest('/api/chat/folders', 'PUT', { folders: [folder('x'), folder('x')] }, A)).status).toBe(400);
    expect((await rest('/api/chat/folders', 'PUT', { folders: [folder('x', { name: 'n'.repeat(25) })] }, A)).status).toBe(400);
    expect((await rest('/api/chat/folders', 'PUT', { folders: [folder('x', { name: '   ' })] }, A)).status).toBe(400);
    expect((await rest('/api/chat/folders', 'PUT', { folders: 'nope' }, A)).status).toBe(400);
  });
});
