import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { ClientFrame, ConversationSummary, InvitePreview, ServerFrame } from '@chatforge/types';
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

// Group admins, info, permissions, channels and invite links (ADR-0040), over HTTP and the gateway.
const repo = new MemoryChatRepo();
setChatRepo(repo);
setAdminRepo(new MemoryAdminRepo());
setBlobRepo(new MemoryBlobRepo());

const OWNER = 'u_owner';
const ADMIN = 'u_user';
const MEMBER = 'u_mem';
const OUTSIDER = 'u_out';
const TOKENS: Record<string, string> = { [OWNER]: 'owner-token', [ADMIN]: 'user-token', [MEMBER]: 'mem-token', [OUTSIDER]: 'out-token' };
for (const [id, token] of [
  [MEMBER, 'mem-token'],
  [OUTSIDER, 'out-token'],
] as const) {
  stores.users.set(id, { id, email: `${id}@chatforge.local`, role: 'user', status: 'active', createdAt: Date.now() });
  stores.sessions.set(token, id);
}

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
const group = async (who: string, id: string): Promise<NonNullable<ConversationSummary['group']>> => (await repo.listConversations(who)).find((c) => c.id === id)!.group!;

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
  return { ws, ready, waitFor, send: (f: ClientFrame) => ws.send(JSON.stringify(f)), close: () => ws.close() };
}

async function makeGroup(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await rest('/api/chat/groups', 'POST', { title: 'Crew', members: [`${ADMIN.replace('u_', '')}@chatforge.local`, `${MEMBER}@chatforge.local`], ...extra }, OWNER);
  expect(res.status).toBe(201);
  return (await json<{ conversationId: string }>(res)).conversationId;
}

