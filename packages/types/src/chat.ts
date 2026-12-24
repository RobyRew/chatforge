import { z } from 'zod';

/**
 * Realtime chat wire protocol, shared by the API gateway and the web client.
 * Message bodies are opaque base64 `ciphertext` — the server never inspects them (MLS, CH-3).
 *
 * Hard caps on every attacker-controlled field (defence in depth alongside the gateway's
 * `maxPayload` + per-connection rate limit): a conversation id is a UUID (36 chars), and a single
 * MLS application message base64-encodes to well under 256 KB. A commit can be larger: with post-quantum keys, taking
 * someone out of a group of 200 devices is about 330 KB.
 */
export const MAX_CIPHERTEXT = 524_288; // 512 KB of base64
/**
 * The MLS cipher suite KeyPackages are published and claimed in (ADR-0047): X-Wing, AES-256-GCM, SHA-512, Ed25519. The
 * number is ts-mls's own until the IETF assigns one. Clients from before it name none, and the server takes that as 1.
 */
export const MLS_SUITE = 83;
/** A sealed signaling message (an SDP is a few KB). */
export const MAX_SIGNAL = 65_536;
const convId = z.string().min(1).max(64);

export const ClientFrameSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('sub'), conversationId: convId }),
  z.object({
    t: z.literal('send'),
    conversationId: convId,
    ciphertext: z.string().min(1).max(MAX_CIPHERTEXT),
    clientId: z.string().min(1).max(64),
    /**
     * Ids of blobs this message references. The server cannot read the ciphertext, so it cannot
     * discover the link itself — without it, deleting a message could never reclaim its attachment.
     * The ids are already server-known (it stored them), so this leaks nothing new; ownership and
     * conversation scope are re-checked before anything is linked.
     */
    blobIds: z.array(z.string().uuid()).max(10).optional(),
    /**
     * A control frame (a reaction, a vote, an edit…), not a message. In an only-admins-send group members may still
     * send these. The server cannot check it, so receiving clients drop content from non-admins there anyway.
     */
    control: z.boolean().optional(),
    /** Send without sound: the server sends recipients' push as silent, and their clients show it without a sound. */
    silent: z.boolean().optional(),
    /**
     * A change to the group's keys, which holds no content: it is stored without the disappearing-message timer, since a
     * member who was away longer than the timer could read nothing after it.
     */
    keys: z.boolean().optional(),
  }),
  z.object({ t: z.literal('delete'), conversationId: convId, seq: z.number().int().positive().max(2_000_000_000) }),
  z.object({ t: z.literal('typing'), conversationId: convId }),
  /**
   * Read up to `seq`. With `quiet` the server records it for this account's own unread count but tells no one else
   * (the "read receipts off" setting): the other members get no `read` frame and their receipt view stays where it was.
   */
  z.object({ t: z.literal('read'), conversationId: convId, seq: z.number().int().nonnegative().max(2_000_000_000), quiet: z.boolean().optional() }),
  /** This device has received (decrypted) everything up to `seq`: the delivery receipt, the second grey tick. */
  z.object({ t: z.literal('recv'), conversationId: convId, seq: z.number().int().positive().max(2_000_000_000) }),
  z.object({ t: z.literal('active'), away: z.boolean() }), // client-reported idle/away state
  /**
   * Call signaling (offer, answer, ICE candidates, hang-up) for one member of the conversation. Relayed to that
   * person's connections and never stored. `data` is sealed by the sender's MLS worker with a key exported from the
   * group's current epoch, so the server can neither read nor alter the SDP (which carries the DTLS fingerprints).
   */
  z.object({
    t: z.literal('signal'),
    conversationId: convId,
    to: z.string().min(1).max(128),
    data: z.string().min(1).max(MAX_SIGNAL),
    /** Set on a call offer: if the person has no connection open, the server sends an "Incoming call" push. */
    ring: z.boolean().optional(),
  }),
]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

export type PresenceState = 'online' | 'away' | 'offline';

