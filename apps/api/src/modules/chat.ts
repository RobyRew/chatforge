import { ChatFoldersSchema, DEVICE_HEADER, LINK_CODE_TTL_MS, MAX_DEVICES, MAX_GROUP_MEMBERS, MAX_PINNED_CHATS, REPORT_REASONS, SLOW_MODE_OPTIONS, StorySettingsSchema, type IceConfig, type InvitePreview, type PresenceVisibility, type PrivacySettings, type ReportEvidence, type ReportReason } from '@chatforge/types';
import { Hono } from 'hono';
import { take } from '../rateLimit';
import { authenticateDevice, deviceNameFrom, linkCodeHash, newDeviceSecret, newLinkCode, sha256, type AuthedDevice } from '../chat/devices';
import { canManage, getChatRepo, type GroupInfoPatch, type GroupPermissionsPatch, type MemberSettingsPatch } from '../chat/repo';
import { requirePermission, type Vars } from '../middleware';

/** REST surface for chat: create/list DMs + paginated history. Realtime is the WS gateway. */
export const chatModule = new Hono<Vars>();

/** The most messages one history request returns; `limit` is clamped to 1..MAX_PAGE. */
export const MAX_PAGE = 200;
const DEFAULT_PAGE = 50;

/** A sequence-number query parameter: absent → undefined, a decimal integer up to 2e9 → it, else null. */
function seqParam(value: string | undefined): number | undefined | null {
  if (value === undefined || value === '') return undefined;
  if (!/^\d{1,10}$/.test(value)) return null;
  const n = Number(value);
  return n <= 2_000_000_000 ? n : null;
}

/** Resolve a peer by userId, email, or @username (in that order). */
async function resolvePeerId(body: { userId?: string; email?: string; username?: string }): Promise<string | undefined> {
  if (body.userId) return body.userId;
  const repo = getChatRepo();
  if (body.email) return repo.findUserIdByEmail(body.email.trim().toLowerCase());
  if (body.username) return repo.findUserIdByUsername(body.username.trim().toLowerCase().replace(/^@/, ''));
  return undefined;
}

chatModule.post('/conversations', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  // Looking people up by handle or email is rate-limited, so the lookups cannot be used to test lists of addresses.
  if (!take(`lookup:${me.id}`, 60, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { userId?: string; email?: string; username?: string };
  const peerId = await resolvePeerId(body);
  if (!peerId) return c.json({ error: 'userId, email or username required' }, 400);
  if (peerId === me.id) return c.json({ error: 'cannot start a conversation with yourself' }, 400);
  const repo = getChatRepo();
  // A DM from someone the other person has not saved and shares no group with arrives as a message request.
  const pendingForB = !(await repo.hasContact(peerId, me.id)) && !(await repo.sharesGroup(me.id, peerId));
  const dm = await repo.createDm(me.id, peerId, { pendingForB });
  return c.json({ conversationId: dm.id, created: dm.created });
});

/**
 * Whether `actorId` may put `targetId` in a group: not if the target blocked them, and, when the target only accepts
 * group invites from their contacts, only if the target saved them.
 */
async function canAddToGroup(actorId: string, targetId: string): Promise<boolean> {
  const repo = getChatRepo();
  if (await repo.isBlocked(targetId, actorId)) return false;
  const { groupAddPolicy } = await repo.getPrivacy(targetId);
  return groupAddPolicy === 'everyone' || (await repo.hasContact(targetId, actorId));
}

/** A profile link's page: the person's public profile by handle (signed-in users only; never the email). */
chatModule.get('/users/:handle', requirePermission('chat:use'), async (c) => {
  if (!take(`lookup:${c.get('user')!.id}`, 60, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  const handle = c.req.param('handle').replace(/^@/, '').toLowerCase();
  if (!/^[a-z_][a-z0-9_]{2,19}$/.test(handle)) return c.json({ error: 'no such person' }, 404);
  const profile = await getChatRepo().publicProfile(handle);
  if (!profile) return c.json({ error: 'no such person' }, 404);
  return c.json({ profile });
});

/** My Saved messages: a conversation with only me in it, for notes, links and files to keep. */
chatModule.post('/self', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const { id, created } = await getChatRepo().selfConversation(me.id);
  return c.json({ conversationId: id, created }, created ? 201 : 200);
});

// ── Groups (P6) ──────────────────────────────────────────────────────────────
// Membership is server-authoritative (who may read what), but the *cryptographic* membership is
// MLS's: adding someone means the client relays a Welcome to them and a commit to everyone else.
// Both must happen — see docs/architecture.md.

/**
 * Create a group, or a channel (`broadcast`: only admins post). The creator is its owner. It may start with nobody
 * else: people can join through an invite link.
 */
chatModule.post('/groups', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; members?: unknown; broadcast?: unknown; description?: unknown };
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
  if (!title) return c.json({ error: 'title required' }, 400);
  const members = body.members === undefined ? [] : body.members;
  if (!Array.isArray(members)) return c.json({ error: 'members must be a list of handles' }, 400);
  if (members.length >= MAX_GROUP_MEMBERS) return c.json({ error: `at most ${MAX_GROUP_MEMBERS} members` }, 400);

  const ids: string[] = [];
  for (const entry of members) {
    if (typeof entry !== 'string' || !entry.trim()) return c.json({ error: 'invalid member handle' }, 400);
    const id = await resolveHandle(entry);
    if (!id) return c.json({ error: `no such user: ${entry}` }, 404);
    if (id !== me.id && !ids.includes(id)) {
      if (!(await canAddToGroup(me.id, id))) return c.json({ error: `${entry} only accepts group invitations from their contacts` }, 403);
      ids.push(id);
    }
  }
  const description = typeof body.description === 'string' && body.description.trim() ? body.description.trim().slice(0, 500) : null;
  const { id } = await getChatRepo().createGroup(me.id, title, ids, { broadcast: body.broadcast === true, description });
  return c.json({ conversationId: id, memberIds: ids }, 201);
});

