/**
 * Typed, same-origin client for the ChatForge API (`/api/*`). Cookies are sent with every request
 * so the Logto session cookie authenticates the admin endpoints. Errors surface the server's
 * `{ error }` message. The web treats permissions as opaque strings (the API is the source of truth).
 */
import { DEVICE_HEADER, MLS_SUITE, type DeviceDTO } from '@chatforge/types';
import type { BlockedUserDTO, ChatFolder, ChatMessageDTO, StorySettings, ContactDTO, ConversationSummary, IceConfig, InvitePreview, Listening, PublicProfile, PrivacySettings, ReportDTO, ReportEvidence, ReportReason, WelcomeDTO } from '@chatforge/types';

/** Group permissions an admin changes. `slowModeSec`: one of SLOW_MODE_OPTIONS, or null for off. */
export interface GroupPermissions {
  onlyAdminsSend?: boolean;
  onlyAdminsEdit?: boolean;
  joinApproval?: boolean;
  slowModeSec?: number | null;
}

/** Same-origin by default; only set VITE_API_URL when the SPA is served from another host. */
export const API_BASE: string = import.meta.env.VITE_API_URL ?? '';
const BASE = API_BASE;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function toError(res: Response): Promise<ApiError> {
  let message = res.statusText;
  try {
    const body = (await res.json()) as { error?: string };
    if (body?.error) message = body.error;
  } catch {
    /* non-JSON */
  }
  return new ApiError(message, res.status);
}

/** This browser's linked-device token (`<id>.<secret>`, ADR-0045), sent with every chat request once known. */
let deviceToken: string | null = null;
export function setDeviceToken(token: string | null): void {
  deviceToken = token;
}
export function getDeviceToken(): string | null {
  return deviceToken;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...((init?.headers as Record<string, string> | undefined) ?? {}) };
  if (deviceToken && path.startsWith('/api/chat')) headers[DEVICE_HEADER] = deviceToken;
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers,
  });
  if (!res.ok) throw await toError(res);
  return (await res.json()) as T;
}

const get = <T>(path: string): Promise<T> => request<T>(path);
const post = <T>(path: string, body?: unknown): Promise<T> =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const del = <T>(path: string): Promise<T> => request<T>(path, { method: 'DELETE' });
const patch = <T>(path: string, body: unknown): Promise<T> => request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
const put = <T>(path: string, body: unknown): Promise<T> => request<T>(path, { method: 'PUT', body: JSON.stringify(body) });

// ── Shapes (mirror the API DTOs; permissions/roles are dynamic strings) ──
export type GrantEffect = 'allow' | 'deny';
export interface Me {
  id: string;
  email: string;
  name: string;
  username: string | null;
  role: string;
  status: 'active' | 'suspended';
  mustChangePassword: boolean;
  permissions: string[];
}
export interface Profile {
  name: string;
  username: string | null;
  image: string | null;
  bio: string | null;
  about: string | null;
  statusEmoji: string | null;
  statusText: string | null;
}
export interface VaultItem {
  id: string;
  label: string;
  sourcePlatform: string | null;
  messageCount: number;
  linkedConversationId: string | null;
  createdAt: number;
}
export interface VaultItemFull extends VaultItem {
  ciphertext: string;
  salt: string | null;
}
export interface Integrations {
  spotify: { available: boolean; connected: boolean };
  /** The person's own now service, by its host. */
  now: { host: string | null };
  song: Listening | null;
}
export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: string;
  status: 'active' | 'suspended';
  mustChangePassword: boolean;
  createdAt: number;
}
export interface RoleDef {
  name: string;
  label: string;
  description: string;
  permissions: string[];
  isSystem: boolean;
}
export interface Grant {
  permission: string;
  effect: GrantEffect;
}
export interface AuditEntry {
  id: string;
  ts: number;
  actorId: string | null;
  action: string;
  detail: string | null;
}
export interface UserDetail {
  user: AdminUser;
  role: RoleDef | null;
  grants: Grant[];
  effectivePermissions: string[];
}