/** What someone is listening to right now (ADR-0049). */
export interface Listening {
  title: string;
  artist: string;
  /** The song on open.spotify.com. */
  url?: string;
  /** The cover's id, for GET /api/integrations/cover/:id. */
  cover?: string;
  /** When the song would have begun, played without a stop (epoch ms), with its length: enough to draw its progress. */
  startedAt?: number;
  durationMs?: number;
}

export type ServerFrame =
  | { t: 'message'; conversationId: string; id: string; senderId: string; senderDevice?: string; seq: number; ciphertext: string; createdAt: number; expiresAt?: number }
  | { t: 'delivered'; conversationId: string; clientId: string; seq: number; expiresAt?: number }
  | { t: 'typing'; conversationId: string; userId: string }
  | { t: 'presence'; userId: string; online: boolean; state?: PresenceState; lastSeenAt?: number }
  // A song began, or stopped (null). Only to those who may see the person online.
  | { t: 'listening'; userId: string; song: Listening | null }
  | { t: 'read'; conversationId: string; userId: string; seq: number }
  // Delivery receipt: `userId` has received everything up to `seq`.
  | { t: 'recv'; conversationId: string; userId: string; seq: number }
  // Live profile/status update fanned out to a user's conversation peers (server-known metadata).
  | { t: 'profile'; userId: string; name?: string | null; username?: string | null; email?: string; image?: string | null; statusEmoji?: string | null; statusText?: string | null }
  // A message was deleted for everyone. Clients drop their local plaintext cache for that `seq`.
  | { t: 'deleted'; conversationId: string; seq: number; by: string }
  // Membership or title changed — the client refetches this conversation's metadata. Deliberately
  // carries no detail: the roster is server-known, but there is no reason to duplicate it on the wire.
  | { t: 'conversation'; conversationId: string }
  // Call signaling from another member (see the `signal` client frame); never stored.
  | { t: 'signal'; conversationId: string; from: string; data: string }
  // A send the server would not store, answered to the sender's own socket only.
  | { t: 'refused'; conversationId: string; clientId: string; reason: SendRefusal; retryAfter?: number }
  // My chat folders changed (in another tab or device): refetch them.
  | { t: 'folders' }
  // My devices changed (one was linked, approved, renamed or removed): refetch them.
  | { t: 'devices' }
  | { t: 'error'; message: string };

/**
 * Why a send was refused. `slow_mode`: a plain member sent again before the group's interval passed (`retryAfter` ms);
 * the client holds the message and sends it then. `admins_only`: announcement mode or a channel.
 */
export type SendRefusal = 'slow_mode' | 'admins_only';

/** ICE servers for calls, from the server's configuration (none by default: no third party sees call addresses). */
export interface IceConfig {
  iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  /** Seconds a credential in `iceServers` lives; a relayed call asks for a new one before then. */
  ttl?: number;
}

export interface ConversationPeer {
  id: string;
  email: string;
  name?: string | null;
  username?: string | null;
  image?: string | null;
  statusEmoji?: string | null;
  statusText?: string | null;
}

/**
 * Someone the user saved. One-sided, like a phone contact: the other person is not told and cannot
 * see it. `nickname` is the owner's private label for them; it is stored server-side in plaintext,
 * like profile names, so it is visible to the server (not to the contact or anyone else).
 */
export interface ContactDTO extends ConversationPeer {
  nickname: string | null;
  createdAt: number;
}