/**
 * Add a member: by handle (owner or admin; the person's group-add policy applies), or by user id when that person
 * asked to join by link (the request is their consent, so their policy does not apply). The repo enforces the role.
 */
chatModule.post('/conversations/:id/members', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const conversationId = c.req.param('id');
  const repo = getChatRepo();
  const body = (await c.req.json().catch(() => ({}))) as { handle?: unknown; userId?: unknown };
  let userId: string | undefined;
  let fromRequest = false;
  if (typeof body.userId === 'string') {
    if (!(await repo.hasJoinRequest(conversationId, body.userId))) return c.json({ error: 'no such join request' }, 404);
    userId = body.userId;
    fromRequest = true;
  } else {
    if (typeof body.handle !== 'string' || !body.handle.trim()) return c.json({ error: 'handle required' }, 400);
    userId = await resolveHandle(body.handle);
    if (!userId) return c.json({ error: 'no such user' }, 404);
    if (!(await canAddToGroup(me.id, userId))) return c.json({ error: 'That person only accepts group invitations from their contacts' }, 403);
  }
  if (!(await repo.addGroupMember(conversationId, me.id, userId))) {
    return c.json({ error: 'cannot add that member (not an admin, the group is full, or they are already in)' }, 403);
  }
  if (fromRequest) await repo.removeJoinRequest(conversationId, userId);
  await notifyConversationChanged(conversationId);
  return c.json({ userId }, 201);
});

/** Remove a member (owner: anyone; admin: plain members) or leave (yourself). The owner hands the group over first. */
chatModule.delete('/conversations/:id/members/:userId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const conversationId = c.req.param('id');
  const target = c.req.param('userId');
  // Capture the roster *before* the removal so the leaver's own client is told too.
  const before = await getChatRepo().memberIds(conversationId);
  if (!(await getChatRepo().removeGroupMember(conversationId, me.id, target))) {
    return c.json({ error: 'cannot remove that member' }, 403);
  }
  await notifyConversationChanged(conversationId, before);
  return c.json({ ok: true });
});

/** Tell every (current or just-removed) member to refetch this conversation's metadata. */
async function notifyConversationChanged(conversationId: string, extra: string[] = []): Promise<void> {
  const { broadcastTo } = await import('../chat/broadcast');
  const members = new Set([...(await getChatRepo().memberIds(conversationId)), ...extra]);
  for (const m of members) broadcastTo(m, { t: 'conversation', conversationId });
}

/** Resolve `@username`, an email, or a raw user id to a user id. */
async function resolveHandle(raw: string): Promise<string | undefined> {
  const value = raw.trim().replace(/^@/, '').toLowerCase();
  if (value.includes('@')) return resolvePeerId({ email: value });
  return resolvePeerId({ username: value });
}

// ── Contacts ─────────────────────────────────────────────────────────────────
// One-sided, like a phone contact: saving someone tells them nothing and shows them nothing. A
// contact is always named by handle (email or @username), never by a raw user id, so the client
// cannot attach an id that doesn't belong to a real user.

const MAX_CONTACTS = 1000;
const MAX_NICKNAME = 64;

chatModule.get('/contacts', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ contacts: await getChatRepo().listContacts(me.id) });
});

/** Save someone, or rename someone already saved. Omitting `nickname` keeps the current one. */
chatModule.post('/contacts', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!take(`lookup:${me.id}`, 60, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { handle?: unknown; nickname?: unknown };
  if (typeof body.handle !== 'string' || !body.handle.trim()) return c.json({ error: 'handle required' }, 400);
  let nickname: string | null | undefined;
  if (body.nickname === null) nickname = null;
  else if (typeof body.nickname === 'string') nickname = body.nickname.trim().slice(0, MAX_NICKNAME) || null;
  else if (body.nickname !== undefined) return c.json({ error: 'nickname must be a string or null' }, 400);

  const contactId = await resolveHandle(body.handle);
  if (!contactId) return c.json({ error: 'no such user' }, 404);
  if (contactId === me.id) return c.json({ error: 'cannot save yourself as a contact' }, 400);

  const repo = getChatRepo();
  const before = await repo.listContacts(me.id);
  const existed = before.some((x) => x.id === contactId);
  if (!existed && before.length >= MAX_CONTACTS) return c.json({ error: `at most ${MAX_CONTACTS} contacts` }, 409);
  await repo.saveContact(me.id, contactId, nickname);
  const contact = (await repo.listContacts(me.id)).find((x) => x.id === contactId);
  return c.json({ contact }, existed ? 200 : 201);
});

chatModule.delete('/contacts/:userId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const contactId = c.req.param('userId');
  if (contactId.length > 128) return c.json({ error: 'not found' }, 404);
  if (!(await getChatRepo().removeContact(me.id, contactId))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

chatModule.get('/conversations', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ conversations: await getChatRepo().listConversations(me.id) });
});

chatModule.get('/conversations/:id/messages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  if (!(await getChatRepo().isMember(id, me.id))) return c.json({ error: 'forbidden' }, 403);
  // Once the account has linked devices, history goes only to an approved one: a removed browser keeps its session
  // cookie, and must not keep fetching what its old keys could still decrypt.
  if (!(await thisDevice(c, me.id))?.approved && (await getChatRepo().approvedDeviceIds(me.id)).length) return c.json({ error: 'this browser is not one of your devices' }, 403);
  // `afterSeq` pages forward from a client's cursor (oldest first); `beforeSeq` pages back. Both were
  // passed through Number() unchecked before, and `limit` had no ceiling.
  const afterSeq = seqParam(c.req.query('afterSeq'));
  const beforeSeq = seqParam(c.req.query('beforeSeq'));
  const limit = seqParam(c.req.query('limit'));
  if (afterSeq === null || beforeSeq === null || limit === null) {
    return c.json({ error: 'afterSeq, beforeSeq and limit must be non-negative integers' }, 400);
  }
  const messages = await getChatRepo().listMessages(id, {
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    limit: Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE),
    viewerId: me.id,
  });
  return c.json({ messages });
});

