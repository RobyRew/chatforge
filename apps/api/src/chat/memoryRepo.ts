import {
  DEFAULT_PRIVACY,
  type BlockedUserDTO,
  type ChatMessageDTO,
  type ContactDTO,
  type ConversationSummary,
  type PrivacySettings,
  type ReportDTO,
  type WelcomeDTO,
} from '@chatforge/types';
import { stores } from '../stores';
import { sortByActivity, type ChatRepo, type ListMessagesOptions, type MemberSettingsPatch, type NewReport } from './repo';

interface MemberView {
  mutedUntil: number | null;
  archived: boolean;
  pinnedAt: number | null;
  markedUnread: boolean;
  accepted: boolean;
}

/** In-memory ChatRepo for tests/dev — lets the WS transport run in-process without Postgres. */
export class MemoryChatRepo implements ChatRepo {
  private convs = new Map<string, { id: string; members: string[]; kind: 'dm' | 'group'; title?: string; createdBy?: string; createdAt: number; ttl?: number | null }>();
  private views = new Map<string, MemberView>(); // `${conv}:${user}`
  private blocks = new Map<string, Map<string, number>>(); // blocker -> blocked -> at
  private privacy = new Map<string, PrivacySettings>();
  private reports: ReportDTO[] = [];
  private lastRead = new Map<string, number>(); // `${conv}:${user}` -> seq
  private receipts = new Map<string, number>(); // `${conv}:${user}` -> shared read seq
  private deliveredTo = new Map<string, number>(); // `${conv}:${user}` -> received seq
  private msgs = new Map<string, ChatMessageDTO[]>(); // conv -> messages
  private seq = new Map<string, number>(); // conv -> last seq
  private seen = new Map<string, number>(); // user -> lastSeen ms
  private kps = new Map<string, string[]>(); // userId -> FIFO queue of base64 KeyPackages
  private welcomes: Array<WelcomeDTO & { recipientId: string }> = [];
  private counter = 0;

  private key(conversationId: string, userId: string): string {
    return `${conversationId}:${userId}`;
  }

  private view(conversationId: string, userId: string): MemberView {
    const k = this.key(conversationId, userId);
    let v = this.views.get(k);
    if (!v) {
      v = { mutedUntil: null, archived: false, pinnedAt: null, markedUnread: false, accepted: true };
      this.views.set(k, v);
    }
    return v;
  }

  async createDm(a: string, b: string, opts: { pendingForB?: boolean } = {}): Promise<{ id: string; created: boolean }> {
    for (const conv of this.convs.values()) {
      if (conv.kind === 'dm' && conv.members.includes(a) && conv.members.includes(b)) {
        return { id: conv.id, created: false };
      }
    }
    // UUIDs, not `conv_N` — Postgres ids are uuids and routes validate that shape, so the double
    // has to be faithful or it hides real 400s.
    const id = crypto.randomUUID();
    this.convs.set(id, { id, members: [a, b], kind: 'dm', createdAt: Date.now() });
    if (opts.pendingForB) this.view(id, b).accepted = false;
    this.lastRead.set(this.key(id, a), 0);
    this.lastRead.set(this.key(id, b), 0);
    this.msgs.set(id, []);
    this.seq.set(id, 0);
    return { id, created: true };
  }

  async listConversations(userId: string): Promise<ConversationSummary[]> {
    const out: ConversationSummary[] = [];
    for (const conv of this.convs.values()) {
      if (conv.members.includes(userId)) {
        const others = conv.members.filter((m) => m !== userId);
        const last = (this.msgs.get(conv.id) ?? []).at(-1);
        out.push({
          id: conv.id,
          peers: others.map((id) => ({ id, email: id })),
          lastReadSeq: this.lastRead.get(this.key(conv.id, userId)) ?? 0,
          lastSeq: last?.seq ?? 0,
          lastMessageAt: last?.createdAt ?? null,
          createdAt: conv.createdAt,
          reads: Object.fromEntries(others.map((id) => [id, this.receipts.get(this.key(conv.id, id)) ?? 0])),
          delivered: Object.fromEntries(others.map((id) => [id, this.deliveredTo.get(this.key(conv.id, id)) ?? 0])),
          kind: conv.kind,
          title: conv.title ?? null,
          createdBy: conv.createdBy ?? null,
          messageTtl: conv.ttl ?? null,
          settings: (() => {
            const v = this.view(conv.id, userId);
            return { mutedUntil: v.mutedUntil, archived: v.archived, pinned: v.pinnedAt !== null, markedUnread: v.markedUnread, accepted: v.accepted };
          })(),
        });
      }
    }
    return sortByActivity(out);
  }

