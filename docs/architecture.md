# Architecture

## Repository layout

```
chatforge/
├── agents.md                  decision log (ADRs) — read this for *why*
├── docs/                      this documentation — *what exists now*
├── packages/
│   ├── types/    @chatforge/types    chat model (re-exported from @robyrew/chat-converter) + DTOs (zod), wire protocol
│   └── crypto/   @chatforge/crypto   vault sealing (libsodium) + MLS provider (ts-mls)
├── apps/
│   ├── api/      @chatforge/api      Hono + zod-openapi + Drizzle/Postgres + ws
│   └── web/      @chatforge/web      Vite + React 19 SPA
└── infra/                     Dockerfiles, nginx.conf, Dokploy notes
```

Internal packages export **raw TypeScript** (`exports → ./src/index.ts`) — no build step for dev or
test; the apps bundle them. npm workspaces + Turborepo (`npx turbo run test typecheck build`).

The conversion engine, the chat model and the converter UI (`<chat-converter-app>`) are not in this
repository: they come from [RobyRew/chat-converter](https://github.com/RobyRew/chat-converter)
(`@robyrew/chat-converter`, raw TypeScript as well), installed by git tag. The converter page adds Save to
Vault to the element. Conversion runs only in the browser: the API has had no conversion endpoint since
ADR-0034, and only `@chatforge/types` and `@chatforge/web` depend on the package.
`.github/workflows/bump-chat-converter.yml` moves those two pins when a new tag appears and chat-converter's CI
`test` job passed on its commit (ADR-0031, ADR-0035).

## Runtime topology

One public domain. The web container's nginx (compose) or Traefik (Dokploy) routes `/api/*` and `/ws`
to the API; everything else is the SPA. Same-origin means the session cookie, the WebSocket and blob
uploads all work with no CORS or SameSite gymnastics.

```
                    ┌──────────── chat.robyrew.com (Traefik, TLS) ─────────────┐
  browser ─https──▶ │  /api/*, /ws  →  api (Hono :8787)                        │
                    │  everything else → web (nginx :8080, static SPA)         │
                    └──────────────────────────┬──────────────────────────────┘
                                               │
                        ┌──────────────────────┼──────────────────────┐
                        ▼                      ▼                      ▼
                  postgres:5432           minio:9000          auth.robyrew.com
                  metadata + ciphertext   blob bytes          Logto (identity)
```

Nothing except `web` is exposed to the internet. Postgres and MinIO are reachable only over the
compose network; their published ports are bound to `127.0.0.1`.

## The three independent security layers

These are often confused. They are separate, and each can fail without breaking the others:

1. **Identity** — *who you are*. Delegated entirely to self-hosted **Logto** (OIDC). The browser holds
   only an opaque `cf_sid` cookie; access/ID tokens never reach client JS. See [auth-logto.md](auth-logto.md).
2. **Authorization** — *what you may do*. Three layers in `apps/api/src/rbac.ts`: built-in system roles
   → admin-defined custom roles → per-user allow/deny grants (delegation). Effective permissions =
   role ∪ allow − deny; `owner` is omnipotent and unlockable. Enforced **server-side on every route**;
   the UI only hides what the server already refuses.
3. **Confidentiality** — *what can be read*. Client-side only. MLS (RFC 9420) with a post-quantum
   cipher suite for live chat, AES-GCM for the vault, attachments and call media. The server is not a participant and holds no keys. Because the
   server *relays* the KeyPackages that bootstrap a conversation, it is the natural place for a
   man-in-the-middle — which is what **safety numbers** exist to detect (see below).

An admin has power over *accounts and features*, never over *content*. There is no "read messages"
permission, because there is no mechanism that could implement one.

## End-to-end chat: how a message actually travels

```
 sender browser                        server                      recipient browser
 ─────────────                         ──────                      ─────────────────
 Web Worker (chat.worker.ts)
   MLS group state in IndexedDB
   encrypt(payload) ──────► opaque bytes ──► chat_messages ──► ws relay ──► decrypt()
                                             (ciphertext,                    Web Worker
                                              seq, sender)                   IndexedDB cache
```

- **MLS runs in a dedicated Web Worker.** Key material and per-conversation group state live in the
  worker and IndexedDB — never on the main thread, never on the wire in plaintext. The worker processes
  operations **strictly serially** so the ratchet never races.
- **The cipher suite is `MLS_256_XWING_AES256GCM_SHA512_Ed25519`** (ADR-0047): keys are agreed with X-Wing, which
  combines X25519 and ML-KEM-768 so that both have to be broken, and content is sealed with AES-256-GCM. Someone who
  records ciphertext today and has a quantum computer later faces ML-KEM. Signatures are still Ed25519: forging one
  takes a quantum computer at the time of the attack, not later. Plaintext is padded to 256 bytes, then to powers of two, then
  to multiples of 4 KB, so the stored size gives away little about a message.
- **Chats from before that move by themselves.** A conversation's classical group cannot change its suite, so its
  devices make a second group next to it: each sends an *offer* (a post-quantum KeyPackage) through the old group,
  signed with the key it already has there; whoever holds every offer first makes the new group and sends it the same
  way; the first such message in `seq` order wins. A device only accepts a new group whose members, identity and
  signature key, are all in the old one, so the server can add nobody and safety numbers stay the same. Until every
  device of every member has opened the current version, the chat stays classical and says so above the messages.
- **One local database per account** (`chatforge-chat:<userId>`, ADR-0034): accounts that share a
  browser never share keys or cached messages. The database every account shared before is emptied
  account by account on first start. Signing out offers to delete this browser's chat data; that
  leaves the account's existing chats unreadable on this browser, because group state exists nowhere
  else, and it withdraws the account's unclaimed KeyPackages.
- **The payload inside the ciphertext is structured** (`apps/web/src/lib/chatPayload.ts`). *Content*
  (`msg`, `file`, `poll`, `location`, `contact`) becomes a message and may carry a reply quote, a "forwarded"
  flag, the user ids it @mentions, and `once` (view once). *Control* frames change something earlier:
  `reaction`, `edit` (only the original sender's edit is applied; the earlier versions are kept on the device),
  `pin`, `vote` / `pollclose`, `locupd` (a live location moving; only its sender's updates count) and `viewed`
  (a view-once item was opened). A file's payload also carries its pixel size or length, a few-KB blurred
  preview, and for voice notes the waveform — all inside the ciphertext, all validated on receipt. Replies, reactions, edits and pins
  reference a message by its **`seq`** — the per-conversation sequence number, which is the only id both peers
  share (local ids differ between sender and receiver). A `t` the client does not know is ignored rather than
  shown. Attachment keys and filenames ride in here too. The text is stored as typed; formatting
  (`*bold*`, `_italic_`, `~strike~`, `` `code` ``, `||spoiler||`, quotes, code blocks, links, mentions) is
  parsed when it is rendered, into React elements, never into HTML (`lib/markdown.ts`).
- **Forward secrecy has a consequence:** MLS cannot re-decrypt old ciphertext, so decrypted plaintext
  is cached locally per device. The client renders its cache, then **catches up from its cursor**:
  `GET …/messages?afterSeq=<cursor>` pages forward, oldest first, until it has everything — on start,
  after every WebSocket reconnect, and whenever a live message's `seq` skips one. Each conversation is
  processed on one queue, strictly in `seq` order. The cursor moves only past messages that decrypted;
  one that fails is passed over once a later message decrypts (a commit from before this device joined,
  say), and retried on the next catch-up while nothing after it does.
- **Sending goes through an outbox** (ADR-0034). Every encrypted frame — message, reaction, group
  commit — is stored in IndexedDB first and stays until the server answers `delivered`. One frame is
  on the wire at a time, so the server stores them in the order they were encrypted. After a reconnect
  (or 15 s without `delivered`) the client reads the server's history before resending, and frames
  found there by their ciphertext count as delivered instead of being sent again. (A frame stored after
  that read, or sent by a second tab too, can still be stored twice; receivers pass over the second
  copy.) A message that still fails after five sends shows as **Not sent** with Retry and Delete;
  commits are retried until stored. Frames for a conversation the account has left are dropped.
- **Bootstrapping a DM:** each client publishes public MLS *KeyPackages* to the server and keeps the
  pool topped up to 5. Starting a DM claims one (single-use, consumed under `FOR UPDATE SKIP LOCKED`),
  builds the group, and relays a self-contained *Welcome*. If a peer has never opened Chat they have no
  KeyPackages published, and the UI says so explicitly rather than failing obscurely.

## Receipts, unread counts and search

- **Receipts are positions, not per-message flags.** `chat_members` keeps three numbers per member:
  `last_read_seq` (how far they read: their own unread count, shown to nobody), `receipt_seq` (the read
  position they share) and `delivered_seq` (how far their device has received). A `recv` frame moves delivery
  forward; a `read` frame moves the private position, and the shared one too unless it is `quiet` (read
  receipts off). Positions only grow (`greatest(...)` in SQL). Ticks follow from them: sent (stored), delivered
  (every other member's device has it), read (every other member shared a read at or past it).
- **Unread counts are local.** The client counts messages from others above its read position in the
  decrypted cache; control frames (reactions, edits) use `seq` numbers too, so the server's `lastSeq` would
  over-count. The conversation list is ordered by the newest message (`lastMessageAt` from the server, then the
  local cache).
- **Search is local.** The server holds ciphertext, so search covers what this browser decrypted
  (`lib/chatSearch.ts`): case- and accent-insensitive, across every conversation, plus attachment names.
- **Device-only state:** stars, drafts and the pinned list live in IndexedDB (`convState`); a pin is sent to
  everyone as an encrypted control frame, and each device builds the list from the pins it decrypted.

## Media

- **Photos are scaled down in the browser** (longest side 2560 px, JPEG) before they are encrypted, unless sent
  as a file; a few-KB blurred preview and the pixel size ride in the payload, so the bubble has its final shape
  before the photo is decrypted. Videos, audio and files decrypt only when asked.
- **Voice notes** are recorded with `MediaRecorder` (Opus in WebM, or AAC in MP4 on Safari), encrypted like any
  file, and played with a waveform, seeking and 1×/1.5×/2×.
- **View once** is a promise the app keeps, not a cryptographic guarantee: after the receiver closes the viewer,
  their device forgets the key and the decrypted copy, and the sender sees "Opened". Nothing stops a screenshot.
- **Live location** sends `locupd` frames (at most one per 15 s) while the sharer's page is open, until the chosen
  time runs out or they stop it; a closed tab stops updating, and the card shows when it last moved.
- The web server's `Permissions-Policy` allows microphone, camera, geolocation and screen capture for the app's own
  origin only, and the CSP allows `blob:` media (decrypted audio and video play from blob URLs).

## Chat management and privacy

- **My own view of a conversation** — muted until, archived, pinned (at most 5), marked unread — lives on my
  `chat_members` row and follows me across devices. Nobody else sees it. A muted chat does not notify, except
  when it @mentions me, and is left out of the unread total.
- **Disappearing messages** are a per-conversation timer the server holds (`chat_conversations.message_ttl`; in a
  DM either person sets it, in a group the owner). Each message is stored with `expires_at`; a sweeper blanks
  expired ones every minute like a delete for everyone, reclaims their attachments and tells the members. Clients
  also drop their decrypted copies on time, including on their next start. Changing the timer leaves an encrypted
  notice in the timeline.
- **Blocking** is one-directional and silent. In a DM the blocked person's messages are stored (they see one
  tick) but never relayed to the blocker and left out of the blocker's history requests; the blocked person stops
  getting the blocker's presence (a plain "offline" right away), profile changes, typing and receipts, and cannot
  add the blocker to a group. Groups otherwise keep working.
- **Message requests.** A DM opened by someone the recipient has not saved and shares no group with starts as a
  request (`chat_members.accepted = false`). Until the recipient accepts or replies, the gateway shares none of
  their receipts, typing or presence with the sender. Accepting re-shares the positions held back.
- **Privacy settings** (`user.presence_visibility`, `group_add_policy`, `read_receipts`, `typing_indicators`) are
  enforced by the gateway and the routes, not only by the client: hidden presence reads as "offline" with no last
  seen; read receipts off records the read for the reader's own unread count only.
- **Reports** go to `chat_reports` with only what the reporter's device decrypted and chose to attach (their last
  few messages from that person). Reviewers holding `reports:review` (moderators, admins) see them in the admin
  console and resolve or dismiss them; that is audited.

## Calls

One-to-one voice and video calls run over WebRTC (`apps/web/src/lib/calls.ts`): media goes peer to peer,
encrypted with DTLS-SRTP, and screen sharing replaces the camera track (renegotiated when a voice call adds
video).

- **What makes it end-to-end** is the signaling. The offer and answer carry each side's DTLS fingerprint; they
  travel in `signal` frames sealed by the MLS worker with AES-256-GCM under a key from the conversation's
  **MLS exporter secret** (label `chatforge-signal-v1`, bound to the conversation id and epoch). The server relays
  them to the other member's connections and never stores them, so it cannot substitute a fingerprint. Exporting
  does not touch the message ratchet.
- **The media has its own encryption under DTLS-SRTP** (`lib/mediaCrypto.ts`, `worker/media.worker.ts`, ADR-0048): each
  side puts 32 random bytes in its sealed offer or answer, both go through HKDF-SHA-512 with the call id, and every
  encoded frame is sealed with AES-256-GCM, one key per direction, before the browser packetizes it. What the browser
  negotiates varies (Safari 27: DTLS 1.2 with a classical key exchange; Chrome 156: X25519MLKEM768), this layer does
  not. Readable on the wire below SRTP: the first 3 or 10 bytes of a VP8 frame (its type and size). Audio frames are padded to one size.
  Codecs are VP8 and Opus. A browser without `RTCRtpScriptTransform`, or a peer whose app sends no secret, gets no call.
- The gateway drops a signal to a non-member, to someone who blocked the caller, or into an unanswered message
  request (a stranger's call does not ring).
- **ICE servers come only from configuration** (`GET /api/chat/ice`): none by default, so no third-party STUN
  server learns callers' addresses, and calls connect where a direct path exists. A self-hosted coturn with
  `STUN_URLS` / `TURN_URLS` / `TURN_SECRET` makes calls work across NATs; TURN credentials are minted per request
  (coturn REST: `<expiry>:<userId>`, HMAC-SHA1) and valid for 12 hours. A TURN server relays encrypted media; it
  cannot decrypt it.
- **Cloudflare's relay** can take coturn's place (`apps/api/src/calls/relay.ts`, ADR-0046): credentials of ten
  minutes, handed out while the account's relay traffic of the last 31 days leaves room under 990 GB, and renewed by the
  call as it goes. Near the cap browsers get STUN only: calls on the relay end with their credential, and direct paths
  stay. Usage that cannot be read counts as traffic at the worst rate assumed.
- When a call ends, the caller writes it into the conversation as an encrypted `call` message (voice/video,
  duration, ended/missed/declined/busy/failed), shown on both sides.
- Chat — and with it incoming calls — runs on every page while signed in (`ChatRuntime` in the app shell).

## Saved messages, export, backup, notifications

- **Saved messages** is a conversation of kind `self` with one member (`POST /api/chat/self`) and a one-member MLS
  group. MLS never lets a sender decrypt their own messages, so notes are kept as they are sent, on this device.
- **Export a live chat** (`lib/chatExport.ts`): the decrypted messages become chat-converter's canonical
  conversation and go out through its exporters (WhatsApp .txt, Telegram JSON, HTML, Markdown, UniversalChat) or into
  the Vault. Attachments are listed, not included. The engine is loaded on demand.
- **Backup and transfer** (`lib/backup.ts`, Settings → Chat): every store of the account's database except the
  outbox, sealed into a file with PBKDF2-SHA256 (600 000 rounds, fresh salt) and AES-256-GCM, the account id bound
  in as associated data. It never goes to the server. Restoring replaces this browser's chat data; afterwards only
  one browser may keep using the keys, or the MLS ratchets fall out of step.
- **Web Push** (`push/*`, `/sw.js`): when a member has no connection open, the gateway pushes
  `{t: 'msg' | 'call', c: <conversation id>}` to their subscribed browsers — not for control frames, muted chats,
  blocks or unanswered requests, at most once per conversation in 30 s for messages. The payload is encrypted to the
  browser (RFC 8291, implemented on node:crypto and checked against the RFC's example) and signed with VAPID (RFC
  8292); the service worker shows only "New message" / "Incoming call". Subscription endpoints must belong to a
  known push service (Google, Mozilla, Apple, Microsoft), since the API makes requests to them. A call offer carries
  `ring` so an offline callee is woken, and the caller repeats the offer until the callee's device rings (signals
  are not stored). Off until `VAPID_*` are set.
- **Installable** (`manifest.webmanifest`, icons): standalone app with the unread count on its badge where supported.
- **Profile links** `/u/<handle>` show a person's public profile (no email) with Message and Save.

## Folders, slow mode, sending options, stickers, threads

- **Chat folders** are one document per user (`user.chat_folders`, at most 10): a name, an emoji, the chat types it
  takes in (people I saved, others, groups, channels), what it leaves out (muted, read, archived) and chats always or
  never in it. `PUT /api/chat/folders` replaces the list; a `folders` frame makes the user's other tabs refetch. The
  list shows them as tabs after All / Unread / Personal / Groups. Message requests never enter one through a rule.
- **Slow mode** (groups, set by admins, admins exempt): the gateway refuses a member's message that comes before the
  interval has passed since their previous one, with a `refused` frame (`slow_mode`, `retryAfter`). The client's
  outbox holds that frame and everything queued after it for that conversation, and sends it again when the time is
  up; other conversations keep sending. The composer counts down so this is rare. Announcement mode answers with
  `refused` (`admins_only`) as well.
- **Send without sound** sets `silent` on the send frame (push marked `s: 1`, shown silently) and in the payload (the
  receiver's page notification is silent unless it mentions them). **Send later** keeps the message on the sending
  device (`scheduled` store) and encrypts it when it is due — from that browser, so it goes the next time ChatForge is
  open there if it is not open at the time. MLS keeps too few past keys for a message encrypted in advance to stay
  readable (ADR-0043).
- **Stickers** are image attachments flagged `sticker`, shown large without a bubble. The collection lives on the
  device (in backups too), made from a picture or kept from a sticker someone sent.
- **Reply threads** come from the `replyTo` each reply carries: replies to replies belong to the first message,
  which shows "N replies" and opens the thread in a sheet.

## Linked devices

- Every browser an account chats in is a device (`chat_devices`) with its own MLS keys: its leaves carry the identity
  `<user id>/<device id>` (the first device's leaves in older conversations carry the bare user id). Requests prove the
  device with `x-cf-device: <id>.<secret>`; the WebSocket with the subprotocol `cf-device.<id>.<secret>`.
- The first device is approved when it registers; a later one shows an 8-digit code that a device already approved
  enters (Settings → Chat → Devices). Until then it can publish KeyPackages but receives nothing.
- Adding a person to a conversation adds all their approved devices in one commit, with one Welcome relayed to each.
  Only my own devices add my new device to existing conversations, taking a per-conversation lock first.
- Each message records the device that sent it; my other devices decrypt it and show it as mine.
- Removing a device revokes it on the server (sockets closed, no history, no KeyPackages) and my other device removes
  its leaves from every conversation. A new device starts empty.

## Stories

- Each person has one conversation of kind `story` (`POST /api/chat/stories`), an MLS group whose members are their
  audience. Every post lives a day (`message_ttl` fixed at 86 400 s; the expiry sweeper deletes it). Only the owner
  posts; posts never push.
- The owner's client builds the audience from the story settings (`GET`/`PUT /api/chat/stories/settings`: everyone
  I saved, all but some, only some) and adds or removes members (`POST`/`DELETE /api/chat/stories/viewers`, with the
  MLS add or remove). The server admits only people connected to the owner (saved them, share a group, accepted DM)
  and never across a block.
- Viewers do not learn about each other from ChatForge: their summary lists only the owner, their read receipts go to
  the owner only, and they are not each other's peers for presence or profile updates. Their devices do hold the MLS
  member list (ADR-0044).
- Views are read receipts; replies and reactions are messages in the DM with the owner that quote the story.

## Groups

A group has **two memberships, and both matter**:

| | Decides | Lives in |
|---|---|---|
| Server roster (`chat_members`) | who messages are **delivered** to | Postgres |
| MLS ratchet tree | who can **read** them | each member's device |

Adding someone relays a **Welcome** to them and a **commit** to everyone already in the group.
Removing someone sends a **Remove commit** that rotates the group secrets — that is what actually
revokes access, so it goes out *before* the server roster changes. Updating only the roster would
leave a removed member cryptographically able to read anything they could still get hold of.

Commits are relayed as ordinary messages, so they land in the same monotonic `seq` stream as
everything else: a client that processed message N has already applied every commit before it.

**Roles: one owner, any number of admins** (`chat_members.role`). The owner promotes and demotes admins
and can hand the group over (becoming an admin); the owner cannot leave without doing so, which would
orphan the group. Owner and admins add people, remove plain members (only the owner removes admins), make
invite links and change permissions. Anyone else may leave. This is enforced in the repository layer — the
route cannot skip it.

**Group info and permissions.** Title, description and picture (an avatar blob, plaintext like profile
pictures) are editable by admins, or by everyone when the group allows it. *Only admins send* (announcement
mode) lets plain members send control frames (reactions, votes) but not messages: the gateway refuses a
`send` without `control: true`, and because that flag is the client's word, receiving clients drop content
from plain members in such a group too. A **channel** is a group created with `broadcast`: always
only-admins-send, shown with subscribers instead of members.

**Invite links.** An admin creates a link (`chat_invites`, one active per group, 22 random URL-safe
characters). Opening it shows the group's name, description, picture and size; joining puts the person on
`chat_join_requests`. MLS needs an existing member to bring someone in, so a link never adds anyone by
itself: an admin's client adds them (the roster first, which acts as the lock between two admins, then the
MLS add) — automatically when the group does not ask for approval, by an admin's choice when it does. The
joiner's group-add policy does not apply: they asked.

**Timeline events.** Whoever changes a group announces it in an encrypted `event` frame (added, joined with
the link, removed, left, promoted, demoted, new owner, renamed, info, permissions); the roster itself stays
the server's.

> A removed member keeps what they already received. That is forward secrecy behaving as designed:
> MLS protects *future* messages after a re-key, not past ones already delivered.

## Contacts and presence

**Contacts** (`chat_contacts`, `/api/chat/contacts`) are a one-sided address book: saving someone
stores "owner saved contact" plus an optional nickname, and sends nothing to the other person. A
contact is always named by handle (email or `@username`), never by a raw user id, so a client can't
attach an id that isn't a real user. The list is capped at 1000 per user and nicknames at 64 chars.
Saving a contact grants nothing: it doesn't start a conversation, publish keys, or share presence.

**Presence** (online / away / offline with last-seen) is shared only between people who share a
conversation, never with contacts as such. The gateway pushes a frame whenever a user connects,
reports away/active, or disconnects; and it answers every `sub` frame with the current state of
that conversation's other members. Clients send `sub` for every conversation on connect and after
each refresh, so someone who was already online when you opened Chat shows correctly at once.

## Verifying keys (safety numbers)

A conversation is bootstrapped through KeyPackages the server relays, so a malicious server could
hand you *its* key instead of your peer's. It cannot fake a matching **safety number**: 60 digits
derived (iterated SHA-512, Signal-style) from both parties' real MLS signature keys bound to their
user ids. Compare it out-of-band and the channel is confirmed end-to-end.

- Computed **inside the Web Worker** — signature keys never reach the main thread.
- **Pairwise only.** Groups have no single counterpart to compare against, so the badge is hidden
  there rather than implying a guarantee it doesn't make.
- Verification is stored **only on that device**. A server-stored "verified" flag would be
  meaningless, since the server is exactly what the check is aimed at.
- If a previously-verified number changes, the UI says so loudly rather than accepting it silently.
  Usually that means a reinstall or a new device; it is also what interception looks like.

## What the server can and cannot see

The honest table. Anything not listed as encrypted is stored in the clear.

| Data | Server sees | Why |
|---|---|---|
| Message bodies, replies, reactions | **Ciphertext only** | MLS with post-quantum key agreement; the server holds no keys. It sees a padded size |
| Whether a chat uses the classical or the post-quantum suite | **Yes** | KeyPackages are stored and handed out by suite |
| Chat attachments (the bytes) | **Ciphertext only** | Per-file AES-256-GCM key, carried in the MLS payload |
| Attachment filename + MIME type | **No** | Deliberately kept out of the DB — they're in the encrypted payload |
| Vault (saved imported chats) | **Ciphertext only** | Device key or passphrase-derived key |
| Who talks to whom, and when | **Yes** | Membership and `seq`/timestamps are needed to route and order |
| Group roles, title, description, picture, permissions, invite codes, join requests | **Yes** | The server enforces roles and permissions and resolves invite links; group pictures are plaintext like profile pictures |
| Attachment byte size | **Yes** | Needed to enforce the per-user quota |
| What an attachment is (photo, video, voice note), its preview, length or waveform | **No** | Inside the encrypted payload, with its key and name |
| Call signaling (offers, answers, ICE candidates) | **No** | Sealed with an MLS-exported key; relayed live, never stored |
| That a call is being set up between two members, and when | **Yes** | The relay sees signal frames pass between them |
| Call audio and video | **No** | Peer to peer, sealed per frame under DTLS-SRTP; a TURN relay, if configured, forwards ciphertext and sees packet sizes and timing |
| Addresses of people calling, and when, with Cloudflare's relay on | **Cloudflare** | It answers STUN and forwards ciphertext; it gets no user id, and the server keeps no record of relay credentials |
| Call history entries | **No** | An encrypted message like any other |
| Push subscriptions; that a message or call notification was sent, and when | **Yes** | The push service (Google, Mozilla, Apple, Microsoft) sees that too; the payload is encrypted to the browser and carries no content |
| Chat backups | **No** | A file sealed with the person's passphrase; it never reaches the server |
| Polls, votes, shared locations, contact cards | **No** | Encrypted payloads; a location is read by the browser and never sent to a map provider (no map tiles load) |
| Email, display name, username, bio, status | **Yes** | Profile data; needed to render a peer list |
| **Avatar images** | **Yes — plaintext** | Deliberate: they're profile data like a display name. Encrypting them would make them unrenderable to peers for no real gain. Recorded as ADR-0024 |
| Presence / typing / read and delivery receipts | **Yes** | Routing signals; receipts are stored as per-member positions (how far each member has received and read) |
| The song someone is listening to, if they linked a source | **Yes** | In memory only, passed to whoever may see their online status ([integrations.md](integrations.md)) |
| Edits, pins, mentions, forwards | **No** | They are encrypted control frames or payload fields; the server sees another ciphertext row |
| Mute, archive, pin, marked unread, message-request state | **Yes** | Per-member settings that must follow the account across devices |
| Chat folders (names, rules, which chats are in them) | **Yes** | So they follow the account to every device; the chats themselves were already known |
| Slow-mode interval and when each member last sent a message | **Yes** | The server enforces slow mode |
| That a message was sent without sound | **Yes** | The server marks the push silent |
| Scheduled messages, sticker collections | **No** | Kept on the sender's device; a scheduled message is encrypted and sent when due |
| Story posts | **Ciphertext only** | An MLS group per person; deleted by the server after a day |
| My devices (name from the browser, when added, last active) and which device sent each message | **Yes** | The server authenticates devices, routes Welcomes to them and lets my other devices skip only their own sends |
| Who is in someone's story audience, who viewed a story (receipts shared), story settings | **Yes** | The server routes posts, enforces who may be in an audience and relays views to the owner; it does not tell viewers about each other |
| Disappearing-message timer and each message's expiry time | **Yes** | The server deletes expired ciphertext itself |
| Who blocked whom | **Yes** | The server is what withholds delivery and presence |
| Privacy settings (presence visibility, group-add policy, receipts, typing) | **Yes** | The server enforces them |
| Reports, including the messages a reporter attached | **Yes — plaintext** | A reporter chooses to disclose those messages to the moderators; nothing else from the chat is available to them |
| Saved contacts and their nicknames | **Yes — plaintext** | Needed to sync the list across devices. One-sided: the contact is never told and cannot see it. A nickname is the owner's private label, shown to nobody else, but readable by the server like a display name. ADR-0030 |

**Metadata is not protected.** ChatForge protects content, not the social graph. If that distinction
matters for a given threat model, this is not the right tool.

**What encryption does not cover:**

- **The ends.** The other person, malware, an assistant or extension that reads the screen, and an unlocked device all
  see plaintext. Group state and the message cache in IndexedDB are not sealed at rest.
- **The code.** The browser loads the app from this server on each visit. Whoever controls the server, or the build, can
  serve a version that leaks keys; end-to-end encryption in a web app does not defend against that.
- **The library.** `ts-mls` has had no independent audit that this project knows of, and the MLS post-quantum suites are an IETF
  draft; a later version may change their encoding.
- **Active attacks with a quantum computer.** Ed25519 signatures would fall to one that exists during the attack.
- **Weak passphrases.** The vault and backups are as strong as the passphrase they are sealed with.

## Data model (Postgres, via Drizzle)

Migrations live in `apps/api/drizzle/` and are applied automatically on boot (`drizzle-kit migrate` in
the container's CMD). After a schema change: `npm run db:generate -w @chatforge/api`, then **commit**
the generated SQL — it applies on the next deploy.

| Group | Tables |
|---|---|
| Identity | `user` (keyed by `logto_sub`), `logto_sessions` |
| Authorization | `roles`, `user_grants`, `feature_flags`, `audit_log` |
| Chat | `chat_conversations`, `chat_members`, `chat_messages`, `user_presence`, `chat_contacts` |
| Chat E2E (public artifacts only) | `key_packages`, `mls_welcomes` |
| Content | `vault_conversations`, `blobs`, `conversions` |

## Swappable seams

Every external dependency sits behind an interface with an in-memory twin, so the full authorization
path is testable with no Postgres, no MinIO and no network:

| Seam | Production | Test | Defined in |
|---|---|---|---|
| `ChatRepo` | Drizzle/Postgres | `MemoryChatRepo` | `apps/api/src/chat/repo.ts` |
| `AdminRepo` | Drizzle/Postgres | `MemoryAdminRepo` | `apps/api/src/admin/repo.ts` |
| `BlobRepo` | Drizzle/Postgres | `MemoryBlobRepo` | `apps/api/src/storage/blobRepo.ts` |
| `BlobStore` | S3/MinIO | `MemoryBlobStore` | `apps/api/src/storage/blobStore.ts` |
| `MlsProvider` | ts-mls | — (real, it's fast) | `packages/crypto/src/mls.ts` |

The `MlsProvider` seam is **bytes-only**: every value crossing it is a `Uint8Array`, and the provider
is stateless across calls. That keeps all ts-mls types inside `@chatforge/crypto`, so it can be
swapped for an audited mls-rs/WASM implementation without touching a single caller.

> **ts-mls is unaudited.** It is a correct-looking implementation of RFC 9420, not a reviewed one.
> This is a known, accepted risk (ADR-0018) and the reason the seam exists.

## Testing

```bash
npx turbo run test typecheck build     # everything
npx vitest run -w @chatforge/api       # one workspace
```

`apps/api/test/repo.pglite.test.ts` runs the Drizzle repository against PGlite (Postgres in WASM) with every
migration applied, so SQL behaviour is tested too, not only the in-memory doubles. `apps/web` has unit tests for
its pure modules (formatting, payload parsing, search); the chat client and components are exercised in the
browser against the local dev server ([development.md](development.md)).

Server-side security behaviour is covered by real tests, not by inspection — membership gating,
privilege-escalation refusals, quota, upload caps, and image-type validation all have cases in
`apps/api/test/`. When you change an authorization rule, the test for it should fail first.