// ── My own view of a conversation: mute, archive, pin, mark unread, accept a request ─────────────────────────────

/** Muting "until I turn it back on" is stored as this far-future time. */
const MUTE_FOREVER = Date.UTC(9999, 0, 1);

chatModule.patch('/conversations/:id/settings', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  if (!(await repo.isMember(id, me.id))) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: MemberSettingsPatch = {};
  if ('mutedUntil' in body) {
    const v = body['mutedUntil'];
    if (v === null) patch.mutedUntil = null;
    else if (v === 'forever') patch.mutedUntil = MUTE_FOREVER;
    else if (typeof v === 'number' && Number.isFinite(v) && v > Date.now() && v <= MUTE_FOREVER) patch.mutedUntil = Math.round(v);
    else return c.json({ error: 'mutedUntil must be a future time in ms, "forever" or null' }, 400);
  }
  for (const k of ['archived', 'pinned', 'markedUnread', 'accepted'] as const) {
    if (k in body) {
      if (typeof body[k] !== 'boolean') return c.json({ error: `${k} must be a boolean` }, 400);
      patch[k] = body[k] as boolean;
    }
  }
  if (patch.accepted === false) return c.json({ error: 'a conversation cannot be un-accepted' }, 400);
  if (patch.pinned) {
    const current = (await repo.listConversations(me.id)).find((x) => x.id === id);
    if (!current?.settings?.pinned && (await repo.countPinned(me.id)) >= MAX_PINNED_CHATS) {
      return c.json({ error: `You can pin up to ${MAX_PINNED_CHATS} chats` }, 409);
    }
  }
  await repo.updateMemberSettings(id, me.id, patch);
  // The account's other tabs and devices refetch the list. Accepting a request concerns the other member too: their
  // refetch re-subscribes, and the gateway then answers with my presence, which it was holding back.
  const { broadcastTo } = await import('../chat/broadcast');
  for (const m of patch.accepted ? await repo.memberIds(id) : [me.id]) broadcastTo(m, { t: 'conversation', conversationId: id });
  return c.json({ ok: true });
});

/**
 * Disappearing messages for everyone in the conversation: seconds a message lives after it is stored, or null for
 * off. In a DM either person may change it; in a group, its owner. The server blanks expired messages itself
 * (chat/expiry.ts), so the timer holds even for a member whose device is offline.
 */
chatModule.put('/conversations/:id/ttl', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  if (!(await repo.isMember(id, me.id))) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { seconds?: unknown };
  const seconds = body.seconds;
  if (seconds !== null && !(typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 30 && seconds <= 31_536_000)) {
    return c.json({ error: 'seconds must be null or a whole number from 30 to 31536000' }, 400);
  }
  const kind = await repo.conversationKind(id);
  if (kind === 'story') return c.json({ error: 'stories always disappear after a day' }, 400);
  if (kind === 'group' && !canManage(await repo.memberRole(id, me.id))) {
    return c.json({ error: 'only group admins can change disappearing messages' }, 403);
  }
  await repo.setMessageTtl(id, seconds);
  const { broadcastTo } = await import('../chat/broadcast');
  for (const m of await repo.memberIds(id)) broadcastTo(m, { t: 'conversation', conversationId: id });
  return c.json({ seconds });
});

// ── Group info, roles, permissions ───────────────────────────────────────────

const AVATAR_URL = /^\/api\/blobs\/[0-9a-f-]{36}$/i;

