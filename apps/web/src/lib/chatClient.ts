import { DEFAULT_PRIVACY, DEFAULT_STORY_SETTINGS, MLS_SUITE, STORY_TTL_SECONDS, type ChatFolder, type ChatMessageDTO, type DeviceDTO, type StorySettings, type ClientFrame, type ConversationPeer, type ConversationSummary, type Listening, type PresenceState, type PrivacySettings, type ReportEvidence, type ReportReason, type ServerFrame } from '@chatforge/types';
import { ApiError, api, getDeviceToken, setDeviceToken, type GroupPermissions } from './api';
import { attachmentUrl, encryptAndUpload, forgetAttachmentUrl, reuploadAttachment, type AttachmentExtras, type AttachmentRef } from './attachments';
import {
  allOutbox,
  deleteChatDb,
  deleteMessage as dbDeleteMessage,
  deleteOutbox,
  getConvState,
  getCursor,
  getMessages,
  allScheduled,
  clearKeyMaterial,
  getDeviceRecord,
  hasGroupState,
  putDeviceRecord,
  deleteScheduled,
  migrateLegacyChatDb,
  onChatDbOutdated,
  putScheduled,
  pickBody,
  purgeLegacyChatDb,
  putConvState,
  putMessage,
  putOutbox,
  setChatDbUser,
  setCursor,
  type MessageBody,
  type OutboxEntry,
  type ServiceNotice,
  type StoredConvState,
  type StoredMessage,
  type StoredScheduled,
} from './chatDb';
import {
  encodeContent,
  encodeEdit,
  encodeEvent,
  encodeLocUpdate,
  encodePin,
  encodePollClose,
  encodeReaction,
  encodeTimer,
  encodeViewed,
  encodeVote,
  isContent,
  parsePayload,
  type CallSpec,
  type ContactSpec,
  type ContentInput,
  type GroupEventName,
  type PollSpec,
  type ReplyRef,
} from './chatPayload';
import { chatWorker } from './chatWorkerClient';
import { mentionedHandles, plainText } from './markdown';
import { compressPhoto, formatDuration, mediaExtras } from './media';
import { notify } from './notifications';
import { addSticker, stickerFile, type Sticker } from './stickers';

export interface Reaction {
  emoji: string;
  by: string[];
}

/** A message as shown in the UI (decrypted plaintext; `seq` is null until the server confirms). */
export interface UiMessage extends MessageBody {
  id: string;
  conversationId: string;
  senderId: string;
  ts: number;
  seq: number | null;
  pending: boolean;
  mine: boolean;
  /** Set on an outgoing message while its file is still encrypting/uploading. */
  uploading?: boolean;
  /** Deleted for everyone — rendered as a tombstone; the plaintext is gone from this device. */
  deleted?: boolean;
  /** An outgoing message the server never accepted; the bubble offers Retry and Delete. */
  failed?: boolean;
}

export interface ConvLocal {
  pins: number[];
  draft?: string;
}

export interface ChatState {
  ready: boolean;
  error?: string;
  conversations: ConversationSummary[];
  messages: Record<string, UiMessage[]>;
  presence: Record<string, { online: boolean; state?: PresenceState; lastSeenAt?: number }>;
  /** What people are listening to right now, by user id. */
  listening: Record<string, Listening>;
  profiles: Record<string, Partial<ConversationPeer>>; // live overlay over conversation.peers
  /** Per conversation, who is typing and until when (ms). */
  typing: Record<string, Record<string, number>>;
  /** Per conversation and other member, the highest seq they shared as read. */
  reads: Record<string, Record<string, number>>;
  /** Per conversation and other member, the highest seq their device received. */
  delivered: Record<string, Record<string, number>>;
  /** Per conversation, how far I have read. */
  myRead: Record<string, number>;
  /** Per conversation, what this device keeps for it (pins, draft). */
  local: Record<string, ConvLocal>;
  /** People I blocked. */
  blocked: string[];
  /** My account-wide chat privacy (the server enforces it too). */
  privacy: PrivacySettings;
  /** My chat folders, in tab order. */
  folders: ChatFolder[];
  /** Messages waiting to be sent later from this browser, soonest first. */
  scheduled: StoredScheduled[];
  /** Story conversations (mine and those of people who share theirs with me); never in `conversations`. */
  stories: ConversationSummary[];
  /** Who sees my stories. */
  storySettings: StorySettings;
  /**
   * This browser as one of my linked devices (ADR-0045). While `approved` is false it waits for a device I already
   * use to enter `code`.
   */
  device: { id: string; approved: boolean; code?: string; codeExpiresAt?: number } | null;
  /** Bumped when my device list changes, so Settings refetches it. */
  devicesVersion: number;
  /** Conversations whose encryption is still the one from before post-quantum keys (ADR-0047), until everyone moved. */
  classical: string[];
  /** Chat is running in another tab of this browser for this account; this tab stays idle until "Use here". */
  otherTab: boolean;
}

/** A member's role in a group (owner, admin, member); `member` for DMs and anyone unknown. */
export function roleOf(c: ConversationSummary | undefined, userId: string, myId: string | null): 'owner' | 'admin' | 'member' {
  if (!c?.group) return 'member';
  if (userId === myId) return c.group.myRole;
  return c.group.roles[userId] ?? 'member';
}

/** Whether I may manage a group (add, remove, edit when restricted, invite links). */
export function canManageGroup(c: ConversationSummary | undefined): boolean {
  return c?.group?.myRole === 'owner' || c?.group?.myRole === 'admin';
}

/** Whether I may send messages here (announcement mode keeps plain members to reactions and votes). */
export function canSend(c: ConversationSummary | undefined): boolean {
  return !c?.group?.onlyAdminsSend || canManageGroup(c);
}

/**
 * Slow mode: how long (ms) before I may send my next message here; 0 when I may now. Measured from my newest message
 * on this device; the server holds the real clock and refuses (then retries) a send that comes too early.
 */
export function slowModeWait(state: ChatState, c: ConversationSummary | undefined, now = Date.now()): number {
  const sec = c?.group?.slowModeSec;
  if (!sec || canManageGroup(c)) return 0;
  const list = state.messages[c.id] ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]!;
    if (!m.mine || m.service || m.failed) continue;
    return Math.max(0, m.ts + sec * 1000 - now);
  }
  return 0;
}

/** One person's stories that are still up, as the stories bar and viewer show them. */
export interface StoryReel {
  conversation: ConversationSummary;
  ownerId: string;
  mine: boolean;
  items: UiMessage[];
  /** Someone else's, with a story I have not viewed yet. */
  unseen: boolean;
  latest: number;
}

/** Story reels: mine first (even when empty, to post), then unseen ones, then the most recent. */
export function storyReels(state: ChatState, myId: string | null, now = Date.now()): StoryReel[] {
  const out: StoryReel[] = [];
  for (const c of state.stories) {
    const ownerId = c.createdBy ?? '';
    const mine = !!myId && ownerId === myId;
    const items = (state.messages[c.id] ?? []).filter(
      (m) => !m.service && !m.deleted && !m.failed && (m.text || m.attachment) && (m.expiresAt ?? m.ts + STORY_TTL_SECONDS * 1000) > now,
    );
    if (!items.length && !mine) continue;
    const read = state.myRead[c.id] ?? 0;
    out.push({ conversation: c, ownerId, mine, items, unseen: !mine && items.some((m) => m.seq !== null && m.seq > read), latest: items.at(-1)?.ts ?? 0 });
  }
  return out.sort((a, b) => Number(b.mine) - Number(a.mine) || Number(b.unseen) - Number(a.unseen) || b.latest - a.latest);
}

/** Whether a conversation belongs in a folder, given the ids of the people I saved. */
export function inFolder(state: ChatState, folder: ChatFolder, c: ConversationSummary, contactIds: ReadonlySet<string>): boolean {
  if (folder.exclude.includes(c.id)) return false;
  if (folder.include.includes(c.id)) return true;
  if (c.settings?.accepted === false) return false;
  const typeMatch =
    c.kind === 'group' ? (c.group?.broadcast ? !!folder.channels : !!folder.groups) : c.kind === 'dm' ? (contactIds.has(c.peers[0]?.id ?? '') ? !!folder.contacts : !!folder.nonContacts) : false;
  if (!typeMatch) return false;
  if (folder.excludeMuted && isMuted(c)) return false;
  if (folder.excludeArchived && c.settings?.archived) return false;
  if (folder.excludeRead && unreadCount(state, c.id) === 0 && !c.settings?.markedUnread) return false;
  return true;
}

/** Whether notifications for a conversation are off right now. */
export function isMuted(c: ConversationSummary | undefined): boolean {
  return !!c?.settings?.mutedUntil && c.settings.mutedUntil > Date.now();
}

