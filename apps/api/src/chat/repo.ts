import {
  ChatFoldersSchema,
  DEFAULT_PRIVACY,
  DEFAULT_STORY_SETTINGS,
  MAX_GROUP_MEMBERS,
  MAX_STORY_VIEWERS,
  STORY_TTL_SECONDS,
  StorySettingsSchema,
  type BlockedUserDTO,
  type ChatFolder,
  type ChatMessageDTO,
  type ContactDTO,
  type ConversationPeer,
  type ConversationSummary,
  type DeviceDTO,
  type GroupRole,
  type PrivacySettings,
  type PublicProfile,
  type ReportDTO,
  type ReportEvidence,
  type ReportReason,
  type StorySettings,
  type WelcomeDTO,
} from '@chatforge/types';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, notInArray, sql } from 'drizzle-orm';
import { getDb } from '../db';
import {
  chatBlocks,
  chatContacts,
  chatConversations,
  chatDeviceAdds,
  chatDevices,
  chatInvites,
  chatJoinRequests,
  chatMembers,
  chatMessages,
  chatReports,
  keyPackages,
  mlsWelcomes,
  user,
  userPresence,
} from '../db/schema';

/**
 * Persistence boundary for chat. Bodies are opaque base64 `ciphertext` — the server never reads
 * them. Two implementations: Drizzle/Postgres (prod) and in-memory (tests/dev), swappable via
 * `setChatRepo` so the WS transport can be verified in-process without a database.
 */

/**
 * A page of a conversation's messages, returned oldest first. With `afterSeq` the page holds the oldest
 * messages after it (how a client catches up from its cursor); without it, the newest `limit` messages.
 */
export interface ListMessagesOptions {
  afterSeq?: number;
  beforeSeq?: number;
  limit?: number;
  /** Who is asking: in a DM, messages from people they blocked are left out (they were never delivered to them). */
  viewerId?: string;
}

/** A change to one member's own view of a conversation; absent fields stay as they are. */
export interface MemberSettingsPatch {
  mutedUntil?: number | null;
  archived?: boolean;
  pinned?: boolean;
  markedUnread?: boolean;
  accepted?: boolean;
}

export interface NewReport {
  reporterId: string;
  reportedUserId: string | null;
  conversationId: string | null;
  reason: ReportReason;
  details: string | null;
  evidence: ReportEvidence[];
}

/** A group's own settings, readable by its members. */
export interface GroupMeta {
  title: string | null;
  description: string | null;
  image: string | null;
  onlyAdminsSend: boolean;
  onlyAdminsEdit: boolean;
  broadcast: boolean;
  joinApproval: boolean;
  slowModeSec: number | null;
  memberCount: number;
}

export interface GroupInfoPatch {
  title?: string;
  description?: string | null;
  image?: string | null;
}

export interface GroupPermissionsPatch {
  onlyAdminsSend?: boolean;
  onlyAdminsEdit?: boolean;
  joinApproval?: boolean;
  slowModeSec?: number | null;
}

/** Owner and admins manage a group. */
export const canManage = (role: GroupRole | null): boolean => role === 'owner' || role === 'admin';

const PEER_FIELDS = { id: user.id, email: user.email, name: user.name, username: user.username, image: user.image, statusEmoji: user.statusEmoji, statusText: user.statusText };
/**
 * What other people see of someone: name, handle, picture and status, never the email address (a DM request to any
 * handle used to return it). Moderators' report views keep PEER_FIELDS.
 */
const SHARED_PEER_FIELDS = { ...PEER_FIELDS, email: sql<string>`''` };