/** Rename, describe or picture a group: admins, or any member when the group allows it. */
chatModule.patch('/conversations/:id', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  const meta = await repo.groupMeta(id);
  const role = await repo.memberRole(id, me.id);
  if (!meta || !role) return c.json({ error: 'not found' }, 404);
  if (meta.onlyAdminsEdit && !canManage(role)) return c.json({ error: 'only admins can change the group info' }, 403);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: GroupInfoPatch = {};
  if ('title' in body) {
    const t = typeof body['title'] === 'string' ? body['title'].trim().slice(0, 80) : '';
    if (!t) return c.json({ error: 'title cannot be empty' }, 400);
    patch.title = t;
  }
  if ('description' in body) {
    const d = body['description'];
    if (d !== null && typeof d !== 'string') return c.json({ error: 'description must be text or null' }, 400);
    patch.description = typeof d === 'string' && d.trim() ? d.trim().slice(0, 500) : null;
  }
  if ('image' in body) {
    const i = body['image'];
    // Only a picture uploaded here (an avatar blob): never an arbitrary URL that would make every member's browser
    // fetch from somewhere else.
    if (i !== null && !(typeof i === 'string' && AVATAR_URL.test(i))) return c.json({ error: 'image must be an uploaded picture URL or null' }, 400);
    patch.image = i as string | null;
  }
  await repo.updateGroupInfo(id, patch);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

/** Group permissions: who sends, who edits the info, whether joining by link needs approval. Admins only. */
chatModule.patch('/conversations/:id/permissions', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  const meta = await repo.groupMeta(id);
  if (!meta || !(await repo.isMember(id, me.id))) return c.json({ error: 'not found' }, 404);
  if (!canManage(await repo.memberRole(id, me.id))) return c.json({ error: 'only admins can change the permissions' }, 403);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: GroupPermissionsPatch = {};
  for (const k of ['onlyAdminsSend', 'onlyAdminsEdit', 'joinApproval'] as const) {
    if (k in body) {
      if (typeof body[k] !== 'boolean') return c.json({ error: `${k} must be a boolean` }, 400);
      patch[k] = body[k] as boolean;
    }
  }
  if ('slowModeSec' in body) {
    const v = body['slowModeSec'];
    if (v !== null && !(SLOW_MODE_OPTIONS as readonly unknown[]).includes(v)) return c.json({ error: `slowModeSec must be null or one of ${SLOW_MODE_OPTIONS.join(', ')}` }, 400);
    patch.slowModeSec = v as number | null;
  }
  if (meta.broadcast && patch.onlyAdminsSend === false) return c.json({ error: 'a channel is always only-admins-send' }, 400);
  await repo.updateGroupPermissions(id, patch);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

/** The owner makes someone an admin, or a plain member again. */
chatModule.post('/conversations/:id/members/:userId/role', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as { role?: unknown };
  if (body.role !== 'admin' && body.role !== 'member') return c.json({ error: 'role must be admin or member' }, 400);
  if (!(await getChatRepo().setMemberRole(id, me.id, c.req.param('userId'), body.role))) return c.json({ error: 'only the owner can change roles' }, 403);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

/** The owner hands the group to another member (and becomes an admin), e.g. before leaving. */
chatModule.post('/conversations/:id/owner', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown };
  if (typeof body.userId !== 'string') return c.json({ error: 'userId required' }, 400);
  if (!(await getChatRepo().transferOwnership(id, me.id, body.userId))) return c.json({ error: 'only the owner can hand over the group, to a member' }, 403);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

// ── Invite links ─────────────────────────────────────────────────────────────
// A link puts the person on a waiting list; an admin's client then adds them (roster + MLS). Without approval that
// happens as soon as any admin is online; with approval an admin chooses. MLS needs an existing member to bring
// someone in, so a link never adds anyone by itself.

/** Create (or replace) the group's invite link. Admins only. */
chatModule.post('/conversations/:id/invite', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  if (!(await repo.groupMeta(id)) || !canManage(await repo.memberRole(id, me.id))) return c.json({ error: 'only admins can make invite links' }, 403);
  const code = await repo.createInvite(id, me.id);
  await notifyConversationChanged(id);
  return c.json({ code }, 201);
});

chatModule.delete('/conversations/:id/invite', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const repo = getChatRepo();
  if (!canManage(await repo.memberRole(id, me.id))) return c.json({ error: 'only admins can revoke invite links' }, 403);
  await repo.revokeInvites(id);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

const INVITE_CODE = /^[A-Za-z0-9_-]{16,64}$/;

/** What a link opens, before joining: name, description, picture, size. Any signed-in user with the code. */
chatModule.get('/invites/:code', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const code = c.req.param('code');
  const repo = getChatRepo();
  const id = INVITE_CODE.test(code) ? await repo.conversationForInvite(code) : null;
  const meta = id ? await repo.groupMeta(id) : null;
  if (!id || !meta) return c.json({ error: 'This invite link is not valid any more.' }, 404);
  const preview: InvitePreview = {
    conversationId: id,
    title: meta.title ?? 'Group',
    description: meta.description,
    image: meta.image,
    memberCount: meta.memberCount,
    broadcast: meta.broadcast,
    joinApproval: meta.joinApproval,
    alreadyMember: await repo.isMember(id, me.id),
  };
  return c.json({ invite: preview });
});

/** Ask to join through a link. The admins' clients are told; one of them adds the person. */
chatModule.post('/invites/:code/join', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const code = c.req.param('code');
  const repo = getChatRepo();
  const id = INVITE_CODE.test(code) ? await repo.conversationForInvite(code) : null;
  const meta = id ? await repo.groupMeta(id) : null;
  if (!id || !meta) return c.json({ error: 'This invite link is not valid any more.' }, 404);
  if (await repo.isMember(id, me.id)) return c.json({ conversationId: id, joined: true });
  if (meta.memberCount >= MAX_GROUP_MEMBERS) return c.json({ error: 'This group is full.' }, 409);
  await repo.addJoinRequest(id, me.id);
  await notifyConversationChanged(id);
  return c.json({ conversationId: id, requested: true, approval: meta.joinApproval }, 202);
});

/** Decline a join request (admins), or withdraw my own. */
chatModule.delete('/conversations/:id/join-requests/:userId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const id = c.req.param('id');
  const target = c.req.param('userId');
  const repo = getChatRepo();
  if (target !== me.id && !canManage(await repo.memberRole(id, me.id))) return c.json({ error: 'only admins can decline join requests' }, 403);
  if (!(await repo.removeJoinRequest(id, target))) return c.json({ error: 'not found' }, 404);
  await notifyConversationChanged(id);
  return c.json({ ok: true });
});

// ── Calls ────────────────────────────────────────────────────────────────────

/** How long minted TURN credentials stay valid. */
const TURN_TTL_S = 12 * 3600;
/** Relay credentials one person may ask for in an hour: one per call made or answered, and one per five minutes of it. */
const ICE_PER_HOUR = 60;

/**
 * ICE servers for WebRTC calls. Only what the operator configured: by default none, so no third-party STUN server
 * learns the addresses of people calling (calls then connect only where a direct path exists). With Cloudflare's relay
 * configured it is the only one offered, ten minutes per credential and under a monthly cap (calls/relay.ts). With a coturn
 * `static-auth-secret`, TURN credentials follow coturn's REST convention: username `<expiry>:<userId>`, password
 * base64(HMAC-SHA1(secret, username)).
 */
