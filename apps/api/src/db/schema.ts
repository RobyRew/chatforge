import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { user } from './auth-schema';

/**
 * Domain Postgres schema (Drizzle). The `user` identity table lives in ./auth-schema (re-exported
 * below); authentication is delegated to Logto (OIDC). NO message content is stored here —
 * converted artifacts live as E2E-encrypted blobs in object storage; only metadata + ciphertext
 * references are persisted.
 */

// `user` identity table (keyed by the Logto subject) comes from ./auth-schema.
export * from './auth-schema';

export const featureFlags = pgTable('feature_flags', {
  flag: text('flag').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
});

export const auditLog = pgTable('audit_log', {
  id: uuid('id').defaultRandom().primaryKey(),
  ts: timestamp('ts').notNull().defaultNow(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  detail: text('detail'),
});

/** Conversion metadata only — the artifact is an encrypted blob referenced by `blobRef`. */
export const conversions = pgTable('conversions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  title: text('title'),
  source: text('source').notNull(),
  target: text('target').notNull(),
  messageCount: integer('message_count').notNull().default(0),
  report: jsonb('report'),
  blobRef: text('blob_ref'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// ── Chat (CH-2) ── server stores only opaque ciphertext + membership; never plaintext. ──

export const chatConversations = pgTable('chat_conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  kind: text('kind').notNull().default('dm'), // 'dm' | 'group' | 'self' (Saved messages: only its owner) | 'story' (one person's stories)
  /** Groups only — DMs are labelled from the peer's profile. */
  title: text('title'),
  /** Groups only: the one member allowed to add or remove others. */
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  /** Disappearing messages: seconds a message lives after it is stored; null = off. */
  messageTtl: integer('message_ttl'),
  /** Groups: shown under the title. Plaintext profile data, like the title. */
  description: text('description'),
  /** Groups: picture URL (an avatar blob, plaintext like profile pictures). */
  image: text('image'),
  /** Groups: only admins send messages (announcement mode); members may still react and vote. */
  onlyAdminsSend: boolean('only_admins_send').notNull().default(false),
  /** Groups: only admins change the title, description and picture. */
  onlyAdminsEdit: boolean('only_admins_edit').notNull().default(true),
  /** Groups: a channel — shown as a broadcast to subscribers rather than a chat (always only-admins-send). */
  broadcast: boolean('broadcast').notNull().default(false),
  /** Groups: people joining by link wait for an admin to approve them. */
  joinApproval: boolean('join_approval').notNull().default(false),
  /** Groups: slow mode — seconds a plain member waits between messages (admins are exempt); null = off. */
  slowModeSec: integer('slow_mode_sec'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const chatMembers = pgTable(
  'chat_members',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** This member's own read position: drives their unread count, shown to nobody else. */
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    /** The read position this member shares with the others (a `read` frame without `quiet`). */
    receiptSeq: integer('receipt_seq').notNull().default(0),
    /** The highest `seq` this member's device reported as received (delivery receipts). */
    deliveredSeq: integer('delivered_seq').notNull().default(0),
    /** This member's own view of the conversation: muted until, archived, pinned to the top, marked unread. */
    mutedUntil: timestamp('muted_until'),
    archivedAt: timestamp('archived_at'),
    pinnedAt: timestamp('pinned_at'),
    markedUnread: boolean('marked_unread').notNull().default(false),
    /**
     * False while a DM from someone this member has not saved (and shares no group with) is a message request: until
     * they accept or reply, their receipts, typing and presence are not shared with the sender.
     */
    accepted: boolean('accepted').notNull().default(true),
    /** Groups: 'owner' (exactly one), 'admin' or 'member'. DMs: 'member'. */
    role: text('role').notNull().default('member'),
    /** When this member last sent a message (not a control frame): slow mode measures from it. */
    lastSentAt: timestamp('last_sent_at'),
    joinedAt: timestamp('joined_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.conversationId, t.userId] }) }),
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    senderId: text('sender_id')
      .notNull()
      .references(() => user.id),
    /** The device that sent it; null for messages from before linked devices. */
    senderDeviceId: uuid('sender_device_id'),
    /** The sender's client id for the frame: a resend of the same frame returns the stored row instead of a duplicate. */
    clientId: text('client_id'),
    seq: integer('seq').notNull(),
    ciphertext: text('ciphertext').notNull(), // opaque base64 (MLS in CH-3); '' once deleted
    createdAt: timestamp('created_at').notNull().defaultNow(),
    // Deleting blanks the ciphertext but keeps the row: `seq` is the shared id replies and
    // reactions reference, and removing it would leave dangling references and a hole in the order.
    deletedAt: timestamp('deleted_at'),
    /** Disappearing messages: when the expiry sweeper blanks it (the conversation's TTL at the time it was stored). */
    expiresAt: timestamp('expires_at'),
  },
  (t) => ({
    uqSeq: unique('chat_messages_conv_seq').on(t.conversationId, t.seq),
    // NULLs are distinct, so rows from before client ids never conflict.
    uqClient: unique('chat_messages_client').on(t.conversationId, t.senderId, t.clientId),
    byExpiry: index('chat_messages_expires_idx').on(t.expiresAt),
  }),
);

/** A group's invite link. One active link per group; rotating revokes the old one. */
export const chatInvites = pgTable(
  'chat_invites',
  {
    code: text('code').primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    revokedAt: timestamp('revoked_at'),
  },
  (t) => ({ byConversation: index('chat_invites_conversation_idx').on(t.conversationId) }),
);

/**
 * Someone asked to join a group by its link. An admin's client turns it into membership: the server roster changes
 * and the MLS add happens on that client, because only a member can bring someone into the MLS group.
 */
export const chatJoinRequests = pgTable(
  'chat_join_requests',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.conversationId, t.userId] }) }),
);

