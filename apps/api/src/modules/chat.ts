import { MAX_PINNED_CHATS, REPORT_REASONS, type PresenceVisibility, type PrivacySettings, type ReportEvidence, type ReportReason } from '@chatforge/types';
import { Hono } from 'hono';
import { getChatRepo, type MemberSettingsPatch } from '../chat/repo';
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

// ── Groups (P6) ──────────────────────────────────────────────────────────────
// Membership is server-authoritative (who may read what), but the *cryptographic* membership is
// MLS's: adding someone means the client relays a Welcome to them and a commit to everyone else.
// Both must happen — see docs/architecture.md.

const MAX_GROUP_MEMBERS = 50;

/** Create a group. The creator is its owner and the only one who may add or remove members. */
chatModule.post('/groups', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; members?: unknown };
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
  if (!title) return c.json({ error: 'title required' }, 400);
  if (!Array.isArray(body.members) || body.members.length === 0) return c.json({ error: 'at least one member required' }, 400);
  if (body.members.length > MAX_GROUP_MEMBERS) return c.json({ error: `at most ${MAX_GROUP_MEMBERS} members` }, 400);

  const ids: string[] = [];
  for (const entry of body.members) {
    if (typeof entry !== 'string' || !entry.trim()) return c.json({ error: 'invalid member handle' }, 400);
    const id = await resolveHandle(entry);
    if (!id) return c.json({ error: `no such user: ${entry}` }, 404);
    if (id !== me.id && !ids.includes(id)) {
      if (!(await canAddToGroup(me.id, id))) return c.json({ error: `${entry} only accepts group invitations from their contacts` }, 403);
      ids.push(id);
    }
  }
  if (!ids.length) return c.json({ error: 'a group needs someone other than you' }, 400);

  const { id } = await getChatRepo().createGroup(me.id, title, ids);
  return c.json({ conversationId: id, memberIds: ids }, 201);
});

/** Add a member. Owner-only — enforced in the repo, not just here. */
chatModule.post('/conversations/:id/members', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const conversationId = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as { handle?: unknown };
  if (typeof body.handle !== 'string' || !body.handle.trim()) return c.json({ error: 'handle required' }, 400);
  const userId = await resolveHandle(body.handle);
  if (!userId) return c.json({ error: 'no such user' }, 404);
  if (!(await canAddToGroup(me.id, userId))) return c.json({ error: 'That person only accepts group invitations from their contacts' }, 403);
  if (!(await getChatRepo().addGroupMember(conversationId, me.id, userId))) {
    return c.json({ error: 'cannot add that member (not the group owner, or already a member)' }, 403);
  }
  await notifyConversationChanged(conversationId);
  return c.json({ userId }, 201);
});

/** Remove a member (owner) or leave (yourself). The owner cannot leave their own group. */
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
  if ((await repo.conversationKind(id)) === 'group') {
    const conv = (await repo.listConversations(me.id)).find((x) => x.id === id);
    if (conv?.createdBy !== me.id) return c.json({ error: 'only the group owner can change disappearing messages' }, 403);
  }
  await repo.setMessageTtl(id, seconds);
  const { broadcastTo } = await import('../chat/broadcast');
  for (const m of await repo.memberIds(id)) broadcastTo(m, { t: 'conversation', conversationId: id });
  return c.json({ seconds });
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
  return c.json({ privacy: await getChatRepo().setPrivacy(me.id, patch) });
});

// ── Reports ──────────────────────────────────────────────────────────────────
// The server cannot read messages, so a report carries only what the reporter's own device decrypted and chose to
// attach. Moderators review them in the admin console (`reports:review`).

const MAX_EVIDENCE = 20;

chatModule.post('/reports', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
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

// ── CH-3 MLS bootstrap: publish/claim public KeyPackages + relay Welcomes (opaque base64). ──

/** Publish this device's public KeyPackages so peers can claim one to start an E2E DM. */
chatModule.post('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { deviceId?: string; keyPackages?: unknown };
  const deviceId = typeof body.deviceId === 'string' && body.deviceId ? body.deviceId : 'default';
  const packages = Array.isArray(body.keyPackages)
    ? body.keyPackages.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  if (!packages.length) return c.json({ error: 'keyPackages (non-empty string array) required' }, 400);
  if (packages.length > 100) return c.json({ error: 'too many key packages (max 100)' }, 413);
  if (packages.some((p) => p.length > 32_768)) return c.json({ error: 'key package too large' }, 413);
  await getChatRepo().publishKeyPackages(me.id, deviceId.slice(0, 128), packages);
  return c.json({ published: packages.length });
});

/** How many of *my* published KeyPackages remain unclaimed (so the client knows when to replenish). */
chatModule.get('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ count: await getChatRepo().countKeyPackages(me.id) });
});

/**
 * Withdraw all of *my* unclaimed KeyPackages. A browser that deletes its chat data (ADR-0034) calls this:
 * their private halves went with it, so a peer claiming one would start a DM nobody could join. The next
 * start publishes fresh ones.
 */
chatModule.delete('/keypackages', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ withdrawn: await getChatRepo().withdrawKeyPackages(me.id) });
});

/** Claim (and consume) one of a peer's KeyPackages to bootstrap a DM with them. */
chatModule.post('/keypackages/claim', requirePermission('chat:use'), async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { userId?: string; email?: string; username?: string };
  const peerId = await resolvePeerId(body);
  if (!peerId) return c.json({ error: 'userId, email or username required' }, 400);
  const keyPackage = await getChatRepo().claimKeyPackage(peerId);
  if (!keyPackage) return c.json({ error: 'no key package available for that user' }, 409);
  return c.json({ userId: peerId, keyPackage });
});

/** Relay an MLS Welcome to a conversation peer (both sender + recipient must be members). */
chatModule.post('/welcomes', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { conversationId?: string; recipientId?: string; welcome?: string };
  if (!body.conversationId || !body.recipientId || !body.welcome) {
    return c.json({ error: 'conversationId, recipientId, welcome required' }, 400);
  }
  if (body.welcome.length > 262_144) return c.json({ error: 'welcome too large' }, 413);
  const repo = getChatRepo();
  if (!(await repo.isMember(body.conversationId, me.id))) return c.json({ error: 'forbidden' }, 403);
  if (!(await repo.isMember(body.conversationId, body.recipientId))) return c.json({ error: 'recipient is not a member' }, 400);
  const { id } = await repo.storeWelcome(body.conversationId, body.recipientId, me.id, body.welcome);
  return c.json({ id });
});

/** Fetch the Welcomes waiting for me (each lets me join one conversation). */
chatModule.get('/welcomes', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  return c.json({ welcomes: await getChatRepo().listWelcomes(me.id) });
});

/** Acknowledge a processed Welcome so it isn't returned again. */
chatModule.delete('/welcomes/:id', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  await getChatRepo().deleteWelcome(c.req.param('id'), me.id);
  return c.json({ ok: true });
});
