import type { ChatMessageDTO, ContactDTO, ConversationSummary, WelcomeDTO } from '@chatforge/types';
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { getDb } from '../db';
import { chatContacts, chatConversations, chatMembers, chatMessages, keyPackages, mlsWelcomes, user, userPresence } from '../db/schema';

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
}

export interface ChatRepo {
  createDm(a: string, b: string): Promise<{ id: string; created: boolean }>;
  /** Create a group conversation. `creator` becomes its owner — the only one who may add/remove. */
  createGroup(creator: string, title: string, memberIds: string[]): Promise<{ id: string }>;
  /** Add a member. Owner-only; returns false if the caller isn't the owner or they're already in. */
  addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean>;
  /** Remove a member — the owner removing someone, or anyone removing themselves (leaving). */
  removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean>;
  listConversations(userId: string): Promise<ConversationSummary[]>;
  memberIds(conversationId: string): Promise<string[]>;
  conversationPeers(userId: string): Promise<string[]>;
  isMember(conversationId: string, userId: string): Promise<boolean>;
  /** Directory lookup — resolving a handle to a user id. Behind the seam so routes stay testable. */
  findUserIdByEmail(email: string): Promise<string | undefined>;
  findUserIdByUsername(username: string): Promise<string | undefined>;
  appendMessage(conversationId: string, senderId: string, ciphertext: string): Promise<ChatMessageDTO>;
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
  publishKeyPackages(userId: string, deviceId: string, packages: string[]): Promise<void>;
  /** Claim and consume one of a user's KeyPackages (single-use, for forward secrecy). */
  claimKeyPackage(userId: string): Promise<string | null>;
  /** How many unclaimed KeyPackages the user has left (so a client knows when to replenish). */
  countKeyPackages(userId: string): Promise<number>;
  /**
   * Delete all of the user's unclaimed KeyPackages; returns how many. Used when a browser deletes its
   * chat data (ADR-0034): the private halves are gone, so a peer claiming one could never be joined.
   */
  withdrawKeyPackages(userId: string): Promise<number>;
  /** Relay an MLS Welcome to a recipient. */
  storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string): Promise<{ id: string }>;
  /** List the Welcomes waiting for a recipient. */
  listWelcomes(recipientId: string): Promise<WelcomeDTO[]>;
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
}

export class DrizzleChatRepo implements ChatRepo {
  private get db() {
    return getDb();
  }