export interface ConversationSummary {
  id: string;
  /** Everyone except me. For a DM that's one person; for a group it's the rest of the members. */
  peers: ConversationPeer[];
  /** How far I have read (my own unread count; never shown to anyone else). */
  lastReadSeq: number;
  /** The newest `seq` stored in the conversation (0 when empty). Control frames (reactions, edits) count too. */
  lastSeq: number;
  /** When the newest message was stored, or null for an empty conversation. */
  lastMessageAt: number | null;
  createdAt: number;
  /** Per other member: the highest `seq` they have reported read (receipts they chose to share). */
  reads: Record<string, number>;
  /** Per other member: the highest `seq` their device has received. */
  delivered: Record<string, number>;
  /**
   * `self`: Saved messages, a conversation with only me in it. `story`: one person's stories — only its owner
   * (`createdBy`) posts, everything in it disappears after a day, and the other members are the audience.
   */
  kind: 'dm' | 'group' | 'self' | 'story';
  /** Groups only; DMs are labelled from the peer's profile. */
  title?: string | null;
  /** Groups only: the member allowed to add/remove others. */
  createdBy?: string | null;
  /** Disappearing messages: seconds a message lives after it is stored; null = off. */
  messageTtl?: number | null;
  /** My own view of this conversation (other members never see it). */
  settings?: MemberSettings;
  /** Groups only. */
  group?: GroupInfo;
}

export type GroupRole = 'owner' | 'admin' | 'member';

export interface GroupInfo {
  description: string | null;
  image: string | null;
  /** Only admins send messages (announcement mode). */
  onlyAdminsSend: boolean;
  /** Only admins change the title, description and picture. */
  onlyAdminsEdit: boolean;
  /** A channel: a broadcast from its admins to subscribers. */
  broadcast: boolean;
  /** Joining by link waits for an admin's approval. */
  joinApproval: boolean;
  /** Slow mode: seconds a plain member waits between messages; null = off. Admins are exempt. */
  slowModeSec: number | null;
  myRole: GroupRole;
  /** Roles of the other members that are not plain members (owner, admins). */
  roles: Record<string, GroupRole>;
  /** The active invite code, for admins only. */
  inviteCode?: string | null;
  /** People waiting to join by link, for admins only. */
  joinRequests?: ConversationPeer[];
}

export const MAX_GROUP_MEMBERS = 200;

/** How long a story stays up. */
export const STORY_TTL_SECONDS = 86_400;
/** At most this many people see one person's stories. */
export const MAX_STORY_VIEWERS = 200;

/**
 * Who sees my stories: everyone I saved, everyone I saved except `list`, or only `list`. The owner's client builds
 * the audience from this; the server only lets in people who are connected to the owner.
 */
export interface StorySettings {
  audience: 'contacts' | 'except' | 'only';
  list: string[];
}
export const DEFAULT_STORY_SETTINGS: StorySettings = { audience: 'contacts', list: [] };
export const StorySettingsSchema = z.object({
  audience: z.enum(['contacts', 'except', 'only']),
  list: z.array(z.string().min(1).max(128)).max(MAX_STORY_VIEWERS),
});

/**
 * Linked devices (ADR-0045). Every browser an account uses is a device with its own MLS keys; a new one waits until a
 * device already in use approves it with the code it shows. Requests prove the device with `x-cf-device: <id>.<secret>`
 * (WebSocket: the subprotocol `cf-device.<id>.<secret>`).
 */
export const DEVICE_HEADER = 'x-cf-device';
export const DEVICE_PROTOCOL_PREFIX = 'cf-device.';
export const MAX_DEVICES = 10;
/** How long a new device's link code works. */
export const LINK_CODE_TTL_MS = 10 * 60_000;

export interface DeviceDTO {
  id: string;
  name: string;
  approved: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  /** The device making the request. */
  current?: boolean;
  /** Its leaves in conversations from before linked devices carry the bare user id as MLS identity. */
  legacy?: boolean;
}

/** Allowed slow-mode intervals, in seconds. */
export const SLOW_MODE_OPTIONS = [10, 30, 60, 300, 900, 3600] as const;

/**
 * A chat folder: a tab over the chat list holding the chats that match its rules (Telegram's folders, WhatsApp's
 * lists). Conversation ids and names only — nothing the server does not already know.
 */
