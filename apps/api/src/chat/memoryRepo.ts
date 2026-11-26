import type { ChatMessageDTO, ContactDTO, ConversationSummary, WelcomeDTO } from '@chatforge/types';
import { stores } from '../stores';
import { sortByActivity, type ChatRepo, type ListMessagesOptions } from './repo';

/** In-memory ChatRepo for tests/dev — lets the WS transport run in-process without Postgres. */
export class MemoryChatRepo implements ChatRepo {
  private convs = new Map<string, { id: string; members: string[]; kind: 'dm' | 'group'; title?: string; createdBy?: string; createdAt: number }>();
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

  async createDm(a: string, b: string): Promise<{ id: string; created: boolean }> {
    for (const conv of this.convs.values()) {
      if (conv.kind === 'dm' && conv.members.includes(a) && conv.members.includes(b)) {
        return { id: conv.id, created: false };
      }
    }
    // UUIDs, not `conv_N` — Postgres ids are uuids and routes validate that shape, so the double
    // has to be faithful or it hides real 400s.
    const id = crypto.randomUUID();
    this.convs.set(id, { id, members: [a, b], kind: 'dm', createdAt: Date.now() });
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
      if (conv.members.includes(userId)) for (const m of conv.members) if (m !== userId) peers.add(m);
    }
    return [...peers];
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

  async appendMessage(conversationId: string, senderId: string, ciphertext: string): Promise<ChatMessageDTO> {
    const seq = (this.seq.get(conversationId) ?? 0) + 1;
    this.seq.set(conversationId, seq);
    const msg: ChatMessageDTO = { id: `msg_${++this.counter}`, conversationId, senderId, seq, ciphertext, createdAt: Date.now() };
    const arr = this.msgs.get(conversationId) ?? [];
    arr.push(msg);
    this.msgs.set(conversationId, arr);
    return msg;
  }

  async listMessages(conversationId: string, opts: ListMessagesOptions = {}): Promise<ChatMessageDTO[]> {
    const { afterSeq, beforeSeq, limit = 50 } = opts;
    let arr = this.msgs.get(conversationId) ?? [];
    if (afterSeq != null) arr = arr.filter((m) => m.seq > afterSeq);
    if (beforeSeq != null) arr = arr.filter((m) => m.seq < beforeSeq);
    // Same contract as the Drizzle repo: the oldest page after `afterSeq`, else the newest `limit`.
    return afterSeq != null ? arr.slice(0, limit) : arr.slice(-limit);
  }

  async setLastRead(conversationId: string, userId: string, seq: number, opts: { receipt?: boolean } = {}): Promise<void> {
    const k = this.key(conversationId, userId);
    this.lastRead.set(k, Math.max(this.lastRead.get(k) ?? 0, seq));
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

  async deleteMessage(conversationId: string, seq: number, requesterId: string): Promise<boolean> {
    const msg = (this.msgs.get(conversationId) ?? []).find((m) => m.seq === seq);
    if (!msg || msg.senderId !== requesterId || msg.deletedAt) return false;
    msg.ciphertext = '';
    msg.deletedAt = Date.now();
    return true;
  }
}
