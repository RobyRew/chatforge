import {
  DEFAULT_PRIVACY,
  DEFAULT_STORY_SETTINGS,
  MAX_GROUP_MEMBERS,
  MAX_STORY_VIEWERS,
  STORY_TTL_SECONDS,
  type BlockedUserDTO,
  type ChatFolder,
  type StorySettings,
  type ChatMessageDTO,
  type ContactDTO,
  type ConversationPeer,
  type ConversationSummary,
  type DeviceDTO,
  type GroupRole,
  type PrivacySettings,
  type PublicProfile,
  type ReportDTO,
  type WelcomeDTO,
} from '@chatforge/types';
import { stores } from '../stores';
import {
  canManage,
  inviteCode,
  sortByActivity,
  storyView,
  type ChatRepo,
  type GroupInfoPatch,
  type GroupMeta,
  type GroupPermissionsPatch,
  type ListMessagesOptions,
  type MemberSettingsPatch,
  type NewReport,
} from './repo';

interface MemberView {
  mutedUntil: number | null;
  archived: boolean;
  pinnedAt: number | null;
  markedUnread: boolean;
  accepted: boolean;
}

/** In-memory ChatRepo for tests/dev — lets the WS transport run in-process without Postgres. */
export class MemoryChatRepo implements ChatRepo {
  private convs = new Map<
    string,
    {
      id: string;
      members: string[];
      kind: 'dm' | 'group' | 'self' | 'story';
      title?: string;
      createdBy?: string;
      createdAt: number;
      ttl?: number | null;
      description?: string | null;
      image?: string | null;
      onlyAdminsSend?: boolean;
      onlyAdminsEdit?: boolean;
      broadcast?: boolean;
      joinApproval?: boolean;
      slowModeSec?: number | null;
    }
  >();
  private lastSent = new Map<string, number>(); // `${conv}:${user}` -> ms
  private folders = new Map<string, ChatFolder[]>();
  private storySettings = new Map<string, StorySettings>();
  private roles = new Map<string, GroupRole>(); // `${conv}:${user}` for groups
  private invites = new Map<string, { conversationId: string; revoked: boolean }>();
  private joinRequests = new Map<string, Map<string, number>>(); // conv -> user -> at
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
  private kps = new Map<string, Array<{ deviceId: string; kp: string; suite: number }>>(); // userId -> FIFO queue
  private welcomes: Array<WelcomeDTO & { recipientId: string; recipientDeviceId: string | null }> = [];
  private devices = new Map<
    string,
    {
      id: string;
      userId: string;
      name: string;
      secretHash: string;
      approvedAt: number | null;
      revokedAt: number | null;
      linkCode: string | null;
      linkExpiresAt: number | null;
      createdAt: number;
      lastSeenAt: number | null;
      legacy: boolean;
    }
  >();
  private deviceAdds = new Set<string>(); // `${conv}:${device}`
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
          ...(conv.kind === 'group'
            ? {
                group: (() => {
                  const myRole = this.roles.get(this.key(conv.id, userId)) ?? 'member';
                  const manage = canManage(myRole);
                  const code = [...this.invites.entries()].find(([, i]) => i.conversationId === conv.id && !i.revoked)?.[0] ?? null;
                  return {
                    description: conv.description ?? null,
                    image: conv.image ?? null,
                    onlyAdminsSend: !!conv.onlyAdminsSend || !!conv.broadcast,
                    onlyAdminsEdit: conv.onlyAdminsEdit ?? true,
                    broadcast: !!conv.broadcast,
                    joinApproval: !!conv.joinApproval,
                    slowModeSec: conv.slowModeSec ?? null,
                    myRole,
                    roles: Object.fromEntries(others.map((id) => [id, this.roles.get(this.key(conv.id, id)) ?? 'member'] as const).filter(([, r]) => r !== 'member')),
                    ...(manage ? { inviteCode: code, joinRequests: [...(this.joinRequests.get(conv.id)?.keys() ?? [])].map((id) => ({ id, email: stores.users.get(id)?.email ?? id })) } : {}),
                  };
                })(),
              }
            : {}),
        });
      }
    }
    return sortByActivity(storyView(out, userId));
  }

  async memberIds(conversationId: string): Promise<string[]> {
    return this.convs.get(conversationId)?.members ?? [];
  }

  async conversationPeers(userId: string): Promise<string[]> {
    const peers = new Set<string>();
    for (const conv of this.convs.values()) {
      if (!conv.members.includes(userId) || !this.view(conv.id, userId).accepted) continue;
      // In someone else's story, the only peer is its owner.
      if (conv.kind === 'story' && conv.createdBy !== userId) {
        if (conv.createdBy) peers.add(conv.createdBy);
        continue;
      }
      for (const m of conv.members) if (m !== userId) peers.add(m);
    }
    return [...peers];
  }

  async storyOwner(conversationId: string): Promise<string | null> {
    const c = this.convs.get(conversationId);
    return c?.kind === 'story' ? (c.createdBy ?? null) : null;
  }

  async memberMutedUntil(conversationId: string, userId: string): Promise<number | null> {
    return (await this.isMember(conversationId, userId)) ? this.view(conversationId, userId).mutedUntil : null;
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

  async publicProfile(username: string): Promise<PublicProfile | null> {
    const id = await this.findUserIdByUsername(username);
    return id ? { id, username, name: null, image: null, bio: null, statusEmoji: null, statusText: null } : null;
  }

  private byClientId = new Map<string, ChatMessageDTO>(); // `${conv}:${sender}:${clientId}`

  async appendMessage(
    conversationId: string,
    senderId: string,
    ciphertext: string,
    opts: { ttl?: number | null; senderDevice?: string | null; clientId?: string | null } = {},
  ): Promise<ChatMessageDTO & { duplicate?: boolean }> {
    const ck = opts.clientId ? `${conversationId}:${senderId}:${opts.clientId}` : null;
    const prior = ck ? this.byClientId.get(ck) : undefined;
    if (prior) return { ...prior, duplicate: true };
    const seq = (this.seq.get(conversationId) ?? 0) + 1;
    this.seq.set(conversationId, seq);
    const now = Date.now();
    const msg: ChatMessageDTO = {
      id: `msg_${++this.counter}`,
      conversationId,
      senderId,
      ...(opts.senderDevice ? { senderDevice: opts.senderDevice } : {}),
      seq,
      ciphertext,
      createdAt: now,
      ...(opts.ttl ? { expiresAt: now + opts.ttl * 1000 } : {}),
    };
    const arr = this.msgs.get(conversationId) ?? [];
    arr.push(msg);
    this.msgs.set(conversationId, arr);
    if (ck) this.byClientId.set(ck, msg);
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

  async publishKeyPackages(userId: string, deviceId: string, packages: string[], suite = 1): Promise<void> {
    const arr = this.kps.get(userId) ?? [];
    arr.push(...packages.map((kp) => ({ deviceId, kp, suite })));
    this.kps.set(userId, arr);
  }

  async claimKeyPackage(userId: string, suite = 1): Promise<string | null> {
    const arr = this.kps.get(userId) ?? [];
    const i = arr.findIndex((k) => k.suite === suite);
    return i === -1 ? null : arr.splice(i, 1)[0]!.kp;
  }

  async countKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number> {
    return (this.kps.get(userId) ?? []).filter((k) => (!deviceId || k.deviceId === deviceId) && (!suite || k.suite === suite)).length;
  }

  async withdrawKeyPackages(userId: string, deviceId?: string, suite?: number): Promise<number> {
    const arr = this.kps.get(userId) ?? [];
    const keep = arr.filter((k) => (deviceId && k.deviceId !== deviceId) || (suite && k.suite !== suite));
    this.kps.set(userId, keep);
    return arr.length - keep.length;
  }

  async countWelcomes(recipientId: string, senderId?: string): Promise<number> {
    return this.welcomes.filter((w) => w.recipientId === recipientId && (!senderId || w.senderId === senderId)).length;
  }

  async expireWelcomes(before: Date): Promise<number> {
    const n = this.welcomes.length;
    this.welcomes = this.welcomes.filter((w) => w.createdAt >= before.getTime());
    return n - this.welcomes.length;
  }

  async storeWelcome(conversationId: string, recipientId: string, senderId: string, welcome: string, recipientDeviceId: string | null = null): Promise<{ id: string }> {
    const id = `wel_${++this.counter}`;
    this.welcomes.push({ id, conversationId, recipientId, recipientDeviceId, senderId, welcome, createdAt: Date.now() });
    return { id };
  }

  async listWelcomes(recipientId: string, deviceId: string | null = null): Promise<WelcomeDTO[]> {
    return this.welcomes
      .filter((w) => w.recipientId === recipientId && (!deviceId || !w.recipientDeviceId || w.recipientDeviceId === deviceId))
      .map((w) => ({ id: w.id, conversationId: w.conversationId, senderId: w.senderId, welcome: w.welcome, createdAt: w.createdAt }));
  }

  async registerDevice(
    userId: string,
    input: { name: string; secretHash: string; approved: boolean; linkCodeHash: string | null; linkExpiresAt: number | null; legacy?: boolean },
  ): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    this.devices.set(id, {
      id,
      userId,
      legacy: !!input.legacy,
      name: input.name,
      secretHash: input.secretHash,
      approvedAt: input.approved ? Date.now() : null,
      revokedAt: null,
      linkCode: input.linkCodeHash,
      linkExpiresAt: input.linkExpiresAt,
      createdAt: Date.now() + this.devices.size, // strictly increasing for ordering
      lastSeenAt: null,
    });
    return { id };
  }

  async deviceAuth(deviceId: string): Promise<{ id: string; userId: string; secretHash: string; approved: boolean; revoked: boolean } | null> {
    const d = this.devices.get(deviceId);
    return d ? { id: d.id, userId: d.userId, secretHash: d.secretHash, approved: d.approvedAt !== null, revoked: d.revokedAt !== null } : null;
  }

  async listDevices(userId: string): Promise<DeviceDTO[]> {
    return [...this.devices.values()]
      .filter((d) => d.userId === userId && d.revokedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((d) => ({ id: d.id, name: d.name, approved: d.approvedAt !== null, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, ...(d.legacy ? { legacy: true } : {}) }));
  }

  async approveDeviceByCode(userId: string, codeHash: string, now: number): Promise<string | null> {
    for (const d of this.devices.values()) {
      if (d.userId === userId && d.linkCode === codeHash && d.approvedAt === null && d.revokedAt === null && (d.linkExpiresAt ?? 0) > now) {
        d.approvedAt = now;
        d.linkCode = null;
        d.linkExpiresAt = null;
        return d.id;
      }
    }
    return null;
  }

  async renameDevice(userId: string, deviceId: string, name: string): Promise<boolean> {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId || d.revokedAt !== null) return false;
    d.name = name;
    return true;
  }

  async revokeDevice(userId: string, deviceId: string): Promise<boolean> {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId || d.revokedAt !== null) return false;
    d.revokedAt = Date.now();
    d.linkCode = null;
    await this.withdrawKeyPackages(userId, deviceId);
    return true;
  }

  async touchDevice(deviceId: string, at: number): Promise<void> {
    const d = this.devices.get(deviceId);
    if (d) d.lastSeenAt = at;
  }

  async approvedDeviceIds(userId: string): Promise<string[]> {
    return [...this.devices.values()]
      .filter((d) => d.userId === userId && d.approvedAt !== null && d.revokedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((d) => d.id);
  }

  async claimDeviceKeyPackages(userId: string, deviceIds?: string[], suite = 1): Promise<Array<{ deviceId: string; keyPackage: string }>> {
    const approved = await this.approvedDeviceIds(userId);
    const targets = deviceIds ? approved.filter((d) => deviceIds.includes(d)) : approved;
    const arr = this.kps.get(userId) ?? [];
    const out: Array<{ deviceId: string; keyPackage: string }> = [];
    for (const deviceId of targets) {
      const i = arr.findIndex((k) => k.deviceId === deviceId && k.suite === suite);
      if (i === -1) continue;
      out.push({ deviceId, keyPackage: arr.splice(i, 1)[0]!.kp });
    }
    return out;
  }

  async lockDeviceAdd(conversationId: string, deviceId: string): Promise<boolean> {
    const k = `${conversationId}:${deviceId}`;
    if (this.deviceAdds.has(k)) return false;
    this.deviceAdds.add(k);
    return true;
  }

  async releaseDeviceAdd(conversationId: string, deviceId: string): Promise<void> {
    this.deviceAdds.delete(`${conversationId}:${deviceId}`);
  }

  async deleteWelcome(id: string, recipientId: string): Promise<void> {
    this.welcomes = this.welcomes.filter((w) => !(w.id === id && w.recipientId === recipientId));
  }

  async createGroup(creator: string, title: string, memberIds: string[], opts: { broadcast?: boolean; description?: string | null } = {}): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    const members = [...new Set([creator, ...memberIds])];
    this.convs.set(id, { id, members, kind: 'group', title, createdBy: creator, createdAt: Date.now(), broadcast: !!opts.broadcast, onlyAdminsSend: !!opts.broadcast, description: opts.description ?? null });
    this.roles.set(this.key(id, creator), 'owner');
    for (const m of members) this.lastRead.set(this.key(id, m), 0);
    this.msgs.set(id, []);
    this.seq.set(id, 0);
    return { id };
  }

  async memberRole(conversationId: string, userId: string): Promise<GroupRole | null> {
    if (!(await this.isMember(conversationId, userId))) return null;
    return this.roles.get(this.key(conversationId, userId)) ?? 'member';
  }

  async addGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    const c = this.convs.get(conversationId);
    if (c?.kind !== 'group' || !canManage(await this.memberRole(conversationId, actorId))) return false;
    if (c.members.includes(userId) || c.members.length >= MAX_GROUP_MEMBERS) return false;
    c.members.push(userId);
    this.lastRead.set(this.key(conversationId, userId), 0);
    return true;
  }

  async removeGroupMember(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    const c = this.convs.get(conversationId);
    if (c?.kind !== 'group') return false;
    const actor = await this.memberRole(conversationId, actorId);
    const target = await this.memberRole(conversationId, userId);
    if (!actor || !target) return false;
    if (actorId === userId) {
      if (actor === 'owner') return false; // the owner hands the group over first
    } else if (!(actor === 'owner' || (actor === 'admin' && target === 'member'))) {
      return false;
    }
    c.members = c.members.filter((m) => m !== userId);
    this.roles.delete(this.key(conversationId, userId));
    return true;
  }

  async setMemberRole(conversationId: string, actorId: string, userId: string, role: 'admin' | 'member'): Promise<boolean> {
    if ((await this.memberRole(conversationId, actorId)) !== 'owner' || actorId === userId) return false;
    const target = await this.memberRole(conversationId, userId);
    if (!target || target === 'owner') return false;
    this.roles.set(this.key(conversationId, userId), role);
    return true;
  }

  async transferOwnership(conversationId: string, actorId: string, userId: string): Promise<boolean> {
    if ((await this.memberRole(conversationId, actorId)) !== 'owner' || actorId === userId || !(await this.memberRole(conversationId, userId))) return false;
    this.roles.set(this.key(conversationId, actorId), 'admin');
    this.roles.set(this.key(conversationId, userId), 'owner');
    this.convs.get(conversationId)!.createdBy = userId;
    return true;
  }

  async groupMeta(conversationId: string): Promise<GroupMeta | null> {
    const c = this.convs.get(conversationId);
    if (c?.kind !== 'group') return null;
    return {
      title: c.title ?? null,
      description: c.description ?? null,
      image: c.image ?? null,
      onlyAdminsSend: !!c.onlyAdminsSend || !!c.broadcast,
      onlyAdminsEdit: c.onlyAdminsEdit ?? true,
      broadcast: !!c.broadcast,
      joinApproval: !!c.joinApproval,
      slowModeSec: c.slowModeSec ?? null,
      memberCount: c.members.length,
    };
  }

  async updateGroupInfo(conversationId: string, patch: GroupInfoPatch): Promise<void> {
    const c = this.convs.get(conversationId);
    if (!c) return;
    if (patch.title !== undefined) c.title = patch.title;
    if (patch.description !== undefined) c.description = patch.description;
    if (patch.image !== undefined) c.image = patch.image;
  }

  async updateGroupPermissions(conversationId: string, patch: GroupPermissionsPatch): Promise<void> {
    const c = this.convs.get(conversationId);
    if (!c) return;
    if (patch.onlyAdminsSend !== undefined) c.onlyAdminsSend = patch.onlyAdminsSend;
    if (patch.onlyAdminsEdit !== undefined) c.onlyAdminsEdit = patch.onlyAdminsEdit;
    if (patch.joinApproval !== undefined) c.joinApproval = patch.joinApproval;
    if (patch.slowModeSec !== undefined) c.slowModeSec = patch.slowModeSec;
  }

  async lastSentAt(conversationId: string, userId: string): Promise<number | null> {
    return this.lastSent.get(this.key(conversationId, userId)) ?? null;
  }

  async touchLastSent(conversationId: string, userId: string, at: number): Promise<void> {
    this.lastSent.set(this.key(conversationId, userId), at);
  }

  async getFolders(userId: string): Promise<ChatFolder[]> {
    return structuredClone(this.folders.get(userId) ?? []);
  }

  async setFolders(userId: string, folders: ChatFolder[]): Promise<void> {
    this.folders.set(userId, structuredClone(folders));
  }

  async createInvite(conversationId: string): Promise<string> {
    await this.revokeInvites(conversationId);
    const code = inviteCode();
    this.invites.set(code, { conversationId, revoked: false });
    return code;
  }

  async revokeInvites(conversationId: string): Promise<void> {
    for (const i of this.invites.values()) if (i.conversationId === conversationId) i.revoked = true;
  }

  async activeInvite(conversationId: string): Promise<string | null> {
    return [...this.invites.entries()].find(([, i]) => i.conversationId === conversationId && !i.revoked)?.[0] ?? null;
  }

  async conversationForInvite(code: string): Promise<string | null> {
    const i = this.invites.get(code);
    return i && !i.revoked ? i.conversationId : null;
  }

  async addJoinRequest(conversationId: string, userId: string): Promise<void> {
    let m = this.joinRequests.get(conversationId);
    if (!m) {
      m = new Map();
      this.joinRequests.set(conversationId, m);
    }
    if (!m.has(userId)) m.set(userId, Date.now());
  }

  async removeJoinRequest(conversationId: string, userId: string): Promise<boolean> {
    return this.joinRequests.get(conversationId)?.delete(userId) ?? false;
  }

  async hasJoinRequest(conversationId: string, userId: string): Promise<boolean> {
    return this.joinRequests.get(conversationId)?.has(userId) ?? false;
  }

  async listJoinRequests(conversationId: string): Promise<ConversationPeer[]> {
    return [...(this.joinRequests.get(conversationId)?.keys() ?? [])].map((id) => ({ id, email: stores.users.get(id)?.email ?? id }));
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

  async conversationKind(conversationId: string): Promise<'dm' | 'group' | 'self' | 'story' | null> {
    return this.convs.get(conversationId)?.kind ?? null;
  }

  async findStoryChannel(ownerId: string): Promise<string | null> {
    for (const c of this.convs.values()) if (c.kind === 'story' && c.createdBy === ownerId) return c.id;
    return null;
  }

  async storyChannel(ownerId: string): Promise<{ id: string; created: boolean }> {
    const existing = await this.findStoryChannel(ownerId);
    if (existing) return { id: existing, created: false };
    const id = crypto.randomUUID();
    this.convs.set(id, { id, members: [ownerId], kind: 'story', createdBy: ownerId, createdAt: Date.now(), ttl: STORY_TTL_SECONDS });
    this.roles.set(this.key(id, ownerId), 'owner');
    this.msgs.set(id, []);
    this.seq.set(id, 0);
    return { id, created: true };
  }

  async addStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean> {
    const c = this.convs.get(conversationId);
    if (!c || c.kind !== 'story' || c.createdBy !== ownerId || viewerId === ownerId) return false;
    if (c.members.includes(viewerId) || c.members.length >= MAX_STORY_VIEWERS + 1) return false;
    c.members.push(viewerId);
    return true;
  }

  async removeStoryViewer(conversationId: string, ownerId: string, viewerId: string): Promise<boolean> {
    const c = this.convs.get(conversationId);
    if (!c || c.kind !== 'story' || c.createdBy !== ownerId || viewerId === ownerId || !c.members.includes(viewerId)) return false;
    c.members = c.members.filter((m) => m !== viewerId);
    return true;
  }

  async hasAcceptedDm(a: string, b: string): Promise<boolean> {
    for (const c of this.convs.values()) {
      if (c.kind === 'dm' && c.members.includes(a) && c.members.includes(b) && this.view(c.id, a).accepted && this.view(c.id, b).accepted) return true;
    }
    return false;
  }

  async getStorySettings(userId: string): Promise<StorySettings> {
    return structuredClone(this.storySettings.get(userId) ?? DEFAULT_STORY_SETTINGS);
  }

  async setStorySettings(userId: string, settings: StorySettings): Promise<void> {
    this.storySettings.set(userId, structuredClone(settings));
  }

  async selfConversation(userId: string): Promise<{ id: string; created: boolean }> {
    for (const c of this.convs.values()) if (c.kind === 'self' && c.members.includes(userId)) return { id: c.id, created: false };
    const id = crypto.randomUUID();
    this.convs.set(id, { id, members: [userId], kind: 'self', createdBy: userId, createdAt: Date.now() });
    this.msgs.set(id, []);
    this.seq.set(id, 0);
    return { id, created: true };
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