export interface ChatRepo {
  /** Open (or find) the DM between `a` and `b`. With `pendingForB`, a new DM is a message request on b's side. */
  createDm(a: string, b: string, opts?: { pendingForB?: boolean }): Promise<{ id: string; created: boolean }>;
  /** Create a group conversation. `creator` becomes its owner. A `broadcast` group (a channel) is only-admins-send. */
  createGroup(creator: string, title: string, memberIds: string[], opts?: { broadcast?: boolean; description?: string | null }): Promise<{ id: string }>;
  /** Add a member. Owner or admin only; false if the caller may not, the group is full, or they are already in. */
  addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean>;
  /**
   * Remove a member: the owner removes anyone, an admin removes plain members, anyone removes themselves (leaving),
   * except the owner, who hands the group over first.
   */
  removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean>;
  memberRole(conversationId: string, userId: string): Promise<GroupRole | null>;
  /** The owner makes a member an admin or an admin a member again. */
  setMemberRole(conversationId: string, actorId: string, userId: string, role: 'admin' | 'member'): Promise<boolean>;
  /** The owner hands the group to another member and becomes an admin. */
  transferOwnership(conversationId: string, actorId: string, userId: string): Promise<boolean>;
  groupMeta(conversationId: string): Promise<GroupMeta | null>;
  updateGroupInfo(conversationId: string, patch: GroupInfoPatch): Promise<void>;
  updateGroupPermissions(conversationId: string, patch: GroupPermissionsPatch): Promise<void>;
  /** When this member last sent a message (slow mode), or null. */
  lastSentAt(conversationId: string, userId: string): Promise<number | null>;
  touchLastSent(conversationId: string, userId: string, at: number): Promise<void>;
  // ── Stories: one conversation of kind `story` per person, its members the audience ──
  /** My story conversation, made the first time (owner = me, every message lives a day). */
  storyChannel(ownerId: string): Promise<{ id: string; created: boolean }>;
  /** For a story conversation, its owner; null for any other conversation. */
  storyOwner(conversationId: string): Promise<string | null>;
  /** The owner's story conversation, if they have one. */
  findStoryChannel(ownerId: string): Promise<string | null>;
  /** Let someone see the owner's stories; false if the conversation is not the owner's story or it is full. */
  addStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean>;
  removeStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean>;
  /** Both accepted a DM between them. */
  hasAcceptedDm(a: string, b: string): Promise<boolean>;
  getStorySettings(userId: string): Promise<StorySettings>;
  setStorySettings(userId: string, settings: StorySettings): Promise<void>;
  // ── Chat folders (one document per user) ──
  getFolders(userId: string): Promise<ChatFolder[]>;
  setFolders(userId: string, folders: ChatFolder[]): Promise<void>;
  // ── Invite links and join requests ──
  /** A fresh invite code for the group; any earlier one stops working. */
  createInvite(conversationId: string, actorId: string): Promise<string>;
  revokeInvites(conversationId: string): Promise<void>;
  activeInvite(conversationId: string): Promise<string | null>;
  /** The group an active code opens, or null. */
  conversationForInvite(code: string): Promise<string | null>;
  addJoinRequest(conversationId: string, userId: string): Promise<void>;
  removeJoinRequest(conversationId: string, userId: string): Promise<boolean>;
  hasJoinRequest(conversationId: string, userId: string): Promise<boolean>;
  listJoinRequests(conversationId: string): Promise<ConversationPeer[]>;
  listConversations(userId: string): Promise<ConversationSummary[]>;
  memberIds(conversationId: string): Promise<string[]>;
  conversationPeers(userId: string): Promise<string[]>;
  isMember(conversationId: string, userId: string): Promise<boolean>;
  /** Directory lookup — resolving a handle to a user id. Behind the seam so routes stay testable. */
  findUserIdByEmail(email: string): Promise<string | undefined>;
  findUserIdByUsername(username: string): Promise<string | undefined>;
  /** The profile a `/u/<handle>` link shows (no email). */
  publicProfile(username: string): Promise<PublicProfile | null>;
  /** Store a message. With `ttl` (seconds) it expires that long after now (disappearing messages). */
  /**
   * Store a message as the next seq. With `clientId`, a frame the sender already stored comes back as that row with
   * `duplicate: true` (a resend after a lost ack), and nothing new is stored.
   */
  appendMessage(
    conversationId: string,
    senderId: string,
    ciphertext: string,
    opts?: { ttl?: number | null; senderDevice?: string | null; clientId?: string | null },
  ): Promise<ChatMessageDTO & { duplicate?: boolean }>;
  listMessages(conversationId: string, opts?: ListMessagesOptions): Promise<ChatMessageDTO[]>;
  /**
   * Move a member's read position forward to `seq` (never back). With `receipt` the shared receipt position moves
   * too; without it only their own unread count changes. Reading implies receiving, so delivery moves as well.
   */
  setLastRead(conversationId: string, userId: string, seq: number, opts?: { receipt?: boolean }): Promise<void>;
  /** Move a member's delivery position forward to `seq` (never back). */
  setDelivered(conversationId: string, userId: string, seq: number): Promise<void>;
  setLastSeen(userId: string): Promise<void>;
  getLastSeen(userId: string): Promise<number | null>;
  // ── CH-3 MLS public artifacts (ciphertext/public-only) ──
  /** Publish a device's public KeyPackages so peers can claim one to start a DM. */
  publishKeyPackages(userId: string, deviceId: string, packages: string[], suite?: number): Promise<void>;
  /** Claim and consume one of a user's KeyPackages of a cipher suite (single-use, for forward secrecy). */
  claimKeyPackage(userId: string, suite?: number): Promise<string | null>;
  /** How many unclaimed KeyPackages the user has left (so a client knows when to replenish). */
  countKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number>;
  /**
   * Delete all of the user's unclaimed KeyPackages; returns how many. Used when a browser deletes its
   * chat data (ADR-0034): the private halves are gone, so a peer claiming one could never be joined.
   */
  withdrawKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number>;
  /** Relay an MLS Welcome to a recipient. */
  storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string, recipientDeviceId?: string | null): Promise<{ id: string }>;
  /** List the Welcomes waiting for a recipient. */
  /** Pending Welcomes for a person (from one sender, if given). */
  countWelcomes(recipientId: string, senderId?: string): Promise<number>;
  /** Delete Welcomes older than this; the number deleted. */
  expireWelcomes(before: Date): Promise<number>;
  /** Welcomes for me: those made for this device, and those from before linked devices (no device). */
  listWelcomes(recipientId: string, deviceId?: string | null): Promise<WelcomeDTO[]>;
  // ── Linked devices (ADR-0045) ──
  registerDevice(
    userId: string,
    input: { name: string; secretHash: string; approved: boolean; linkCodeHash: string | null; linkExpiresAt: number | null; legacy?: boolean },
  ): Promise<{ id: string }>;
  /** What authenticating a device needs (revoked devices included, so the caller can refuse them). */
  deviceAuth(deviceId: string): Promise<{ id: string; userId: string; secretHash: string; approved: boolean; revoked: boolean } | null>;
  /** My devices that are not removed, oldest first. */
  listDevices(userId: string): Promise<DeviceDTO[]>;
  /** Approve the pending, unexpired device whose link code hashes to this; its id, or null. */
  approveDeviceByCode(userId: string, codeHash: string, now: number): Promise<string | null>;
  renameDevice(userId: string, deviceId: string, name: string): Promise<boolean>;
  /** Remove a device: it can no longer sign in to chat, and its unclaimed KeyPackages go. */
  revokeDevice(userId: string, deviceId: string): Promise<boolean>;
  touchDevice(deviceId: string, at: number): Promise<void>;
  approvedDeviceIds(userId: string): Promise<string[]>;
  /** One KeyPackage per approved device of the user (or of the listed ones), consumed. Devices with none are left out. */
  claimDeviceKeyPackages(userId: string, deviceIds?: string[], suite?: number): Promise<Array<{ deviceId: string; keyPackage: string }>>;
  /** Take the lock for adding a device to a conversation's MLS group; false if it is taken (or done). */
  lockDeviceAdd(conversationId: string, deviceId: string): Promise<boolean>;
  releaseDeviceAdd(conversationId: string, deviceId: string): Promise<void>;
  /** Acknowledge (delete) a processed Welcome. */
  deleteWelcome(id: string, recipientId: string): Promise<void>;
  /**
   * Delete a message for everyone. Only the sender may; returns false otherwise (or if it's gone).
   * Blanks the ciphertext but keeps the row — `seq` is the shared id replies/reactions point at.
   */
  deleteMessage(conversationId: string, seq: number, requesterId: string): Promise<boolean>;
  // ── Contacts (one-sided, owner-scoped) ──
  /** The owner's saved contacts with their current profile fields, oldest first. */
  listContacts(ownerId: string): Promise<ContactDTO[]>;
  /** Save a contact. On one already saved, `nickname` replaces theirs; `undefined` leaves it as is. */
  saveContact(ownerId: string, contactId: string, nickname: string | null | undefined): Promise<void>;
  /** Remove a saved contact; false if the owner had not saved them. */
  removeContact(ownerId: string, contactId: string): Promise<boolean>;
  /** Whether `ownerId` saved `contactId`. */
  hasContact(ownerId: string, contactId: string): Promise<boolean>;
  /** Whether two people are both members of some group. */
  sharesGroup(a: string, b: string): Promise<boolean>;
  conversationKind(conversationId: string): Promise<'dm' | 'group' | 'self' | 'story' | null>;
  /** The user's Saved messages conversation (only them in it), created on first use. */
  selfConversation(userId: string): Promise<{ id: string; created: boolean }>;
  /** False while this member has not accepted the conversation (a message request). */
  memberAccepted(conversationId: string, userId: string): Promise<boolean>;
  /** When this member's notifications for the conversation are off until (ms), or null. */
  memberMutedUntil(conversationId: string, userId: string): Promise<number | null>;
  // ── Per-member settings, disappearing messages ──
  /** Change one member's own view of a conversation (mute, archive, pin, unread, accept). False if not a member. */
  updateMemberSettings(conversationId: string, userId: string, patch: MemberSettingsPatch): Promise<boolean>;
  /** How many conversations the user has pinned. */
  countPinned(userId: string): Promise<number>;
  getMessageTtl(conversationId: string): Promise<number | null>;
  setMessageTtl(conversationId: string, ttl: number | null): Promise<void>;
  /** Blank every message whose expiry has passed (like a delete for everyone); returns which ones. */
  expireMessages(now: Date): Promise<Array<{ conversationId: string; seq: number }>>;
  // ── Blocking ──
  block(blockerId: string, blockedId: string): Promise<void>;
  unblock(blockerId: string, blockedId: string): Promise<boolean>;
  listBlocked(blockerId: string): Promise<BlockedUserDTO[]>;
  isBlocked(blockerId: string, blockedId: string): Promise<boolean>;
  // ── Privacy ──
  getPrivacy(userId: string): Promise<PrivacySettings>;
  setPrivacy(userId: string, patch: Partial<PrivacySettings>): Promise<PrivacySettings>;
  // ── Reports ──
  createReport(input: NewReport): Promise<{ id: string }>;
  listReports(status?: 'open' | 'resolved' | 'dismissed'): Promise<ReportDTO[]>;
  resolveReport(id: string, actorId: string, status: 'resolved' | 'dismissed', note: string | null): Promise<boolean>;
}

export class DrizzleChatRepo implements ChatRepo {
  private get db() {
    return getDb();
  }