/** "5 minutes", "1 day", "4 weeks" — for timer labels and notices. */
export function ttlLabel(seconds: number): string {
  const units: Array<[number, string]> = [
    [604_800, 'week'],
    [86_400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ];
  for (const [n, name] of units) if (seconds % n === 0 && seconds >= n) return `${seconds / n} ${name}${seconds / n === 1 ? '' : 's'}`;
  return `${seconds} seconds`;
}

const KEY_PACKAGE_TARGET = 5;
/** The MLS suite KeyPackages had before post-quantum ones (ADR-0047). */
const CLASSICAL_SUITE = 1;
/** How long (up to twice as long) a device leaves it to another to make the new group once every offer is in. */
const UPGRADE_WAIT_MS = 10_000;
const noKeys = (who: string): string =>
  `${who} hasn't opened Chat since post-quantum encryption was added, so there are no keys to encrypt to yet. Ask them to open the Chat page once, then try again.`;
/** Messages per history request when catching up (the API allows up to 200). */
const PAGE = 100;
/** No `delivered` for the frame on the wire by then: look for it on the server, then send it again. */
const SEND_TIMEOUT_MS = 15_000;
/** A message (or reaction) that has not gone through after this many sends is given up on. Commits never are. */
const MAX_SEND_ATTEMPTS = 5;
/** How long removing a group member waits for the server to store its commit before the roster changes. */
const COMMIT_WAIT_MS = 20_000;
/** A `typing` frame shows the indicator this long. */
const TYPING_MS = 3_500;
/** Pinned messages kept per conversation; the oldest pin drops out beyond this. */
const MAX_PINS = 20;
/** Earlier versions kept per edited message. */
const MAX_EDITS = 20;
/** How long the sender may edit a message, as in Signal. */
export const EDIT_WINDOW_MS = 24 * 3_600_000;

/** The newest message a catch-up decrypted, so it notifies once instead of once per message. */
interface Latest {
  title: string;
  body: string;
  silent?: boolean;
}

/** What kind of thing a view-once attachment is, for the label that replaces it. */
export function onceKind(mime: string): 'photo' | 'video' | 'file' {
  return mime.startsWith('image/') ? 'photo' : mime.startsWith('video/') ? 'video' : 'file';
}

/** Short text for a reply quote, a pin notice or a notification. */
export function excerpt(m: Pick<MessageBody, 'text' | 'attachment' | 'poll' | 'location' | 'contact' | 'once' | 'viewed' | 'call' | 'sticker'>, max = 80): string {
  const t = plainText(m.text).replace(/\s+/g, ' ').trim();
  let s: string;
  if (m.call) s = `${m.call.video ? '🎥' : '📞'} ${m.call.status === 'missed' || m.call.status === 'cancelled' ? 'Missed' : m.call.status === 'declined' ? 'Declined' : m.call.status === 'failed' ? 'Failed' : ''} ${m.call.video ? 'video' : 'voice'} call${m.call.dur ? ` · ${formatDuration(m.call.dur)}` : ''}`.replace(/\s+/g, ' ');
  else if (m.poll) s = `📊 ${m.poll.q}`;
  else if (m.location) s = m.location.live ? '📍 Live location' : '📍 Location';
  else if (m.contact) s = `👤 ${m.contact.name ?? m.contact.handle}`;
  else if (m.once || m.viewed) s = `${(m.viewed?.kind ?? onceKind(m.attachment?.mime ?? '')) === 'video' ? '🎥 Video' : '📷 Photo'} · view once`;
  else if (m.sticker) s = '✨ Sticker';
  else if (m.attachment?.voice) s = `🎤 Voice message${m.attachment.dur ? ` (${formatDuration(m.attachment.dur)})` : ''}`;
  else s = t || (m.attachment ? (m.attachment.mime.startsWith('image/') ? '📷 Photo' : m.attachment.mime.startsWith('video/') ? '🎥 Video' : `${m.attachment.mime.startsWith('audio/') ? '🎵' : '📎'} ${m.attachment.name}`) : '');
  if (t && (m.attachment || m.location) && !m.poll && !m.once) s = t;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A file to send and how: compressed as a photo (the default for images) or untouched as a document. */
export interface SendFileOptions {
  caption?: string;
  replyTo?: ReplyRef;
  /** Send untouched, shown as a document even if it is an image. */
  asFile?: boolean;
  once?: boolean;
  /** A voice note recorded here: its length and waveform. */
  voice?: { dur: number; wave: number[] };
  /** A sticker: sent as it is (already sized and transparent), shown large without a bubble. */
  sticker?: boolean;
}

/** Whether a chat's stored messages have been read yet; until then "empty" is not known. */
export function isLoaded(state: ChatState, conversationId: string): boolean {
  return state.ready || !!state.messages[conversationId];
}

/** Unread messages from others in a conversation, from this device's cache. */
export function unreadCount(state: ChatState, conversationId: string): number {
  const read = state.myRead[conversationId] ?? 0;
  let n = 0;
  for (const m of state.messages[conversationId] ?? []) if (!m.mine && m.seq !== null && m.seq > read && !m.deleted && !m.service) n += 1;
  return n;
}

/** The first unread message from someone else, for the "New messages" divider. */
export function firstUnreadSeq(state: ChatState, conversationId: string): number | null {
  const read = state.myRead[conversationId] ?? 0;
  for (const m of state.messages[conversationId] ?? []) if (!m.mine && m.seq !== null && m.seq > read && !m.deleted && !m.service) return m.seq;
  return null;
}

/** Who is typing in a conversation right now. */
export function typingUsers(state: ChatState, conversationId: string): string[] {
  const now = Date.now();
  return Object.entries(state.typing[conversationId] ?? {})
    .filter(([, until]) => until > now)
    .map(([id]) => id);
}

/**
 * Orchestrates E2E chat on the main thread: drives the MLS worker, the WebSocket, and the REST
 * endpoints, and exposes a subscribable snapshot for React. Plaintext only ever exists here and in
 * the worker — the server sees opaque ciphertext. Replies, reactions, edits and pins ride inside the encrypted
 * payload and reference messages by `seq` (the stable per-conversation id both peers share).
 *
 * Delivery (ADR-0034):
 *  - Inbound, each conversation is processed strictly in `seq` order on its own promise chain. On start,
 *    on every (re)connect and whenever a live frame skips a `seq`, the client pages forward from its cursor
 *    (`afterSeq`) until it has everything — not just the newest page.
 *  - Outbound, every encrypted frame goes through a persistent outbox and stays there until the server
 *    answers `delivered`. One frame is on the wire at a time: the gateway handles frames concurrently, so
 *    two in flight could be stored out of order, and a commit must precede the messages encrypted after it.
 *    Before anything is sent again, the client reads the server's history and settles frames found there
 *    by their ciphertext instead of resending them. A frame stored after that read, or one a second tab
 *    sent too, can still be stored twice; receivers pass over the second copy (it cannot decrypt again).
 */
class ChatClient {
  private me: { id: string; email: string; username?: string | null } | null = null;
  private started = false;
  /** Set by forgetDevice: no reconnects and no sends after this account's data is deleted. */
  private stopped = false;
  private ws: WebSocket | null = null;
  private wsTimer: ReturnType<typeof setTimeout> | null = null;
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private awaySent = false;
  /** Per conversation, the tail of a promise chain: ingest and catch-up never interleave. */
  private chains = new Map<string, Promise<void>>();
  /** The IndexedDB outbox mirrored in memory, oldest first. */
  private outbox: OutboxEntry[] = [];
  /** The one outbox frame on the wire (also held while a timed-out frame is looked for on the server). */
  private inFlight: { clientId: string; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** True once a catch-up ran on the current socket; nothing is sent before that. */
  private synced = false;
  /** Callers waiting for a frame to be stored (removing a group member waits for its commit). */
  private waiters = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  /** The last outbox `createdAt` handed out (see stamp). */
  private lastStamp = 0;
  /** Where opened call signals go (lib/calls.ts registers itself). */
  private signalHandler: ((conversationId: string, from: string, plaintext: string) => void) | null = null;
  /** Conversations where this device will make the post-quantum group if nobody else did meanwhile. */
  private upgradeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Join requests this client is adding right now (`conversation:user`), so a refresh does not add them twice. */
  private joining = new Set<string>();
  /** Delivery receipts waiting to go out, per conversation (the highest seq), sent together shortly after. */
  private recvQueue = new Map<string, number>();
  private recvTimer: ReturnType<typeof setTimeout> | null = null;
  /** Drafts as typed, saved to IndexedDB a moment later without re-rendering anything. */
  private draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Live locations this page is sharing, by the message's client id. Updates go out while the page stays open; the
   * message's seq is known once the server stored it.
   */
  private liveShares = new Map<string, { conversationId: string; until: number; watchId: number; seq: number | null; last: number; timer: ReturnType<typeof setTimeout> }>();

  private state: ChatState = {
    ready: false,
    conversations: [],
    messages: {},
    presence: {},
    listening: {},
    profiles: {},
    typing: {},
    reads: {},
    delivered: {},
    myRead: {},
    local: {},
    blocked: [],
    privacy: { ...DEFAULT_PRIVACY },
    folders: [],
    scheduled: [],
    stories: [],
    storySettings: { ...DEFAULT_STORY_SETTINGS },
    device: null,
    devicesVersion: 0,
    classical: [],
    otherTab: false,
  };
  /** Held while this tab is the one running chat for the account (navigator.locks). */
  private tabLockHeld = false;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduledWatch = false;
  private outdatedOff: (() => void) | null = null;
  /** Wakes the outbox when the earliest slow-mode hold ends. */
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setInterval> | null = null;

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
  getState(): ChatState {
    return this.state;
  }
  get myId(): string | null {
    return this.me?.id ?? null;
  }
  get myUsername(): string | null {
    return this.me?.username ?? null;
  }
  /** Show an error in the chat pane's banner (for actions started outside this client). */
  showError(message: string): void {
    this.emit({ error: message });
  }
  private emit(patch: Partial<ChatState>): void {
    this.state = { ...this.state, ...patch };
    for (const cb of this.listeners) cb();
  }

  async start(me: { id: string; email: string; username?: string | null }): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.me = me;
    // One tab per account runs chat: two tabs would share one stored MLS state (and could reuse a ratchet key) and
    // both replay the outbox. A second tab waits until the user moves chat to it.
    if (!(await this.acquireTabLock(me.id, false))) {
      this.started = false;
      this.emit({ ready: true, otherTab: true });
      return;
    }
    setChatDbUser(me.id);
    try {
      const conversations = await api.chat.listConversations();
      this.applySummaries(conversations);
      // Before ADR-0034 every account in this browser shared one database. This account's records move out
      // of it before the worker reads bundles or groups; a failure leaves them there for the next start.
      await migrateLegacyChatDb(
        me.id,
        conversations.map((c) => c.id),
      ).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('chat: moving local chat data to this account failed', e);
      });
      // Linked devices (ADR-0045): this browser is one of my devices, with its own MLS leaves.
      const device = await this.ensureDevice();
      // What this device already holds, before the key upkeep and the catch-up below: those are many requests one after
      // another, and until this ran every chat looked empty. A device waiting for approval shows nothing yet.
      if (device.approved) await this.showStored();
      await chatWorker.init(me.id, device.id);
      let serverCount = await api.chat.keyPackageCount();
      // KeyPackages on the server whose private halves this browser does not hold cannot be joined: a peer
      // claiming one would start a DM nobody can open. That happens after "remove my chats" when the
      // withdrawal failed, or when the shared pre-ADR-0034 database went with another account's bundles.
      // With none here at all, withdraw them and publish a fresh set.
      if (serverCount > 0 && (await chatWorker.bundleCount()).count === 0) {
        await api.chat.withdrawKeyPackages(MLS_SUITE);
        serverCount = 0;
      }
      const need = Math.max(0, KEY_PACKAGE_TARGET - serverCount);
      if (need > 0) {
        const { published } = await chatWorker.generateKeyPackages(need);
        if (published.length) await api.chat.publishKeyPackages(published);
      }
      // A new device has published its keys (so it can be added the moment it is approved); now it waits.
      if (!device.approved) await this.waitForApproval();
      await this.processWelcomes();
      await this.refreshConversations();
      // Nobody can claim a classical KeyPackage of mine from now on; a Welcome already made with one still opens.
      if ((await this.findClassical()).bundles) await api.chat.withdrawKeyPackages(CLASSICAL_SUITE);
      const [privacy, blocked] = await Promise.all([api.chat.getPrivacy().catch(() => null), api.chat.listBlocked().catch(() => null)]);
      if (privacy) this.emit({ privacy });
      if (blocked) this.emit({ blocked: blocked.map((b) => b.id) });
      void this.loadFolders();
      void this.loadScheduled();
      // Another tab may have scheduled, sent or cancelled one meanwhile.
      if (!this.scheduledWatch) {
        this.scheduledWatch = true;
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && !this.stopped) void this.loadScheduled();
        });
      }
      this.outdatedOff ??= onChatDbOutdated(() => this.emit({ error: 'ChatForge was updated in another tab. Reload this page to keep chatting.' }));
      await this.showStored(); // chats that arrived since, or all of them on a device approved just now
      void api.chat
        .getStorySettings()
        .then((storySettings) => this.emit({ storySettings }))
        .catch(() => undefined);
      this.expiryTimer ??= setInterval(() => void this.sweepExpired(), 10_000);
      await this.restoreOutbox();
      this.connectWs();
      this.installAway();
      await this.syncAll();
      this.emit({ ready: true });
      for (const id of this.state.classical) void this.serial(id, () => this.upgrade(id, true));
      void this.syncMyDevices().catch(() => undefined);
    } catch (e) {
      this.emit({ ready: true, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Delete this account's chat data from this browser: MLS group state, KeyPackage private halves,
   * cached messages and frames not sent yet. Group state exists only on this device, so its existing
   * conversations cannot be decrypted here afterwards. The vault's device key is left alone; Vault items
   * saved with it would otherwise be lost. Resolves to whether the browser confirmed the deletion.
   */
  async forgetDevice(userId: string): Promise<boolean> {
    this.stopped = true;
    if (this.wsTimer) clearTimeout(this.wsTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    chatWorker.terminate();
    setChatDbUser(userId);
    // The private halves of my published KeyPackages are about to go, so withdraw the public halves: a peer
    // who claimed one would start a DM nobody can join. If this fails, the next start anywhere withdraws
    // and republishes them (it finds no bundles to match).
    await api.chat.withdrawKeyPackages().catch(() => 0);
    // And this browser stops being one of my devices; my other devices take its leaves out of every conversation.
    const deviceId = this.state.device?.id;
    if (deviceId) await api.chat.removeDevice(deviceId).catch(() => undefined);
    setDeviceToken(null);
    // This account's records still in the shared pre-ADR-0034 database go too, with every bundle there.
    const conversations = await api.chat.listConversations().catch(() => [] as ConversationSummary[]);
    await purgeLegacyChatDb(
      userId,
      conversations.map((c) => c.id),
    ).catch(() => undefined);
    return deleteChatDb(userId);
  }

  /** Take the server's list and fold its receipts into what this client already heard live (positions only grow). */
  private applySummaries(all: ConversationSummary[]): void {
    const reads = { ...this.state.reads };
    const delivered = { ...this.state.delivered };
    const myRead = { ...this.state.myRead };
    for (const c of all) {
      reads[c.id] = mergeMax(reads[c.id], c.reads ?? {});
      delivered[c.id] = mergeMax(delivered[c.id], c.delivered ?? {});
      myRead[c.id] = Math.max(myRead[c.id] ?? 0, c.lastReadSeq ?? 0);
    }
    // Stories sync like any conversation but are kept out of the chat list, its counts and its pickers.
    this.emit({ conversations: all.filter((c) => c.kind !== 'story'), stories: all.filter((c) => c.kind === 'story'), reads, delivered, myRead });
  }

  /** Every conversation this client syncs: chats and stories. */
  private allConversations(): ConversationSummary[] {
    return [...this.state.conversations, ...this.state.stories];
  }

  private convById(id: string): ConversationSummary | undefined {
    return this.state.conversations.find((c) => c.id === id) ?? this.state.stories.find((c) => c.id === id);
  }

  private async refreshConversations(): Promise<void> {
    const conversations = await api.chat.listConversations();
    this.applySummaries(conversations);
    for (const c of conversations) if (!this.state.local[c.id]) await this.loadLocal(c.id);
    if (this.ws?.readyState === WebSocket.OPEN) {
      for (const c of conversations) this.wsSend({ t: 'sub', conversationId: c.id });
    }
    void this.processJoinRequests();
  }

  /**
   * People who asked to join by link, in groups I manage that do not need approval: add them now. Only a member can
   * bring someone into the MLS group, so this runs on whichever admin's client sees the request first. The roster add
   * comes first and acts as the lock: if another admin got there before, it fails and this client does nothing more.
   */
  private async processJoinRequests(): Promise<void> {
    for (const c of this.state.conversations) {
      if (!c.group || !canManageGroup(c) || c.group.joinApproval) continue;
      for (const p of c.group.joinRequests ?? []) await this.addRequested(c.id, p.id).catch(() => undefined);
    }
  }

  /** Add someone who asked to join by link: the roster, then the MLS add (Welcome + commit), then a notice. */
  async addRequested(conversationId: string, userId: string): Promise<void> {
    const key = `${conversationId}:${userId}`;
    if (this.joining.has(key)) return;
    this.assertUpgraded(conversationId);
    this.joining.add(key);
    try {
      await api.chat.addRequested(conversationId, userId);
      await this.mlsAddMember(conversationId, userId);
      await this.groupEvent(conversationId, 'join', userId);
    } finally {
      this.joining.delete(key);
    }
  }

  /** Chats whose stored messages have been read since the page opened. */
  private readonly read = new Set<string>();

  /** Read the stored messages, pins and drafts of every chat not read yet, and show them in one go. */
  private async showStored(): Promise<void> {
    // Not "has no messages yet": one that got a message meanwhile (stored as well) would never show its history.
    const missing = this.allConversations().filter((c) => !this.read.has(c.id));
    if (!missing.length) return;
    const now = Date.now();
    const found = await Promise.all(missing.map(async (c) => ({ id: c.id, local: await getConvState(c.id).catch(() => undefined), stored: await getMessages(c.id) })));
    const messages = { ...this.state.messages };
    const local = { ...this.state.local };
    for (const r of found) {
      this.read.add(r.id);
      messages[r.id] = this.fromStore(r.id, r.stored, now);
      local[r.id] ??= { pins: r.local?.pins ?? [], ...(r.local?.draft ? { draft: r.local.draft } : {}) };
    }
    this.emit({ messages, local });
  }

  private async loadLocal(conversationId: string): Promise<void> {
    const stored = await getConvState(conversationId).catch(() => undefined);
    this.setLocal(conversationId, { pins: stored?.pins ?? [], ...(stored?.draft ? { draft: stored.draft } : {}) }, false);
  }

  private setLocal(conversationId: string, next: ConvLocal, persist = true): void {
    this.emit({ local: { ...this.state.local, [conversationId]: next } });
    if (persist) void putConvState(conversationId, next satisfies StoredConvState).catch(() => undefined);
  }

  private async processWelcomes(): Promise<void> {
    let welcomes;
    try {
      welcomes = await api.chat.listWelcomes();
    } catch {
      return;
    }
    let refreshed = false;
    for (const w of welcomes) {
      try {
        let conv = this.convById(w.conversationId);
        if (!conv && !refreshed) {
          refreshed = true;
          await this.refreshConversations().catch(() => undefined);
          conv = this.convById(w.conversationId);
        }
        if (!conv) continue; // not on my list (yet): leave it pending
        // Every leaf of the group it opens must belong to someone in the conversation. A story's viewers are kept from
        // each other, so there the roster cannot be checked.
        const allowed = conv.kind === 'story' ? null : [...conv.peers.map((p) => p.id), ...(this.me ? [this.me.id] : [])];
        const { joined, reason } = await chatWorker.join(w.conversationId, w.welcome, allowed);
        // A Welcome for a group I am still in is never useful: drop it. One that does not match the roster stays pending
        // (a group can briefly hold the leaves of someone who left); the server caps how many can pile up.
        if (joined || reason === 'exists') await api.chat.ackWelcome(w.id);
        if (joined && (await this.findClassical()).groups.includes(w.conversationId)) void this.serial(w.conversationId, () => this.upgrade(w.conversationId, true));
        // eslint-disable-next-line no-console
        if (reason === 'mismatch') console.warn('chat: refused a Welcome that does not match its conversation', w.conversationId);
      } catch {
        // leave the welcome pending for a later retry
      }
    }
  }

  // ── from the classical encryption to the post-quantum one (ADR-0047; the worker describes the steps) ──

  private async findClassical(): Promise<{ groups: string[]; bundles: number }> {
    const found = await chatWorker.classical();
    this.emit({ classical: found.groups });
    return found;
  }

  /**
   * Send what this device has to send for a conversation's move: its offer or, with `create`, the new group once everyone's
   * offer is here. Not for a request I have not answered (sending would accept it) or someone I blocked. Stories are left
   * out: they came after the last release with classical groups.
   */
  private async upgrade(conversationId: string, create: boolean): Promise<void> {
    const conv = this.convById(conversationId);
    if (this.stopped || !this.me || !conv || conv.kind === 'story' || !this.state.classical.includes(conversationId)) return;
    if (conv.settings?.accepted === false || (conv.kind === 'dm' && conv.peers.some((p) => this.state.blocked.includes(p.id)))) return;
    const { frames } = await chatWorker.upgrade(conversationId, [this.me.id, ...conv.peers.map((p) => p.id)], create);
    for (const f of frames) {
      if (this.outbox.some((e) => e.clientId === f.clientId)) continue;
      await this.enqueue({ clientId: f.clientId, conversationId, ciphertext: f.ciphertext, kind: 'commit', createdAt: Date.now(), attempts: 0 });
    }
  }

  /**
   * Someone else's offer came in. Whoever sent the last one makes the new group when it is stored; if they do not (they
   * closed the page), this device does a little later. Two groups made at once are settled by their order.
   */
  private upgradeLater(conversationId: string): void {
    if (this.upgradeTimers.has(conversationId)) return;
    const timer = setTimeout(
      () => {
        this.upgradeTimers.delete(conversationId);
        void this.serial(conversationId, () => this.upgrade(conversationId, true));
      },
      UPGRADE_WAIT_MS * (1 + Math.random()),
    );
    this.upgradeTimers.set(conversationId, timer);
  }

  /** A frame of mine, reached in the conversation's order: it may be a step of the move. */
  private async ownFrame(conversationId: string, ciphertext: string, seq: number): Promise<void> {
    if (!this.me || !this.state.classical.includes(conversationId)) return;
    const { moved, again } = await chatWorker.ownFrame(conversationId, ciphertext);
    if (moved) await this.upgraded(conversationId, seq, this.me.id);
    else if (again) await this.upgrade(conversationId, true);
  }

  private async upgraded(conversationId: string, seq: number, by: string): Promise<void> {
    this.emit({ classical: this.state.classical.filter((id) => id !== conversationId) });
    await this.addNotice(conversationId, seq, by, Date.now(), { kind: 'pq' });
    void this.syncMyDevices().catch(() => undefined); // devices linked meanwhile were waiting for this
  }

  /** Nobody can be added to a classical group: KeyPackages are post-quantum only. */
  private assertUpgraded(conversationId: string): void {
    if (!this.state.classical.includes(conversationId)) return;
    throw new Error('This chat is still moving to the new encryption. Everyone in it has to open ChatForge once; then you can add people.');
  }

  /** Whether the authenticated MLS sender (`<user id>[/<device id>]`) is who the server says sent the message. */
  private senderMatches(m: ChatMessageDTO, identity: string): boolean {
    const [user, device] = identity.split('/');
    if (user !== m.senderId) return false;
    if (device && m.senderDevice && device !== m.senderDevice) return false;
    return true;
  }

  private toUi(conversationId: string, m: StoredMessage): UiMessage {
    return { ...pickBody(m), id: m.key, conversationId, senderId: m.senderId, ts: m.ts, seq: m.seq, pending: false, mine: m.senderId === this.me?.id };
  }
  private toStored(m: UiMessage): StoredMessage {
    return { ...pickBody(m), key: `${m.conversationId}:${m.seq}`, conversationId: m.conversationId, seq: m.seq ?? 0, senderId: m.senderId, ts: m.ts };
  }

  /** Render what this device already decrypted (expired disappearing messages are deleted instead). */
  private async showCached(conversationId: string): Promise<void> {
    this.setMessages(conversationId, this.fromStore(conversationId, await getMessages(conversationId), Date.now()));
  }

  /** Stored messages as the screen wants them; the ones past their time are deleted instead. */
  private fromStore(conversationId: string, stored: StoredMessage[], now: number): UiMessage[] {
    for (const m of stored) if (m.expiresAt && m.expiresAt <= now) void dbDeleteMessage(conversationId, m.seq).catch(() => undefined);
    return stored
      .filter((m) => !m.expiresAt || m.expiresAt > now)
      .map((m) => this.toUi(conversationId, m))
      .sort(byTime);
  }

  /** Disappearing messages: drop every decrypted copy whose time is up, from memory and IndexedDB. */
  private async sweepExpired(): Promise<void> {
    const now = Date.now();
    for (const [conv, list] of Object.entries(this.state.messages)) {
      const gone = list.filter((m) => m.expiresAt && m.expiresAt <= now);
      if (!gone.length) continue;
      this.setMessages(
        conv,
        list.filter((m) => !gone.includes(m)),
      );
      for (const m of gone) if (m.seq !== null) await dbDeleteMessage(conv, m.seq).catch(() => undefined);
    }
  }

  /** Messages still queued from an earlier visit come back as pending (or not sent) bubbles. */
  private async restoreOutbox(): Promise<void> {
    this.outbox = await allOutbox().catch(() => [] as OutboxEntry[]);
    for (const e of this.outbox) this.lastStamp = Math.max(this.lastStamp, e.createdAt);
    this.scheduleHold();
    const me = this.me;
    if (!me) return;
    for (const e of this.outbox) {
      if (e.kind !== 'message' || !e.ui) continue;
      const { ts, ...body } = e.ui;
      this.addMessage(e.conversationId, {
        ...pickBody(body),
        id: e.clientId,
        conversationId: e.conversationId,
        senderId: me.id,
        ts,
        seq: null,
        pending: !e.failed,
        mine: true,
        ...(e.failed ? { failed: true } : {}),
      });
    }
  }

  // ── inbound: strictly in seq order per conversation ──

  /** Run `task` after everything already queued for this conversation. Failures are logged, never thrown. */
  private serial(conversationId: string, task: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(conversationId) ?? Promise.resolve()).then(task).catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('chat: sync failed', e);
    });
    this.chains.set(conversationId, next);
    return next;
  }

  /**
   * Catch up every conversation — and any conversation an outbox frame is waiting on, so a frame that
   * reached the server before the socket dropped is settled rather than sent twice.
   */
  private async syncAll(): Promise<void> {
    const ids = new Set([...this.allConversations().map((c) => c.id), ...this.outbox.map((e) => e.conversationId)]);
    await Promise.all([...ids].map((id) => this.serial(id, () => this.catchUp(id))));
    await this.settleFromRecent();
  }

  /**
   * Frames still queued that the server already stored (their `delivered` was lost and the cursor had moved past them
   * before this reload): found in the newest history and settled, so they are not sent twice.
   */
  private async settleFromRecent(): Promise<void> {
    const convs = [...new Set(this.outbox.filter((e) => !e.failed).map((e) => e.conversationId))];
    for (const id of convs) {
      const recent = await api.chat.listMessages(id, { limit: 50 }).catch(() => [] as ChatMessageDTO[]);
      for (const entry of this.outbox.filter((e) => e.conversationId === id)) {
        const stored = recent.find((m) => m.senderId === this.me?.id && m.ciphertext === entry.ciphertext);
        if (stored) await this.settle(entry, stored.seq, stored.expiresAt);
      }
    }
  }

  /**
   * Fetch and process everything after this device's cursor, oldest first, a page at a time. Only ever
   * called on the conversation's chain.
   *
   * A message that fails to decrypt does not stop the run. If a later one decrypts, the failed one was
   * not needed for it — a commit from before this device joined the group, or a frame its sender stored
   * twice — and the cursor moves past it with that later message. If nothing after it decrypts (a commit
   * this device could not apply yet), the cursor stays before it and the next catch-up tries again.
   */
  private async catchUp(conversationId: string): Promise<void> {
    let after = (await getCursor(conversationId)) ?? 0;
    let retry = true;
    // After a failure, only a peer message that decrypts may move the cursor past it: my own messages and
    // deleted rows are not decrypted, so they prove nothing about whether the failed one was needed.
    let holding = false;
    const latest: { value?: Latest } = {};
    for (;;) {
      const from = after;
      const page = await api.chat.listMessages(conversationId, { afterSeq: after, limit: PAGE });
      for (const m of page) {
        if (m.seq <= after) continue;
        const result = await this.ingest(conversationId, m, retry, latest, holding);
        if (result === 'failed') {
          // Pending Welcomes were just processed for this failure; later failures in this run skip that.
          retry = false;
          holding = true;
        } else if (result === 'decrypted') {
          holding = false;
        }
        after = m.seq;
      }
      // A short page is the end. A full page that moved nothing forward means the server ignored afterSeq
      // (an API older than ADR-0034): stop instead of asking for the same page forever.
      if (page.length < PAGE || after === from) break;
    }
    if (latest.value) notify(latest.value.title, latest.value.body, latest.value.silent);
  }

  /**
   * Decrypt + dispatch one inbound server message and move the cursor to it, unless `holding` (an earlier
   * message in this run failed and nothing has decrypted since). With `latest`, the notification is left
   * to the caller (one per catch-up, not one per message).
   */
  private async ingest(
    conversationId: string,
    m: ChatMessageDTO,
    retry: boolean,
    latest?: { value?: Latest },
    holding = false,
  ): Promise<'decrypted' | 'own' | 'skipped' | 'failed'> {
    // My own send from this device (or from before linked devices, when only one could exist). From another of my
    // devices it is decrypted like anyone's: that device is a separate MLS leaf.
    if (m.senderId === this.me?.id && (!m.senderDevice || m.senderDevice === this.state.device?.id)) {
      // My own send. Still in the outbox means its `delivered` never arrived (the socket dropped first):
      // this copy on the server is the confirmation, so settle it instead of sending it again.
      if (m.ciphertext) await this.ownFrame(conversationId, m.ciphertext, m.seq);
      const entry = m.ciphertext ? this.outbox.find((e) => e.conversationId === conversationId && e.ciphertext === m.ciphertext) : undefined;
      if (entry) await this.settle(entry, m.seq, m.expiresAt);
      if (!holding) await setCursor(conversationId, m.seq);
      return 'own';
    }
    if (!m.ciphertext || m.deletedAt) {
      // Deleted for everyone before this device ever fetched it — nothing to decrypt.
      if (!holding) await setCursor(conversationId, m.seq);
      return 'skipped';
    }
    try {
      const res = await chatWorker.decrypt(conversationId, m.ciphertext);
      if (res.kind === 'upgrade') {
        if (res.moved) await this.upgraded(conversationId, m.seq, m.senderId);
        else this.upgradeLater(conversationId);
        await setCursor(conversationId, m.seq);
        this.queueRecv(conversationId, m.seq);
        return 'decrypted';
      }
      // The server labels who sent each message; MLS authenticates it. A message whose label does not match its
      // authenticated sender is dropped (a server relabelling one member's message as another's).
      if (res.senderIdentity && !this.senderMatches(m, res.senderIdentity)) {
        // eslint-disable-next-line no-console
        console.warn('chat: dropped a message whose sender does not match its encryption', conversationId, m.seq);
        await setCursor(conversationId, m.seq);
        return 'skipped';
      }
      if (res.kind === 'application') {
        // It decrypted (the ratchet moved on): a failure while applying it must not be retried as a decrypt failure,
        // which can never succeed again.
        try {
          const note = await this.applyInbound(conversationId, m, res.plaintext);
          if (note) {
            if (latest) latest.value = note;
            else notify(note.title, note.body, note.silent);
          }
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn('chat: could not apply a decrypted message', conversationId, m.seq, err);
        }
      }
      await setCursor(conversationId, m.seq);
      this.queueRecv(conversationId, m.seq);
      return 'decrypted';
    } catch (e) {
      if (retry) {
        await this.processWelcomes();
        return this.ingest(conversationId, m, false, latest, holding);
      }
      // eslint-disable-next-line no-console
      console.warn('chat: decrypt failed', e);
      return 'failed';
    }
  }

  /** Act on one decrypted payload from someone else. Returns the notification it deserves, if any. */
  private async applyInbound(conversationId: string, m: ChatMessageDTO, plaintext: string): Promise<Latest | null> {
    const payload = parsePayload(plaintext);
    const convNow = this.convById(conversationId);
    // Announcement mode: content from a plain member is dropped here too (the server only checks a client-set flag).
    if (isContent(payload) && convNow?.group?.onlyAdminsSend && roleOf(convNow, m.senderId, this.myId) === 'member') return null;
    // Only a story's owner posts in it (the server refuses others; this holds if it did not).
    if (isContent(payload) && convNow?.kind === 'story' && m.senderId !== convNow.createdBy) return null;
    // Group notices only an admin can cause (and a timer change, which only admins may make in a group) are ignored
    // from a plain member: anyone could otherwise forge "X made Y an admin".
    const plainMember = convNow?.kind === 'group' && roleOf(convNow, m.senderId, this.myId) === 'member';
    if (plainMember && payload.t === 'timer') return null;
    if (plainMember && payload.t === 'event') {
      const ev = payload.event;
      const adminOnly = ['add', 'join', 'remove', 'promote', 'demote', 'owner', 'perm', 'slow'].includes(ev) || ((ev === 'title' || ev === 'info') && convNow?.group?.onlyAdminsEdit !== false);
      if (adminOnly) return null;
    }
    if (isContent(payload)) {
      const body: MessageBody = pickBody({
        text: payload.text,
        ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
        ...(payload.t === 'file' ? { attachment: payload.file } : {}),
        ...(payload.t === 'poll' ? { poll: payload.poll } : {}),
        ...(payload.t === 'location' ? { location: { ...payload.loc, updatedAt: payload.ts } } : {}),
        ...(payload.t === 'contact' ? { contact: payload.contact } : {}),
        ...(payload.t === 'call' ? { call: payload.call } : {}),
        ...(payload.fwd ? { forwarded: true } : {}),
        ...(payload.mentions ? { mentions: payload.mentions } : {}),
        ...(payload.once && payload.t === 'file' ? { once: true } : {}),
        ...(payload.silent ? { silent: true } : {}),
        ...(payload.sticker && payload.t === 'file' && payload.file.mime.startsWith('image/') ? { sticker: true } : {}),
        ...(payload.bg !== undefined ? { bg: payload.bg } : {}),
        ...(payload.story ? { story: payload.story } : {}),
        ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
      });
      await putMessage({ ...body, key: `${conversationId}:${m.seq}`, conversationId, seq: m.seq, senderId: m.senderId, ts: payload.ts });
      const mine = m.senderId === this.me?.id; // sent from another of my devices
      this.addMessage(conversationId, { ...body, id: m.id, conversationId, senderId: m.senderId, ts: payload.ts, seq: m.seq, pending: false, mine });
      if (mine) return null;
      const conv = this.convById(conversationId);
      if (conv?.kind === 'story') return null; // stories never notify
      const peer = conv?.peers.find((p) => p.id === m.senderId);
      const who = peer?.name || peer?.email || 'Someone';
      // @all counts only from an admin, as Discord's @everyone does.
      const mentioned = !!this.me && (!!payload.mentions?.includes(this.me.id) || (!!payload.mentions?.includes('*') && roleOf(conv, m.senderId, this.myId) !== 'member'));
      // A muted conversation stays quiet, except when it mentions me.
      if (isMuted(conv) && !mentioned) return null;
      const title = conv?.kind === 'group' ? `${who} · ${conv.title ?? 'Group'}` : who;
      return { title: mentioned ? `${who} mentioned you` : title, body: excerpt(body, 200), ...(payload.silent && !mentioned ? { silent: true } : {}) };
    }
    switch (payload.t) {
      case 'reaction':
        this.applyReaction(conversationId, payload.targetSeq, payload.emoji, m.senderId, payload.remove ?? false);
        break;
      case 'edit':
        this.applyEdit(conversationId, payload.targetSeq, m.senderId, payload.text, payload.ts, payload.mentions);
        break;
      case 'pin': {
        const notice = this.applyPin(conversationId, payload.targetSeq, payload.unpin ?? false);
        if (notice) await this.addNotice(conversationId, m.seq, m.senderId, payload.ts, notice);
        break;
      }
      case 'vote':
        this.applyVote(conversationId, payload.targetSeq, m.senderId, payload.choices);
        break;
      case 'pollclose':
        this.updateMessage(conversationId, payload.targetSeq, (t) => (t.poll && t.senderId === m.senderId ? { ...t, poll: { ...t.poll, closed: true } } : t));
        break;
      case 'locupd':
        this.updateMessage(conversationId, payload.targetSeq, (t) => {
          // Only its own sender moves a live location, and only while it is live.
          if (!t.location?.live || t.senderId !== m.senderId || t.location.stopped) return t;
          return { ...t, location: { ...t.location, lat: payload.lat, lon: payload.lon, ...(payload.acc !== undefined ? { acc: payload.acc } : {}), updatedAt: payload.ts, ...(payload.stop ? { stopped: true } : {}) } };
        });
        break;
      case 'timer':
        await this.addNotice(conversationId, m.seq, m.senderId, payload.ts, { kind: 'timer', seconds: payload.seconds });
        break;
      case 'event':
        await this.addNotice(conversationId, m.seq, m.senderId, payload.ts, {
          kind: 'event',
          event: payload.event,
          ...(payload.target ? { target: payload.target } : {}),
          ...(payload.value ? { value: payload.value } : {}),
        });
        break;
      case 'viewed':
        this.updateMessage(conversationId, payload.targetSeq, (t) =>
          t.mine && t.once && !t.openedBy?.includes(m.senderId) ? { ...t, openedBy: [...(t.openedBy ?? []), m.senderId] } : t,
        );
        break;
      case 'unknown':
        break;
    }
    return null;
  }

  /** A vote replaces the voter's earlier one; a quiz takes only the first; a closed poll takes none. */
  private applyVote(conversationId: string, targetSeq: number, voterId: string, choices: number[]): void {
    this.updateMessage(conversationId, targetSeq, (t) => {
      if (!t.poll || t.poll.closed) return t;
      const valid = choices.filter((c) => c < t.poll!.opts.length);
      const picked = t.poll.multi ? valid : valid.slice(0, 1);
      const votes = { ...(t.votes ?? {}) };
      if (t.poll.quiz !== undefined && votes[voterId]?.length) return t;
      if (picked.length) votes[voterId] = picked;
      else delete votes[voterId];
      return { ...t, votes };
    });
  }

  /**
   * Open Saved messages (a conversation with only me), creating it — and its one-member MLS group — the first time.
   * Messages I send are kept on this device as they are sent: MLS never lets a sender decrypt their own messages.
   */
  async openSaved(): Promise<string> {
    const { conversationId } = await api.chat.openSelf();
    if (!(await chatWorker.hasGroup(conversationId)).has) {
      await chatWorker.createGroup(conversationId);
      await this.mlsAddDevices(conversationId, [{ userId: this.me!.id }], { commit: false }).catch(() => 0); // my other devices
    }
    await this.refreshConversations();
    await this.showCached(conversationId);
    return conversationId;
  }

  /** Start (or open) a DM by email or @username. */
  async newChat(handle: string): Promise<string | null> {
    const raw = handle.trim();
    if (!raw) return null;
    const value = raw.replace(/^@/, '').toLowerCase();
    const target = value.includes('@') ? { email: value } : { username: value };
    const { conversationId } = await api.chat.createDm(target);
    await this.ensureGroup(conversationId, target, value);
    await this.refreshConversations();
    await this.showCached(conversationId);
    await this.serial(conversationId, () => this.catchUp(conversationId));
    return conversationId;
  }

  /**
   * Create a group and bring every member into the MLS group.
   *
   * Order matters: each add produces a Welcome for the new member **and** a commit that everyone
   * already in the group must apply. The commit is relayed as a normal message so it lands in the
   * same ordered `seq` stream as everything else — a member who processed message N has, by
   * construction, already processed every commit before it.
   */
  async newGroup(title: string, handles: string[], opts: { broadcast?: boolean; description?: string } = {}): Promise<string | null> {
    const cleaned = handles.map((h) => h.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
    if (!title.trim()) return null;
    const { conversationId, memberIds } = await api.chat.createGroup(title.trim(), cleaned, opts);
    await chatWorker.createGroup(conversationId);
    // Every member's devices and my own other ones, in one commit (nobody else is in the group yet to need it).
    if (this.me) await this.mlsAddDevices(conversationId, [...memberIds.map((userId) => ({ userId })), { userId: this.me.id }], { commit: false });
    await this.refreshConversations();
    return conversationId;
  }

  /** Add a person to the MLS group: every device they use (ADR-0045), in one commit. */
  private async mlsAddMember(conversationId: string, userId: string): Promise<void> {
    await this.mlsAddDevices(conversationId, [{ userId }], { commit: true });
  }

  /**
   * Claim a KeyPackage for each device of these people (for me: my other devices, or the listed ones), add them all in
   * one commit and relay the one Welcome to each device. `commit: false` when nobody else is in the group yet (a group
   * just created) — the joiners get the state from the Welcome. Resolves to how many devices were added.
   */
  private async mlsAddDevices(conversationId: string, targets: Array<{ userId: string; deviceIds?: string[] }>, opts: { commit: boolean }): Promise<number> {
    this.assertUpgraded(conversationId);
    const claims: Array<{ userId: string; deviceId: string | null; keyPackage: string }> = [];
    for (const t of targets) {
      try {
        const res = await api.chat.claimDevices({ userId: t.userId }, t.deviceIds);
        for (const p of res.packages) claims.push({ userId: res.userId, deviceId: p.deviceId, keyPackage: p.keyPackage });
      } catch (e) {
        // My own other devices may have no keys yet; they are added when they do. Anyone else must have some.
        if (t.userId === this.me?.id) continue;
        if (e instanceof ApiError && e.status === 409) {
          throw new Error(noKeys('That person'));
        }
        throw e;
      }
    }
    if (!claims.length) return 0;
    const { welcome, commit } = await chatWorker.addMembers(
      conversationId,
      claims.map((c) => c.keyPackage),
      claims.map((c) => (c.deviceId ? `${c.userId}/${c.deviceId}` : c.userId)),
    );
    // The worker has already stored the new epoch. Existing members need the commit (the new devices get the state
    // from the Welcome instead), so it is queued before anything else can run: a message encrypted after it queues
    // behind it, and it reaches the existing members even if relaying a Welcome fails below.
    if (opts.commit) this.sendCommit(conversationId, commit).catch(() => undefined); // nobody waits on an add commit
    const failed: Array<{ identity: string; error: string }> = [];
    for (const c of claims) {
      for (let attempt = 1; ; attempt++) {
        try {
          await api.chat.relayWelcome(conversationId, c.userId, welcome, c.deviceId);
          break;
        } catch (e) {
          if (attempt === 3) {
            failed.push({ identity: c.deviceId ? `${c.userId}/${c.deviceId}` : c.userId, error: e instanceof Error ? e.message : String(e) });
            break;
          }
          await new Promise((r) => setTimeout(r, attempt * 1500));
        }
      }
    }
    if (failed.length) {
      // Their leaves are in the group but they never got the Welcome: take the leaves out again, so the group holds no
      // leaf nobody uses (and they can be added afresh).
      const { commit: undo } = await chatWorker.removeIdentities(
        conversationId,
        failed.map((f) => f.identity),
      );
      if (undo) this.sendCommit(conversationId, undo).catch(() => undefined);
      throw new Error(`The invitation couldn't be delivered (${failed[0]!.error}). Try adding them again.`);
    }
    return claims.length;
  }

  /** Add someone to an existing group (owner or admin — the server enforces it). */
  async addGroupMember(conversationId: string, handle: string): Promise<void> {
    this.assertUpgraded(conversationId);
    const { userId } = await api.chat.addMember(conversationId, handle);
    await this.mlsAddMember(conversationId, userId);
    await this.groupEvent(conversationId, 'add', userId);
    await this.refreshConversations();
  }

  /** Announce a group change to the members, as an encrypted notice in the timeline. */
  private async groupEvent(conversationId: string, event: GroupEventName, target?: string, value?: string): Promise<void> {
    await this.sendControl(conversationId, encodeEvent(event, target, value), 'control', {
      kind: 'event',
      event,
      ...(target ? { target } : {}),
      ...(value ? { value } : {}),
    });
  }

  async updateGroupInfo(conversationId: string, info: { title?: string; description?: string | null; image?: string | null }): Promise<void> {
    await api.chat.updateGroup(conversationId, info);
    await this.refreshConversations();
    if (info.title !== undefined) await this.groupEvent(conversationId, 'title', undefined, info.title);
    else await this.groupEvent(conversationId, 'info');
  }

  async setGroupPermissions(conversationId: string, p: GroupPermissions): Promise<void> {
    await api.chat.setGroupPermissions(conversationId, p);
    await this.refreshConversations();
    if (p.onlyAdminsSend !== undefined) await this.groupEvent(conversationId, 'perm', undefined, p.onlyAdminsSend ? 'only-admins-send' : 'everyone-sends');
    if (p.slowModeSec !== undefined) await this.groupEvent(conversationId, 'slow', undefined, String(p.slowModeSec ?? 0));
  }

  // ── one active tab ──

  private acquireTabLock(userId: string, steal: boolean): Promise<boolean> {
    if (this.tabLockHeld) return Promise.resolve(true);
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    if (!locks?.request) return Promise.resolve(true); // no Web Locks: behave as before
    return new Promise<boolean>((resolve) => {
      locks
        .request(`chatforge-chat:${userId}`, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            return undefined;
          }
          this.tabLockHeld = true;
          resolve(true);
          return new Promise<void>(() => undefined); // held for the life of this tab
        })
        .catch(() => {
          // Another tab took chat over ("Use here" there): this one stops.
          this.tabLockHeld = false;
          this.stopForOtherTab();
        });
    });
  }

  private stopForOtherTab(): void {
    this.stopped = true;
    if (this.wsTimer) clearTimeout(this.wsTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    chatWorker.terminate();
    this.emit({ otherTab: true });
  }

  /** Move chat to this tab: the other tab stops, this one starts. */
  async useHere(): Promise<void> {
    if (!this.me) return;
    await this.acquireTabLock(this.me.id, true);
    location.reload();
  }

  // ── linked devices ──

  /** This browser's device for the account: the stored one if the server still knows it, else a newly registered one. */
  private async ensureDevice(): Promise<{ id: string; approved: boolean }> {
    const rec = await getDeviceRecord().catch(() => null);
    if (rec) {
      setDeviceToken(`${rec.id}.${rec.secret}`);
      const mine = (await api.chat.listDevices()).find((d) => d.current);
      if (mine) {
        if (mine.approved && rec.code) await putDeviceRecord({ id: rec.id, secret: rec.secret });
        this.emit({ device: { id: rec.id, approved: mine.approved, ...(!mine.approved && rec.code ? { code: rec.code, codeExpiresAt: rec.codeExpiresAt ?? 0 } : {}) } });
        return { id: rec.id, approved: mine.approved };
      }
      // Removed from another device (or never finished): this browser starts over as a new device, and its old group
      // state and KeyPackages belong to the old identity.
      setDeviceToken(null);
      await putDeviceRecord(null);
      await clearKeyMaterial();
    }
    const res = await api.chat.registerDevice({ hasConversations: await hasGroupState().catch(() => false) });
    if (!res.secret) throw new Error('The server did not set this browser up as a device.');
    await putDeviceRecord({ id: res.device.id, secret: res.secret, ...(res.code ? { code: res.code, codeExpiresAt: res.codeExpiresAt ?? 0 } : {}) });
    setDeviceToken(`${res.device.id}.${res.secret}`);
    this.emit({ device: { id: res.device.id, approved: res.device.approved, ...(res.code ? { code: res.code, codeExpiresAt: res.codeExpiresAt } : {}) } });
    return { id: res.device.id, approved: res.device.approved };
  }

  /** Wait until a device I already use approves this one (it shows `state.device.code`); checks every few seconds. */
  private async waitForApproval(): Promise<void> {
    for (;;) {
      if (this.stopped) throw new Error('stopped');
      await new Promise((r) => setTimeout(r, 3000));
      const list = await api.chat.listDevices().catch(() => null);
      if (!list) continue; // offline or the server is unreachable: not the same as being removed
      const mine = list.find((d) => d.current);
      if (mine?.approved) {
        const rec = await getDeviceRecord().catch(() => null);
        if (rec) await putDeviceRecord({ id: rec.id, secret: rec.secret });
        this.emit({ device: { id: mine.id, approved: true } });
        return;
      }
      if (!mine) {
        // Its code expired and was replaced, or it was removed: register again for a fresh code. The new device id is
        // a new MLS identity, so the worker takes it before making the new KeyPackages.
        setDeviceToken(null);
        await putDeviceRecord(null);
        await clearKeyMaterial();
        const fresh = await this.ensureDevice();
        if (this.me) await chatWorker.init(this.me.id, fresh.id);
        const { published } = await chatWorker.generateKeyPackages(KEY_PACKAGE_TARGET);
        if (published.length) await api.chat.publishKeyPackages(published);
      }
    }
  }

  /**
   * Keep my devices in step in every conversation this device has: add an approved device of mine that is missing
   * (one of my devices takes the server's lock first, so two never commit at once), and remove the leaves of my
   * devices that were removed. Runs at start, when a device is approved here, and when my devices change.
   */
  async syncMyDevices(): Promise<void> {
    const me = this.me;
    const current = this.state.device;
    if (!me || !current?.approved) return;
    const devices = await api.chat.listDevices().catch(() => null);
    if (!devices) return;
    const approved = devices.filter((d) => d.approved);
    const legacyApproved = approved.some((d) => d.legacy);
    const iAmLegacy = !!devices.find((d) => d.current)?.legacy;
    for (const c of this.allConversations()) {
      if (!(await chatWorker.hasGroup(c.id).catch(() => ({ has: false }))).has) continue;
      const ids = new Set((await chatWorker.memberIdentities(c.id)).identities);
      const missing = this.state.classical.includes(c.id) ? [] : approved.filter((d) => d.id !== current.id && !ids.has(`${me.id}/${d.id}`) && !(d.legacy && ids.has(me.id)));
      // Removals are committed by one device only, my oldest approved one, or every online device of mine would commit
      // the same removal at the same epoch and split the group. (A removed device can no longer connect or fetch
      // anything meanwhile.)
      const removalLeader = approved[0]?.id === current.id;
      const gone = !removalLeader
        ? []
        : [...ids].filter(
            (id) => (id.startsWith(`${me.id}/`) && id !== `${me.id}/${current.id}` && !approved.some((d) => id === `${me.id}/${d.id}`)) || (id === me.id && !legacyApproved && !iAmLegacy),
          );
      if (!missing.length && !gone.length) continue;
      // eslint-disable-next-line no-console
      console.info('chat: devices in step', c.id, { missing: missing.map((d) => d.id), gone });
      await this.serial(c.id, async () => {
        if (gone.length) {
          const { commit } = await chatWorker.removeIdentities(c.id, gone);
          // Queued, not awaited: its confirmation may need this conversation's chain, which this task holds.
          if (commit) this.sendCommit(c.id, commit).catch(() => undefined);
        }
        const take: string[] = [];
        for (const d of missing) {
          try {
            await api.chat.lockDeviceAdd(c.id, d.id);
            take.push(d.id);
          } catch {
            /* another of my devices is adding it (or did) */
          }
        }
        if (!take.length) return;
        try {
          const added = await this.mlsAddDevices(c.id, [{ userId: me.id, deviceIds: take }], { commit: true });
          if (!added) throw new Error('no keys yet');
        } catch {
          for (const id of take) await api.chat.releaseDeviceAdd(c.id, id).catch(() => undefined);
        }
      });
    }
  }

  /** My devices, for Settings. */
  listDevices(): Promise<DeviceDTO[]> {
    return api.chat.listDevices();
  }

  async renameDeviceName(deviceId: string, name: string): Promise<void> {
    await api.chat.renameDevice(deviceId, name);
  }

  /** Approve a waiting device by the code it shows, then add it to every conversation this device has. */
  async approveDevice(code: string): Promise<void> {
    await api.chat.approveDevice(code);
    await this.syncMyDevices();
  }

  /**
   * Remove one of my devices: the server stops it at once, and its leaves leave every conversation this device has (an
   * MLS commit each), which is what stops it reading what comes next. Removing this device signs it out of chat.
   */
  async removeDevice(deviceId: string): Promise<void> {
    await api.chat.removeDevice(deviceId);
    if (deviceId === this.state.device?.id) return;
    await this.syncMyDevices();
  }

  /** A fresh link code for this waiting device (the old one expired). */
  async renewLinkCode(): Promise<void> {
    const id = this.state.device?.id;
    if (!id || this.state.device?.approved) return;
    await api.chat.removeDevice(id).catch(() => undefined); // waitForApproval notices and registers again
  }

  // ── stories ──

  /** My story conversation, made (with its one-member MLS group) the first time. */
  private async myStoryChannel(): Promise<string> {
    const mine = this.state.stories.find((c) => c.createdBy === this.myId);
    if (mine && (await chatWorker.hasGroup(mine.id)).has) return mine.id;
    const { conversationId, created } = await api.chat.storyChannel();
    if (!(await chatWorker.hasGroup(conversationId)).has) {
      // A channel made in another browser has its group state there: this one cannot post to it.
      if (!created && mine && (mine.peers.length > 0 || (this.state.messages[conversationId]?.length ?? 0) > 0)) {
        throw new Error('Your stories were started in another browser. Post from there, or restore a backup of it here.');
      }
      await chatWorker.createGroup(conversationId);
      if (this.me) await this.mlsAddDevices(conversationId, [{ userId: this.me.id }], { commit: false }).catch(() => 0); // my other devices
    }
    await this.refreshConversations();
    return conversationId;
  }

  /**
   * Make the audience match my story settings: people I saved (all, all but some, or only some). Someone the server
   * will not let in (not connected to me) is skipped; a removal is an MLS commit first, which is what revokes access.
   */
  async syncStoryAudience(): Promise<void> {
    const id = await this.myStoryChannel();
    const contacts = await api.chat.listContacts().catch(() => []);
    const s = this.state.storySettings;
    const saved = contacts.map((c) => c.id);
    const want = new Set(s.audience === 'only' ? s.list.filter((x) => saved.includes(x)) : s.audience === 'except' ? saved.filter((x) => !s.list.includes(x)) : saved);
    const conv = this.state.stories.find((c) => c.id === id);
    const have = new Set((conv?.peers ?? []).map((p) => p.id));
    for (const userId of have) {
      if (want.has(userId)) continue;
      const { commit } = await chatWorker.removeMember(id, userId).catch(() => ({ commit: null }));
      if (commit) await this.sendCommit(id, commit);
      await api.chat.removeStoryViewer(userId).catch(() => undefined);
    }
    for (const userId of want) {
      if (have.has(userId)) continue;
      try {
        await api.chat.addStoryViewer(userId);
      } catch {
        continue; // not connected to me, or blocked: they cannot be in the audience
      }
      try {
        await this.mlsAddMember(id, userId);
      } catch {
        await api.chat.removeStoryViewer(userId).catch(() => undefined); // no keys yet: try again next time
      }
    }
    await this.refreshConversations();
  }

  async setStorySettings(settings: StorySettings): Promise<void> {
    this.emit({ storySettings: await api.chat.setStorySettings(settings) });
    if (this.state.stories.some((c) => c.createdBy === this.myId)) await this.syncStoryAudience();
  }

  /** Post a story: text on a coloured background, or a photo or video with a caption. Up for a day. */
  async postStory(input: { text: string; bg: number } | { file: File; caption: string }): Promise<void> {
    await this.syncStoryAudience();
    const id = await this.myStoryChannel();
    if ('file' in input) await this.sendAttachment(id, input.file, { caption: input.caption });
    else await this.sendContent(id, { text: input.text.trim(), bg: input.bg });
  }

  /** Answer someone's story in our DM (made if needed), quoting what the story showed. */
  async replyToStory(ownerId: string, story: UiMessage, text: string): Promise<string> {
    const body = text.trim();
    const { conversationId } = await api.chat.createDm({ userId: ownerId });
    await this.ensureGroup(conversationId, { userId: ownerId }, 'They');
    await this.refreshConversations();
    await this.serial(conversationId, () => this.catchUp(conversationId));
    await this.sendContent(conversationId, { text: body, story: { text: excerpt(story, 120) || 'Story', ts: story.ts } });
    return conversationId;
  }

  // ── send later ──

  private async loadScheduled(): Promise<void> {
    const scheduled = await allScheduled().catch(() => null);
    if (!scheduled) return;
    this.emit({ scheduled });
    this.armScheduled();
  }

  /** Wake for the soonest scheduled message (at most a minute ahead, so a sleeping laptop catches up soon after). */
  private armScheduled(): void {
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    const next = this.state.scheduled[0];
    if (!next || this.stopped) return;
    this.scheduleTimer = setTimeout(() => void this.sendDue(), Math.max(0, Math.min(next.at - Date.now(), 60_000)));
  }

  /** Send every scheduled message whose time has come; one tab claims each, so none goes twice. */
  private async sendDue(): Promise<void> {
    this.scheduleTimer = null;
    if (!this.synced || !this.ws) {
      this.scheduleTimer = setTimeout(() => void this.sendDue(), 5_000);
      return;
    }
    const now = Date.now();
    for (const s of await allScheduled().catch(() => [] as StoredScheduled[])) {
      if (s.at > now) continue;
      // Queued (in the persistent outbox) before its row goes, so a reload in between cannot lose it. Only this tab
      // runs chat, so nothing else sends it meanwhile.
      if (this.state.conversations.some((c) => c.id === s.conversationId)) await this.sendMessage(s.conversationId, s.text, s.replyTo, { silent: !!s.silent });
      await deleteScheduled(s.id).catch(() => undefined);
    }
    await this.loadScheduled();
  }

  /** Keep a message to send at `at` (ms). It waits on this device, unencrypted until then, and goes from this browser. */
  async scheduleMessage(conversationId: string, text: string, at: number, opts: { replyTo?: ReplyRef; silent?: boolean } = {}): Promise<void> {
    const body = text.trim();
    if (!body) return;
    await putScheduled({
      id: crypto.randomUUID(),
      conversationId,
      text: body,
      at,
      createdAt: Date.now(),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts.silent ? { silent: true } : {}),
    });
    await this.loadScheduled();
  }

  async cancelScheduled(id: string): Promise<void> {
    await deleteScheduled(id);
    await this.loadScheduled();
  }

  /** Send a scheduled message now instead. */
  async sendScheduledNow(id: string): Promise<void> {
    const s = (await allScheduled()).find((x) => x.id === id);
    if (s) {
      await this.sendMessage(s.conversationId, s.text, s.replyTo, { silent: !!s.silent });
      await deleteScheduled(id);
    }
    await this.loadScheduled();
  }

  // ── chat folders ──

  private async loadFolders(): Promise<void> {
    const folders = await api.chat.getFolders().catch(() => null);
    if (folders) this.emit({ folders });
  }

  /** Replace my folders (order included). Shown at once; reverted if the server refuses. */
  async saveFolders(folders: ChatFolder[]): Promise<void> {
    const before = this.state.folders;
    this.emit({ folders });
    try {
      this.emit({ folders: await api.chat.setFolders(folders) });
    } catch (e) {
      this.emit({ folders: before });
      throw e;
    }
  }

  /** Put a chat in a folder (always included), or take it out (never included). */
  async setInFolder(folderId: string, conversationId: string, on: boolean): Promise<void> {
    const next = this.state.folders.map((f) =>
      f.id !== folderId
        ? f
        : {
            ...f,
            include: on ? [...new Set([...f.include, conversationId])] : f.include.filter((x) => x !== conversationId),
            exclude: on ? f.exclude.filter((x) => x !== conversationId) : [...new Set([...f.exclude, conversationId])],
          },
    );
    await this.saveFolders(next);
  }

  async setRole(conversationId: string, userId: string, role: 'admin' | 'member'): Promise<void> {
    await api.chat.setRole(conversationId, userId, role);
    await this.refreshConversations();
    await this.groupEvent(conversationId, role === 'admin' ? 'promote' : 'demote', userId);
  }

  async transferOwnership(conversationId: string, userId: string): Promise<void> {
    await api.chat.transferOwnership(conversationId, userId);
    await this.refreshConversations();
    await this.groupEvent(conversationId, 'owner', userId);
  }

  async createInvite(conversationId: string): Promise<string> {
    const { code } = await api.chat.createInvite(conversationId);
    await this.refreshConversations();
    return code;
  }

  async revokeInvite(conversationId: string): Promise<void> {
    await api.chat.revokeInvite(conversationId);
    await this.refreshConversations();
  }

  async declineJoin(conversationId: string, userId: string): Promise<void> {
    await api.chat.declineJoin(conversationId, userId);
    await this.refreshConversations();
  }

  /**
   * Remove someone from a group. The MLS commit goes first: it rotates the group secrets, which is
   * what actually revokes their access. Dropping them from the server roster alone would only stop
   * new messages being *delivered* to them. So the roster changes only once the server has stored the
   * commit; if that does not happen in time, the commit stays queued and this throws.
   */
  async removeGroupMember(conversationId: string, userId: string): Promise<void> {
    const classical = this.state.classical.includes(conversationId);
    await this.revoke(conversationId, userId);
    if (classical) {
      // The group may have moved to post-quantum encryption just before that commit, with them still in it.
      await this.serial(conversationId, () => this.catchUp(conversationId));
      if (this.state.classical.includes(conversationId)) this.upgradeLater(conversationId); // theirs may be the offer that was missing
      else await this.revoke(conversationId, userId);
    }
    await api.chat.removeMember(conversationId, userId);
    await this.refreshConversations();
    await this.groupEvent(conversationId, 'remove', userId);
  }

  /** The MLS commit that takes a person's devices out; resolves once the server stored it. */
  private async revoke(conversationId: string, userId: string): Promise<void> {
    const { commit } = await chatWorker.removeMember(conversationId, userId).catch(() => ({ commit: null }));
    if (!commit && this.outbox.some((e) => e.conversationId === conversationId && e.kind === 'commit')) {
      // No new commit (they are already out of the MLS group) while an earlier one is still queued, most
      // likely the removal that timed out: changing the roster now would put it ahead of that commit.
      throw new Error("An earlier change to this group hasn't reached the server yet. Try again once you're back online.");
    }
    if (commit) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("The server hasn't confirmed the removal yet. It's queued and goes out when the connection is back; remove them again then to update the member list.")),
          COMMIT_WAIT_MS,
        );
      });
      try {
        await Promise.race([this.sendCommit(conversationId, commit), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** Leave a group (anyone but the owner). The goodbye notice goes out first, while I can still send. */
  async leaveGroup(conversationId: string): Promise<void> {
    if (!this.me) return;
    const clientId = crypto.randomUUID();
    const stored = new Promise<void>((resolve, reject) => this.waiters.set(clientId, { resolve, reject }));
    try {
      const { ciphertext } = await chatWorker.encrypt(conversationId, encodeEvent('leave'));
      await this.enqueue({ clientId, conversationId, ciphertext, kind: 'control', createdAt: Date.now(), attempts: 0, notice: { kind: 'event', event: 'leave' } });
      await Promise.race([stored, new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      /* leaving goes ahead without the notice */
    }
    await api.chat.removeMember(conversationId, this.me.id);
    // Nothing still queued for it can be delivered any more.
    for (const e of this.outbox.filter((x) => x.conversationId === conversationId)) await this.dropQueued(e.clientId);
    await this.refreshConversations();
  }

  /** Ensure we hold MLS group state: join a pending Welcome if there is one, otherwise initiate. */
  private async ensureGroup(conversationId: string, target: { userId?: string; email?: string; username?: string }, label: string): Promise<void> {
    if ((await chatWorker.hasGroup(conversationId)).has) return;
    await this.processWelcomes();
    if ((await chatWorker.hasGroup(conversationId)).has) return;
    // Every device of theirs and my own other devices join in one commit, from one Welcome (ADR-0045).
    let peer: { userId: string; packages: Array<{ deviceId: string | null; keyPackage: string }> };
    try {
      peer = await api.chat.claimDevices(target);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        throw new Error(noKeys(label));
      }
      throw e;
    }
    const mine = this.me ? await api.chat.claimDevices({ userId: this.me.id }).catch(() => ({ userId: this.me!.id, packages: [] })) : null;
    const claims = [...peer.packages.map((p) => ({ ...p, userId: peer.userId })), ...(mine ? mine.packages.map((p) => ({ ...p, userId: mine.userId })) : [])];
    await chatWorker.createGroup(conversationId);
    const { welcome } = await chatWorker.addMembers(
      conversationId,
      claims.map((c) => c.keyPackage),
      claims.map((c) => (c.deviceId ? `${c.userId}/${c.deviceId}` : c.userId)),
    );
    for (const c of claims) await api.chat.relayWelcome(conversationId, c.userId, welcome, c.deviceId);
  }

  // ── outgoing content ──

  /** The ids of the members a text mentions by @handle (me included, so a note to myself still renders). */
  mentionsIn(conversationId: string, text: string): string[] {
    const handles = mentionedHandles(text);
    if (!handles.length) return [];
    const conv = this.state.conversations.find((c) => c.id === conversationId);
    const people = [...(conv?.peers ?? []).map((p) => ({ id: p.id, username: this.state.profiles[p.id]?.username ?? p.username })), ...(this.me ? [{ id: this.me.id, username: this.me.username }] : [])];
    const ids = new Set<string>();
    for (const h of handles) {
      if (h === 'all' && conv?.group && canManageGroup(conv)) {
        ids.add('*');
        continue;
      }
      const hit = people.find((p) => p.username?.toLowerCase() === h);
      if (hit) ids.add(hit.id);
    }
    return [...ids];
  }

  async sendMessage(conversationId: string, text: string, replyTo?: ReplyRef, opts: { silent?: boolean } = {}): Promise<void> {
    const body = text.trim();
    if (!body) return;
    await this.sendContent(conversationId, { text: body, ...(replyTo ? { replyTo } : {}), mentions: this.mentionsIn(conversationId, body), ...(opts.silent ? { silent: true } : {}) });
  }

  /**
   * Show a message as pending, encrypt it and queue it. `file` must already be uploaded (its ref carries the key the
   * server never sees). The bubble id is the outbox client id until the server confirms a seq.
   */
  private async sendContent(conversationId: string, input: ContentInput, existingId?: string, newId?: string): Promise<void> {
    if (!this.me) return;
    const clientId = existingId ?? newId ?? crypto.randomUUID();
    const ts = Date.now();
    const ui = {
      text: input.text,
      ts,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(input.file ? { attachment: input.file } : {}),
      ...(input.poll ? { poll: input.poll } : {}),
      ...(input.loc ? { location: { ...input.loc, updatedAt: ts } } : {}),
      ...(input.contact ? { contact: input.contact } : {}),
      ...(input.call ? { call: input.call } : {}),
      ...(input.fwd ? { forwarded: true } : {}),
      ...(input.mentions?.length ? { mentions: input.mentions } : {}),
      ...(input.once && input.file ? { once: true } : {}),
      ...(input.silent ? { silent: true } : {}),
      ...(input.sticker && input.file ? { sticker: true } : {}),
      ...(input.bg !== undefined ? { bg: input.bg } : {}),
      ...(input.story ? { story: input.story } : {}),
    };
    if (!existingId) this.addMessage(conversationId, { ...ui, id: clientId, conversationId, senderId: this.me.id, seq: null, pending: true, mine: true });
    try {
      const { ciphertext } = await chatWorker.encrypt(conversationId, encodeContent(input));
      // `blobIds` tells the server which blob this message carries, so deleting it reclaims the file.
      await this.enqueue({
        clientId,
        conversationId,
        ciphertext,
        ...(input.file ? { blobIds: [input.file.blobId] } : {}),
        kind: 'message',
        createdAt: ts,
        attempts: 0,
        ui,
        ...(input.silent ? { silent: true } : {}),
      });
    } catch (e) {
      this.updateById(conversationId, clientId, (m) => ({ ...m, pending: false, failed: true }));
      this.emit({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Send a file. It is encrypted and uploaded first (the bubble shows as "uploading"), then the
   * reference — including the key the server never sees — goes out inside the E2E payload. Photos are scaled down
   * unless sent as a file; images and videos get a tiny preview so the bubble has its shape before decrypting.
   */
  async sendAttachment(conversationId: string, original: File, opts: SendFileOptions = {}): Promise<void> {
    if (!this.me) return;
    const caption = opts.caption ?? '';
    const clientId = crypto.randomUUID();
    const ts = Date.now();
    this.addMessage(conversationId, {
      id: clientId,
      conversationId,
      senderId: this.me.id,
      text: caption,
      ts,
      seq: null,
      pending: true,
      mine: true,
      uploading: true,
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts.once ? { once: true } : {}),
      ...(opts.sticker ? { sticker: true } : {}),
    });
    let ref: AttachmentRef;
    try {
      const file = opts.asFile || opts.voice || opts.sticker ? original : await compressPhoto(original);
      const extras: AttachmentExtras = opts.voice ? { voice: true, dur: opts.voice.dur, wave: opts.voice.wave } : opts.asFile ? {} : await mediaExtras(file);
      ref = await encryptAndUpload(file, conversationId, extras);
    } catch (e) {
      this.removeById(conversationId, clientId); // nothing was sent — drop the optimistic bubble
      this.emit({ error: e instanceof Error ? e.message : String(e) });
      return;
    }
    this.updateById(conversationId, clientId, (m) => ({ ...m, attachment: ref, uploading: false }));
    const mentions = this.mentionsIn(conversationId, caption);
    await this.sendContent(
      conversationId,
      { text: opts.sticker ? '' : caption, file: ref, ...(opts.replyTo ? { replyTo: opts.replyTo } : {}), mentions, ...(opts.once ? { once: true } : {}), ...(opts.sticker ? { sticker: true } : {}) },
      clientId,
    );
  }

  /** Send one of my stickers. */
  async sendSticker(conversationId: string, sticker: Sticker, replyTo?: ReplyRef): Promise<void> {
    const file = await stickerFile(sticker);
    await this.sendAttachment(conversationId, file, { sticker: true, ...(replyTo ? { replyTo } : {}) });
  }

  /** Add a sticker someone sent (or I sent) to my own collection. */
  async saveSticker(ref: AttachmentRef): Promise<void> {
    const url = await attachmentUrl(ref);
    const blob = await (await fetch(url)).blob();
    await addSticker(new Blob([blob], { type: ref.mime }));
  }

  async sendPoll(conversationId: string, poll: PollSpec): Promise<void> {
    await this.sendContent(conversationId, { text: poll.q, poll });
  }

  async sendContact(conversationId: string, contact: ContactSpec): Promise<void> {
    await this.sendContent(conversationId, { text: '', contact });
  }

  /**
   * Share where I am. With `liveMinutes`, the location keeps updating (as encrypted `locupd` frames, at most every
   * 15 seconds) for that long while this page stays open, or until stopped.
   */
  async sendLocation(conversationId: string, liveMinutes?: number): Promise<void> {
    const pos = await currentPosition();
    const until = liveMinutes ? Date.now() + liveMinutes * 60_000 : undefined;
    const clientId = crypto.randomUUID();
    if (until) this.watchLive(clientId, conversationId, until);
    await this.sendContent(conversationId, { text: '', loc: { ...pos, ...(until ? { live: until } : {}) } }, undefined, clientId);
  }

  /** Stop sharing a live location now. */
  async stopLiveLocation(conversationId: string, seq: number): Promise<void> {
    const msg = (this.state.messages[conversationId] ?? []).find((m) => m.seq === seq);
    if (!msg?.mine || !msg.location?.live) return;
    for (const [id, share] of this.liveShares) if (share.conversationId === conversationId && share.seq === seq) this.endLive(id);
    this.updateMessage(conversationId, seq, (m) => (m.location ? { ...m, location: { ...m.location, stopped: true } } : m));
    await this.sendControl(conversationId, encodeLocUpdate(seq, msg.location, true), 'control');
  }

  private watchLive(clientId: string, conversationId: string, until: number): void {
    if (!navigator.geolocation) return;
    const watchId = navigator.geolocation.watchPosition(
      (p) => void this.onLivePosition(clientId, { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy) }),
      () => undefined,
      { enableHighAccuracy: true, maximumAge: 10_000 },
    );
    const timer = setTimeout(() => this.endLive(clientId), until - Date.now());
    this.liveShares.set(clientId, { conversationId, until, watchId, seq: null, last: Date.now(), timer });
  }

  private async onLivePosition(clientId: string, loc: { lat: number; lon: number; acc: number }): Promise<void> {
    const share = this.liveShares.get(clientId);
    if (!share || share.seq === null || Date.now() - share.last < 15_000) return;
    if (Date.now() > share.until) return this.endLive(clientId);
    share.last = Date.now();
    const seq = share.seq;
    this.updateMessage(share.conversationId, seq, (m) => (m.location ? { ...m, location: { ...m.location, ...loc, updatedAt: Date.now() } } : m));
    await this.sendControl(share.conversationId, encodeLocUpdate(seq, loc), 'control');
  }

  private endLive(clientId: string): void {
    const share = this.liveShares.get(clientId);
    if (!share) return;
    navigator.geolocation?.clearWatch(share.watchId);
    clearTimeout(share.timer);
    this.liveShares.delete(clientId);
  }

  /** Vote on a poll (replacing my earlier vote); an empty list withdraws it. */
  async vote(conversationId: string, seq: number, choices: number[]): Promise<void> {
    if (!this.me) return;
    this.applyVote(conversationId, seq, this.me.id, choices);
    await this.sendControl(conversationId, encodeVote(seq, choices), 'control');
  }

  /** Stop a poll I created from taking votes. */
  async closePoll(conversationId: string, seq: number): Promise<void> {
    const msg = (this.state.messages[conversationId] ?? []).find((m) => m.seq === seq);
    if (!msg?.mine || !msg.poll || msg.poll.closed) return;
    this.updateMessage(conversationId, seq, (m) => (m.poll ? { ...m, poll: { ...m.poll, closed: true } } : m));
    await this.sendControl(conversationId, encodePollClose(seq), 'control');
  }

  /**
   * A view-once photo or video was opened: forget its key on this device (the decrypted copy too) and tell the
   * sender. This is a promise the app keeps, not a cryptographic one — the person could have photographed the screen.
   */
  async consumeViewOnce(conversationId: string, seq: number): Promise<void> {
    const msg = (this.state.messages[conversationId] ?? []).find((m) => m.seq === seq);
    if (!msg || msg.mine || !msg.once || !msg.attachment) return;
    forgetAttachmentUrl(msg.attachment.blobId);
    const kind = onceKind(msg.attachment.mime);
    this.updateMessage(conversationId, seq, (m) => {
      const next: UiMessage = { ...m, viewed: { kind } };
      delete next.attachment;
      return next;
    });
    await this.sendControl(conversationId, encodeViewed(seq), 'control');
  }

  /**
   * Forward messages into other conversations. Each copy is a new message marked "Forwarded", encrypted for its
   * target; an attachment's ciphertext is uploaded again for each target (a blob is readable only inside the
   * conversation it was uploaded to). Returns how many copies were queued.
   */
  async forwardMessages(sourceId: string, messageIds: string[], targetIds: string[]): Promise<number> {
    const source = this.state.messages[sourceId] ?? [];
    // Polls, view-once media and live locations do not forward (as in WhatsApp); a static location and a contact card do.
    const picked = messageIds
      .map((id) => source.find((m) => m.id === id))
      .filter((m): m is UiMessage => !!m && !m.deleted && !m.service && !m.poll && !m.once && !m.viewed && !m.location?.live && (!!m.text || !!m.attachment || !!m.location || !!m.contact));
    let sent = 0;
    for (const target of targetIds) {
      for (const m of picked) {
        try {
          const file = m.attachment ? await reuploadAttachment(m.attachment, target) : undefined;
          await this.sendContent(target, {
            text: m.text,
            ...(file ? { file } : {}),
            ...(m.location ? { loc: { lat: m.location.lat, lon: m.location.lon, ...(m.location.acc !== undefined ? { acc: m.location.acc } : {}) } } : {}),
            ...(m.contact ? { contact: m.contact } : {}),
            fwd: true,
            mentions: this.mentionsIn(target, m.text),
          });
          sent += 1;
        } catch (e) {
          this.emit({ error: e instanceof Error ? e.message : String(e) });
        }
      }
    }
    return sent;
  }

  /** Send a not-sent message again, encrypted afresh (the group may have moved on since), under a new id. */
  async retrySend(conversationId: string, id: string): Promise<void> {
    const msg = this.state.messages[conversationId]?.find((m) => m.id === id);
    if (!msg?.failed) return;
    await this.dropQueued(id);
    // It goes out now, after whatever was sent meanwhile, so it moves to the end of the thread.
    this.removeById(conversationId, id);
    await this.sendContent(conversationId, {
      text: msg.text,
      ...(msg.attachment ? { file: msg.attachment } : {}),
      ...(msg.poll ? { poll: { q: msg.poll.q, opts: msg.poll.opts, multi: msg.poll.multi, ...(msg.poll.quiz !== undefined ? { quiz: msg.poll.quiz } : {}) } } : {}),
      ...(msg.location ? { loc: { lat: msg.location.lat, lon: msg.location.lon, ...(msg.location.acc !== undefined ? { acc: msg.location.acc } : {}) } } : {}),
      ...(msg.contact ? { contact: msg.contact } : {}),
      ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
      ...(msg.forwarded ? { fwd: true } : {}),
      ...(msg.mentions ? { mentions: msg.mentions } : {}),
      ...(msg.once ? { once: true } : {}),
      ...(msg.silent ? { silent: true } : {}),
      ...(msg.sticker ? { sticker: true } : {}),
    });
  }

  /** Delete a not-sent message from this device; it never reached anyone. */
  async discardUnsent(conversationId: string, id: string): Promise<void> {
    await this.dropQueued(id);
    this.removeById(conversationId, id);
  }

  // ── changes to earlier messages ──

  /** Toggle the current user's reaction on a message (referenced by its `seq`). */
  async sendReaction(conversationId: string, targetSeq: number, emoji: string): Promise<void> {
    if (!this.me) return;
    const target = (this.state.messages[conversationId] ?? []).find((m) => m.seq === targetSeq);
    if (!target) return;
    const remove = !!target.reactions?.find((r) => r.emoji === emoji)?.by.includes(this.me.id);
    this.applyReaction(conversationId, targetSeq, emoji, this.me.id, remove); // optimistic
    await this.sendControl(conversationId, encodeReaction(targetSeq, emoji, remove), 'reaction');
  }

  /** Replace the text of one of my messages, for everyone. Only within EDIT_WINDOW_MS of sending it. */
  async editMessage(conversationId: string, seq: number, text: string): Promise<void> {
    if (!this.me) return;
    const target = (this.state.messages[conversationId] ?? []).find((m) => m.seq === seq);
    const body = text.trim();
    if (!target || !target.mine || target.deleted || target.service || Date.now() - target.ts > EDIT_WINDOW_MS) return;
    if (body === target.text || (!body && !target.attachment)) return;
    const mentions = this.mentionsIn(conversationId, body);
    this.applyEdit(conversationId, seq, this.me.id, body, Date.now(), mentions); // optimistic
    await this.sendControl(conversationId, encodeEdit(seq, body, mentions), 'control');
  }

  /** Pin or unpin a message for everyone in the conversation. */
  async togglePin(conversationId: string, seq: number): Promise<void> {
    if (!this.me) return;
    const unpin = (this.state.local[conversationId]?.pins ?? []).includes(seq);
    const notice = this.applyPin(conversationId, seq, unpin);
    if (!notice) return;
    await this.sendControl(conversationId, encodePin(seq, unpin), 'control', notice);
  }

  /** Star or unstar a message on this device only. */
  toggleStar(conversationId: string, seq: number): void {
    this.updateMessage(conversationId, seq, (m) => {
      const next = { ...m };
      if (m.starred) delete next.starred;
      else next.starred = true;
      return next;
    });
  }

  private async sendControl(conversationId: string, payload: string, kind: 'reaction' | 'control', notice?: ServiceNotice): Promise<void> {
    try {
      const { ciphertext } = await chatWorker.encrypt(conversationId, payload);
      await this.enqueue({ clientId: crypto.randomUUID(), conversationId, ciphertext, kind, createdAt: Date.now(), attempts: 0, ...(notice ? { notice } : {}) });
    } catch (e) {
      this.emit({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  private applyReaction(conversationId: string, targetSeq: number, emoji: string, senderId: string, remove: boolean): void {
    this.updateMessage(conversationId, targetSeq, (m) => {
      const reactions = (m.reactions ?? []).map((r) => ({ emoji: r.emoji, by: [...r.by] }));
      let entry = reactions.find((r) => r.emoji === emoji);
      if (remove) {
        if (entry) entry.by = entry.by.filter((u) => u !== senderId);
      } else {
        if (!entry) {
          entry = { emoji, by: [] };
          reactions.push(entry);
        }
        if (!entry.by.includes(senderId)) entry.by.push(senderId);
      }
      return { ...m, reactions: reactions.filter((r) => r.by.length > 0) };
    });
  }

  /** Only the message's own sender may edit it; anything else (a forged edit from another member) is ignored. */
  private applyEdit(conversationId: string, targetSeq: number, senderId: string, text: string, ts: number, mentions?: string[]): void {
    this.updateMessage(conversationId, targetSeq, (m) => {
      if (m.senderId !== senderId || m.deleted || m.service) return m;
      const edits = [...(m.edits ?? []), { text: m.text, ts: m.editedAt ?? m.ts }].slice(-MAX_EDITS);
      const next: UiMessage = { ...m, text, editedAt: ts, edits };
      if (mentions?.length) next.mentions = mentions;
      else delete next.mentions;
      return next;
    });
  }

  /** Update the pinned list; returns the timeline notice, or null when nothing changed. */
  private applyPin(conversationId: string, targetSeq: number, unpin: boolean): ServiceNotice | null {
    const local = this.state.local[conversationId] ?? { pins: [] };
    const has = local.pins.includes(targetSeq);
    if (unpin === !has) return null;
    const target = (this.state.messages[conversationId] ?? []).find((m) => m.seq === targetSeq);
    const pins = unpin ? local.pins.filter((s) => s !== targetSeq) : [...local.pins, targetSeq].slice(-MAX_PINS);
    this.setLocal(conversationId, { ...local, pins });
    return { kind: 'pin', targetSeq, ...(unpin ? { unpin: true } : {}), excerpt: target ? excerpt(target, 60) : 'a message' };
  }

  /** A timeline notice stored at its own seq, like a message. */
  private async addNotice(conversationId: string, seq: number, senderId: string, ts: number, notice: ServiceNotice): Promise<void> {
    const body: MessageBody = { text: '', service: notice };
    await putMessage({ ...body, key: `${conversationId}:${seq}`, conversationId, seq, senderId, ts }).catch(() => undefined);
    this.addMessage(conversationId, { ...body, id: `${conversationId}:${seq}`, conversationId, senderId, ts, seq, pending: false, mine: senderId === this.me?.id });
  }

  /** Update a not-yet-confirmed local message by its client id (it has no `seq` yet). */
  private updateById(conversationId: string, id: string, updater: (m: UiMessage) => UiMessage): void {
    const list = this.state.messages[conversationId];
    if (!list) return;
    const idx = list.findIndex((m) => m.id === id);
    if (idx === -1) return;
    const next = [...list];
    next[idx] = updater(list[idx]!);
    this.setMessages(conversationId, next);
  }

  private removeById(conversationId: string, id: string): void {
    const list = this.state.messages[conversationId];
    if (!list) return;
    this.setMessages(
      conversationId,
      list.filter((m) => m.id !== id),
    );
  }

  private updateMessage(conversationId: string, seq: number, updater: (m: UiMessage) => UiMessage): void {
    const list = this.state.messages[conversationId];
    if (!list) return;
    const idx = list.findIndex((m) => m.seq === seq);
    if (idx === -1) return;
    const updated = updater(list[idx]!);
    if (updated === list[idx]) return;
    const next = [...list];
    next[idx] = updated;
    this.setMessages(conversationId, next);
    // A deleted message must never be written back to the cache we just purged.
    if (updated.seq !== null && !updated.deleted) void putMessage(this.toStored(updated));
  }

  /** Delete one of my own messages for everyone. The server refuses if it isn't mine. */
  deleteMessage(conversationId: string, seq: number): void {
    this.wsSend({ t: 'delete', conversationId, seq });
  }

  /** Remove a message from this device only, leaving the peer's copy alone. */
  async hideMessage(conversationId: string, seq: number): Promise<void> {
    await dbDeleteMessage(conversationId, seq).catch(() => undefined);
    const list = this.state.messages[conversationId];
    if (list) this.setMessages(conversationId, list.filter((m) => m.seq !== seq));
  }

  // ── calls ──

  /** Receive opened call signals (the call manager registers here). */
  onSignal(handler: ((conversationId: string, from: string, plaintext: string) => void) | null): void {
    this.signalHandler = handler;
  }

  /**
   * Send a call signal to one member, sealed in the worker with a key exported from the group's current epoch.
   * Signals are relayed live and never stored: false when the socket is not open.
   */
  async sendSignal(conversationId: string, to: string, plaintext: string, opts: { ring?: boolean } = {}): Promise<boolean> {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    const { sealed } = await chatWorker.sealSignal(conversationId, plaintext);
    this.wsSend({ t: 'signal', conversationId, to, data: sealed, ...(opts.ring ? { ring: true } : {}) });
    return true;
  }

  /** The caller records the call in the conversation (an encrypted message) once it is over. */
  async sendCallLog(conversationId: string, call: CallSpec): Promise<void> {
    await this.sendContent(conversationId, { text: '', call });
  }

  /** Ask to join a group by its invite link. The group appears once an admin's client has added me. */
  async joinInvite(code: string): Promise<{ conversationId: string; joined?: boolean; requested?: boolean; approval?: boolean }> {
    const res = await api.chat.joinInvite(code);
    if (res.joined) await this.refreshConversations();
    return res;
  }

  // ── drafts, typing, receipts ──

  /** Keep what is typed in the composer; written to IndexedDB shortly after, without re-rendering. */
  saveDraft(conversationId: string, text: string): void {
    const prev = this.draftTimers.get(conversationId);
    if (prev) clearTimeout(prev);
    this.draftTimers.set(
      conversationId,
      setTimeout(() => {
        this.draftTimers.delete(conversationId);
        const local = this.state.local[conversationId] ?? { pins: [] };
        const next: ConvLocal = { pins: local.pins, ...(text.trim() ? { draft: text } : {}) };
        void putConvState(conversationId, next).catch(() => undefined);
        // Kept in memory without emitting: the composer that typed it already shows it.
        this.state = { ...this.state, local: { ...this.state.local, [conversationId]: next } };
      }, 400),
    );
  }

  /** Leaving a conversation: store its draft now and let the list show it. */
  commitDraft(conversationId: string, text: string): void {
    const prev = this.draftTimers.get(conversationId);
    if (prev) clearTimeout(prev);
    this.draftTimers.delete(conversationId);
    const local = this.state.local[conversationId] ?? { pins: [] };
    if ((local.draft ?? '') === (text.trim() ? text : '')) return;
    this.setLocal(conversationId, { pins: local.pins, ...(text.trim() ? { draft: text } : {}) });
  }

  sendTyping(conversationId: string): void {
    if (this.state.privacy.typingIndicators) this.wsSend({ t: 'typing', conversationId });
  }

  // ── my own view of a conversation, blocking, privacy, reports ──

  /** Mute until a time (ms), for good ('forever'), or unmute (null). */
  async setMuted(conversationId: string, until: number | 'forever' | null): Promise<void> {
    await api.chat.updateSettings(conversationId, { mutedUntil: until });
    await this.refreshConversations();
  }
  async setArchived(conversationId: string, archived: boolean): Promise<void> {
    await api.chat.updateSettings(conversationId, { archived });
    await this.refreshConversations();
  }
  async setPinned(conversationId: string, pinned: boolean): Promise<void> {
    await api.chat.updateSettings(conversationId, { pinned });
    await this.refreshConversations();
  }
  /** Mark as unread (a reminder for later), or as read up to the newest message. */
  async setUnread(conversationId: string, unread: boolean): Promise<void> {
    if (unread) await api.chat.updateSettings(conversationId, { markedUnread: true });
    else {
      const last = (this.state.messages[conversationId] ?? []).reduce((n, m) => Math.max(n, m.seq ?? 0), 0);
      if (last) {
        this.emit({ myRead: { ...this.state.myRead, [conversationId]: Math.max(0, last - 1) } });
        this.markRead(conversationId, last);
      }
      await api.chat.updateSettings(conversationId, { markedUnread: false });
    }
    await this.refreshConversations();
  }
  /** Accept a message request: from now on my receipts, typing and presence are shared in it. */
  async acceptRequest(conversationId: string): Promise<void> {
    await api.chat.updateSettings(conversationId, { accepted: true });
    await this.refreshConversations();
    void this.serial(conversationId, () => this.upgrade(conversationId, true));
    // The reads and deliveries made while it was a request were kept quiet; share them now.
    const last = (this.state.messages[conversationId] ?? []).reduce((n, m) => Math.max(n, !m.mine && m.seq ? m.seq : 0), 0);
    if (last) {
      this.wsSend({ t: 'recv', conversationId, seq: last });
      const read = this.state.myRead[conversationId] ?? 0;
      if (read) this.wsSend({ t: 'read', conversationId, seq: read, ...(this.state.privacy.readReceipts ? {} : { quiet: true }) });
    }
  }

  /** Set the disappearing-message timer for everyone (the server applies it) and leave a notice in the timeline. */
  async setTimer(conversationId: string, seconds: number | null): Promise<void> {
    await api.chat.setTtl(conversationId, seconds);
    await this.refreshConversations();
    await this.sendControl(conversationId, encodeTimer(seconds), 'control', { kind: 'timer', seconds });
  }

  async block(userId: string): Promise<void> {
    await api.chat.block(userId);
    if (!this.state.blocked.includes(userId)) this.emit({ blocked: [...this.state.blocked, userId] });
  }
  async unblock(userId: string): Promise<void> {
    await api.chat.unblock(userId);
    this.emit({ blocked: this.state.blocked.filter((x) => x !== userId) });
    // What they sent meanwhile comes in now, and with it any step of the move to post-quantum encryption.
    for (const c of this.state.conversations) {
      if (c.kind !== 'dm' || !this.state.classical.includes(c.id) || !c.peers.some((p) => p.id === userId)) continue;
      void this.serial(c.id, () => this.catchUp(c.id).then(() => this.upgrade(c.id, true)));
    }
  }

  async setPrivacy(patch: Partial<PrivacySettings>): Promise<void> {
    this.emit({ privacy: await api.chat.setPrivacy(patch) });
  }

  /**
   * Report someone to the moderators. `evidence` is what this device decrypted and the reporter chose to send: the
   * server cannot read the conversation, so nothing else reaches the moderators.
   */
  async report(input: { conversationId?: string; userId?: string; reason: ReportReason; details?: string; evidence?: ReportEvidence[]; block?: boolean }): Promise<void> {
    await api.chat.report(input);
    if (input.block && input.userId && !this.state.blocked.includes(input.userId)) this.emit({ blocked: [...this.state.blocked, input.userId] });
  }

  /** Remove this conversation's messages from this device only (others keep theirs; the server keeps ciphertext). */
  async clearChat(conversationId: string): Promise<void> {
    for (const m of this.state.messages[conversationId] ?? []) if (m.seq !== null) await dbDeleteMessage(conversationId, m.seq).catch(() => undefined);
    this.setMessages(
      conversationId,
      (this.state.messages[conversationId] ?? []).filter((m) => m.seq === null),
    );
  }

  /** Clear it here and archive it; a new message brings it back to the list. */
  async deleteChat(conversationId: string): Promise<void> {
    await this.clearChat(conversationId);
    await this.setArchived(conversationId, true);
  }

  /** I have read up to `seq`. Shared as a receipt unless read receipts are off on this device. */
  markRead(conversationId: string, seq: number): void {
    if (seq <= 0 || seq <= (this.state.myRead[conversationId] ?? 0)) return;
    this.emit({ myRead: { ...this.state.myRead, [conversationId]: seq } });
    this.wsSend({ t: 'read', conversationId, seq, ...(this.state.privacy.readReceipts ? {} : { quiet: true }) });
  }

  /** Delivery receipts go out together, a moment after the messages that earned them. */
  private queueRecv(conversationId: string, seq: number): void {
    this.recvQueue.set(conversationId, Math.max(this.recvQueue.get(conversationId) ?? 0, seq));
    if (this.recvTimer) return;
    this.recvTimer = setTimeout(() => {
      this.recvTimer = null;
      for (const [conv, s] of this.recvQueue) this.wsSend({ t: 'recv', conversationId: conv, seq: s });
      this.recvQueue.clear();
    }, 500);
  }

  // ── outbound: the outbox, one frame on the wire at a time ──

  /** Strictly increasing enqueue times: the outbox is replayed in this order after a reload. */
  private stamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  private async enqueue(entry: OutboxEntry): Promise<void> {
    // The order frames are queued in is the order they were encrypted in; a caller's own timestamp (taken
    // before an upload, say) is not, so `createdAt` is set here and `ui.ts` stays the displayed time.
    entry.createdAt = this.stamp();
    this.outbox.push(entry);
    try {
      await putOutbox(entry);
    } catch (e) {
      // Still sent from memory this visit; it just would not survive a reload.
      // eslint-disable-next-line no-console
      console.warn('chat: could not store an outgoing frame', e);
    }
    this.pump();
  }

  /** Queue a commit; resolves once the server has stored it. Commits are retried without a limit. */
  private sendCommit(conversationId: string, commit: string): Promise<void> {
    const clientId = crypto.randomUUID();
    const stored = new Promise<void>((resolve, reject) => this.waiters.set(clientId, { resolve, reject }));
    void this.enqueue({ clientId, conversationId, ciphertext: commit, kind: 'commit', createdAt: Date.now(), attempts: 0 });
    return stored;
  }

  /** Put the oldest queued frame on the wire, if the socket is up, caught up, and not already busy. */
  private pump(): void {
    const ws = this.ws;
    if (this.stopped || this.inFlight || !this.synced || !ws || ws.readyState !== WebSocket.OPEN) return;
    // A conversation held by slow mode keeps its order: nothing queued after the held frame overtakes it.
    const now = Date.now();
    const held = new Set<string>();
    let entry: OutboxEntry | undefined;
    for (const e of this.outbox) {
      if (e.failed || held.has(e.conversationId)) continue;
      if (e.holdUntil && e.holdUntil > now) {
        held.add(e.conversationId);
        continue;
      }
      entry = e;
      break;
    }
    if (!entry) return;
    entry.attempts += 1;
    void putOutbox(entry).catch(() => undefined);
    this.inFlight = { clientId: entry.clientId, timer: setTimeout(() => this.onSendTimeout(entry.clientId), SEND_TIMEOUT_MS) };
    const frame: ClientFrame = {
      t: 'send',
      conversationId: entry.conversationId,
      ciphertext: entry.ciphertext,
      clientId: entry.clientId,
      ...(entry.blobIds?.length ? { blobIds: entry.blobIds } : {}),
      // Everything but a message is a control frame, which members may send even in announcement mode.
      ...(entry.kind !== 'message' ? { control: true } : {}),
      ...(entry.kind === 'commit' ? { keys: true } : {}),
      ...(entry.silent ? { silent: true } : {}),
    };
    ws.send(JSON.stringify(frame));
  }

  /**
   * The server would not store a frame. Slow mode: hold it (and its conversation's queue) until the time the server
   * named, then send it again; not a failed attempt. Admins only: it can never go, so it fails like any refused send.
   */
  private onRefused(clientId: string, reason: 'slow_mode' | 'admins_only', retryAfter?: number): void {
    if (this.inFlight?.clientId === clientId) {
      if (this.inFlight.timer) clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    const entry = this.outbox.find((e) => e.clientId === clientId);
    if (!entry) {
      this.pump();
      return;
    }
    if (reason === 'slow_mode') {
      entry.holdUntil = Date.now() + Math.min(Math.max(retryAfter ?? 1000, 250), 3_600_000) + 250;
      entry.attempts = Math.max(0, entry.attempts - 1);
      void putOutbox(entry).catch(() => undefined);
      this.scheduleHold();
      this.pump();
      return;
    }
    if (entry.kind === 'message') this.emit({ error: 'Only admins can send messages in this group.' });
    void this.giveUp(entry);
  }

  /** One timer for the earliest slow-mode hold, so the outbox wakes when it ends. */
  private scheduleHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    const now = Date.now();
    const next = Math.min(...this.outbox.filter((e) => !e.failed && e.holdUntil && e.holdUntil > now).map((e) => e.holdUntil!));
    if (!Number.isFinite(next)) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.pump();
      this.scheduleHold();
    }, next - now + 20);
  }

  /**
   * No `delivered` in time. The frame may have been stored with its answer lost, or refused (rate limit,
   * membership); only the server's history can tell. Look for it there before sending it again, keeping
   * the slot taken meanwhile so nothing overtakes it.
   */
  private onSendTimeout(clientId: string): void {
    if (this.inFlight?.clientId !== clientId) return;
    this.inFlight.timer = null;
    const entry = this.outbox.find((e) => e.clientId === clientId);
    if (!entry) {
      this.inFlight = null;
      this.pump();
      return;
    }
    let checked = false;
    let gone = false;
    void this.serial(entry.conversationId, async () => {
      try {
        await this.catchUp(entry.conversationId);
        checked = true;
      } catch (e) {
        // 403/404: this account is no longer in the conversation (it left, or was removed), so no send to
        // it can succeed — the gateway answers "not a member" with no clientId every time.
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) gone = true;
        else throw e;
      }
    }).then(async () => {
      // The catch-up reads only after this device's cursor; a frame stored before the cursor moved past it is
      // settled from the newest history instead (it must never be sent twice: a commit sent twice splits the group).
      if (this.outbox.includes(entry) && !gone) {
        const recent = await api.chat.listMessages(entry.conversationId, { limit: 50 }).catch(() => [] as ChatMessageDTO[]);
        const stored = recent.find((m) => m.senderId === this.me?.id && m.ciphertext === entry.ciphertext);
        if (stored) await this.settle(entry, stored.seq, stored.expiresAt);
      }
      if (this.inFlight?.clientId === clientId) this.inFlight = null;
      if (!this.outbox.includes(entry)) {
        this.pump(); // the catch-up found it on the server and settled it
        return;
      }
      if (gone) {
        void this.giveUp(entry, true);
        return;
      }
      const limit = entry.kind === 'commit' ? Number.POSITIVE_INFINITY : MAX_SEND_ATTEMPTS;
      // Resends whose check failed (the history request errored) count as well, at twice the limit, so a
      // check that keeps failing cannot keep one frame at the head of the queue forever.
      if ((checked && entry.attempts >= limit) || entry.attempts >= limit * 2) void this.giveUp(entry);
      else {
        // A commit is retried without limit, so it backs off: its conversation waits, every other chat keeps sending.
        if (entry.kind === 'commit' && entry.attempts >= 2) {
          entry.holdUntil = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(entry.attempts, 6));
          void putOutbox(entry).catch(() => undefined);
          this.scheduleHold();
        }
        this.pump();
      }
    });
  }

  private async onDelivered(conversationId: string, clientId: string, seq: number, expiresAt?: number): Promise<void> {
    const entry = this.outbox.find((e) => e.clientId === clientId);
    const cursor = (await getCursor(conversationId)) ?? 0;
    if (entry?.kind === 'commit' && this.state.classical.includes(conversationId)) {
      // A step of the move to post-quantum encryption counts in its place among everyone's: read what came before it first.
      if (seq > cursor + 1) return this.catchUp(conversationId);
      await this.ownFrame(conversationId, entry.ciphertext, seq);
    }
    if (entry) await this.settle(entry, seq, expiresAt);
    // Keep the cursor contiguous through my own messages, so the next message from a peer arrives in order
    // (seq = cursor + 1) and needs no catch-up fetch.
    if (seq === cursor + 1) await setCursor(conversationId, seq);
  }

  /** The server stored this frame as `seq`: drop it from the outbox and confirm what it carried. */
  private async settle(entry: OutboxEntry, seq: number, expiresAt?: number): Promise<void> {
    const i = this.outbox.indexOf(entry);
    if (i !== -1) this.outbox.splice(i, 1);
    if (this.inFlight?.clientId === entry.clientId) {
      if (this.inFlight.timer) clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    await deleteOutbox(entry.clientId).catch(() => undefined);
    if (entry.kind === 'message') this.finalizeSent(entry.conversationId, entry.clientId, seq, expiresAt);
    if (entry.notice && this.me) await this.addNotice(entry.conversationId, seq, this.me.id, entry.createdAt, entry.notice);
    this.waiters.get(entry.clientId)?.resolve();
    this.waiters.delete(entry.clientId);
    this.pump();
  }

  /**
   * Out of attempts: a message stays as "not sent" (Retry / Delete) and a reaction is dropped. With `gone`
   * (the account is no longer in the conversation) everything for it is dropped, commits included.
   */
  private async giveUp(entry: OutboxEntry, gone = false): Promise<void> {
    if (entry.kind === 'message' && !gone) {
      entry.failed = true;
      await putOutbox(entry).catch(() => undefined);
      this.updateById(entry.conversationId, entry.clientId, (m) => ({ ...m, pending: false, failed: true }));
    } else {
      const i = this.outbox.indexOf(entry);
      if (i !== -1) this.outbox.splice(i, 1);
      await deleteOutbox(entry.clientId).catch(() => undefined);
      if (entry.kind === 'message') this.removeById(entry.conversationId, entry.clientId);
      if (entry.kind === 'control' && !gone) this.emit({ error: "A change to a message couldn't be delivered. Try it again." });
    }
    this.waiters.get(entry.clientId)?.reject(new Error(gone ? "You're no longer in this conversation." : 'The server did not accept it.'));
    this.waiters.delete(entry.clientId);
    this.pump();
  }

  private async dropQueued(clientId: string): Promise<void> {
    const i = this.outbox.findIndex((e) => e.clientId === clientId);
    if (i !== -1) this.outbox.splice(i, 1);
    if (this.inFlight?.clientId === clientId) {
      if (this.inFlight.timer) clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    this.waiters.get(clientId)?.reject(new Error('Dropped before the server stored it.'));
    this.waiters.delete(clientId);
    await deleteOutbox(clientId).catch(() => undefined);
    this.pump();
  }

  // ── WebSocket ──
  private connectWs(): void {
    if (this.stopped) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const token = getDeviceToken();
    const ws = token ? new WebSocket(`${proto}://${location.host}/ws`, [`cf-device.${token}`]) : new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.emit({ listening: {} }); // songs that ended while I was away; the answers to these bring the others
      for (const c of this.allConversations()) this.wsSend({ t: 'sub', conversationId: c.id });
      this.awaySent = false;
      this.reportActive(document.hidden);
      // What arrived while the socket was down — and whether my last frames got through — is only in the
      // server's history: catch up first, then send what is still queued.
      void this.syncAll().then(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        this.synced = true;
        this.pump();
      });
    };
    ws.onmessage = (e) => {
      try {
        this.handleFrame(JSON.parse(typeof e.data === 'string' ? e.data : '') as ServerFrame);
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return; // an old socket, or forgetDevice closed it
      this.synced = false;
      if (e.code === 4401) {
        // This browser was removed from my devices (or its device is unknown): it holds no live keys any more. Stop
        // reconnecting; opening Chat again sets it up as a new device to link.
        this.stopped = true;
        this.emit({ error: 'This browser was removed from your devices. Reload to link it again.' });
        return;
      }
      if (this.inFlight) {
        // Its fate is unknown; the catch-up after reconnecting settles or resends it.
        if (this.inFlight.timer) clearTimeout(this.inFlight.timer);
        this.inFlight = null;
      }
      if (this.wsTimer) clearTimeout(this.wsTimer);
      this.wsTimer = setTimeout(() => this.connectWs(), 2000);
    };
    ws.onerror = () => ws.close();
  }
  private wsSend(frame: ClientFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /** Report online/away to peers when the tab is hidden/shown. */
  private installAway(): void {
    document.addEventListener('visibilitychange', () => this.reportActive(document.hidden));
  }
  private reportActive(away: boolean): void {
    if (away === this.awaySent) return;
    this.awaySent = away;
    this.wsSend({ t: 'active', away });
  }

  private handleFrame(f: ServerFrame): void {
    switch (f.t) {
      case 'message': {
        // A conversation someone else just started: creating a DM sends no 'conversation' frame, so the
        // list would show it only after a reload.
        if (!this.convById(f.conversationId)) void this.refreshConversations().catch(() => undefined);
        // The sender stopped typing: their message is here.
        this.clearTyping(f.conversationId, f.senderId);
        const m: ChatMessageDTO = {
          id: f.id,
          conversationId: f.conversationId,
          senderId: f.senderId,
          ...(f.senderDevice ? { senderDevice: f.senderDevice } : {}),
          seq: f.seq,
          ciphertext: f.ciphertext,
          createdAt: f.createdAt,
          ...(f.expiresAt ? { expiresAt: f.expiresAt } : {}),
        };
        void this.serial(f.conversationId, async () => {
          const cursor = (await getCursor(f.conversationId)) ?? 0;
          if (m.seq <= cursor) return; // a catch-up already processed it
          // Next in line: process it. After a gap (frames missed while away or reconnecting), fetch
          // everything after the cursor instead — this message included.
          if (m.seq === cursor + 1) await this.ingest(f.conversationId, m, true);
          else await this.catchUp(f.conversationId);
        });
        break;
      }
      case 'delivered':
        void this.serial(f.conversationId, () => this.onDelivered(f.conversationId, f.clientId, f.seq, f.expiresAt));
        break;
      case 'typing':
        this.setTyping(f.conversationId, f.userId);
        break;
      case 'presence':
        this.emit({ presence: { ...this.state.presence, [f.userId]: { online: f.online, ...(f.state ? { state: f.state } : {}), ...(f.lastSeenAt ? { lastSeenAt: f.lastSeenAt } : {}) } } });
        break;
      case 'listening': {
        const listening = { ...this.state.listening };
        if (f.song) listening[f.userId] = f.song;
        else delete listening[f.userId];
        this.emit({ listening });
        break;
      }
      case 'profile': {
        const next: Partial<ConversationPeer> = { ...(this.state.profiles[f.userId] ?? {}), id: f.userId };
        if (f.name !== undefined) next.name = f.name;
        if (f.username !== undefined) next.username = f.username;
        if (f.email !== undefined) next.email = f.email;
        if (f.image !== undefined) next.image = f.image;
        if (f.statusEmoji !== undefined) next.statusEmoji = f.statusEmoji;
        if (f.statusText !== undefined) next.statusText = f.statusText;
        this.emit({ profiles: { ...this.state.profiles, [f.userId]: next } });
        break;
      }
      case 'conversation':
        // Membership or title changed — refetch rather than trying to patch state from the wire.
        void this.refreshConversations();
        break;
      case 'refused':
        this.onRefused(f.clientId, f.reason, f.retryAfter);
        break;
      case 'folders':
        void this.loadFolders();
        break;
      case 'devices':
        // A device of mine was approved (here or elsewhere), renamed or removed.
        this.emit({ devicesVersion: this.state.devicesVersion + 1 });
        void this.syncMyDevices();
        break;
      case 'deleted': {
        // Drop the cached plaintext too — otherwise "delete for everyone" would only hide it.
        void dbDeleteMessage(f.conversationId, f.seq);
        this.updateMessage(f.conversationId, f.seq, (m) => {
          const gone: UiMessage = { id: m.id, conversationId: m.conversationId, senderId: m.senderId, ts: m.ts, seq: m.seq, pending: false, mine: m.mine, text: '', deleted: true };
          return gone;
        });
        const local = this.state.local[f.conversationId];
        if (local?.pins.includes(f.seq)) this.setLocal(f.conversationId, { ...local, pins: local.pins.filter((s) => s !== f.seq) });
        break;
      }
      case 'read':
        if (f.userId === this.me?.id) {
          // My other tab or device read it.
          if (f.seq > (this.state.myRead[f.conversationId] ?? 0)) this.emit({ myRead: { ...this.state.myRead, [f.conversationId]: f.seq } });
        } else {
          this.emit({ reads: bump(this.state.reads, f.conversationId, f.userId, f.seq), delivered: bump(this.state.delivered, f.conversationId, f.userId, f.seq) });
        }
        break;
      case 'recv':
        this.emit({ delivered: bump(this.state.delivered, f.conversationId, f.userId, f.seq) });
        break;
      case 'signal':
        void chatWorker
          .openSignal(f.conversationId, f.data)
          .then(({ plaintext }) => this.signalHandler?.(f.conversationId, f.from, plaintext))
          .catch(() => undefined); // another epoch, or not for this group: nothing to act on
        break;
      case 'error':
        // Errors carry no clientId. A refused send shows up as a missing `delivered` (onSendTimeout).
        // eslint-disable-next-line no-console
        console.warn('chat: server error', f.message);
        break;
    }
  }

  private finalizeSent(conversationId: string, clientId: string, seq: number, expiresAt?: number): void {
    const list = this.state.messages[conversationId];
    if (!list) return;
    const idx = list.findIndex((m) => m.id === clientId);
    if (idx === -1) return; // not a tracked message (e.g. a reaction send) — ignore
    const updated = { ...list[idx]!, seq, pending: false, failed: false, ...(expiresAt ? { expiresAt } : {}) };
    const next = [...list];
    next[idx] = updated;
    this.setMessages(conversationId, next);
    void putMessage(this.toStored(updated));
    const share = this.liveShares.get(clientId);
    if (share) share.seq = seq;
  }

  private setTyping(conversationId: string, userId: string): void {
    const conv = { ...(this.state.typing[conversationId] ?? {}), [userId]: Date.now() + TYPING_MS };
    this.emit({ typing: { ...this.state.typing, [conversationId]: conv } });
    this.scheduleTypingSweep();
  }

  private clearTyping(conversationId: string, userId: string): void {
    const conv = this.state.typing[conversationId];
    if (!conv?.[userId]) return;
    const next = { ...conv };
    delete next[userId];
    this.emit({ typing: { ...this.state.typing, [conversationId]: next } });
  }

  /** Drop expired typing entries; reschedules itself while any remain. */
  private scheduleTypingSweep(): void {
    if (this.typingTimer) return;
    this.typingTimer = setTimeout(() => {
      this.typingTimer = null;
      const now = Date.now();
      let changed = false;
      let left = false;
      const typing: ChatState['typing'] = {};
      for (const [conv, users] of Object.entries(this.state.typing)) {
        const kept = Object.fromEntries(Object.entries(users).filter(([, until]) => until > now));
        if (Object.keys(kept).length !== Object.keys(users).length) changed = true;
        if (Object.keys(kept).length) left = true;
        typing[conv] = kept;
      }
      if (changed) this.emit({ typing });
      if (left) this.scheduleTypingSweep();
    }, 1000);
  }

  private setMessages(conversationId: string, list: UiMessage[]): void {
    this.emit({ messages: { ...this.state.messages, [conversationId]: list } });
  }
  private addMessage(conversationId: string, msg: UiMessage): void {
    const list = this.state.messages[conversationId] ?? [];
    if (msg.seq !== null && list.some((m) => m.seq === msg.seq)) return; // de-dupe by seq
    this.setMessages(conversationId, [...list, msg].sort(byTime));
  }
}

/** Timeline order: confirmed messages by seq (the server's order), pending ones after them by time. */
function byTime(a: UiMessage, b: UiMessage): number {
  if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
  if (a.seq !== null) return -1;
  if (b.seq !== null) return 1;
  return a.ts - b.ts;
}

function mergeMax(current: Record<string, number> | undefined, incoming: Record<string, number>): Record<string, number> {
  const out = { ...(current ?? {}) };
  for (const [k, v] of Object.entries(incoming)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

function bump(map: Record<string, Record<string, number>>, conversationId: string, userId: string, seq: number): Record<string, Record<string, number>> {
  const conv = map[conversationId] ?? {};
  if ((conv[userId] ?? 0) >= seq) return map;
  return { ...map, [conversationId]: { ...conv, [userId]: seq } };
}

export const chatClient = new ChatClient();

// In development, a hot update of this module (or of one it imports) would leave the old client running beside the
// new one: two sockets decrypting the same messages, the second failing. Reload the page instead.
import.meta.hot?.accept(() => window.location.reload());

/** The device's position, asked for once (the browser shows its own permission prompt the first time). */
function currentPosition(): Promise<{ lat: number; lon: number; acc: number }> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser cannot share a location.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy) }),
      (e) => reject(new Error(e.code === e.PERMISSION_DENIED ? 'Location access was refused. Allow it for this site to share where you are.' : "Couldn't get your location.")),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 30_000 },
    );
  });
}
