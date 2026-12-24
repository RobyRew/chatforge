import type { IncomingMessage, Server } from 'node:http';
import { ClientFrameSchema, DEVICE_PROTOCOL_PREFIX, MAX_CIPHERTEXT, type ServerFrame } from '@chatforge/types';
import { WebSocket, WebSocketServer } from 'ws';
import { setBroadcaster, setDeviceDisconnector, setDirectSender, setOnlineLister, setViewerSharer } from './broadcast';
import { listeningOf } from '../integrations/listening';
import { take } from '../rateLimit';
import { authenticateDevice } from './devices';
import { canManage, type ChatRepo } from './repo';

/** Resolve a WS upgrade request to a user id (or null to reject). */
export type Authenticate = (req: IncomingMessage) => Promise<string | null>;

export interface GatewayOptions {
  server: Server;
  repo: ChatRepo;
  authenticate: Authenticate;
  path?: string;
}

/**
 * WebSocket chat gateway. Authenticates the upgrade, tracks connections per user (multi-device),
 * relays opaque-ciphertext messages to conversation members, and broadcasts presence/typing/read.
 * The server never inspects message bodies.
 */
// ── Abuse limits (defence against a hostile client) ──
const MAX_PAYLOAD = MAX_CIPHERTEXT + 8 * 1024; // bytes per frame — ws closes the socket (1009) if exceeded
const MAX_CONNECTIONS_PER_USER = 10; // multi-device, but bounded
const RATE_BURST = 40; // token bucket: burst…
const RATE_REFILL_PER_SEC = 20; // …and sustained messages/sec per socket
const USER_FRAMES_PER_10S = 300; // shared by all of a user's sockets (10 sockets × 20/s would otherwise be allowed)
const USER_CONNECTS_PER_MIN = 30;
const RINGS_PER_TARGET_PER_MIN = 4;