  async createDm(a: string, b: string, opts: { pendingForB?: boolean } = {}): Promise<{ id: string; created: boolean }> {
    const mine = await this.db
      .select({ c: chatMembers.conversationId })
      .from(chatMembers)
      .where(eq(chatMembers.userId, a));
    const ids = mine.map((r) => r.c);
    if (ids.length) {
      // Only a DM counts: two people who share a group still get their own conversation.
      const shared = await this.db
        .select({ c: chatMembers.conversationId })
        .from(chatMembers)
        .innerJoin(chatConversations, eq(chatMembers.conversationId, chatConversations.id))
        .where(and(eq(chatMembers.userId, b), inArray(chatMembers.conversationId, ids), eq(chatConversations.kind, 'dm')));
      const first = shared[0];
      if (first) return { id: first.c, created: false };
    }
    const inserted = await this.db.insert(chatConversations).values({ kind: 'dm' }).returning({ id: chatConversations.id });
    const id = inserted[0]!.id;
    await this.db.insert(chatMembers).values([
      { conversationId: id, userId: a },
      { conversationId: id, userId: b, accepted: !opts.pendingForB },
    ]);
    return { id, created: true };
  }

  async listConversations(userId: string): Promise<ConversationSummary[]> {
    const mine = await this.db
      .select({
        c: chatMembers.conversationId,
        last: chatMembers.lastReadSeq,
        kind: chatConversations.kind,
        title: chatConversations.title,
        createdBy: chatConversations.createdBy,
        createdAt: chatConversations.createdAt,
        messageTtl: chatConversations.messageTtl,
        mutedUntil: chatMembers.mutedUntil,
        archivedAt: chatMembers.archivedAt,
        pinnedAt: chatMembers.pinnedAt,
        markedUnread: chatMembers.markedUnread,
        accepted: chatMembers.accepted,
        role: chatMembers.role,
        description: chatConversations.description,
        image: chatConversations.image,
        onlyAdminsSend: chatConversations.onlyAdminsSend,
        onlyAdminsEdit: chatConversations.onlyAdminsEdit,
        broadcast: chatConversations.broadcast,
        joinApproval: chatConversations.joinApproval,
        slowModeSec: chatConversations.slowModeSec,
      })
      .from(chatMembers)
      .innerJoin(chatConversations, eq(chatMembers.conversationId, chatConversations.id))
      .where(eq(chatMembers.userId, userId));
    if (!mine.length) return [];
    const ids = mine.map((r) => r.c);
    // Three queries for the whole list (was one per conversation): the other members with their receipts, and the
    // newest message per conversation.
    const others = await this.db
      .select({
        c: chatMembers.conversationId,
        receipt: chatMembers.receiptSeq,
        delivered: chatMembers.deliveredSeq,
        role: chatMembers.role,
        id: user.id,
        email: sql<string>`''`,
        name: user.name,
        username: user.username,
        image: user.image,
        statusEmoji: user.statusEmoji,
        statusText: user.statusText,
      })
      .from(chatMembers)
      .innerJoin(user, eq(chatMembers.userId, user.id))
      .where(and(inArray(chatMembers.conversationId, ids), ne(chatMembers.userId, userId)));
    const lasts = await this.db
      .select({
        c: chatMessages.conversationId,
        seq: sql<number>`max(${chatMessages.seq})`,
        // Epoch ms as float8, which both node-postgres and PGlite return as a number. Stored timestamps are read
        // as UTC, the same convention as Drizzle's own timestamp mapping.
        at: sql<number>`(extract(epoch from max(${chatMessages.createdAt})) * 1000)::float8`,
      })
      .from(chatMessages)
      .where(inArray(chatMessages.conversationId, ids))
      .groupBy(chatMessages.conversationId);
    const lastBy = new Map(lasts.map((l) => [l.c, l]));
    // For the groups I manage: the active invite code and who is waiting to join.
    const managed = mine.filter((r) => r.kind === 'group' && canManage(asRole(r.role))).map((r) => r.c);
    const invites = managed.length
      ? await this.db
          .select({ c: chatInvites.conversationId, code: chatInvites.code })
          .from(chatInvites)
          .where(and(inArray(chatInvites.conversationId, managed), isNull(chatInvites.revokedAt)))
      : [];
    const requests = managed.length
      ? await this.db
          .select({ c: chatJoinRequests.conversationId, ...SHARED_PEER_FIELDS })
          .from(chatJoinRequests)
          .innerJoin(user, eq(chatJoinRequests.userId, user.id))
          .where(inArray(chatJoinRequests.conversationId, managed))
      : [];
    const out: ConversationSummary[] = mine.map((row) => {
      const peers = others.filter((o) => o.c === row.c);
      const last = lastBy.get(row.c);
      return {
        id: row.c,
        peers: peers.map(({ id, email, name, username, image, statusEmoji, statusText }) => ({ id, email, name, username, image, statusEmoji, statusText })),
        lastReadSeq: row.last,
        lastSeq: last ? Number(last.seq) : 0,
        lastMessageAt: last ? Math.round(Number(last.at)) : null,
        createdAt: row.createdAt.getTime(),
        reads: Object.fromEntries(peers.map((p) => [p.id, p.receipt])),
        delivered: Object.fromEntries(peers.map((p) => [p.id, p.delivered])),
        kind: row.kind === 'group' ? 'group' : row.kind === 'self' ? 'self' : row.kind === 'story' ? 'story' : 'dm',
        title: row.title,
        createdBy: row.createdBy,
        messageTtl: row.messageTtl,
        settings: {
          mutedUntil: row.mutedUntil ? row.mutedUntil.getTime() : null,
          archived: !!row.archivedAt,
          pinned: !!row.pinnedAt,
          markedUnread: row.markedUnread,
          accepted: row.accepted,
        },
        ...(row.kind === 'group'
          ? {
              group: {
                description: row.description,
                image: row.image,
                onlyAdminsSend: row.onlyAdminsSend || row.broadcast,
                onlyAdminsEdit: row.onlyAdminsEdit,
                broadcast: row.broadcast,
                joinApproval: row.joinApproval,
                slowModeSec: row.slowModeSec ?? null,
                myRole: asRole(row.role),
                roles: Object.fromEntries(peers.filter((p) => p.role !== 'member').map((p) => [p.id, asRole(p.role)])),
                ...(canManage(asRole(row.role))
                  ? {
                      inviteCode: invites.find((i) => i.c === row.c)?.code ?? null,
                      joinRequests: requests.filter((r) => r.c === row.c).map(({ c: _c, ...p }) => p),
                    }
                  : {}),
              },
            }
          : {}),
      };
    });
    return sortByActivity(storyView(out, userId));
  }

  async createGroup(creator: string, title: string, memberIds: string[], opts: { broadcast?: boolean; description?: string | null } = {}): Promise<{ id: string }> {
    const inserted = await this.db
      .insert(chatConversations)
      .values({ kind: 'group', title, createdBy: creator, broadcast: !!opts.broadcast, onlyAdminsSend: !!opts.broadcast, description: opts.description ?? null })
      .returning({ id: chatConversations.id });
    const id = inserted[0]!.id;
    const unique = [...new Set([creator, ...memberIds])];
    await this.db.insert(chatMembers).values(unique.map((userId) => ({ conversationId: id, userId, role: userId === creator ? 'owner' : 'member' })));
    return { id };
  }

  async memberRole(conversationId: string, userId: string): Promise<GroupRole | null> {
    const rows = await this.db
      .select({ role: chatMembers.role })
      .from(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows[0] ? asRole(rows[0].role) : null;
  }

  private async memberCount(conversationId: string): Promise<number> {
    const agg = await this.db.select({ n: sql<number>`count(*)::int` }).from(chatMembers).where(eq(chatMembers.conversationId, conversationId));
    return agg[0]?.n ?? 0;
  }

  async addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if ((await this.conversationKind(conversationId)) !== 'group') return false;
    if (!canManage(await this.memberRole(conversationId, actorId))) return false;
    if ((await this.memberCount(conversationId)) >= MAX_GROUP_MEMBERS) return false;
    const added = await this.db
      .insert(chatMembers)
      .values({ conversationId, userId })
      .onConflictDoNothing()
      .returning({ userId: chatMembers.userId });
    return added.length > 0;
  }