export const api = {
  me: (): Promise<Me> => get<{ user: Me }>('/api/me').then((r) => r.user),
  getProfile: (): Promise<Profile | null> => get<{ profile: Profile | null }>('/api/me/profile').then((r) => r.profile),
  updateProfile: (input: Partial<Omit<Profile, 'name'>> & { name?: string }): Promise<{ user: { id: string; email: string; name: string; username: string | null } }> =>
    post('/api/me/profile', input),
  vaultSalt: (): Promise<string | null> => get<{ salt: string | null }>('/api/me/vault-salt').then((r) => r.salt),
  ensureVaultSalt: (): Promise<string> => post<{ salt: string }>('/api/me/vault-salt').then((r) => r.salt),

  admin: {
    listUsers: (search?: string): Promise<AdminUser[]> =>
      get<{ users: AdminUser[] }>(`/api/admin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`).then((r) => r.users),
    getUser: (id: string): Promise<UserDetail> => get<UserDetail>(`/api/admin/users/${id}`),
    createUser: (input: { email: string; password: string; name?: string; role?: string; mustChangePassword?: boolean }): Promise<{ user: AdminUser }> =>
      post('/api/admin/users', input),
    setRole: (id: string, role: string): Promise<{ user: AdminUser }> => post(`/api/admin/users/${id}/role`, { role }),
    setStatus: (id: string, status: 'active' | 'suspended'): Promise<{ user: AdminUser }> =>
      post(`/api/admin/users/${id}/status`, { status }),
    listGrants: (id: string): Promise<Grant[]> => get<{ grants: Grant[] }>(`/api/admin/users/${id}/grants`).then((r) => r.grants),
    setGrant: (id: string, permission: string, effect: GrantEffect): Promise<{ grants: Grant[] }> =>
      post(`/api/admin/users/${id}/grants`, { permission, effect }),
    removeGrant: (id: string, permission: string): Promise<{ grants: Grant[] }> =>
      del(`/api/admin/users/${id}/grants/${permission}`),

    listRoles: (): Promise<RoleDef[]> => get<{ roles: RoleDef[] }>('/api/admin/roles').then((r) => r.roles),
    listPermissions: (): Promise<string[]> => get<{ permissions: string[] }>('/api/admin/permissions').then((r) => r.permissions),
    createRole: (input: { name: string; label?: string; description?: string; permissions: string[] }): Promise<{ role: RoleDef }> =>
      post('/api/admin/roles', input),
    updateRole: (name: string, input: { label?: string; description?: string; permissions?: string[] }): Promise<{ role: RoleDef }> =>
      post(`/api/admin/roles/${name}`, input),
    deleteRole: (name: string): Promise<{ ok: boolean }> => del(`/api/admin/roles/${name}`),

    listFlags: (): Promise<Record<string, boolean>> => get<{ flags: Record<string, boolean> }>('/api/admin/flags').then((r) => r.flags),
    setFlag: (flag: string, enabled: boolean): Promise<{ flag: string; enabled: boolean }> =>
      post(`/api/admin/flags/${flag}`, { enabled }),

    listAudit: (limit = 100): Promise<AuditEntry[]> =>
      get<{ audit: AuditEntry[] }>(`/api/admin/audit?limit=${limit}`).then((r) => r.audit),

    listReports: (status?: 'open' | 'resolved' | 'dismissed'): Promise<ReportDTO[]> =>
      get<{ reports: ReportDTO[] }>(`/api/admin/reports${status ? `?status=${status}` : ''}`).then((r) => r.reports),
    resolveReport: (id: string, status: 'resolved' | 'dismissed', note?: string): Promise<{ ok: boolean }> => post(`/api/admin/reports/${id}`, { status, ...(note ? { note } : {}) }),
  },

  chat: {
    listConversations: (): Promise<ConversationSummary[]> =>
      get<{ conversations: ConversationSummary[] }>('/api/chat/conversations').then((r) => r.conversations),
    createDm: (target: { userId?: string; email?: string; username?: string }): Promise<{ conversationId: string; created: boolean }> =>
      post('/api/chat/conversations', target),
    /** Someone's public profile by handle (what `/u/<handle>` shows). */
    profile: (handle: string): Promise<PublicProfile> => get<{ profile: PublicProfile }>(`/api/chat/users/${encodeURIComponent(handle)}`).then((r) => r.profile),
    /** My Saved messages conversation, created on first use. */
    openSelf: (): Promise<{ conversationId: string; created: boolean }> => post('/api/chat/self'),
    /** Oldest first. With `afterSeq`: the oldest `limit` messages after it; without: the newest `limit`. */
    listMessages: (conversationId: string, opts: { afterSeq?: number; limit?: number } = {}): Promise<ChatMessageDTO[]> => {
      const q = new URLSearchParams({ limit: String(opts.limit ?? 100) });
      if (opts.afterSeq !== undefined) q.set('afterSeq', String(opts.afterSeq));
      return get<{ messages: ChatMessageDTO[] }>(`/api/chat/conversations/${conversationId}/messages?${q}`).then((r) => r.messages);
    },

    // KeyPackages are published, counted and claimed in the post-quantum suite only (ADR-0047).
    keyPackageCount: (): Promise<number> => get<{ count: number }>(`/api/chat/keypackages?suite=${MLS_SUITE}`).then((r) => r.count),
    /**
     * Withdraw my unclaimed KeyPackages (their private halves are about to be deleted with this browser's data), or
     * only those of one suite.
     */
    withdrawKeyPackages: (suite?: number): Promise<number> => del<{ withdrawn: number }>(`/api/chat/keypackages${suite ? `?suite=${suite}` : ''}`).then((r) => r.withdrawn),
    publishKeyPackages: (keyPackages: string[]): Promise<{ published: number }> => post('/api/chat/keypackages', { keyPackages, suite: MLS_SUITE }),
    /** One KeyPackage per device of a person (`deviceId` null: someone who has no devices yet). */
    claimDevices: (
      target: { userId?: string; email?: string; username?: string },
      deviceIds?: string[],
    ): Promise<{ userId: string; packages: Array<{ deviceId: string | null; keyPackage: string }> }> =>
      post('/api/chat/keypackages/claim-devices', { ...target, suite: MLS_SUITE, ...(deviceIds ? { deviceIds } : {}) }),

    registerDevice: (input: { name?: string; hasConversations?: boolean }): Promise<{ device: { id: string; approved: boolean; name?: string }; secret?: string; code?: string; codeExpiresAt?: number }> =>
      post('/api/chat/devices', input),
    listDevices: (): Promise<DeviceDTO[]> => get<{ devices: DeviceDTO[] }>('/api/chat/devices').then((r) => r.devices),
    approveDevice: (code: string): Promise<{ deviceId: string }> => post('/api/chat/devices/approve', { code }),
    renameDevice: (deviceId: string, name: string): Promise<{ ok: boolean }> => patch(`/api/chat/devices/${deviceId}`, { name }),
    removeDevice: (deviceId: string): Promise<{ ok: boolean }> => del(`/api/chat/devices/${deviceId}`),
    lockDeviceAdd: (conversationId: string, deviceId: string): Promise<{ ok: boolean }> => post(`/api/chat/conversations/${conversationId}/device-adds/${deviceId}`),
    releaseDeviceAdd: (conversationId: string, deviceId: string): Promise<{ ok: boolean }> => del(`/api/chat/conversations/${conversationId}/device-adds/${deviceId}`),

    createGroup: (title: string, members: string[], opts: { broadcast?: boolean; description?: string } = {}): Promise<{ conversationId: string; memberIds: string[] }> =>
      post('/api/chat/groups', { title, members, ...opts }),
    addMember: (conversationId: string, handle: string): Promise<{ userId: string }> =>
      post(`/api/chat/conversations/${conversationId}/members`, { handle }),
    /** Add someone who asked to join by link (admins). */
    addRequested: (conversationId: string, userId: string): Promise<{ userId: string }> => post(`/api/chat/conversations/${conversationId}/members`, { userId }),
    updateGroup: (conversationId: string, info: { title?: string; description?: string | null; image?: string | null }): Promise<{ ok: boolean }> =>
      patch(`/api/chat/conversations/${conversationId}`, info),
    setGroupPermissions: (conversationId: string, p: GroupPermissions): Promise<{ ok: boolean }> =>
      patch(`/api/chat/conversations/${conversationId}/permissions`, p),
    setRole: (conversationId: string, userId: string, role: 'admin' | 'member'): Promise<{ ok: boolean }> =>
      post(`/api/chat/conversations/${conversationId}/members/${encodeURIComponent(userId)}/role`, { role }),
    transferOwnership: (conversationId: string, userId: string): Promise<{ ok: boolean }> => post(`/api/chat/conversations/${conversationId}/owner`, { userId }),
    createInvite: (conversationId: string): Promise<{ code: string }> => post(`/api/chat/conversations/${conversationId}/invite`),
    revokeInvite: (conversationId: string): Promise<{ ok: boolean }> => del(`/api/chat/conversations/${conversationId}/invite`),
    invitePreview: (code: string): Promise<InvitePreview> => get<{ invite: InvitePreview }>(`/api/chat/invites/${encodeURIComponent(code)}`).then((r) => r.invite),
    joinInvite: (code: string): Promise<{ conversationId: string; joined?: boolean; requested?: boolean; approval?: boolean }> => post(`/api/chat/invites/${encodeURIComponent(code)}/join`),
    declineJoin: (conversationId: string, userId: string): Promise<{ ok: boolean }> => del(`/api/chat/conversations/${conversationId}/join-requests/${encodeURIComponent(userId)}`),
    removeMember: (conversationId: string, userId: string): Promise<{ ok: boolean }> =>
      del(`/api/chat/conversations/${conversationId}/members/${userId}`),

    listWelcomes: (): Promise<WelcomeDTO[]> => get<{ welcomes: WelcomeDTO[] }>('/api/chat/welcomes').then((r) => r.welcomes),
    relayWelcome: (conversationId: string, recipientId: string, welcome: string, recipientDeviceId?: string | null): Promise<{ id: string }> =>
      post('/api/chat/welcomes', { conversationId, recipientId, welcome, ...(recipientDeviceId ? { recipientDeviceId } : {}) }),
    ackWelcome: (id: string): Promise<{ ok: boolean }> => del(`/api/chat/welcomes/${id}`),

    listContacts: (): Promise<ContactDTO[]> => get<{ contacts: ContactDTO[] }>('/api/chat/contacts').then((r) => r.contacts),
    /** Save by email or @username. Omit `nickname` to keep the current one; `null` clears it. */
    saveContact: (handle: string, nickname?: string | null): Promise<ContactDTO> =>
      post<{ contact: ContactDTO }>('/api/chat/contacts', nickname === undefined ? { handle } : { handle, nickname }).then((r) => r.contact),
    removeContact: (userId: string): Promise<{ ok: boolean }> => del(`/api/chat/contacts/${encodeURIComponent(userId)}`),

    /** My own view of a conversation. `mutedUntil`: a time in ms, 'forever', or null to unmute. */
    updateSettings: (
      conversationId: string,
      settings: { mutedUntil?: number | 'forever' | null; archived?: boolean; pinned?: boolean; markedUnread?: boolean; accepted?: boolean },
    ): Promise<{ ok: boolean }> => patch(`/api/chat/conversations/${conversationId}/settings`, settings),
    /** Disappearing messages for everyone in the conversation (seconds, or null for off). */
    setTtl: (conversationId: string, seconds: number | null): Promise<{ seconds: number | null }> => put(`/api/chat/conversations/${conversationId}/ttl`, { seconds }),

    listBlocked: (): Promise<BlockedUserDTO[]> => get<{ blocked: BlockedUserDTO[] }>('/api/chat/blocks').then((r) => r.blocked),
    block: (userId: string): Promise<{ ok: boolean }> => post('/api/chat/blocks', { userId }),
    unblock: (userId: string): Promise<{ ok: boolean }> => del(`/api/chat/blocks/${encodeURIComponent(userId)}`),

    /** My story conversation (made the first time). */
    storyChannel: (): Promise<{ conversationId: string; created: boolean }> => post('/api/chat/stories'),
    addStoryViewer: (userId: string): Promise<{ conversationId: string; userId: string }> => post('/api/chat/stories/viewers', { userId }),
    removeStoryViewer: (userId: string): Promise<{ ok: boolean }> => del(`/api/chat/stories/viewers/${encodeURIComponent(userId)}`),
    getStorySettings: (): Promise<StorySettings> => get<{ settings: StorySettings }>('/api/chat/stories/settings').then((r) => r.settings),
    setStorySettings: (s: StorySettings): Promise<StorySettings> => put<{ settings: StorySettings }>('/api/chat/stories/settings', s).then((r) => r.settings),

    getFolders: (): Promise<ChatFolder[]> => get<{ folders: ChatFolder[] }>('/api/chat/folders').then((r) => r.folders),
    setFolders: (folders: ChatFolder[]): Promise<ChatFolder[]> => put<{ folders: ChatFolder[] }>('/api/chat/folders', { folders }).then((r) => r.folders),

    getPrivacy: (): Promise<PrivacySettings> => get<{ privacy: PrivacySettings }>('/api/chat/privacy').then((r) => r.privacy),
    setPrivacy: (p: Partial<PrivacySettings>): Promise<PrivacySettings> => patch<{ privacy: PrivacySettings }>('/api/chat/privacy', p).then((r) => r.privacy),

    /** ICE servers for calls (what the server is configured with; may be none). */
    ice: (): Promise<IceConfig> => get<IceConfig>('/api/chat/ice'),

    report: (input: { conversationId?: string; userId?: string; reason: ReportReason; details?: string; evidence?: ReportEvidence[]; block?: boolean }): Promise<{ id: string }> =>
      post('/api/chat/reports', input),
  },

  push: {
    key: (): Promise<string | null> => get<{ key: string | null }>('/api/push/key').then((r) => r.key),
    subscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<{ ok: boolean }> => post('/api/push/subscribe', sub),
    unsubscribe: (endpoint: string): Promise<{ ok: boolean }> => request('/api/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint }), headers: { 'Content-Type': 'application/json' } }),
  },

  integrations: (): Promise<Integrations> => get<Integrations>('/api/integrations'),
  disconnectSpotify: (): Promise<{ ok: boolean }> => del('/api/integrations/spotify'),
  linkNow: (address: string): Promise<Pick<Integrations, 'now' | 'song'>> => put('/api/integrations/now', { address }),
  unlinkNow: (): Promise<{ ok: boolean }> => del('/api/integrations/now'),

  blobs: {
    /**
     * Upload a profile picture (plaintext — avatars are profile data, not chat content) and get the
     * URL to store on the profile. Chat attachments go through `lib/attachments.ts` instead: they
     * are encrypted in the browser first.
     */
    uploadAvatar: async (file: File): Promise<{ id: string; url: string }> => {
      const res = await fetch(`${BASE}/api/blobs/avatar`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      if (!res.ok) throw await toError(res);
      return (await res.json()) as { id: string; url: string };
    },
    remove: (id: string): Promise<{ ok: boolean }> => del(`/api/blobs/${id}`),
  },

  vault: {
    list: (): Promise<VaultItem[]> => get<{ items: VaultItem[] }>('/api/vault').then((r) => r.items),
    get: (id: string): Promise<VaultItemFull> => get<{ item: VaultItemFull }>(`/api/vault/${id}`).then((r) => r.item),
    save: (input: { label: string; sourcePlatform: string | null; messageCount: number; ciphertext: string }): Promise<{ id: string }> =>
      post('/api/vault', input),
    link: (id: string, conversationId: string | null): Promise<{ id: string; linkedConversationId: string | null }> =>
      post(`/api/vault/${id}/link`, { conversationId }),
    remove: (id: string): Promise<{ ok: boolean }> => del(`/api/vault/${id}`),
  },
};