export function createChatGateway({ server, repo, authenticate, path = '/ws' }: GatewayOptions): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    path,
    maxPayload: MAX_PAYLOAD,
    // A linked device (ADR-0045) proves itself in the subprotocol `cf-device.<id>.<secret>`; the browser requires the
    // server to echo the protocol it chose. Clients from before linked devices send none.
    handleProtocols: (protocols) => {
      for (const p of protocols) if (p.startsWith(DEVICE_PROTOCOL_PREFIX)) return p;
      return false;
    },
  });
  const registry = new Map<string, Set<WebSocket>>();
  /** Which device a socket belongs to; null for a client from before linked devices. */
  const deviceOf = new WeakMap<WebSocket, string | null>();
  setDeviceDisconnector((userId, deviceId) => {
    for (const ws of registry.get(userId) ?? []) if (deviceOf.get(ws) === deviceId) ws.close(4401, 'device removed');
  });
  const userIdOf = new WeakMap<WebSocket, string>();
  const buckets = new WeakMap<WebSocket, { tokens: number; last: number }>();
  const isAlive = new WeakMap<WebSocket, boolean>();
  const awayState = new Map<string, boolean>(); // userId -> away?

  /** Token-bucket rate limit per socket; returns false when the caller is sending too fast. */
  const allow = (ws: WebSocket): boolean => {
    const now = Date.now();
    let b = buckets.get(ws);
    if (!b) {
      b = { tokens: RATE_BURST, last: now };
      buckets.set(ws, b);
    }
    b.tokens = Math.min(RATE_BURST, b.tokens + ((now - b.last) / 1000) * RATE_REFILL_PER_SEC);
    b.last = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };

  const online = (userId: string): boolean => (registry.get(userId)?.size ?? 0) > 0;

  /** A user's presence right now, in the same shape as the frames pushed when it changes. */
  const presenceOf = async (userId: string): Promise<ServerFrame> => {
    if (online(userId)) return { t: 'presence', userId, online: true, state: awayState.get(userId) ? 'away' : 'online' };
    const lastSeenAt = await repo.getLastSeen(userId);
    return { t: 'presence', userId, online: false, state: 'offline', ...(lastSeenAt != null ? { lastSeenAt } : {}) };
  };

  /**
   * Whether `viewer` may see `subject`'s online state and last seen: never once the subject blocked the viewer, and
   * otherwise as the subject's privacy setting says (everyone / people the subject saved / nobody).
   */
  const canSeePresence = async (subject: string, viewer: string): Promise<boolean> => {
    if (await repo.isBlocked(subject, viewer)) return false;
    const { presenceVisibility } = await repo.getPrivacy(subject);
    if (presenceVisibility === 'everyone') return true;
    if (presenceVisibility === 'nobody') return false;
    return repo.hasContact(subject, viewer);
  };

  const pushToOffline = async (conversationId: string, senderId: string, dm: boolean, silent: boolean): Promise<void> => {
    try {
      const { notifyUser } = await import('../push/notify');
      for (const m of await repo.memberIds(conversationId)) {
        if (m === senderId || online(m)) continue;
        if (!(await repo.memberAccepted(conversationId, m))) continue;
        if (dm && (await repo.isBlocked(m, senderId))) continue;
        const muted = await repo.memberMutedUntil(conversationId, m);
        if (muted && muted > Date.now()) continue;
        void notifyUser(m, { t: 'msg', c: conversationId, ...(silent ? { s: 1 as const } : {}) }).catch(() => undefined);
      }
    } catch {
      /* best-effort */
    }
  };

  /**
   * Who hears a member's receipts: the other members — except in a story, where a viewer's go to its owner only (the
   * audience never learns about each other) and the owner's go nowhere.
   */
  const receiptTargets = async (conversationId: string, uid: string): Promise<string[]> => {
    const owner = await repo.storyOwner(conversationId);
    if (owner) return owner === uid ? [] : [owner];
    return (await repo.memberIds(conversationId)).filter((m) => m !== uid);
  };

  /** Push a presence change of `subject` to every peer allowed to see it. */
  const sharePresence = async (subject: string, frame: ServerFrame): Promise<void> => {
    for (const peer of await repo.conversationPeers(subject)) if (await canSeePresence(subject, peer)) sendTo(peer, frame);
  };

  const sendTo = (userId: string, frame: ServerFrame, except?: WebSocket): void => {
    const set = registry.get(userId);
    if (!set) return;
    const data = JSON.stringify(frame);
    for (const ws of set) if (ws !== except && ws.readyState === WebSocket.OPEN) ws.send(data);
  };
  const send = (ws: WebSocket, frame: ServerFrame): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  };

  // Heartbeat: ping every 30s and reap sockets that didn't pong — keeps connections alive through
  // proxies (Traefik/nginx idle timeouts) and cleans up dead ones.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (isAlive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      isAlive.set(ws, false);
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  // Let other modules (e.g. a profile/status change) fan a frame out to a user's conversation peers.
  setBroadcaster((userId, frame) => {
    void (async () => {
      try {
        // Profile changes and the like go to conversation peers, except people this user blocked.
        for (const peer of await repo.conversationPeers(userId)) if (!(await repo.isBlocked(userId, peer))) sendTo(peer, frame);
      } catch {
        /* best-effort */
      }
    })();
  });

  // A song that began or stopped: seen by whoever sees this person online.
  setViewerSharer(
    (userId, frame) => void sharePresence(userId, frame).catch(() => undefined),
    (userId) => {
      const song = listeningOf(userId);
      if (!song) return;
      void (async () => {
        for (const peer of await repo.conversationPeers(userId)) sendTo(peer, { t: 'listening', userId, song: (await canSeePresence(userId, peer)) ? song : null });
      })().catch(() => undefined);
    },
  );

  // Deliver a frame to one specific user (group membership changes, not peer fan-out).
  setDirectSender((userId, frame) => sendTo(userId, frame));

  // Who is connected right now — the Spotify poller only works for these users.
  setOnlineLister(() => [...registry.entries()].filter(([, set]) => set.size > 0).map(([userId]) => userId));

  wss.on('connection', (ws, req) => {
    isAlive.set(ws, true);
    ws.on('pong', () => isAlive.set(ws, true));
    ws.on('error', () => {
      /* swallow socket errors — never let them bubble to an unhandled rejection */
    });
    void (async () => {
      let userId: string | null = null;
      try {
        userId = await authenticate(req);
      } catch {
        userId = null;
      }
      if (!userId) {
        ws.close(1008, 'unauthorized');
        return;
      }
      const uid = userId;
      if (!take(`ws-connect:${uid}`, USER_CONNECTS_PER_MIN, 60_000)) {
        ws.close(1013, 'too many connections');
        return;
      }
      const offered = String(req.headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map((x) => x.trim())
        .find((x) => x.startsWith(DEVICE_PROTOCOL_PREFIX));
      let deviceId: string | null = null;
      if (offered) {
        const device = await authenticateDevice(repo, uid, offered).catch(() => null);
        if (!device) {
          ws.close(4401, 'unknown or removed device');
          return;
        }
        if (!device.approved) {
          ws.close(4403, 'device not approved yet');
          return;
        }
        deviceId = device.id;
      } else if ((await repo.approvedDeviceIds(uid).catch(() => [] as string[])).length) {
        // Once the account has a device, a socket must be one: a session cookie alone (an old tab, a removed browser,
        // a stolen session) no longer receives or sends anything.
        ws.close(4401, 'device required');
        return;
      }
      deviceOf.set(ws, deviceId);

      let set = registry.get(uid);
      if (!set) {
        set = new Set();
        registry.set(uid, set);
      }
      // Bound connections per user — evict the oldest socket if at the cap.
      while (set.size >= MAX_CONNECTIONS_PER_USER) {
        const oldest = set.values().next().value;
        if (!oldest) break;
        set.delete(oldest);
        try {
          oldest.close(1013, 'too many connections');
        } catch {
          /* already closing */
        }
      }
      set.add(ws);
      userIdOf.set(ws, uid);

      awayState.set(uid, false);
      try {
        await repo.setLastSeen(uid);
        await sharePresence(uid, { t: 'presence', userId: uid, online: true, state: 'online' });
      } catch {
        /* presence is best-effort — never tear down the socket over it */
      }

      ws.on('message', (raw) => {
        void (async () => {
          if (!allow(ws) || !take(`ws-frames:${uid}`, USER_FRAMES_PER_10S, 10_000)) {
            send(ws, { t: 'error', message: 'rate limited' });
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString());
          } catch {
            send(ws, { t: 'error', message: 'invalid json' });
            return;
          }
          const result = ClientFrameSchema.safeParse(parsed);
          if (!result.success) {
            send(ws, { t: 'error', message: 'invalid frame' });
            return;
          }
          const frame = result.data;
          try {
            if (frame.t === 'active') {
              // user-scoped (no conversation) — broadcast online/away to all peers, only when it changes
              if (awayState.get(uid) === frame.away) return;
              awayState.set(uid, frame.away);
              await sharePresence(uid, { t: 'presence', userId: uid, online: true, state: frame.away ? 'away' : 'online' });
              return;
            }
            if (!(await repo.isMember(frame.conversationId, uid))) {
              send(ws, { t: 'error', message: 'not a member' });
              return;
            }
            if (frame.t === 'signal') {
              // To a member of the same conversation, never stored. Dropped silently when the target blocked the
              // sender or has not accepted the conversation (a stranger's call does not ring). The sender's own other
              // tabs get it too (a callee's "answered here" tells its other tabs to stop ringing), except this one.
              const to = frame.to;
              if (!(await repo.isMember(frame.conversationId, to))) return;
              if (to !== uid && ((await repo.isBlocked(to, uid)) || !(await repo.memberAccepted(frame.conversationId, to)))) return;
              sendTo(to, { t: 'signal', conversationId: frame.conversationId, from: uid, data: frame.data }, ws);
              if (frame.ring && to !== uid && !online(to) && take(`ring:${uid}:${to}`, RINGS_PER_TARGET_PER_MIN, 60_000)) {
                const { notifyUser } = await import('../push/notify');
                void notifyUser(to, { t: 'call', c: frame.conversationId }).catch(() => undefined);
              }
              return;
            }
            if (frame.t === 'sub') {
              // Presence is otherwise pushed only when it changes, so a client that connected after
              // its peers showed them as offline until they next connected, went away or came back.
              // Clients subscribe to every conversation on connect and after each refresh, so
              // answering here also covers a conversation created after this socket opened.
              // In a story, a viewer hears only about its owner (and the owner about nobody new).
              for (const m of await receiptTargets(frame.conversationId, uid)) {
                // Hidden presence reads as plain "offline" with no last seen; so does that of someone who has not
                // accepted this conversation yet (a request I sent them).
                const visible = (await repo.memberAccepted(frame.conversationId, m)) && (await canSeePresence(m, uid));
                send(ws, visible ? await presenceOf(m) : { t: 'presence', userId: m, online: false, state: 'offline' });
                const song = visible ? listeningOf(m) : null;
                if (song) send(ws, { t: 'listening', userId: m, song });
              }
            } else if (frame.t === 'send') {
              const kind = await repo.conversationKind(frame.conversationId);
              const dm = kind === 'dm';
              // A story conversation: only its owner posts; the audience only reads.
              if (kind === 'story' && (await repo.memberRole(frame.conversationId, uid)) !== 'owner') {
                send(ws, { t: 'refused', conversationId: frame.conversationId, clientId: frame.clientId, reason: 'admins_only' });
                return;
              }
              // Announcement mode: plain members may send control frames (reactions, votes), not messages. The flag
              // is the client's word; receiving clients drop content from non-admins in such a group as well.
              // Slow mode: a plain member's next message waits out the group's interval from their previous one.
              let slowMode = false;
              if (!dm && !frame.control) {
                const meta = await repo.groupMeta(frame.conversationId);
                const admin = meta ? canManage(await repo.memberRole(frame.conversationId, uid)) : false;
                if (meta?.onlyAdminsSend && !admin) {
                  send(ws, { t: 'refused', conversationId: frame.conversationId, clientId: frame.clientId, reason: 'admins_only' });
                  return;
                }
                if (meta?.slowModeSec && !admin) {
                  const last = await repo.lastSentAt(frame.conversationId, uid);
                  const wait = last === null ? 0 : last + meta.slowModeSec * 1000 - Date.now();
                  if (wait > 0) {
                    send(ws, { t: 'refused', conversationId: frame.conversationId, clientId: frame.clientId, reason: 'slow_mode', retryAfter: Math.ceil(wait) });
                    return;
                  }
                  slowMode = true;
                }
              }
              // Replying to a message request accepts it.
              if (!(await repo.memberAccepted(frame.conversationId, uid))) {
                await repo.updateMemberSettings(frame.conversationId, uid, { accepted: true });
                sendTo(uid, { t: 'conversation', conversationId: frame.conversationId });
              }
              // Disappearing messages: the conversation's timer at the time it is stored.
              const ttl = frame.keys ? null : await repo.getMessageTtl(frame.conversationId);
              const msg = await repo.appendMessage(frame.conversationId, uid, frame.ciphertext, { ttl, senderDevice: deviceOf.get(ws) ?? null, clientId: frame.clientId });
              if (msg.duplicate) {
                // A resend of a frame already stored (its ack was lost): confirm it again, deliver nothing twice.
                send(ws, { t: 'delivered', conversationId: frame.conversationId, clientId: frame.clientId, seq: msg.seq, ...(msg.expiresAt ? { expiresAt: msg.expiresAt } : {}) });
                return;
              }
              if (slowMode) await repo.touchLastSent(frame.conversationId, uid, msg.createdAt);
              for (const m of await repo.memberIds(frame.conversationId)) {
                // In a DM, someone who blocked the sender does not get it (and listMessages leaves it out for them);
                // the sender still sees it stored, as in WhatsApp, so the block is not announced.
                if (dm && m !== uid && (await repo.isBlocked(m, uid))) continue;
                sendTo(
                  m,
                  {
                    t: 'message',
                    conversationId: msg.conversationId,
                    id: msg.id,
                    senderId: msg.senderId,
                    ...(msg.senderDevice ? { senderDevice: msg.senderDevice } : {}),
                    seq: msg.seq,
                    ciphertext: msg.ciphertext,
                    createdAt: msg.createdAt,
                    ...(msg.expiresAt ? { expiresAt: msg.expiresAt } : {}),
                  },
                  ws,
                );
              }
              send(ws, { t: 'delivered', conversationId: frame.conversationId, clientId: frame.clientId, seq: msg.seq, ...(msg.expiresAt ? { expiresAt: msg.expiresAt } : {}) });
              // Members with no connection open get a content-free push (not for control frames, muted chats, blocks
              // or a request they have not accepted).
              // Stories never notify, as in WhatsApp and Signal.
              if (!frame.control && kind !== 'story') void pushToOffline(frame.conversationId, uid, dm, !!frame.silent);
              // Record which blobs this message carries so deleting it can reclaim them. The repo
              // only links the sender's own, unattached, same-conversation blobs, so naming
              // someone else's id here achieves nothing.
              if (frame.blobIds?.length) {
                const { getBlobRepo } = await import('../storage/blobRepo');
                await getBlobRepo().linkToMessage(frame.blobIds, uid, frame.conversationId, msg.seq).catch(() => undefined);
              }
            } else if (frame.t === 'delete') {
              // Sender-only, enforced in the repo's WHERE clause rather than by a read-then-write.
              const deleted = await repo.deleteMessage(frame.conversationId, frame.seq, uid);
              if (!deleted) {
                send(ws, { t: 'error', message: 'cannot delete that message' });
                return;
              }
              const { deleteBlobsForMessage } = await import('../storage/blobGc');
              await deleteBlobsForMessage(frame.conversationId, frame.seq);
              for (const m of await repo.memberIds(frame.conversationId)) {
                sendTo(m, { t: 'deleted', conversationId: frame.conversationId, seq: frame.seq, by: uid });
              }
            } else if (frame.t === 'typing') {
              // Not from someone who turned typing indicators off or has not accepted the conversation, and not to
              // people they blocked.
              if (!(await repo.getPrivacy(uid)).typingIndicators || !(await repo.memberAccepted(frame.conversationId, uid))) return;
              if (await repo.storyOwner(frame.conversationId)) return; // nobody types in a story
              for (const m of await repo.memberIds(frame.conversationId)) {
                if (m !== uid && !(await repo.isBlocked(uid, m))) sendTo(m, { t: 'typing', conversationId: frame.conversationId, userId: uid });
              }
            } else if (frame.t === 'read') {
              // The read-receipts setting is enforced here too, not only by the client; so is a request not accepted.
              const share = !frame.quiet && (await repo.getPrivacy(uid)).readReceipts && (await repo.memberAccepted(frame.conversationId, uid));
              await repo.setLastRead(frame.conversationId, uid, frame.seq, { receipt: share });
              const read: ServerFrame = { t: 'read', conversationId: frame.conversationId, userId: uid, seq: frame.seq };
              // The account's other tabs and devices always hear it (their unread counts follow); the other members
              // only when the receipt is shared.
              sendTo(uid, read, ws);
              if (share) {
                for (const m of await receiptTargets(frame.conversationId, uid)) if (!(await repo.isBlocked(uid, m))) sendTo(m, read);
              }
            } else if (frame.t === 'recv') {
              if (!(await repo.memberAccepted(frame.conversationId, uid))) return;
              await repo.setDelivered(frame.conversationId, uid, frame.seq);
              for (const m of await receiptTargets(frame.conversationId, uid)) {
                if (!(await repo.isBlocked(uid, m))) sendTo(m, { t: 'recv', conversationId: frame.conversationId, userId: uid, seq: frame.seq });
              }
            }
          } catch (e) {
            send(ws, { t: 'error', message: e instanceof Error ? e.message : 'error' });
          }
        })();
      });

      ws.on('close', () => {
        void (async () => {
          try {
            const set2 = registry.get(uid);
            set2?.delete(ws);
            if (set2 && set2.size === 0) registry.delete(uid);
            if (!online(uid)) {
              await repo.setLastSeen(uid);
              const lastSeenAt = (await repo.getLastSeen(uid)) ?? Date.now();
              awayState.delete(uid);
              await sharePresence(uid, { t: 'presence', userId: uid, online: false, state: 'offline', lastSeenAt });
            }
          } catch {
            /* best-effort cleanup */
          }
        })();
      });
    })();
  });

  return wss;
}