export const ChatFolderSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().trim().min(1).max(24),
  emoji: z.string().max(16).nullable().optional(),
  /** Chats always in the folder. */
  include: z.array(z.string().min(1).max(64)).max(200),
  /** Chats never in the folder, whatever the rules say. */
  exclude: z.array(z.string().min(1).max(64)).max(200),
  /** Chat types the folder takes in: people I saved, everyone else, groups, channels. */
  contacts: z.boolean().optional(),
  nonContacts: z.boolean().optional(),
  groups: z.boolean().optional(),
  channels: z.boolean().optional(),
  excludeMuted: z.boolean().optional(),
  excludeRead: z.boolean().optional(),
  excludeArchived: z.boolean().optional(),
});
export type ChatFolder = z.infer<typeof ChatFolderSchema>;
export const MAX_FOLDERS = 10;
export const ChatFoldersSchema = z.array(ChatFolderSchema).max(MAX_FOLDERS);

/** What a profile link (`/u/<handle>`) shows: the profile fields peers see, never the email. */
export interface PublicProfile {
  id: string;
  username: string;
  name: string | null;
  image: string | null;
  bio: string | null;
  statusEmoji: string | null;
  statusText: string | null;
}

/** What an invite link shows before joining. */
export interface InvitePreview {
  conversationId: string;
  title: string;
  description: string | null;
  image: string | null;
  memberCount: number;
  broadcast: boolean;
  joinApproval: boolean;
  alreadyMember: boolean;
}

export interface MemberSettings {
  /** Notifications off until this time (ms); a far-future value means "until I turn them back on". */
  mutedUntil: number | null;
  archived: boolean;
  /** Pinned to the top of the list (at most MAX_PINNED_CHATS). */
  pinned: boolean;
  markedUnread: boolean;
  /** False while this DM is a message request I have not accepted. */
  accepted: boolean;
}

export const MAX_PINNED_CHATS = 5;

/** Allowed disappearing-message timers, in seconds. */
export const MESSAGE_TTLS = [300, 3600, 28_800, 86_400, 604_800, 2_419_200] as const;

export type PresenceVisibility = 'everyone' | 'contacts' | 'nobody';
export type GroupAddPolicy = 'everyone' | 'contacts';

/** Account-wide chat privacy, enforced by the server (receipts and typing also by the client). */
export interface PrivacySettings {
  presenceVisibility: PresenceVisibility;
  groupAddPolicy: GroupAddPolicy;
  readReceipts: boolean;
  typingIndicators: boolean;
}

export const DEFAULT_PRIVACY: PrivacySettings = { presenceVisibility: 'everyone', groupAddPolicy: 'everyone', readReceipts: true, typingIndicators: true };

export interface BlockedUserDTO extends ConversationPeer {
  blockedAt: number;
}

export type ReportReason = 'spam' | 'harassment' | 'abuse' | 'impersonation' | 'illegal' | 'other';
export const REPORT_REASONS: ReportReason[] = ['spam', 'harassment', 'abuse', 'impersonation', 'illegal', 'other'];

/** Messages a reporter's own device decrypted and chose to attach. */
export interface ReportEvidence {
  senderId: string;
  text: string;
  ts: number;
}

export interface ReportDTO {
  id: string;
  reporter: ConversationPeer;
  reported: ConversationPeer | null;
  conversationId: string | null;
  reason: ReportReason;
  details: string | null;
  evidence: ReportEvidence[];
  status: 'open' | 'resolved' | 'dismissed';
  resolvedBy: string | null;
  resolvedAt: number | null;
  resolutionNote: string | null;
  createdAt: number;
}

export interface ChatMessageDTO {
  id: string;
  conversationId: string;
  senderId: string;
  /** The device that sent it (absent for messages from before linked devices). */
  senderDevice?: string;
  seq: number;
  /** Empty string when the message was deleted — the row survives so `seq` ordering is preserved. */
  ciphertext: string;
  createdAt: number;
  /** When the sender deleted it for everyone. */
  deletedAt?: number;
  /** Disappearing messages: when the server blanks it. Clients remove their decrypted copy then too. */
  expiresAt?: number;
}

/** A relayed MLS Welcome addressed to a recipient (CH-3). `welcome` is opaque base64 `mls_welcome`. */
export interface WelcomeDTO {
  id: string;
  conversationId: string;
  senderId: string;
  welcome: string;
  createdAt: number;
}