chatModule.get('/ice', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  c.header('Cache-Control', 'no-store');
  const { getRelay } = await import('../calls/relay');
  const relay = getRelay();
  if (relay) {
    if (!take(`ice:${me.id}`, ICE_PER_HOUR, 3_600_000)) return c.json({ error: 'Too many calls in the last hour. Try again later.' }, 429);
    return c.json(await relay.ice());
  }
  const { loadEnv } = await import('../env');
  const env = loadEnv();
  const iceServers: IceConfig['iceServers'] = [];
  if (env.stunUrls.length) iceServers.push({ urls: env.stunUrls });
  if (env.turnUrls.length && env.turnSecret) {
    const { createHmac } = await import('node:crypto');
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_S}:${me.id}`;
    const credential = createHmac('sha1', env.turnSecret).update(username).digest('base64');
    iceServers.push({ urls: env.turnUrls, username, credential });
  }
  return c.json({ iceServers, ttl: TURN_TTL_S } satisfies IceConfig);
});

// ── Blocking ─────────────────────────────────────────────────────────────────
// One-directional and silent: the blocked person is not told. In a DM their messages are stored (they see them as
// sent) but never delivered to the blocker; they stop seeing the blocker's presence, profile changes, typing and
// receipts, and cannot add the blocker to groups.

chatModule.get('/blocks', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ blocked: await getChatRepo().listBlocked(me.id) });
});

chatModule.post('/blocks', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown; handle?: unknown };
  const target = typeof body.userId === 'string' ? body.userId.slice(0, 128) : typeof body.handle === 'string' ? await resolveHandle(body.handle) : undefined;
  if (!target) return c.json({ error: 'userId or handle required' }, 400);
  if (target === me.id) return c.json({ error: 'cannot block yourself' }, 400);
  const repo = getChatRepo();
  // A raw id must be someone I share a conversation with (message requests included) or saved, so the endpoint cannot
  // be used to probe which ids exist.
  if (typeof body.userId === 'string') {
    const shared = (await repo.listConversations(me.id)).some((conv) => conv.peers.some((p) => p.id === target));
    if (!shared && !(await repo.hasContact(me.id, target))) return c.json({ error: 'no such user' }, 404);
  }
  await repo.block(me.id, target);
  // They stop seeing my presence now, not only from their next refresh: plain "offline", no last seen.
  const { broadcastTo } = await import('../chat/broadcast');
  broadcastTo(target, { t: 'presence', userId: me.id, online: false, state: 'offline' });
  broadcastTo(target, { t: 'listening', userId: me.id, song: null });
  return c.json({ ok: true }, 201);
});

chatModule.delete('/blocks/:userId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const target = c.req.param('userId');
  const repo = getChatRepo();
  if (target.length > 128 || !(await repo.unblock(me.id, target))) return c.json({ error: 'not found' }, 404);
  // Their client refetches and re-subscribes; the gateway then answers with my presence again.
  const { broadcastTo } = await import('../chat/broadcast');
  const shared = (await repo.listConversations(me.id)).filter((conv) => conv.peers.some((p) => p.id === target));
  for (const conv of shared) broadcastTo(target, { t: 'conversation', conversationId: conv.id });
  return c.json({ ok: true });
});

// ── Stories ──────────────────────────────────────────────────────────────────

/**
 * Who may be in someone's story audience: people connected to them — who saved them, share a group with them or have
 * an accepted DM with them — and never across a block. Saving someone is one-sided, so the owner having saved a
 * stranger is not enough: a stranger's stories cannot be pushed at anyone.
 */
async function canSeeStories(viewerId: string, ownerId: string): Promise<boolean> {
  const repo = getChatRepo();
  if ((await repo.isBlocked(ownerId, viewerId)) || (await repo.isBlocked(viewerId, ownerId))) return false;
  return (await repo.hasContact(viewerId, ownerId)) || (await repo.sharesGroup(viewerId, ownerId)) || (await repo.hasAcceptedDm(viewerId, ownerId));
}

/** My story conversation (made the first time). Only I post in it; its members are my audience. */
chatModule.post('/stories', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const res = await getChatRepo().storyChannel(me.id);
  return c.json({ conversationId: res.id, created: res.created }, res.created ? 201 : 200);
});

/** Let someone see my stories. My client adds them to the MLS group after this succeeds. */
chatModule.post('/stories/viewers', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown };
  if (typeof body.userId !== 'string' || !body.userId) return c.json({ error: 'userId required' }, 400);
  const repo = getChatRepo();
  const channel = await repo.findStoryChannel(me.id);
  if (!channel) return c.json({ error: 'no stories yet' }, 404);
  if (!(await canSeeStories(body.userId, me.id))) return c.json({ error: 'only people connected to you can see your stories' }, 403);
  if (!(await repo.addStoryViewer(channel, me.id, body.userId))) return c.json({ error: 'already in your audience, or it is full' }, 409);
  await notifyConversationChanged(channel);
  return c.json({ conversationId: channel, userId: body.userId }, 201);
});

/** Stop someone seeing my stories. My client removes them from the MLS group first (that is what revokes access). */
chatModule.delete('/stories/viewers/:userId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const repo = getChatRepo();
  const channel = await repo.findStoryChannel(me.id);
  const userId = c.req.param('userId');
  if (!channel || !(await repo.removeStoryViewer(channel, me.id, userId))) return c.json({ error: 'not in your audience' }, 404);
  await notifyConversationChanged(channel, [userId]);
  return c.json({ ok: true });
});

chatModule.get('/stories/settings', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ settings: await getChatRepo().getStorySettings(me.id) });
});

chatModule.put('/stories/settings', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const parsed = StorySettingsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid story settings' }, 400);
  const settings = { audience: parsed.data.audience, list: [...new Set(parsed.data.list)] };
  await getChatRepo().setStorySettings(me.id, settings);
  return c.json({ settings });
});

// ── Chat folders ─────────────────────────────────────────────────────────────

chatModule.get('/folders', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ folders: await getChatRepo().getFolders(me.id) });
});

/** Replace the whole list (order included). Ids within it must be unique; other tabs and devices refetch. */
chatModule.put('/folders', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => null)) as { folders?: unknown } | null;
  const parsed = ChatFoldersSchema.safeParse(body?.folders);
  if (!parsed.success) return c.json({ error: 'invalid folders' }, 400);
  if (new Set(parsed.data.map((f) => f.id)).size !== parsed.data.length) return c.json({ error: 'folder ids must be unique' }, 400);
  await getChatRepo().setFolders(me.id, parsed.data);
  const { broadcastTo } = await import('../chat/broadcast');
  broadcastTo(me.id, { t: 'folders' });
  return c.json({ folders: parsed.data });
});

// ── Privacy ──────────────────────────────────────────────────────────────────

chatModule.get('/privacy', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ privacy: await getChatRepo().getPrivacy(me.id) });
});

chatModule.patch('/privacy', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: Partial<PrivacySettings> = {};
  if ('presenceVisibility' in body) {
    const v = body['presenceVisibility'];
    if (v !== 'everyone' && v !== 'contacts' && v !== 'nobody') return c.json({ error: 'presenceVisibility must be everyone, contacts or nobody' }, 400);
    patch.presenceVisibility = v as PresenceVisibility;
  }
  if ('groupAddPolicy' in body) {
    const v = body['groupAddPolicy'];
    if (v !== 'everyone' && v !== 'contacts') return c.json({ error: 'groupAddPolicy must be everyone or contacts' }, 400);
    patch.groupAddPolicy = v;
  }
  for (const k of ['readReceipts', 'typingIndicators'] as const) {
    if (k in body) {
      if (typeof body[k] !== 'boolean') return c.json({ error: `${k} must be a boolean` }, 400);
      patch[k] = body[k] as boolean;
    }
  }
  const privacy = await getChatRepo().setPrivacy(me.id, patch);
  if (patch.presenceVisibility) (await import('../chat/broadcast')).visibilityChanged(me.id);
  return c.json({ privacy });
});

// ── Reports ──────────────────────────────────────────────────────────────────
// The server cannot read messages, so a report carries only what the reporter's own device decrypted and chose to
// attach. Moderators review them in the admin console (`reports:review`).

const MAX_EVIDENCE = 20;

chatModule.post('/reports', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!take(`report:${me.id}`, 20, 3_600_000)) return c.json({ error: 'too many reports; try again later' }, 429);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const reason = body['reason'];
  if (typeof reason !== 'string' || !REPORT_REASONS.includes(reason as ReportReason)) return c.json({ error: `reason must be one of ${REPORT_REASONS.join(', ')}` }, 400);
  const repo = getChatRepo();
  const conversationId = typeof body['conversationId'] === 'string' ? body['conversationId'] : null;
  if (conversationId && !(await repo.isMember(conversationId, me.id))) return c.json({ error: 'not found' }, 404);
  const reportedUserId = typeof body['userId'] === 'string' ? body['userId'].slice(0, 128) : null;
  if (reportedUserId && reportedUserId === me.id) return c.json({ error: 'cannot report yourself' }, 400);
  if (reportedUserId && conversationId && !(await repo.isMember(conversationId, reportedUserId))) return c.json({ error: 'that person is not in this conversation' }, 400);
  if (!reportedUserId && !conversationId) return c.json({ error: 'userId or conversationId required' }, 400);
  const raw = Array.isArray(body['evidence']) ? body['evidence'].slice(0, MAX_EVIDENCE) : [];
  const evidence: ReportEvidence[] = [];
  for (const e of raw) {
    const o = e as Record<string, unknown> | null;
    if (o && typeof o['senderId'] === 'string' && typeof o['text'] === 'string' && typeof o['ts'] === 'number') {
      evidence.push({ senderId: o['senderId'].slice(0, 128), text: o['text'].slice(0, 4000), ts: o['ts'] });
    }
  }
  const details = typeof body['details'] === 'string' && body['details'].trim() ? body['details'].trim().slice(0, 2000) : null;
  const { id } = await repo.createReport({ reporterId: me.id, reportedUserId, conversationId, reason: reason as ReportReason, details, evidence });
  if (body['block'] === true && reportedUserId) await repo.block(me.id, reportedUserId);
  return c.json({ id }, 201);
});

// ── Linked devices (ADR-0045) ────────────────────────────────────────────────

/** Failed link-code attempts per user in the last 10 minutes (a code has 10^8 values; this keeps guessing out). */
const linkFailures = new Map<string, number[]>();
const LINK_FAILURE_LIMIT = 5;

async function thisDevice(c: { req: { header: (name: string) => string | undefined } }, userId: string): Promise<AuthedDevice | null> {
  return authenticateDevice(getChatRepo(), userId, c.req.header(DEVICE_HEADER));
}

async function tellDevicesChanged(userId: string): Promise<void> {
  const { broadcastTo } = await import('../chat/broadcast');
  broadcastTo(userId, { t: 'devices' });
}

/**
 * Register this browser as a device. The account's first device is approved at once; any later one waits, showing a
 * code, until a device already in use approves it. The secret is returned once and stored hashed.
 */
chatModule.post('/devices', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const repo = getChatRepo();
  const existing = await thisDevice(c, me.id);
  if (existing) return c.json({ device: { id: existing.id, approved: existing.approved } });
  const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; hasConversations?: unknown };
  const name = (typeof body.name === 'string' && body.name.trim() ? body.name.trim() : deviceNameFrom(c.req.header('user-agent'))).slice(0, 60);
  const devices = await repo.listDevices(me.id);
  // Pending devices whose code expired make room; a full list of approved devices does not.
  const now = Date.now();
  if (devices.length >= MAX_DEVICES) return c.json({ error: `at most ${MAX_DEVICES} devices; remove one first` }, 409);
  const first = (await repo.approvedDeviceIds(me.id)).length === 0;
  const secret = newDeviceSecret();
  const code = first ? null : newLinkCode();
  const { id } = await repo.registerDevice(me.id, {
    name,
    secretHash: sha256(secret),
    approved: first,
    linkCodeHash: code ? linkCodeHash(me.id, code) : null,
    linkExpiresAt: code ? now + LINK_CODE_TTL_MS : null,
    // The first device of an account that already chatted: its existing MLS leaves carry the bare user id.
    legacy: first && body.hasConversations === true,
  });
  await tellDevicesChanged(me.id);
  return c.json({ device: { id, approved: first, name }, secret, ...(code ? { code, codeExpiresAt: now + LINK_CODE_TTL_MS } : {}) }, 201);
});

/** My devices; `current` marks the one asking. A pending device uses this to learn it was approved. */
chatModule.get('/devices', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const current = await thisDevice(c, me.id);
  const devices = (await getChatRepo().listDevices(me.id)).map((d) => (d.id === current?.id ? { ...d, current: true } : d));
  return c.json({ devices });
});

/** Approve a waiting device by the code it shows. Only from a device that is already approved. */
chatModule.post('/devices/approve', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const current = await thisDevice(c, me.id);
  if (!current?.approved) return c.json({ error: 'approve from a device you already use' }, 403);
  const now = Date.now();
  const recent = (linkFailures.get(me.id) ?? []).filter((t) => now - t < LINK_CODE_TTL_MS);
  if (recent.length >= LINK_FAILURE_LIMIT) return c.json({ error: 'too many wrong codes; wait a few minutes' }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
  const code = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : '';
  const id = code.length === 8 ? await getChatRepo().approveDeviceByCode(me.id, linkCodeHash(me.id, code), now) : null;
  if (!id) {
    linkFailures.set(me.id, [...recent, now]);
    return c.json({ error: 'that code is wrong or has expired' }, 404);
  }
  linkFailures.delete(me.id);
  await tellDevicesChanged(me.id);
  return c.json({ deviceId: id });
});

chatModule.patch('/devices/:id', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!(await thisDevice(c, me.id))?.approved) return c.json({ error: 'from a device you already use' }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
  if (!name) return c.json({ error: 'name required' }, 400);
  if (!(await getChatRepo().renameDevice(me.id, c.req.param('id'), name))) return c.json({ error: 'not found' }, 404);
  await tellDevicesChanged(me.id);
  return c.json({ ok: true });
});

/** Remove a device. Its sockets close; the caller's client then removes its MLS leaves from every conversation. */
chatModule.delete('/devices/:id', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const current = await thisDevice(c, me.id);
  const target = c.req.param('id');
  // A device may remove itself (signing out of chat there); removing another takes an approved one.
  if (!current || (target !== current.id && !current.approved)) return c.json({ error: 'from a device you already use' }, 403);
  if (!(await getChatRepo().revokeDevice(me.id, target))) return c.json({ error: 'not found' }, 404);
  const { disconnectDevice } = await import('../chat/broadcast');
  disconnectDevice(me.id, target);
  await tellDevicesChanged(me.id);
  return c.json({ ok: true });
});

/** Take the lock for adding one of my devices to a conversation's MLS group (so only one of my devices does it). */
chatModule.post('/conversations/:id/device-adds/:deviceId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const repo = getChatRepo();
  const id = c.req.param('id');
  const deviceId = c.req.param('deviceId');
  if (!(await thisDevice(c, me.id))?.approved) return c.json({ error: 'from a device you already use' }, 403);
  if (!(await repo.isMember(id, me.id))) return c.json({ error: 'not found' }, 404);
  if (!(await repo.approvedDeviceIds(me.id)).includes(deviceId)) return c.json({ error: 'not one of your devices' }, 400);
  if (!(await repo.lockDeviceAdd(id, deviceId))) return c.json({ error: 'already added' }, 409);
  return c.json({ ok: true }, 201);
});

chatModule.delete('/conversations/:id/device-adds/:deviceId', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!(await thisDevice(c, me.id))?.approved) return c.json({ error: 'from a device you already use' }, 403);
  if (!(await getChatRepo().isMember(c.req.param('id'), me.id))) return c.json({ error: 'not found' }, 404);
  if (!(await getChatRepo().approvedDeviceIds(me.id)).includes(c.req.param('deviceId'))) return c.json({ error: 'not one of your devices' }, 400);
  await getChatRepo().releaseDeviceAdd(c.req.param('id'), c.req.param('deviceId'));
  return c.json({ ok: true });
});

// ── CH-3 MLS bootstrap: publish/claim public KeyPackages + relay Welcomes (opaque base64). ──

/**
 * The MLS cipher suite a client asks for or publishes (ADR-0047). A claim gets KeyPackages of its own suite only, so a
 * client without post-quantum keys is never handed one it cannot use, nor the reverse. A client from before says none: 1.
 */
const suiteOf = (v: unknown): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 0xffff ? n : 1;
};

/** Publish this device's public KeyPackages so others can add it to conversations. */
chatModule.post('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { keyPackages?: unknown; suite?: unknown };
  const device = await thisDevice(c, me.id);
  // Before linked devices a client sent no device; its packages are kept under 'legacy' until it reloads. Once the
  // account has a device, a request without a valid one (an old tab, or a removed device) cannot publish.
  if (!device && (await getChatRepo().approvedDeviceIds(me.id)).length) return c.json({ error: 'reload ChatForge to set this browser up as a device' }, 409);
  const deviceId = device?.id ?? 'legacy';
  const packages = Array.isArray(body.keyPackages)
    ? body.keyPackages.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  if (!packages.length) return c.json({ error: 'keyPackages (non-empty string array) required' }, 400);
  if (packages.length > 100) return c.json({ error: 'too many key packages (max 100)' }, 413);
  if (packages.some((p) => p.length > 32_768)) return c.json({ error: 'key package too large' }, 413);
  if ((await getChatRepo().countKeyPackages(me.id, deviceId)) + packages.length > 200) return c.json({ error: 'too many unclaimed key packages for this device' }, 413);
  await getChatRepo().publishKeyPackages(me.id, deviceId, packages, suiteOf(body.suite));
  return c.json({ published: packages.length });
});

/** How many of this device's published KeyPackages remain unclaimed (so the client knows when to replenish). */
chatModule.get('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const device = await thisDevice(c, me.id);
  return c.json({ count: await getChatRepo().countKeyPackages(me.id, device?.id, suiteOf(c.req.query('suite'))) });
});

/**
 * Withdraw this device's unclaimed KeyPackages (all of mine without a device), of one cipher suite when `suite` is
 * given. A browser that deletes its chat data (ADR-0034) calls this: their private halves went with it.
 */
chatModule.delete('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const device = await thisDevice(c, me.id);
  // Without a device this would withdraw every device's packages; once the account has devices, it needs one.
  if (!device && (await getChatRepo().approvedDeviceIds(me.id)).length) return c.json({ error: 'reload ChatForge to set this browser up as a device' }, 409);
  const suite = c.req.query('suite');
  return c.json({ withdrawn: await getChatRepo().withdrawKeyPackages(me.id, device?.id, suite ? suiteOf(suite) : undefined) });
});

/** Claim (and consume) one of a peer's KeyPackages (clients from before linked devices). */
chatModule.post('/keypackages/claim', requirePermission('chat:use'), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { userId?: string; email?: string; username?: string };
  const peerId = await resolvePeerId(body);
  if (!peerId) return c.json({ error: 'userId, email or username required' }, 400);
  const caller = c.get('user')!.id;
  if (!take(`claim:${caller}`, 60, 60_000) || !take(`claim:${caller}:${peerId}`, 12, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  if (peerId !== caller && (await getChatRepo().isBlocked(peerId, caller))) return c.json({ error: 'no key package available for that user' }, 409);
  const keyPackage = await getChatRepo().claimKeyPackage(peerId);
  if (!keyPackage) return c.json({ error: 'no key package available for that user' }, 409);
  return c.json({ userId: peerId, keyPackage });
});

/**
 * One KeyPackage per approved device of a person (optionally only `deviceIds`), to add every device they use. For my
 * own account the asking device is left out. Someone who has not opened a linked-devices client yet has no devices:
 * their one older KeyPackage comes back with `deviceId: null`.
 */
chatModule.post('/keypackages/claim-devices', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { userId?: string; email?: string; username?: string; deviceIds?: unknown; suite?: unknown };
  const peerId = await resolvePeerId(body);
  if (!peerId) return c.json({ error: 'userId, email or username required' }, 400);
  const repo = getChatRepo();
  // Claiming consumes the person's KeyPackages: limited per caller and per target, and refused (silently, as "none")
  // to someone they blocked.
  if (!take(`claim:${me.id}`, 60, 60_000) || !take(`claim:${me.id}:${peerId}`, 12, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  if (peerId !== me.id && (await repo.isBlocked(peerId, me.id))) return c.json({ error: 'no key package available for that user' }, 409);
  const suite = suiteOf(body.suite);
  const only = Array.isArray(body.deviceIds) ? body.deviceIds.filter((x): x is string => typeof x === 'string').slice(0, MAX_DEVICES) : undefined;
  const current = peerId === me.id ? await thisDevice(c, me.id) : null;
  const devices = (await repo.approvedDeviceIds(peerId)).filter((d) => d !== current?.id && (!only || only.includes(d)));
  let packages: Array<{ deviceId: string | null; keyPackage: string }> = devices.length ? await repo.claimDeviceKeyPackages(peerId, devices, suite) : [];
  if (!packages.length && !(await repo.approvedDeviceIds(peerId)).length && peerId !== me.id) {
    const legacy = await repo.claimKeyPackage(peerId, suite);
    if (legacy) packages = [{ deviceId: null, keyPackage: legacy }];
  }
  if (!packages.length && peerId !== me.id) return c.json({ error: 'no key package available for that user' }, 409);
  return c.json({ userId: peerId, packages });
});

/** Relay an MLS Welcome to a conversation peer (both sender + recipient must be members), for one of their devices. */
chatModule.post('/welcomes', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { conversationId?: string; recipientId?: string; welcome?: string; recipientDeviceId?: unknown };
  if (!body.conversationId || !body.recipientId || !body.welcome) {
    return c.json({ error: 'conversationId, recipientId, welcome required' }, 400);
  }
  if (body.welcome.length > 1_048_576) return c.json({ error: 'welcome too large' }, 413);
  const repo = getChatRepo();
  if (!(await repo.isMember(body.conversationId, me.id))) return c.json({ error: 'forbidden' }, 403);
  if (!(await repo.isMember(body.conversationId, body.recipientId))) return c.json({ error: 'recipient is not a member' }, 400);
  // Only someone allowed to bring people in may send a Welcome: either side of a DM, a group's owner or admins, a
  // story's owner, or anyone for their own devices. A plain member could otherwise seat others in a group of theirs.
  const kind = await repo.conversationKind(body.conversationId);
  const mayAdd =
    body.recipientId === me.id ||
    kind === 'dm' ||
    kind === 'self' ||
    (kind === 'story' && (await repo.storyOwner(body.conversationId)) === me.id) ||
    (kind === 'group' && canManage(await repo.memberRole(body.conversationId, me.id)));
  if (!mayAdd) return c.json({ error: 'only someone who can add members can send that' }, 403);
  if (body.recipientId !== me.id && (await repo.isBlocked(body.recipientId, me.id))) return c.json({ error: 'forbidden' }, 403);
  if (!take(`welcome:${me.id}`, 120, 60_000)) return c.json({ error: 'too many requests; try again in a minute' }, 429);
  if ((await repo.countWelcomes(body.recipientId)) >= 300 || (await repo.countWelcomes(body.recipientId, me.id)) >= 60) {
    return c.json({ error: 'too many pending invitations for that person' }, 429);
  }
  let deviceId: string | null = null;
  if (typeof body.recipientDeviceId === 'string' && body.recipientDeviceId) {
    if (!(await repo.approvedDeviceIds(body.recipientId)).includes(body.recipientDeviceId)) return c.json({ error: 'not a device of the recipient' }, 400);
    deviceId = body.recipientDeviceId;
  }
  const { id } = await repo.storeWelcome(body.conversationId, body.recipientId, me.id, body.welcome, deviceId);
  return c.json({ id });
});

/** Fetch the Welcomes waiting for this device (each lets it join one conversation). */
chatModule.get('/welcomes', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const device = await thisDevice(c, me.id);
  if (!device?.approved && (await getChatRepo().approvedDeviceIds(me.id)).length) return c.json({ error: 'this browser is not one of your devices' }, 403);
  return c.json({ welcomes: await getChatRepo().listWelcomes(me.id, device?.id ?? null) });
});

/** Acknowledge a processed Welcome so it isn't returned again. */
chatModule.delete('/welcomes/:id', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!(await thisDevice(c, me.id))?.approved && (await getChatRepo().approvedDeviceIds(me.id)).length) return c.json({ error: 'this browser is not one of your devices' }, 403);
  await getChatRepo().deleteWelcome(c.req.param('id'), me.id);
  return c.json({ ok: true });
});