  async memberIds(conversationId: string): Promise<string[]> {
    return this.convs.get(conversationId)?.members ?? [];
  }

  async conversationPeers(userId: string): Promise<string[]> {
    const peers = new Set<string>();
    for (const conv of this.convs.values()) {
      if (conv.members.includes(userId) && this.view(conv.id, userId).accepted) for (const m of conv.members) if (m !== userId) peers.add(m);
    }
    return [...peers];
  }

  async memberAccepted(conversationId: string, userId: string): Promise<boolean> {
    return (await this.isMember(conversationId, userId)) && this.view(conversationId, userId).accepted;
  }

  async isMember(conversationId: string, userId: string): Promise<boolean> {
    return this.convs.get(conversationId)?.members.includes(userId) ?? false;
  }

  // Resolves against the same in-memory user directory the dev bearer fallback uses, so the double
  // behaves like the real directory instead of quietly failing every handle lookup.
  async findUserIdByEmail(email: string): Promise<string | undefined> {
    for (const u of stores.users.values()) if (u.email === email) return u.id;
    return undefined;
  }

  async findUserIdByUsername(username: string): Promise<string | undefined> {
    for (const u of stores.users.values()) if (u.email.split('@')[0] === username) return u.id;
    return undefined;
  }

  async appendMessage(conversationId: string, senderId: string, ciphertext: string, opts: { ttl?: number | null } = {}): Promise<ChatMessageDTO> {
    const seq = (this.seq.get(conversationId) ?? 0) + 1;
    this.seq.set(conversationId, seq);
    const now = Date.now();
    const msg: ChatMessageDTO = { id: `msg_${++this.counter}`, conversationId, senderId, seq, ciphertext, createdAt: now, ...(opts.ttl ? { expiresAt: now + opts.ttl * 1000 } : {}) };
    const arr = this.msgs.get(conversationId) ?? [];
    arr.push(msg);
    this.msgs.set(conversationId, arr);
    return msg;
  }

  async listMessages(conversationId: string, opts: ListMessagesOptions = {}): Promise<ChatMessageDTO[]> {
    const { afterSeq, beforeSeq, limit = 50, viewerId } = opts;
    let arr = this.msgs.get(conversationId) ?? [];
    if (viewerId && this.convs.get(conversationId)?.kind === 'dm') {
      const hidden = this.blocks.get(viewerId);
      if (hidden?.size) arr = arr.filter((m) => !hidden.has(m.senderId));
    }
    if (afterSeq != null) arr = arr.filter((m) => m.seq > afterSeq);
    if (beforeSeq != null) arr = arr.filter((m) => m.seq < beforeSeq);
    // Same contract as the Drizzle repo: the oldest page after `afterSeq`, else the newest `limit`.
    return afterSeq != null ? arr.slice(0, limit) : arr.slice(-limit);
  }

  async setLastRead(conversationId: string, userId: string, seq: number, opts: { receipt?: boolean } = {}): Promise<void> {
    const k = this.key(conversationId, userId);
    this.lastRead.set(k, Math.max(this.lastRead.get(k) ?? 0, seq));
    this.view(conversationId, userId).markedUnread = false;
    this.deliveredTo.set(k, Math.max(this.deliveredTo.get(k) ?? 0, seq));
    if (opts.receipt) this.receipts.set(k, Math.max(this.receipts.get(k) ?? 0, seq));
  }

  async setDelivered(conversationId: string, userId: string, seq: number): Promise<void> {
    const k = this.key(conversationId, userId);
    this.deliveredTo.set(k, Math.max(this.deliveredTo.get(k) ?? 0, seq));
  }

  async setLastSeen(userId: string): Promise<void> {
    this.seen.set(userId, Date.now());
  }

  async getLastSeen(userId: string): Promise<number | null> {
    return this.seen.get(userId) ?? null;
  }

  async publishKeyPackages(userId: string, _deviceId: string, packages: string[]): Promise<void> {
    const arr = this.kps.get(userId) ?? [];
    arr.push(...packages);
    this.kps.set(userId, arr);
  }