/**
 * A browser's Web Push subscription. The endpoint (at Google, Mozilla, Apple or Microsoft) and the keys the payload is
 * encrypted to; what is sent is only "a message or a call in conversation X".
 */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ byUser: index('push_subscriptions_user_idx').on(t.userId) }),
);

/** One person blocked another. One-directional; the blocked person is not told. */
export const chatBlocks = pgTable(
  'chat_blocks',
  {
    blockerId: text('blocker_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    blockedId: text('blocked_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.blockerId, t.blockedId] }) }),
);

/**
 * A report to the moderators. The server cannot read messages, so `evidence` holds only what the reporter's own
 * device decrypted and chose to attach (the messages they selected); it is stored in plaintext for review.
 */
export const chatReports = pgTable(
  'chat_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reporterId: text('reporter_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    reportedUserId: text('reported_user_id').references(() => user.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => chatConversations.id, { onDelete: 'set null' }),
    reason: text('reason').notNull(),
    details: text('details'),
    evidence: jsonb('evidence').$type<Array<{ senderId: string; text: string; ts: number }>>(),
    status: text('status').notNull().default('open'), // 'open' | 'resolved' | 'dismissed'
    resolvedBy: text('resolved_by'),
    resolvedAt: timestamp('resolved_at'),
    resolutionNote: text('resolution_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ byStatus: index('chat_reports_status_idx').on(t.status, t.createdAt) }),
);

/**
 * Saved contacts. One-sided: a row means "owner saved contact", and nothing is sent to or shown to
 * the contact. `nickname` is the owner's private label (plaintext, like profile names).
 */
export const chatContacts = pgTable(
  'chat_contacts',
  {
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    contactId: text('contact_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    nickname: text('nickname'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.ownerId, t.contactId] }) }),
);

export const userPresence = pgTable('user_presence', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
});

/**
 * Third-party integrations per user (P4) — currently Spotify "now playing".
 *
 * OAuth tokens are stored **encrypted at rest** (AES-256-GCM, key derived from `LOGTO_APP_SECRET`)
 * so a leaked database dump does not hand over access to the user's Spotify account. `statusText`
 * records the status *we* last wrote, so the poller can tell "the user changed their status by
 * hand" (leave it alone) from "our own stale status" (safe to replace or clear).
 */
export const userIntegrations = pgTable(
  'user_integrations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'spotify'
    accessToken: text('access_token').notNull(), // sealed
    refreshToken: text('refresh_token').notNull(), // sealed
    expiresAt: timestamp('expires_at').notNull(),
    /** The status string this integration last set, so we never clobber a manual one. */
    lastStatusText: text('last_status_text'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => ({ uqUserProvider: unique('user_integrations_user_provider').on(t.userId, t.provider) }),
);

/**
 * Registry of stored blobs (P3); the bytes themselves live in S3/MinIO under `objectKey`.
 *
 * `kind='attachment'` — a chat attachment. The bytes are **client-side encrypted** before upload
 * (the AES key travels only inside the MLS payload), so the server holds ciphertext and deliberately
 * records **no filename and no MIME type** — those are part of the encrypted payload. `conversationId`
 * exists purely for access control: only members of that conversation may fetch it.
 *
 * `kind='avatar'` — profile picture. Plaintext, like `name`/`username`/`bio` (ADR-0024), so it needs
 * a `contentType` to be served; readable by any signed-in user who knows the (random) id.
 */
export const blobs = pgTable(
  'blobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // 'attachment' | 'avatar'
    conversationId: uuid('conversation_id').references(() => chatConversations.id, { onDelete: 'cascade' }),
    contentType: text('content_type'), // avatars only; NULL for opaque attachment ciphertext
    objectKey: text('object_key').notNull(),
    size: integer('size').notNull().default(0),
    /**
     * The message this blob is attached to, once sent. NULL means "uploaded but never referenced" —
     * either still in flight or an abandoned upload, which the sweeper reclaims after a grace period.
     */
    messageSeq: integer('message_seq'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({
    byOwner: index('blobs_owner_idx').on(t.ownerId),
    byMessage: index('blobs_message_idx').on(t.conversationId, t.messageSeq),
  }),
);

/**
 * Vault: imported chats a user purposely saved, end-to-end encrypted. The server stores only the
 * opaque `ciphertext` (a sealed canonical Conversation) + light metadata; it can never read the
 * content. Optionally `linkedConversationId` ties a saved chat to a live DM.
 */
export const vaultConversations = pgTable('vault_conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  label: text('label').notNull().default(''),
  sourcePlatform: text('source_platform'),
  messageCount: integer('message_count').notNull().default(0),
  ciphertext: text('ciphertext').notNull(), // base64 sealed canonical Conversation — server can't read it
  salt: text('salt'), // base64; for passphrase-derived sealing (null when a device key is used)
  linkedConversationId: uuid('linked_conversation_id').references(() => chatConversations.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// ── Chat E2E (CH-3) ── MLS *public* artifacts only: published KeyPackages + relayed Welcomes.
// The server never sees private keys or group secrets; message bodies stay opaque in chat_messages.

/** Public MLS KeyPackages, published per device; claimed (and consumed) one-per-DM to bootstrap E2E. */
export const keyPackages = pgTable(
  'key_packages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    keyPackage: text('key_package').notNull(), // base64 wire-encoded public KeyPackage
    /** Its MLS cipher suite, as the client states it (ADR-0047). 1 = the classical one, before post-quantum keys. */
    cipherSuite: integer('cipher_suite').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ byUser: index('key_packages_user_idx').on(t.userId) }),
);

// ── RBAC ── custom roles + per-user permission grants (delegation). ──

/** Roles, system + custom. `permissions` is an array of Permission names (see rbac.ts). */
export const roles = pgTable('roles', {
  name: text('name').primaryKey(),
  label: text('label').notNull(),
  description: text('description').notNull().default(''),
  permissions: jsonb('permissions').$type<string[]>().notNull().default([]),
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

/** Per-user grants: allow/deny a single permission on top of the user's role (delegation). */
export const userGrants = pgTable(
  'user_grants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
    effect: text('effect').notNull().default('allow'), // 'allow' | 'deny'
    grantedBy: text('granted_by'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ uqUserPerm: unique('user_grants_user_perm').on(t.userId, t.permission) }),
);

/**
 * Linked devices (ADR-0045): each browser an account uses, with its own MLS keys. `approvedAt` null = waiting for a
 * device already in use to approve it with `linkCode` (stored hashed, valid until `linkExpiresAt`). The secret is
 * stored as a SHA-256 hash; requests present it in the x-cf-device header.
 */
export const chatDevices = pgTable(
  'chat_devices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    secretHash: text('secret_hash').notNull(),
    approvedAt: timestamp('approved_at'),
    revokedAt: timestamp('revoked_at'),
    /**
     * The account's first device, which already had conversations before linked devices: its leaves in those MLS groups
     * carry the bare user id as identity (later leaves use `<user id>/<device id>`).
     */
    legacy: boolean('legacy').notNull().default(false),
    linkCode: text('link_code'),
    linkExpiresAt: timestamp('link_expires_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at'),
  },
  (t) => ({ byUser: index('chat_devices_user_idx').on(t.userId) }),
);

/**
 * Which device leaves have been added to which conversation's MLS group, by whom. The insert is the lock that keeps
 * two of a person's devices from both adding a new sibling (two commits at one epoch would split the group).
 */
export const chatDeviceAdds = pgTable(
  'chat_device_adds',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => chatDevices.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.conversationId, t.deviceId] }) }),
);

/** Relayed MLS Welcomes — the server forwards opaque `mls_welcome` bytes from inviter to invitee. */
export const mlsWelcomes = pgTable(
  'mls_welcomes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => chatConversations.id, { onDelete: 'cascade' }),
    recipientId: text('recipient_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    senderId: text('sender_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    welcome: text('welcome').notNull(), // base64 wire-encoded mls_welcome
    /** The device whose KeyPackage it was made for; null = any of the recipient's devices (before linked devices). */
    recipientDeviceId: uuid('recipient_device_id').references(() => chatDevices.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => ({ byRecipient: index('mls_welcomes_recipient_idx').on(t.recipientId) }),
);