  async removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if ((await this.conversationKind(conversationId)) !== 'group') return false;
    const actor = await this.memberRole(conversationId, actorId);
    const target = await this.memberRole(conversationId, userId);
    if (!actor || !target) return false;
    // The owner leaving would orphan the group; they hand it over first.
    if (actorId === userId) {
      if (actor === 'owner') return false;
    } else if (!(actor === 'owner' || (actor === 'admin' && target === 'member'))) {
      return false;
    }
    const removed = await this.db
      .delete(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .returning({ userId: chatMembers.userId });
    return removed.length > 0;
  }

  async setMemberRole(conversationId: string, actorId: string, userId: string, role: 'admin' | 'member'): Promise<boolean> {
    if ((await this.memberRole(conversationId, actorId)) !== 'owner' || actorId === userId) return false;
    const target = await this.memberRole(conversationId, userId);
    if (!target || target === 'owner') return false;
    await this.db
      .update(chatMembers)
      .set({ role })
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)));
    return true;
  }

  async transferOwnership(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if ((await this.memberRole(conversationId, actorId)) !== 'owner' || actorId === userId) return false;
    if (!(await this.memberRole(conversationId, userId))) return false;
    await this.db.transaction(async (tx) => {
      await tx.update(chatMembers).set({ role: 'admin' }).where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, actorId)));
      await tx.update(chatMembers).set({ role: 'owner' }).where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)));
      await tx.update(chatConversations).set({ createdBy: userId }).where(eq(chatConversations.id, conversationId));
    });
    return true;
  }

  async groupMeta(conversationId: string): Promise<GroupMeta | null> {
    const rows = await this.db.select().from(chatConversations).where(eq(chatConversations.id, conversationId)).limit(1);
    const r = rows[0];
    if (!r || r.kind !== 'group') return null;
    return {
      title: r.title,
      description: r.description,
      image: r.image,
      onlyAdminsSend: r.onlyAdminsSend || r.broadcast,
      onlyAdminsEdit: r.onlyAdminsEdit,
      broadcast: r.broadcast,
      joinApproval: r.joinApproval,
      slowModeSec: r.slowModeSec ?? null,
      memberCount: await this.memberCount(conversationId),
    };
  }

  async updateGroupInfo(conversationId: string, patch: GroupInfoPatch): Promise<void> {
    const set: Partial<typeof chatConversations.$inferInsert> = {};
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.image !== undefined) set.image = patch.image;
    if (Object.keys(set).length) await this.db.update(chatConversations).set(set).where(eq(chatConversations.id, conversationId));
  }

  async updateGroupPermissions(conversationId: string, patch: GroupPermissionsPatch): Promise<void> {
    const set: Partial<typeof chatConversations.$inferInsert> = {};
    if (patch.onlyAdminsSend !== undefined) set.onlyAdminsSend = patch.onlyAdminsSend;
    if (patch.onlyAdminsEdit !== undefined) set.onlyAdminsEdit = patch.onlyAdminsEdit;
    if (patch.joinApproval !== undefined) set.joinApproval = patch.joinApproval;
    if (patch.slowModeSec !== undefined) set.slowModeSec = patch.slowModeSec;
    if (Object.keys(set).length) await this.db.update(chatConversations).set(set).where(eq(chatConversations.id, conversationId));
  }

  async lastSentAt(conversationId: string, userId: string): Promise<number | null> {
    const rows = await this.db
      .select({ at: chatMembers.lastSentAt })
      .from(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows[0]?.at ? rows[0].at.getTime() : null;
  }

  async touchLastSent(conversationId: string, userId: string, at: number): Promise<void> {
    await this.db
      .update(chatMembers)
      .set({ lastSentAt: new Date(at) })
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)));
  }

  async registerDevice(
    userId: string,
    input: { name: string; secretHash: string; approved: boolean; linkCodeHash: string | null; linkExpiresAt: number | null; legacy?: boolean },
  ): Promise<{ id: string }> {
    const rows = await this.db
      .insert(chatDevices)
      .values({
        userId,
        legacy: !!input.legacy,
        name: input.name,
        secretHash: input.secretHash,
        approvedAt: input.approved ? new Date() : null,
        linkCode: input.linkCodeHash,
        linkExpiresAt: input.linkExpiresAt ? new Date(input.linkExpiresAt) : null,
      })
      .returning({ id: chatDevices.id });
    return { id: rows[0]!.id };
  }

  async deviceAuth(deviceId: string): Promise<{ id: string; userId: string; secretHash: string; approved: boolean; revoked: boolean } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(deviceId)) return null;
    const rows = await this.db.select().from(chatDevices).where(eq(chatDevices.id, deviceId)).limit(1);
    const r = rows[0];
    return r ? { id: r.id, userId: r.userId, secretHash: r.secretHash, approved: !!r.approvedAt, revoked: !!r.revokedAt } : null;
  }

  async listDevices(userId: string): Promise<DeviceDTO[]> {
    const rows = await this.db
      .select()
      .from(chatDevices)
      .where(and(eq(chatDevices.userId, userId), isNull(chatDevices.revokedAt)))
      .orderBy(asc(chatDevices.createdAt));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      approved: !!r.approvedAt,
      createdAt: r.createdAt.getTime(),
      lastSeenAt: r.lastSeenAt ? r.lastSeenAt.getTime() : null,
      ...(r.legacy ? { legacy: true } : {}),
    }));
  }

  async approveDeviceByCode(userId: string, codeHash: string, now: number): Promise<string | null> {
    const rows = await this.db
      .update(chatDevices)
      .set({ approvedAt: new Date(now), linkCode: null, linkExpiresAt: null })
      .where(
        and(
          eq(chatDevices.userId, userId),
          eq(chatDevices.linkCode, codeHash),
          isNull(chatDevices.approvedAt),
          isNull(chatDevices.revokedAt),
          gt(chatDevices.linkExpiresAt, new Date(now)),
        ),
      )
      .returning({ id: chatDevices.id });
    return rows[0]?.id ?? null;
  }

  async renameDevice(userId: string, deviceId: string, name: string): Promise<boolean> {
    const rows = await this.db
      .update(chatDevices)
      .set({ name })
      .where(and(eq(chatDevices.id, deviceId), eq(chatDevices.userId, userId), isNull(chatDevices.revokedAt)))
      .returning({ id: chatDevices.id });
    return rows.length > 0;
  }

  async revokeDevice(userId: string, deviceId: string): Promise<boolean> {
    const rows = await this.db
      .update(chatDevices)
      .set({ revokedAt: new Date(), linkCode: null })
      .where(and(eq(chatDevices.id, deviceId), eq(chatDevices.userId, userId), isNull(chatDevices.revokedAt)))
      .returning({ id: chatDevices.id });
    if (!rows.length) return false;
    await this.db.delete(keyPackages).where(and(eq(keyPackages.userId, userId), eq(keyPackages.deviceId, deviceId)));
    return true;
  }

  async touchDevice(deviceId: string, at: number): Promise<void> {
    await this.db.update(chatDevices).set({ lastSeenAt: new Date(at) }).where(eq(chatDevices.id, deviceId));
  }

  async approvedDeviceIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: chatDevices.id })
      .from(chatDevices)
      .where(and(eq(chatDevices.userId, userId), isNotNull(chatDevices.approvedAt), isNull(chatDevices.revokedAt)))
      .orderBy(asc(chatDevices.createdAt));
    return rows.map((r) => r.id);
  }

  async claimDeviceKeyPackages(userId: string, deviceIds?: string[], suite = 1): Promise<Array<{ deviceId: string; keyPackage: string }>> {
    const approved = await this.approvedDeviceIds(userId);
    const targets = deviceIds ? approved.filter((d) => deviceIds.includes(d)) : approved;
    const out: Array<{ deviceId: string; keyPackage: string }> = [];
    for (const deviceId of targets) {
      const kp = await this.db.transaction(async (tx) => {
        const rows = await tx
          .select({ id: keyPackages.id, kp: keyPackages.keyPackage })
          .from(keyPackages)
          .where(and(eq(keyPackages.userId, userId), eq(keyPackages.deviceId, deviceId), eq(keyPackages.cipherSuite, suite)))
          .orderBy(asc(keyPackages.createdAt))
          .limit(1)
          .for('update', { skipLocked: true });
        const row = rows[0];
        if (!row) return null;
        await tx.delete(keyPackages).where(eq(keyPackages.id, row.id));
        return row.kp;
      });
      if (kp) out.push({ deviceId, keyPackage: kp });
    }
    return out;
  }

  async lockDeviceAdd(conversationId: string, deviceId: string): Promise<boolean> {
    const rows = await this.db.insert(chatDeviceAdds).values({ conversationId, deviceId }).onConflictDoNothing().returning({ d: chatDeviceAdds.deviceId });
    return rows.length > 0;
  }

  async releaseDeviceAdd(conversationId: string, deviceId: string): Promise<void> {
    await this.db.delete(chatDeviceAdds).where(and(eq(chatDeviceAdds.conversationId, conversationId), eq(chatDeviceAdds.deviceId, deviceId)));
  }

  async getFolders(userId: string): Promise<ChatFolder[]> {
    const rows = await this.db.select({ f: user.chatFolders }).from(user).where(eq(user.id, userId)).limit(1);
    // Stored by setFolders after validation; re-validated on the way out so a hand-edited row cannot break clients.
    const parsed = ChatFoldersSchema.safeParse(rows[0]?.f ?? []);
    return parsed.success ? parsed.data : [];
  }

  async setFolders(userId: string, folders: ChatFolder[]): Promise<void> {
    await this.db.update(user).set({ chatFolders: folders }).where(eq(user.id, userId));
  }

  async createInvite(conversationId: string, actorId: string): Promise<string> {
    await this.revokeInvites(conversationId);
    const code = inviteCode();
    await this.db.insert(chatInvites).values({ code, conversationId, createdBy: actorId });
    return code;
  }

  async revokeInvites(conversationId: string): Promise<void> {
    await this.db
      .update(chatInvites)
      .set({ revokedAt: new Date() })
      .where(and(eq(chatInvites.conversationId, conversationId), isNull(chatInvites.revokedAt)));
  }

  async activeInvite(conversationId: string): Promise<string | null> {
    const rows = await this.db
      .select({ code: chatInvites.code })
      .from(chatInvites)
      .where(and(eq(chatInvites.conversationId, conversationId), isNull(chatInvites.revokedAt)))
      .limit(1);
    return rows[0]?.code ?? null;
  }

  async conversationForInvite(code: string): Promise<string | null> {
    const rows = await this.db
      .select({ c: chatInvites.conversationId })
      .from(chatInvites)
      .where(and(eq(chatInvites.code, code), isNull(chatInvites.revokedAt)))
      .limit(1);
    return rows[0]?.c ?? null;
  }

  async addJoinRequest(conversationId: string, userId: string): Promise<void> {
    await this.db.insert(chatJoinRequests).values({ conversationId, userId }).onConflictDoNothing();
  }

  async removeJoinRequest(conversationId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .delete(chatJoinRequests)
      .where(and(eq(chatJoinRequests.conversationId, conversationId), eq(chatJoinRequests.userId, userId)))
      .returning({ u: chatJoinRequests.userId });
    return rows.length > 0;
  }

  async hasJoinRequest(conversationId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .select({ u: chatJoinRequests.userId })
      .from(chatJoinRequests)
      .where(and(eq(chatJoinRequests.conversationId, conversationId), eq(chatJoinRequests.userId, userId)))
      .limit(1);
    return rows.length > 0;
  }

  async listJoinRequests(conversationId: string): Promise<ConversationPeer[]> {
    return this.db
      .select(SHARED_PEER_FIELDS)
      .from(chatJoinRequests)
      .innerJoin(user, eq(chatJoinRequests.userId, user.id))
      .where(eq(chatJoinRequests.conversationId, conversationId))
      .orderBy(asc(chatJoinRequests.createdAt));
  }

  async memberIds(conversationId: string): Promise<string[]> {
    const rows = await this.db
      .select({ u: chatMembers.userId })
      .from(chatMembers)
      .where(eq(chatMembers.conversationId, conversationId));
    return rows.map((r) => r.u);
  }

  async conversationPeers(userId: string): Promise<string[]> {
    // Only conversations this user accepted: a message request they have not answered shares nothing of theirs.
    const mine = await this.db
      .select({ c: chatMembers.conversationId, kind: chatConversations.kind, owner: chatConversations.createdBy })
      .from(chatMembers)
      .innerJoin(chatConversations, eq(chatMembers.conversationId, chatConversations.id))
      .where(and(eq(chatMembers.userId, userId), eq(chatMembers.accepted, true)));
    // In someone else's story, the only peer is its owner: viewers are not peers of each other.
    const peers = new Set<string>(mine.filter((r) => r.kind === 'story' && r.owner && r.owner !== userId).map((r) => r.owner!));
    const ids = mine.filter((r) => r.kind !== 'story' || r.owner === userId).map((r) => r.c);
    if (ids.length) {
      const rows = await this.db
        .select({ u: chatMembers.userId })
        .from(chatMembers)
        .where(and(inArray(chatMembers.conversationId, ids), ne(chatMembers.userId, userId)));
      for (const r of rows) peers.add(r.u);
    }
    return [...peers];
  }

  async storyOwner(conversationId: string): Promise<string | null> {
    const rows = await this.db
      .select({ kind: chatConversations.kind, owner: chatConversations.createdBy })
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId))
      .limit(1);
    return rows[0]?.kind === 'story' ? (rows[0].owner ?? null) : null;
  }

  async isMember(conversationId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .select({ u: chatMembers.userId })
      .from(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows.length > 0;
  }

  async findUserIdByEmail(email: string): Promise<string | undefined> {
    const rows = await this.db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
    return rows[0]?.id;
  }

  async findUserIdByUsername(username: string): Promise<string | undefined> {
    const rows = await this.db.select({ id: user.id }).from(user).where(eq(user.username, username)).limit(1);
    return rows[0]?.id;
  }

  async publicProfile(username: string): Promise<PublicProfile | null> {
    const rows = await this.db
      .select({ id: user.id, username: user.username, name: user.name, image: user.image, bio: user.bio, statusEmoji: user.statusEmoji, statusText: user.statusText })
      .from(user)
      .where(and(eq(user.username, username), eq(user.status, 'active')))
      .limit(1);
    const r = rows[0];
    return r?.username ? { ...r, username: r.username } : null;
  }

  async appendMessage(
    conversationId: string,
    senderId: string,
    ciphertext: string,
    opts: { ttl?: number | null; senderDevice?: string | null; clientId?: string | null } = {},
  ): Promise<ChatMessageDTO & { duplicate?: boolean }> {
    return this.db.transaction(async (tx) => {
      // One append at a time per conversation: two concurrent sends used to read the same max(seq) and one failed on
      // the unique constraint.
      await tx.execute(sql`select 1 from ${chatConversations} where ${chatConversations.id} = ${conversationId} for update`);
      if (opts.clientId) {
        const prior = await tx
          .select()
          .from(chatMessages)
          .where(and(eq(chatMessages.conversationId, conversationId), eq(chatMessages.senderId, senderId), eq(chatMessages.clientId, opts.clientId)))
          .limit(1);
        const p = prior[0];
        if (p) {
          return {
            id: p.id,
            conversationId,
            senderId,
            ...(p.senderDeviceId ? { senderDevice: p.senderDeviceId } : {}),
            seq: p.seq,
            ciphertext: p.ciphertext,
            createdAt: p.createdAt.getTime(),
            ...(p.expiresAt ? { expiresAt: p.expiresAt.getTime() } : {}),
            duplicate: true,
          };
        }
      }
      const agg = await tx
        .select({ max: sql<number>`coalesce(max(${chatMessages.seq}), 0)` })
        .from(chatMessages)
        .where(eq(chatMessages.conversationId, conversationId));
      const seq = (agg[0]?.max ?? 0) + 1;
      const expiresAt = opts.ttl ? new Date(Date.now() + opts.ttl * 1000) : null;
      const rows = await tx
        .insert(chatMessages)
        .values({ conversationId, senderId, senderDeviceId: opts.senderDevice ?? null, clientId: opts.clientId ?? null, seq, ciphertext, expiresAt })
        .returning();
      const r = rows[0]!;
      return {
        id: r.id,
        conversationId,
        senderId,
        ...(r.senderDeviceId ? { senderDevice: r.senderDeviceId } : {}),
        seq,
        ciphertext,
        createdAt: r.createdAt.getTime(),
        ...(r.expiresAt ? { expiresAt: r.expiresAt.getTime() } : {}),
      };
    });
  }

  async listMessages(conversationId: string, opts: ListMessagesOptions = {}): Promise<ChatMessageDTO[]> {
    const limit = opts.limit ?? 50;
    // In a DM, what someone the viewer blocked sent is not theirs to receive.
    let hidden: string[] = [];
    if (opts.viewerId && (await this.conversationKind(conversationId)) === 'dm') {
      hidden = (await this.db.select({ id: chatBlocks.blockedId }).from(chatBlocks).where(eq(chatBlocks.blockerId, opts.viewerId))).map((r) => r.id);
    }
    const cond = and(
      eq(chatMessages.conversationId, conversationId),
      opts.afterSeq != null ? gt(chatMessages.seq, opts.afterSeq) : undefined,
      opts.beforeSeq != null ? lt(chatMessages.seq, opts.beforeSeq) : undefined,
      hidden.length ? notInArray(chatMessages.senderId, hidden) : undefined,
    );
    // With afterSeq the oldest rows come first, so a client paging forward from its cursor never jumps a
    // gap. Without it, the newest `limit` rows — read newest-first, returned oldest-first like the other.
    const rows =
      opts.afterSeq != null
        ? await this.db.select().from(chatMessages).where(cond).orderBy(asc(chatMessages.seq)).limit(limit)
        : (await this.db.select().from(chatMessages).where(cond).orderBy(desc(chatMessages.seq)).limit(limit)).reverse();
    return rows
      .map((r) => ({
        id: r.id,
        conversationId: r.conversationId,
        senderId: r.senderId,
        ...(r.senderDeviceId ? { senderDevice: r.senderDeviceId } : {}),
        seq: r.seq,
        ciphertext: r.ciphertext,
        createdAt: r.createdAt.getTime(),
        ...(r.deletedAt ? { deletedAt: r.deletedAt.getTime() } : {}),
        ...(r.expiresAt ? { expiresAt: r.expiresAt.getTime() } : {}),
      }));
  }

  async setLastRead(conversationId: string, userId: string, seq: number, opts: { receipt?: boolean } = {}): Promise<void> {
    await this.db
      .update(chatMembers)
      .set({
        lastReadSeq: sql`greatest(${chatMembers.lastReadSeq}, ${seq})`,
        deliveredSeq: sql`greatest(${chatMembers.deliveredSeq}, ${seq})`,
        markedUnread: false,
        ...(opts.receipt ? { receiptSeq: sql`greatest(${chatMembers.receiptSeq}, ${seq})` } : {}),
      })
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)));
  }

  async setDelivered(conversationId: string, userId: string, seq: number): Promise<void> {
    await this.db
      .update(chatMembers)
      .set({ deliveredSeq: sql`greatest(${chatMembers.deliveredSeq}, ${seq})` })
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)));
  }

  async setLastSeen(userId: string): Promise<void> {
    const now = new Date();
    await this.db
      .insert(userPresence)
      .values({ userId, lastSeenAt: now })
      .onConflictDoUpdate({ target: userPresence.userId, set: { lastSeenAt: now } });
  }

  async getLastSeen(userId: string): Promise<number | null> {
    const rows = await this.db.select().from(userPresence).where(eq(userPresence.userId, userId)).limit(1);
    return rows[0] ? rows[0].lastSeenAt.getTime() : null;
  }

  async publishKeyPackages(userId: string, deviceId: string, packages: string[], suite = 1): Promise<void> {
    if (!packages.length) return;
    await this.db.insert(keyPackages).values(packages.map((keyPackage) => ({ userId, deviceId, keyPackage, cipherSuite: suite })));
  }

  async claimKeyPackage(userId: string, suite = 1): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      // Lock + skip-locked so concurrent claims hand out distinct packages rather than the same one.
      const rows = await tx
        .select({ id: keyPackages.id, kp: keyPackages.keyPackage })
        .from(keyPackages)
        .where(and(eq(keyPackages.userId, userId), eq(keyPackages.cipherSuite, suite)))
        .orderBy(asc(keyPackages.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      const row = rows[0];
      if (!row) return null;
      await tx.delete(keyPackages).where(eq(keyPackages.id, row.id));
      return row.kp;
    });
  }

  async countKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number> {
    const agg = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(keyPackages)
      .where(and(eq(keyPackages.userId, userId), deviceId ? eq(keyPackages.deviceId, deviceId) : undefined, suite ? eq(keyPackages.cipherSuite, suite) : undefined));
    return agg[0]?.n ?? 0;
  }

  async withdrawKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number> {
    const rows = await this.db
      .delete(keyPackages)
      .where(and(eq(keyPackages.userId, userId), deviceId ? eq(keyPackages.deviceId, deviceId) : undefined, suite ? eq(keyPackages.cipherSuite, suite) : undefined))
      .returning({ id: keyPackages.id });
    return rows.length;
  }

  async countWelcomes(recipientId: string, senderId?: string): Promise<number> {
    const agg = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(mlsWelcomes)
      .where(and(eq(mlsWelcomes.recipientId, recipientId), senderId ? eq(mlsWelcomes.senderId, senderId) : undefined));
    return agg[0]?.n ?? 0;
  }

  async expireWelcomes(before: Date): Promise<number> {
    const rows = await this.db.delete(mlsWelcomes).where(lt(mlsWelcomes.createdAt, before)).returning({ id: mlsWelcomes.id });
    return rows.length;
  }

  async storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string, recipientDeviceId: string | null = null): Promise<{ id: string }> {
    const rows = await this.db
      .insert(mlsWelcomes)
      .values({ conversationId, recipientId, senderId, welcome, recipientDeviceId })
      .returning({ id: mlsWelcomes.id });
    return { id: rows[0]!.id };
  }

  async listWelcomes(recipientId: string, deviceId: string | null = null): Promise<WelcomeDTO[]> {
    const rows = await this.db
      .select()
      .from(mlsWelcomes)
      .where(
        and(
          eq(mlsWelcomes.recipientId, recipientId),
          deviceId ? sql`(${mlsWelcomes.recipientDeviceId} is null or ${mlsWelcomes.recipientDeviceId} = ${deviceId})` : undefined,
        ),
      )
      .orderBy(asc(mlsWelcomes.createdAt));
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversationId,
      senderId: r.senderId,
      welcome: r.welcome,
      createdAt: r.createdAt.getTime(),
    }));
  }

  async deleteMessage(conversationId: string, seq: number, requesterId: string): Promise<boolean> {
    const updated = await this.db
      .update(chatMessages)
      .set({ ciphertext: '', deletedAt: new Date() })
      .where(
        and(
          eq(chatMessages.conversationId, conversationId),
          eq(chatMessages.seq, seq),
          eq(chatMessages.senderId, requesterId), // sender-only, enforced in the WHERE
          isNull(chatMessages.deletedAt),
        ),
      )
      .returning({ seq: chatMessages.seq });
    return updated.length > 0;
  }

  async deleteWelcome(id: string, recipientId: string): Promise<void> {
    await this.db.delete(mlsWelcomes).where(and(eq(mlsWelcomes.id, id), eq(mlsWelcomes.recipientId, recipientId)));
  }

  async listContacts(ownerId: string): Promise<ContactDTO[]> {
    const rows = await this.db
      .select({
        id: user.id,
        email: sql<string>`''`,
        name: user.name,
        username: user.username,
        image: user.image,
        statusEmoji: user.statusEmoji,
        statusText: user.statusText,
        nickname: chatContacts.nickname,
        createdAt: chatContacts.createdAt,
      })
      .from(chatContacts)
      .innerJoin(user, eq(chatContacts.contactId, user.id))
      .where(eq(chatContacts.ownerId, ownerId))
      .orderBy(asc(chatContacts.createdAt));
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.getTime() }));
  }

  async saveContact(ownerId: string, contactId: string, nickname: string | null | undefined): Promise<void> {
    const insert = this.db.insert(chatContacts).values({ ownerId, contactId, nickname: nickname ?? null });
    const target = [chatContacts.ownerId, chatContacts.contactId];
    await (nickname === undefined ? insert.onConflictDoNothing({ target }) : insert.onConflictDoUpdate({ target, set: { nickname } }));
  }

  async removeContact(ownerId: string, contactId: string): Promise<boolean> {
    const removed = await this.db
      .delete(chatContacts)
      .where(and(eq(chatContacts.ownerId, ownerId), eq(chatContacts.contactId, contactId)))
      .returning({ contactId: chatContacts.contactId });
    return removed.length > 0;
  }

  async hasContact(ownerId: string, contactId: string): Promise<boolean> {
    const rows = await this.db
      .select({ c: chatContacts.contactId })
      .from(chatContacts)
      .where(and(eq(chatContacts.ownerId, ownerId), eq(chatContacts.contactId, contactId)))
      .limit(1);
    return rows.length > 0;
  }

  async sharesGroup(a: string, b: string): Promise<boolean> {
    const rows = await this.db.execute<{ n: number }>(sql`
      select 1 as n from ${chatMembers} m1
      join ${chatMembers} m2 on m1.conversation_id = m2.conversation_id
      join ${chatConversations} c on c.id = m1.conversation_id
      where m1.user_id = ${a} and m2.user_id = ${b} and c.kind = 'group'
      limit 1`);
    return rows.rows.length > 0;
  }

  async memberMutedUntil(conversationId: string, userId: string): Promise<number | null> {
    const rows = await this.db
      .select({ m: chatMembers.mutedUntil })
      .from(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows[0]?.m ? rows[0].m.getTime() : null;
  }

  async memberAccepted(conversationId: string, userId: string): Promise<boolean> {
    const rows = await this.db
      .select({ a: chatMembers.accepted })
      .from(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows[0]?.a ?? false;
  }

  async conversationKind(conversationId: string): Promise<'dm' | 'group' | 'self' | 'story' | null> {
    const rows = await this.db.select({ kind: chatConversations.kind }).from(chatConversations).where(eq(chatConversations.id, conversationId)).limit(1);
    const k = rows[0]?.kind;
    return k === 'group' || k === 'dm' || k === 'self' || k === 'story' ? k : null;
  }

  async findStoryChannel(ownerId: string): Promise<string | null> {
    const rows = await this.db
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(and(eq(chatConversations.kind, 'story'), eq(chatConversations.createdBy, ownerId)))
      .limit(1);
    return rows[0]?.id ?? null;
  }

  async storyChannel(ownerId: string): Promise<{ id: string; created: boolean }> {
    const existing = await this.findStoryChannel(ownerId);
    if (existing) return { id: existing, created: false };
    const inserted = await this.db
      .insert(chatConversations)
      .values({ kind: 'story', createdBy: ownerId, messageTtl: STORY_TTL_SECONDS })
      .returning({ id: chatConversations.id });
    const id = inserted[0]!.id;
    await this.db.insert(chatMembers).values({ conversationId: id, userId: ownerId, role: 'owner' });
    return { id, created: true };
  }

  async addStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean> {
    if (viewerId === ownerId || (await this.findStoryChannel(ownerId)) !== conversationId) return false;
    if ((await this.memberCount(conversationId)) >= MAX_STORY_VIEWERS + 1) return false;
    const added = await this.db.insert(chatMembers).values({ conversationId, userId: viewerId }).onConflictDoNothing().returning({ userId: chatMembers.userId });
    return added.length > 0;
  }

  async removeStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean> {
    if (viewerId === ownerId || (await this.findStoryChannel(ownerId)) !== conversationId) return false;
    const removed = await this.db
      .delete(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, viewerId)))
      .returning({ userId: chatMembers.userId });
    return removed.length > 0;
  }

  async hasAcceptedDm(a: string, b: string): Promise<boolean> {
    const rows = await this.db.execute<{ n: number }>(sql`
      select 1 as n from ${chatMembers} m1
      join ${chatMembers} m2 on m1.conversation_id = m2.conversation_id
      join ${chatConversations} c on c.id = m1.conversation_id
      where m1.user_id = ${a} and m2.user_id = ${b} and c.kind = 'dm' and m1.accepted and m2.accepted
      limit 1`);
    return rows.rows.length > 0;
  }

  async getStorySettings(userId: string): Promise<StorySettings> {
    const rows = await this.db.select({ s: user.storySettings }).from(user).where(eq(user.id, userId)).limit(1);
    const parsed = StorySettingsSchema.safeParse(rows[0]?.s);
    return parsed.success ? parsed.data : { ...DEFAULT_STORY_SETTINGS };
  }

  async setStorySettings(userId: string, settings: StorySettings): Promise<void> {
    await this.db.update(user).set({ storySettings: settings }).where(eq(user.id, userId));
  }

  async selfConversation(userId: string): Promise<{ id: string; created: boolean }> {
    const existing = await this.db
      .select({ c: chatMembers.conversationId })
      .from(chatMembers)
      .innerJoin(chatConversations, eq(chatMembers.conversationId, chatConversations.id))
      .where(and(eq(chatMembers.userId, userId), eq(chatConversations.kind, 'self')))
      .limit(1);
    if (existing[0]) return { id: existing[0].c, created: false };
    const inserted = await this.db.insert(chatConversations).values({ kind: 'self', createdBy: userId }).returning({ id: chatConversations.id });
    const id = inserted[0]!.id;
    await this.db.insert(chatMembers).values({ conversationId: id, userId });
    return { id, created: true };
  }

  async updateMemberSettings(conversationId: string, userId: string, patch: MemberSettingsPatch): Promise<boolean> {
    const set: Partial<typeof chatMembers.$inferInsert> = {};
    if (patch.mutedUntil !== undefined) set.mutedUntil = patch.mutedUntil === null ? null : new Date(patch.mutedUntil);
    if (patch.archived !== undefined) set.archivedAt = patch.archived ? new Date() : null;
    if (patch.pinned !== undefined) set.pinnedAt = patch.pinned ? new Date() : null;
    if (patch.markedUnread !== undefined) set.markedUnread = patch.markedUnread;
    if (patch.accepted !== undefined) set.accepted = patch.accepted;
    if (!Object.keys(set).length) return this.isMember(conversationId, userId);
    const rows = await this.db
      .update(chatMembers)
      .set(set)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .returning({ u: chatMembers.userId });
    return rows.length > 0;
  }

  async countPinned(userId: string): Promise<number> {
    const agg = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(chatMembers)
      .where(and(eq(chatMembers.userId, userId), isNotNull(chatMembers.pinnedAt)));
    return agg[0]?.n ?? 0;
  }

  async getMessageTtl(conversationId: string): Promise<number | null> {
    const rows = await this.db.select({ ttl: chatConversations.messageTtl }).from(chatConversations).where(eq(chatConversations.id, conversationId)).limit(1);
    return rows[0]?.ttl ?? null;
  }

  async setMessageTtl(conversationId: string, ttl: number | null): Promise<void> {
    await this.db.update(chatConversations).set({ messageTtl: ttl }).where(eq(chatConversations.id, conversationId));
  }

  async expireMessages(now: Date): Promise<Array<{ conversationId: string; seq: number }>> {
    return this.db
      .update(chatMessages)
      .set({ ciphertext: '', deletedAt: now })
      .where(and(isNotNull(chatMessages.expiresAt), lte(chatMessages.expiresAt, now), isNull(chatMessages.deletedAt)))
      .returning({ conversationId: chatMessages.conversationId, seq: chatMessages.seq });
  }

  async block(blockerId: string, blockedId: string): Promise<void> {
    await this.db.insert(chatBlocks).values({ blockerId, blockedId }).onConflictDoNothing();
  }

  async unblock(blockerId: string, blockedId: string): Promise<boolean> {
    const rows = await this.db
      .delete(chatBlocks)
      .where(and(eq(chatBlocks.blockerId, blockerId), eq(chatBlocks.blockedId, blockedId)))
      .returning({ b: chatBlocks.blockedId });
    return rows.length > 0;
  }

  async listBlocked(blockerId: string): Promise<BlockedUserDTO[]> {
    const rows = await this.db
      .select({ ...SHARED_PEER_FIELDS, blockedAt: chatBlocks.createdAt })
      .from(chatBlocks)
      .innerJoin(user, eq(chatBlocks.blockedId, user.id))
      .where(eq(chatBlocks.blockerId, blockerId))
      .orderBy(desc(chatBlocks.createdAt));
    return rows.map((r) => ({ ...r, blockedAt: r.blockedAt.getTime() }));
  }

  async isBlocked(blockerId: string, blockedId: string): Promise<boolean> {
    const rows = await this.db
      .select({ b: chatBlocks.blockedId })
      .from(chatBlocks)
      .where(and(eq(chatBlocks.blockerId, blockerId), eq(chatBlocks.blockedId, blockedId)))
      .limit(1);
    return rows.length > 0;
  }

  async getPrivacy(userId: string): Promise<PrivacySettings> {
    const rows = await this.db
      .select({ presenceVisibility: user.presenceVisibility, groupAddPolicy: user.groupAddPolicy, readReceipts: user.readReceipts, typingIndicators: user.typingIndicators })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    const r = rows[0];
    if (!r) return { ...DEFAULT_PRIVACY };
    return {
      presenceVisibility: r.presenceVisibility === 'contacts' || r.presenceVisibility === 'nobody' ? r.presenceVisibility : 'everyone',
      groupAddPolicy: r.groupAddPolicy === 'contacts' ? 'contacts' : 'everyone',
      readReceipts: r.readReceipts,
      typingIndicators: r.typingIndicators,
    };
  }

  async setPrivacy(userId: string, patch: Partial<PrivacySettings>): Promise<PrivacySettings> {
    const set: Partial<typeof user.$inferInsert> = {};
    if (patch.presenceVisibility) set.presenceVisibility = patch.presenceVisibility;
    if (patch.groupAddPolicy) set.groupAddPolicy = patch.groupAddPolicy;
    if (patch.readReceipts !== undefined) set.readReceipts = patch.readReceipts;
    if (patch.typingIndicators !== undefined) set.typingIndicators = patch.typingIndicators;
    if (Object.keys(set).length) await this.db.update(user).set(set).where(eq(user.id, userId));
    return this.getPrivacy(userId);
  }

  async createReport(input: NewReport): Promise<{ id: string }> {
    const rows = await this.db
      .insert(chatReports)
      .values({ ...input, evidence: input.evidence })
      .returning({ id: chatReports.id });
    return { id: rows[0]!.id };
  }

  async listReports(status?: 'open' | 'resolved' | 'dismissed'): Promise<ReportDTO[]> {
    const rows = await this.db
      .select()
      .from(chatReports)
      .where(status ? eq(chatReports.status, status) : undefined)
      .orderBy(desc(chatReports.createdAt))
      .limit(200);
    const ids = [...new Set(rows.flatMap((r) => [r.reporterId, ...(r.reportedUserId ? [r.reportedUserId] : [])]))];
    const people = ids.length ? await this.db.select(PEER_FIELDS).from(user).where(inArray(user.id, ids)) : [];
    const byId = new Map(people.map((p) => [p.id, p]));
    return rows.map((r) => ({
      id: r.id,
      reporter: byId.get(r.reporterId) ?? { id: r.reporterId, email: '' },
      reported: r.reportedUserId ? (byId.get(r.reportedUserId) ?? { id: r.reportedUserId, email: '' }) : null,
      conversationId: r.conversationId,
      reason: r.reason as ReportReason,
      details: r.details,
      evidence: r.evidence ?? [],
      status: r.status === 'resolved' || r.status === 'dismissed' ? r.status : 'open',
      resolvedBy: r.resolvedBy,
      resolvedAt: r.resolvedAt ? r.resolvedAt.getTime() : null,
      resolutionNote: r.resolutionNote,
      createdAt: r.createdAt.getTime(),
    }));
  }

  async resolveReport(id: string, actorId: string, status: 'resolved' | 'dismissed', note: string | null): Promise<boolean> {
    const rows = await this.db
      .update(chatReports)
      .set({ status, resolvedBy: actorId, resolvedAt: new Date(), resolutionNote: note })
      .where(eq(chatReports.id, id))
      .returning({ id: chatReports.id });
    return rows.length > 0;
  }
}