  async claimKeyPackage(userId: string): Promise<string | null> {
    return this.kps.get(userId)?.shift() ?? null;
  }

  async countKeyPackages(userId: string): Promise<number> {
    return this.kps.get(userId)?.length ?? 0;
  }

  async withdrawKeyPackages(userId: string): Promise<number> {
    const n = this.kps.get(userId)?.length ?? 0;
    this.kps.delete(userId);
    return n;
  }

  async storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string): Promise<{ id: string }> {
    const id = `wel_${++this.counter}`;
    this.welcomes.push({ id, conversationId, recipientId, senderId, welcome, createdAt: Date.now() });
    return { id };
  }

  async listWelcomes(recipientId: string): Promise<WelcomeDTO[]> {
    return this.welcomes
      .filter((w) => w.recipientId === recipientId)
      .map((w) => ({ id: w.id, conversationId: w.conversationId, senderId: w.senderId, welcome: w.welcome, createdAt: w.createdAt }));
  }

  async deleteWelcome(id: string, recipientId: string): Promise<void> {
    this.welcomes = this.welcomes.filter((w) => !(w.id === id && w.recipientId === recipientId));
  }

  async createGroup(creator: string, title: string, memberIds: string[]): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    const members = [...new Set([creator, ...memberIds])];
    this.convs.set(id, { id, members, kind: 'group', title, createdBy: creator, createdAt: Date.now() });
    for (const m of members) this.lastRead.set(this.key(id, m), 0);
    this.msgs.set(id, []);
    this.seq.set(id, 0);
    return { id };
  }

  private isGroupOwner(conversationId: string, actorId: string): boolean {
    const c = this.convs.get(conversationId);
    return c?.kind === 'group' && c.createdBy === actorId;
  }

  async addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if (!this.isGroupOwner(conversationId, actorId)) return false;
    const c = this.convs.get(conversationId)!;
    if (c.members.includes(userId)) return false;
    c.members.push(userId);
    this.lastRead.set(this.key(conversationId, userId), 0);
    return true;
  }

  async removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    const owner = this.isGroupOwner(conversationId, actorId);
    if (actorId !== userId && !owner) return false;
    if (actorId === userId && owner) return false; // the owner leaving would orphan the group
    const c = this.convs.get(conversationId);
    if (!c || !c.members.includes(userId)) return false;
    c.members = c.members.filter((m) => m !== userId);
    return true;
  }

  private contacts = new Map<string, Map<string, { nickname: string | null; createdAt: number }>>(); // owner -> contact -> entry

  async listContacts(ownerId: string): Promise<ContactDTO[]> {
    const mine = this.contacts.get(ownerId);
    if (!mine) return [];
    return [...mine.entries()]
      .sort((a, b) => a[1].createdAt - b[1].createdAt)
      .map(([id, c]) => ({ id, email: stores.users.get(id)?.email ?? id, nickname: c.nickname, createdAt: c.createdAt }));
  }

  async saveContact(ownerId: string, contactId: string, nickname: string | null | undefined): Promise<void> {
    let mine = this.contacts.get(ownerId);
    if (!mine) {
      mine = new Map();
      this.contacts.set(ownerId, mine);
    }
    const existing = mine.get(contactId);
    mine.set(contactId, {
      nickname: nickname === undefined ? (existing?.nickname ?? null) : nickname,
      createdAt: existing?.createdAt ?? Date.now(),
    });
  }

  async removeContact(ownerId: string, contactId: string): Promise<boolean> {
    return this.contacts.get(ownerId)?.delete(contactId) ?? false;
  }

  async hasContact(ownerId: string, contactId: string): Promise<boolean> {
    return this.contacts.get(ownerId)?.has(contactId) ?? false;
  }

  async sharesGroup(a: string, b: string): Promise<boolean> {
    for (const c of this.convs.values()) if (c.kind === 'group' && c.members.includes(a) && c.members.includes(b)) return true;
    return false;
  }

  async conversationKind(conversationId: string): Promise<'dm' | 'group' | null> {
    return this.convs.get(conversationId)?.kind ?? null;
  }

  async updateMemberSettings(conversationId: string, userId: string, patch: MemberSettingsPatch): Promise<boolean> {
    if (!(await this.isMember(conversationId, userId))) return false;
    const v = this.view(conversationId, userId);
    if (patch.mutedUntil !== undefined) v.mutedUntil = patch.mutedUntil;
    if (patch.archived !== undefined) v.archived = patch.archived;
    if (patch.pinned !== undefined) v.pinnedAt = patch.pinned ? Date.now() : null;
    if (patch.markedUnread !== undefined) v.markedUnread = patch.markedUnread;
    if (patch.accepted !== undefined) v.accepted = patch.accepted;
    return true;
  }

  async countPinned(userId: string): Promise<number> {
    let n = 0;
    for (const [k, v] of this.views) if (k.endsWith(`:${userId}`) && v.pinnedAt !== null) n += 1;
    return n;
  }

  async getMessageTtl(conversationId: string): Promise<number | null> {
    return this.convs.get(conversationId)?.ttl ?? null;
  }

  async setMessageTtl(conversationId: string, ttl: number | null): Promise<void> {
    const c = this.convs.get(conversationId);
    if (c) c.ttl = ttl;
  }

  async expireMessages(now: Date): Promise<Array<{ conversationId: string; seq: number }>> {
    const out: Array<{ conversationId: string; seq: number }> = [];
    for (const list of this.msgs.values()) {
      for (const m of list) {
        if (m.expiresAt !== undefined && m.expiresAt <= now.getTime() && !m.deletedAt) {
          m.ciphertext = '';
          m.deletedAt = now.getTime();
          out.push({ conversationId: m.conversationId, seq: m.seq });
        }
      }
    }
    return out;
  }

  async block(blockerId: string, blockedId: string): Promise<void> {
    let mine = this.blocks.get(blockerId);
    if (!mine) {
      mine = new Map();
      this.blocks.set(blockerId, mine);
    }
    if (!mine.has(blockedId)) mine.set(blockedId, Date.now());
  }

  async unblock(blockerId: string, blockedId: string): Promise<boolean> {
    return this.blocks.get(blockerId)?.delete(blockedId) ?? false;
  }

  async listBlocked(blockerId: string): Promise<BlockedUserDTO[]> {
    return [...(this.blocks.get(blockerId) ?? new Map<string, number>()).entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id, at]) => ({ id, email: stores.users.get(id)?.email ?? id, blockedAt: at }));
  }

  async isBlocked(blockerId: string, blockedId: string): Promise<boolean> {
    return this.blocks.get(blockerId)?.has(blockedId) ?? false;
  }

  async getPrivacy(userId: string): Promise<PrivacySettings> {
    return { ...(this.privacy.get(userId) ?? DEFAULT_PRIVACY) };
  }

  async setPrivacy(userId: string, patch: Partial<PrivacySettings>): Promise<PrivacySettings> {
    const next = { ...(this.privacy.get(userId) ?? DEFAULT_PRIVACY), ...patch };
    this.privacy.set(userId, next);
    return { ...next };
  }

  async createReport(input: NewReport): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    const peer = (uid: string): { id: string; email: string } => ({ id: uid, email: stores.users.get(uid)?.email ?? uid });
    this.reports.unshift({
      id,
      reporter: peer(input.reporterId),
      reported: input.reportedUserId ? peer(input.reportedUserId) : null,
      conversationId: input.conversationId,
      reason: input.reason,
      details: input.details,
      evidence: input.evidence,
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null,
      createdAt: Date.now(),
    });
    return { id };
  }

  async listReports(status?: 'open' | 'resolved' | 'dismissed'): Promise<ReportDTO[]> {
    return this.reports.filter((r) => !status || r.status === status).map((r) => ({ ...r }));
  }

  async resolveReport(id: string, actorId: string, status: 'resolved' | 'dismissed', note: string | null): Promise<boolean> {
    const r = this.reports.find((x) => x.id === id);
    if (!r) return false;
    Object.assign(r, { status, resolvedBy: actorId, resolvedAt: Date.now(), resolutionNote: note });
    return true;
  }

  async deleteMessage(conversationId: string, seq: number, requesterId: string): Promise<boolean> {
    const msg = (this.msgs.get(conversationId) ?? []).find((m) => m.seq === seq);
    if (!msg || msg.senderId !== requesterId || msg.deletedAt) return false;
    msg.ciphertext = '';
    msg.deletedAt = Date.now();
    return true;
  }
}