  async createDm(a: string, b: string): Promise<{ id: string; created: boolean }> {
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
      { conversationId: id, userId: b },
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
        id: user.id,
        email: user.email,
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
        kind: row.kind === 'group' ? 'group' : 'dm',
        title: row.title,
        createdBy: row.createdBy,
      };
    });
    return sortByActivity(out);
  }

  async createGroup(creator: string, title: string, memberIds: string[]): Promise<{ id: string }> {
    const inserted = await this.db
      .insert(chatConversations)
      .values({ kind: 'group', title, createdBy: creator })
      .returning({ id: chatConversations.id });
    const id = inserted[0]!.id;
    const unique = [...new Set([creator, ...memberIds])];
    await this.db.insert(chatMembers).values(unique.map((userId) => ({ conversationId: id, userId })));
    return { id };
  }

  /** True only if `actorId` created this conversation and it is a group. */
  private async isGroupOwner(conversationId: string, actorId: string): Promise<boolean> {
    const rows = await this.db
      .select({ kind: chatConversations.kind, createdBy: chatConversations.createdBy })
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId))
      .limit(1);
    return rows[0]?.kind === 'group' && rows[0]?.createdBy === actorId;
  }

  async addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if (!(await this.isGroupOwner(conversationId, actorId))) return false;
    const added = await this.db
      .insert(chatMembers)
      .values({ conversationId, userId })
      .onConflictDoNothing()
      .returning({ userId: chatMembers.userId });
    return added.length > 0;
  }

  async removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    // Either the owner removing someone, or anyone removing themselves (leaving).
    const allowed = actorId === userId || (await this.isGroupOwner(conversationId, actorId));
    if (!allowed) return false;
    // The owner leaving would orphan the group with nobody able to manage it.
    if (actorId === userId && (await this.isGroupOwner(conversationId, actorId))) return false;
    const removed = await this.db
      .delete(chatMembers)
      .where(and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId)))
      .returning({ userId: chatMembers.userId });
    return removed.length > 0;
  }

  async memberIds(conversationId: string): Promise<string[]> {
    const rows = await this.db
      .select({ u: chatMembers.userId })
      .from(chatMembers)
      .where(eq(chatMembers.conversationId, conversationId));
    return rows.map((r) => r.u);
  }

  async conversationPeers(userId: string): Promise<string[]> {
    const mine = await this.db
      .select({ c: chatMembers.conversationId })
      .from(chatMembers)
      .where(eq(chatMembers.userId, userId));
    const ids = mine.map((r) => r.c);
    if (!ids.length) return [];
    const rows = await this.db
      .select({ u: chatMembers.userId })
      .from(chatMembers)
      .where(and(inArray(chatMembers.conversationId, ids), ne(chatMembers.userId, userId)));
    return [...new Set(rows.map((r) => r.u))];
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

  async appendMessage(conversationId: string, senderId: string, ciphertext: string): Promise<ChatMessageDTO> {
    return this.db.transaction(async (tx) => {
      const agg = await tx
        .select({ max: sql<number>`coalesce(max(${chatMessages.seq}), 0)` })
        .from(chatMessages)
        .where(eq(chatMessages.conversationId, conversationId));
      const seq = (agg[0]?.max ?? 0) + 1;
      const rows = await tx.insert(chatMessages).values({ conversationId, senderId, seq, ciphertext }).returning();
      const r = rows[0]!;
      return { id: r.id, conversationId, senderId, seq, ciphertext, createdAt: r.createdAt.getTime() };
    });
  }

  async listMessages(conversationId: string, opts: ListMessagesOptions = {}): Promise<ChatMessageDTO[]> {
    const limit = opts.limit ?? 50;
    const cond = and(
      eq(chatMessages.conversationId, conversationId),
      opts.afterSeq != null ? gt(chatMessages.seq, opts.afterSeq) : undefined,
      opts.beforeSeq != null ? lt(chatMessages.seq, opts.beforeSeq) : undefined,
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
        seq: r.seq,
        ciphertext: r.ciphertext,
        createdAt: r.createdAt.getTime(),
        ...(r.deletedAt ? { deletedAt: r.deletedAt.getTime() } : {}),
      }));
  }

  async setLastRead(conversationId: string, userId: string, seq: number, opts: { receipt?: boolean } = {}): Promise<void> {
    await this.db
      .update(chatMembers)
      .set({
        lastReadSeq: sql`greatest(${chatMembers.lastReadSeq}, ${seq})`,
        deliveredSeq: sql`greatest(${chatMembers.deliveredSeq}, ${seq})`,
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

  async publishKeyPackages(userId: string, deviceId: string, packages: string[]): Promise<void> {
    if (!packages.length) return;
    await this.db.insert(keyPackages).values(packages.map((keyPackage) => ({ userId, deviceId, keyPackage })));
  }

  async claimKeyPackage(userId: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      // Lock + skip-locked so concurrent claims hand out distinct packages rather than the same one.
      const rows = await tx
        .select({ id: keyPackages.id, kp: keyPackages.keyPackage })
        .from(keyPackages)
        .where(eq(keyPackages.userId, userId))
        .orderBy(asc(keyPackages.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      const row = rows[0];
      if (!row) return null;
      await tx.delete(keyPackages).where(eq(keyPackages.id, row.id));
      return row.kp;
    });
  }

  async countKeyPackages(userId: string): Promise<number> {
    const agg = await this.db.select({ n: sql<number>`count(*)::int` }).from(keyPackages).where(eq(keyPackages.userId, userId));
    return agg[0]?.n ?? 0;
  }

  async withdrawKeyPackages(userId: string): Promise<number> {
    const rows = await this.db.delete(keyPackages).where(eq(keyPackages.userId, userId)).returning({ id: keyPackages.id });
    return rows.length;
  }

  async storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string): Promise<{ id: string }> {
    const rows = await this.db
      .insert(mlsWelcomes)
      .values({ conversationId, recipientId, senderId, welcome })
      .returning({ id: mlsWelcomes.id });
    return { id: rows[0]!.id };
  }

  async listWelcomes(recipientId: string): Promise<WelcomeDTO[]> {
    const rows = await this.db
      .select()
      .from(mlsWelcomes)
      .where(eq(mlsWelcomes.recipientId, recipientId))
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
        email: user.email,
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
}

/** Most recent activity first: the newest message, or the creation time of a conversation with none yet. */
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