export function asRole(v: string | null | undefined): GroupRole {
  return v === 'owner' || v === 'admin' ? v : 'member';
}

/** 22 URL-safe random characters (about 131 bits): unguessable, short enough to share. */
export function inviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Buffer.from(bytes).toString('base64url').slice(0, 22);
}

/** Most recent activity first: the newest message, or the creation time of a conversation with none yet. */
/**
 * In someone else's story the audience never learns about each other: a viewer's summary lists only the owner, with
 * only the owner's receipts. The owner sees every viewer (for "viewed by").
 */
export function storyView(list: ConversationSummary[], userId: string): ConversationSummary[] {
  return list.map((c) => {
    if (c.kind !== 'story' || !c.createdBy || c.createdBy === userId) return c;
    const owner = c.createdBy;
    const only = (r: Record<string, number>): Record<string, number> => (owner in r ? { [owner]: r[owner]! } : {});
    return { ...c, peers: c.peers.filter((p) => p.id === owner), reads: only(c.reads), delivered: only(c.delivered) };
  });
}

export function sortByActivity(list: ConversationSummary[]): ConversationSummary[] {
  return list.sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt));
}

let current: ChatRepo | undefined;

export function getChatRepo(): ChatRepo {
  if (!current) current = new DrizzleChatRepo();
  return current;
}

export function setChatRepo(repo: ChatRepo): void {
  current = repo;
}