describe('roles', () => {
  it('lets the owner promote, demote and hand over, and nobody else', async () => {
    const id = await makeGroup();
    expect((await group(OWNER, id)).myRole).toBe('owner');
    expect((await rest(`/api/chat/conversations/${id}/members/${ADMIN}/role`, 'POST', { role: 'admin' }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/members/${ADMIN}/role`, 'POST', { role: 'admin' }, OWNER)).status).toBe(200);
    expect((await group(ADMIN, id)).myRole).toBe('admin');
    expect((await group(MEMBER, id)).roles).toEqual({ [OWNER]: 'owner', [ADMIN]: 'admin' });
    // An admin cannot make admins, and nobody changes the owner's role.
    expect((await rest(`/api/chat/conversations/${id}/members/${MEMBER}/role`, 'POST', { role: 'admin' }, ADMIN)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/members/${OWNER}/role`, 'POST', { role: 'member' }, OWNER)).status).toBe(403);

    // The owner cannot leave; after handing over they can.
    expect((await rest(`/api/chat/conversations/${id}/members/${OWNER}`, 'DELETE', undefined, OWNER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/owner`, 'POST', { userId: OUTSIDER }, OWNER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/owner`, 'POST', { userId: ADMIN }, OWNER)).status).toBe(200);
    expect((await group(ADMIN, id)).myRole).toBe('owner');
    expect((await group(OWNER, id)).myRole).toBe('admin');
    expect((await repo.listConversations(OWNER)).find((c) => c.id === id)!.createdBy).toBe(ADMIN);
    expect((await rest(`/api/chat/conversations/${id}/members/${OWNER}`, 'DELETE', undefined, OWNER)).status).toBe(200);
  });

  it('lets admins add and remove plain members, but not other admins', async () => {
    const id = await makeGroup();
    await rest(`/api/chat/conversations/${id}/members/${ADMIN}/role`, 'POST', { role: 'admin' }, OWNER);
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { handle: `${OUTSIDER}@chatforge.local` }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { handle: `${OUTSIDER}@chatforge.local` }, ADMIN)).status).toBe(201);
    expect((await rest(`/api/chat/conversations/${id}/members/${OUTSIDER}`, 'DELETE', undefined, ADMIN)).status).toBe(200);
    await rest(`/api/chat/conversations/${id}/members/${MEMBER}/role`, 'POST', { role: 'admin' }, OWNER);
    expect((await rest(`/api/chat/conversations/${id}/members/${MEMBER}`, 'DELETE', undefined, ADMIN)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/members/${MEMBER}`, 'DELETE', undefined, OWNER)).status).toBe(200);
  });
});

describe('group info and permissions', () => {
  it('lets admins edit the info by default and members when allowed; pictures must be uploaded ones', async () => {
    const id = await makeGroup();
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { title: 'Renamed' }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { title: 'Renamed', description: 'About us' }, OWNER)).status).toBe(200);
    const after = (await repo.listConversations(MEMBER)).find((c) => c.id === id)!;
    expect(after.title).toBe('Renamed');
    expect(after.group!.description).toBe('About us');
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { image: 'https://evil.example/x.png' }, OWNER)).status).toBe(400);
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { image: '/api/blobs/0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e' }, OWNER)).status).toBe(200);
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { title: '   ' }, OWNER)).status).toBe(400);

    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { onlyAdminsEdit: false }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { onlyAdminsEdit: false, joinApproval: true }, OWNER)).status).toBe(200);
    expect((await rest(`/api/chat/conversations/${id}`, 'PATCH', { title: 'By a member' }, MEMBER)).status).toBe(200);
    expect((await group(MEMBER, id)).joinApproval).toBe(true);
  });

  it('refuses messages from plain members in announcement mode but lets their reactions through', async () => {
    const id = await makeGroup();
    await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { onlyAdminsSend: true }, OWNER);
    const m = client(MEMBER);
    const o = client(OWNER);
    await Promise.all([m.ready, o.ready]);
    m.send({ t: 'send', conversationId: id, ciphertext: 'bm9wZQ==', clientId: 'x1' });
    await m.waitFor((f) => f.t === 'refused' && f.clientId === 'x1' && f.reason === 'admins_only');
    m.send({ t: 'send', conversationId: id, ciphertext: 'cmVhY3Q=', clientId: 'x2', control: true });
    await m.waitFor((f) => f.t === 'delivered' && f.clientId === 'x2');
    o.send({ t: 'send', conversationId: id, ciphertext: 'b2s=', clientId: 'x3' });
    await o.waitFor((f) => f.t === 'delivered' && f.clientId === 'x3');
    m.close();
    o.close();
  });

  it('holds plain members to the slow-mode interval, exempts admins and control frames, and accepts only listed intervals', async () => {
    const id = await makeGroup();
    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { slowModeSec: 7 }, OWNER)).status).toBe(400);
    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { slowModeSec: 30 }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { slowModeSec: 30 }, OWNER)).status).toBe(200);
    expect((await group(MEMBER, id)).slowModeSec).toBe(30);
    const m = client(MEMBER);
    const o = client(OWNER);
    await Promise.all([m.ready, o.ready]);
    m.send({ t: 'send', conversationId: id, ciphertext: 'b25l', clientId: 's1' });
    await m.waitFor((f) => f.t === 'delivered' && f.clientId === 's1');
    m.send({ t: 'send', conversationId: id, ciphertext: 'dHdv', clientId: 's2' });
    const refused = await m.waitFor((f) => f.t === 'refused' && f.clientId === 's2');
    expect(refused).toMatchObject({ reason: 'slow_mode' });
    expect((refused as { retryAfter: number }).retryAfter).toBeGreaterThan(28_000);
    expect((refused as { retryAfter: number }).retryAfter).toBeLessThanOrEqual(30_000);
    m.send({ t: 'send', conversationId: id, ciphertext: 'cmVhY3Q=', clientId: 's3', control: true });
    await m.waitFor((f) => f.t === 'delivered' && f.clientId === 's3');
    o.send({ t: 'send', conversationId: id, ciphertext: 'YQ==', clientId: 's4' });
    o.send({ t: 'send', conversationId: id, ciphertext: 'Yg==', clientId: 's5' });
    await o.waitFor((f) => f.t === 'delivered' && f.clientId === 's5');
    // Once the interval has passed (the previous send moved back in time), the member may send again.
    await repo.touchLastSent(id, MEMBER, Date.now() - 31_000);
    m.send({ t: 'send', conversationId: id, ciphertext: 'dGhyZWU=', clientId: 's6' });
    await m.waitFor((f) => f.t === 'delivered' && f.clientId === 's6');
    expect((await rest(`/api/chat/conversations/${id}/permissions`, 'PATCH', { slowModeSec: null }, OWNER)).status).toBe(200);
    m.send({ t: 'send', conversationId: id, ciphertext: 'Zm91cg==', clientId: 's7' });
    await m.waitFor((f) => f.t === 'delivered' && f.clientId === 's7');
    m.close();
    o.close();
  });

  it('creates channels that are always only-admins-send, even when empty', async () => {
    const res = await rest('/api/chat/groups', 'POST', { title: 'News', broadcast: true, description: 'Updates' }, OWNER);
    expect(res.status).toBe(201);
    const { conversationId } = await json<{ conversationId: string }>(res);
    expect(await group(OWNER, conversationId)).toMatchObject({ broadcast: true, onlyAdminsSend: true, description: 'Updates' });
    expect((await rest(`/api/chat/conversations/${conversationId}/permissions`, 'PATCH', { onlyAdminsSend: false }, OWNER)).status).toBe(400);
  });
});

describe('invite links', () => {
  it('previews a link, queues a join request, and lets an admin add exactly that person', async () => {
    const id = await makeGroup();
    expect((await rest(`/api/chat/conversations/${id}/invite`, 'POST', undefined, MEMBER)).status).toBe(403);
    const { code } = await json<{ code: string }>(await rest(`/api/chat/conversations/${id}/invite`, 'POST', undefined, OWNER));
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await group(OWNER, id)).inviteCode).toBe(code);
    expect((await group(MEMBER, id)).inviteCode).toBeUndefined();

    const preview = (await json<{ invite: InvitePreview }>(await rest(`/api/chat/invites/${code}`, 'GET', undefined, OUTSIDER))).invite;
    expect(preview).toMatchObject({ conversationId: id, title: 'Crew', memberCount: 3, alreadyMember: false });

    // Adding by user id needs their request.
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { userId: OUTSIDER }, OWNER)).status).toBe(404);
    const o = client(OWNER);
    await o.ready;
    expect((await rest(`/api/chat/invites/${code}/join`, 'POST', undefined, OUTSIDER)).status).toBe(202);
    await o.waitFor((f) => f.t === 'conversation' && f.conversationId === id);
    expect((await group(OWNER, id)).joinRequests!.map((p) => p.id)).toEqual([OUTSIDER]);
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { userId: OUTSIDER }, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { userId: OUTSIDER }, OWNER)).status).toBe(201);
    expect(await repo.isMember(id, OUTSIDER)).toBe(true);
    expect((await group(OWNER, id)).joinRequests).toEqual([]);
    expect((await json<{ joined: boolean }>(await rest(`/api/chat/invites/${code}/join`, 'POST', undefined, OUTSIDER))).joined).toBe(true);
    o.close();
  });

  it('bypasses the joiner\'s group-add policy (they asked) but not a bad or revoked code', async () => {
    const id = await makeGroup();
    await rest('/api/chat/privacy', 'PATCH', { groupAddPolicy: 'contacts' }, OUTSIDER);
    const { code } = await json<{ code: string }>(await rest(`/api/chat/conversations/${id}/invite`, 'POST', undefined, OWNER));
    await rest(`/api/chat/invites/${code}/join`, 'POST', undefined, OUTSIDER);
    expect((await rest(`/api/chat/conversations/${id}/members`, 'POST', { userId: OUTSIDER }, OWNER)).status).toBe(201);

    const second = await makeGroup();
    const { code: old } = await json<{ code: string }>(await rest(`/api/chat/conversations/${second}/invite`, 'POST', undefined, OWNER));
    const { code: fresh } = await json<{ code: string }>(await rest(`/api/chat/conversations/${second}/invite`, 'POST', undefined, OWNER));
    expect((await rest(`/api/chat/invites/${old}`, 'GET', undefined, OUTSIDER)).status).toBe(404);
    expect((await rest(`/api/chat/invites/${fresh}`, 'GET', undefined, OUTSIDER)).status).toBe(200);
    await rest(`/api/chat/conversations/${second}/invite`, 'DELETE', undefined, OWNER);
    expect((await rest(`/api/chat/invites/${fresh}/join`, 'POST', undefined, OUTSIDER)).status).toBe(404);
    expect((await rest('/api/chat/invites/not-a-code!', 'GET', undefined, OUTSIDER)).status).toBe(404);
    await rest('/api/chat/privacy', 'PATCH', { groupAddPolicy: 'everyone' }, OUTSIDER);
  });

  it('lets an admin decline a request and the requester withdraw it', async () => {
    const id = await makeGroup();
    const { code } = await json<{ code: string }>(await rest(`/api/chat/conversations/${id}/invite`, 'POST', undefined, OWNER));
    await rest(`/api/chat/invites/${code}/join`, 'POST', undefined, OUTSIDER);
    expect((await rest(`/api/chat/conversations/${id}/join-requests/${OUTSIDER}`, 'DELETE', undefined, MEMBER)).status).toBe(403);
    expect((await rest(`/api/chat/conversations/${id}/join-requests/${OUTSIDER}`, 'DELETE', undefined, OWNER)).status).toBe(200);
    await rest(`/api/chat/invites/${code}/join`, 'POST', undefined, OUTSIDER);
    expect((await rest(`/api/chat/conversations/${id}/join-requests/${OUTSIDER}`, 'DELETE', undefined, OUTSIDER)).status).toBe(200);
  });
});
