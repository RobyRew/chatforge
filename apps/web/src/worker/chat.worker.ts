/// <reference lib="webworker" />
/**
 * MLS chat worker. All key material + group state live here (and in this origin's IndexedDB) and
 * never touch the main thread or the network in plaintext. Operations are processed strictly
 * serially so the MLS ratchet is never mutated concurrently.
 */
import { createMlsProvider, type MlsProvider } from '@chatforge/crypto/mls';
import { safetyNumber } from '@chatforge/crypto/safety-number';
import {
  addBundle,
  allBundles,
  allGroups,
  allUpgrades,
  deleteBundle,
  deleteUpgrade,
  getGroup,
  getUpgrade,
  putBundle,
  putGroup,
  putGroupAndUpgrade,
  setChatDbUser,
  type StoredUpgrade,
  type StoredUpgradeFrame,
} from '../lib/chatDb';
import type { ChatWorkerRequest, ChatWorkerResponse, DecryptResult } from '../lib/chatProtocol';

const enc = new TextEncoder();
const dec = new TextDecoder();
let provider: MlsProvider | null = null;
let userId = '';
/** This device's MLS identity: `<user id>/<device id>`, or the bare user id for a device from before linked devices. */
let identity = '';
/** The person an MLS identity belongs to. */
const userOf = (id: string): string => id.split('/')[0] ?? id;

function toB64(u: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i] ?? 0);
  return btoa(s);
}
function fromB64(b: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** The exporter label for call signaling keys; bump the version to change the scheme. */
const SIGNAL_LABEL = 'chatforge-signal-v1';

/** AES-256-GCM key for signaling in a group's current epoch, plus that epoch (it is bound into the AAD). */
async function signalKey(m: MlsProvider, state: Uint8Array): Promise<{ key: CryptoKey; epoch: number }> {
  const { secret, epoch } = await m.exportSecret(state, SIGNAL_LABEL, 32);
  const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { key, epoch };
}

async function mls(): Promise<MlsProvider> {
  if (!provider) provider = await createMlsProvider();
  return provider;
}

async function groupOf(conversationId: string): Promise<Uint8Array> {
  const state = await getGroup(conversationId);
  if (!state) throw new Error('no group state for conversation');
  return state;
}

// ── From a classical group to a post-quantum one (ADR-0047) ──
//
// Each member's device sends a KeyPackage for the new group as an encrypted message in the old one ('pq-offer'), signed
// with the key it already has there. Once a device holds everyone else's, it makes the new group and sends the Welcome the
// same way ('pq-group'). The server orders a conversation's messages, so everyone moves at the same message: the first
// 'pq-group' whose members are all members of the old group. A device that made a group moves to it only when its own
// message comes round, and drops it if another one came first.

/** The MLS group id: the conversation id for a classical group, this for a post-quantum one. */
const pqGroupId = (conversationId: string): string => `${conversationId}/pq1`;

/** How long the old group, and classical KeyPackages, are kept for what was on its way during the change. */
const KEEP_CLASSICAL_MS = 30 * 24 * 3_600_000;

type UpgradeStep = { t: 'pq-offer'; kp: string } | { t: 'pq-group'; w: string | null };

/** A step of the move in a decrypted text; null for an ordinary message. The prefix is how `seal` below writes one. */
function upgradeStep(text: string): UpgradeStep | null {
  if (!text.startsWith('{"v":1,"t":"pq-')) return null;
  const o = JSON.parse(text) as Record<string, unknown>;
  if (o['t'] === 'pq-offer' && typeof o['kp'] === 'string') return { t: 'pq-offer', kp: o['kp'] };
  if (o['t'] === 'pq-group' && (typeof o['w'] === 'string' || o['w'] === null)) return { t: 'pq-group', w: o['w'] };
  return null;
}

/** What the record holds once the conversation has moved: only the old group, for a while. */
const moved = (old: Uint8Array): StoredUpgrade => ({ offers: {}, old: { state: old, until: Date.now() + KEEP_CLASSICAL_MS } });

/** Act on another member's step. `state` is the old group after decrypting it; nothing is stored before both are. */
async function takeStep(m: MlsProvider, conversationId: string, state: Uint8Array, from: string, step: UpgradeStep): Promise<DecryptResult> {
  const up = (await getUpgrade(conversationId)) ?? { offers: {} };
  if (step.t === 'pq-offer') {
    const kp = fromB64(step.kp);
    const theirs = await m.isUpgradeOffer(state, enc.encode(from), kp).catch(() => false);
    await putGroupAndUpgrade(conversationId, state, theirs ? { ...up, offers: { ...up.offers, [from]: kp } } : up);
    return { kind: 'upgrade', moved: false };
  }
  if (step.w && up.offer) {
    try {
      const next = await m.joinUpgrade(state, fromB64(step.w), { publicPackage: up.offer.pub, privatePackage: up.offer.priv });
      if (dec.decode(m.groupId(next)) !== pqGroupId(conversationId)) throw new Error('it is not for this conversation');
      await putGroupAndUpgrade(conversationId, next, moved(state));
      return { kind: 'upgrade', moved: true };
    } catch (e) {
      console.warn('chat: refused a post-quantum group', conversationId, e);
    }
  }
  await putGroup(conversationId, state);
  return { kind: 'upgrade', moved: false };
}

/** The next frame of the move this device has to send, if any: its offer, or the new group once `create` and all offers allow. */
async function nextFrames(m: MlsProvider, conversationId: string, users: string[], create: boolean): Promise<StoredUpgradeFrame[]> {
  const state = await getGroup(conversationId);
  if (!state || m.isPostQuantum(state)) return [];
  const up = (await getUpgrade(conversationId)) ?? { offers: {} };
  let ratchet = state;
  const seal = async (step: UpgradeStep): Promise<StoredUpgradeFrame> => {
    const out = await m.encrypt(ratchet, enc.encode(JSON.stringify({ v: 1, ...step })));
    ratchet = out.groupState;
    return { clientId: crypto.randomUUID(), ciphertext: toB64(out.ciphertext) };
  };
  if (!up.offer) {
    const kp = await m.upgradeOffer(state);
    up.offer = { pub: kp.publicPackage, priv: kp.privatePackage };
  }
  // Someone who left the conversation still has a leaf in the old group; the new one is made without it.
  const self = dec.decode(m.selfIdentity(state));
  const others = [...new Set((await m.groupMembers(state)).map((x) => dec.decode(x.identity)))].filter((id) => id !== self && users.includes(userOf(id)));
  const offers = others.flatMap((id) => up.offers[id] ?? []);
  if (offers.length === others.length) {
    if (create && !up.made) {
      const made = await m.createUpgrade(state, enc.encode(pqGroupId(conversationId)), { publicPackage: up.offer.pub, privatePackage: up.offer.priv }, offers);
      up.made = { state: made.groupState, frame: await seal({ t: 'pq-group', w: made.welcome && toB64(made.welcome) }) };
    }
  } else {
    up.offer.frame ??= await seal({ t: 'pq-offer', kp: toB64(up.offer.pub) });
  }
  await putGroupAndUpgrade(conversationId, ratchet, up);
  return [...(up.offer.frame && !up.offer.stored ? [up.offer.frame] : []), ...(up.made ? [up.made.frame] : [])];
}

/** One of this device's own frames came round in the conversation, in order. */
async function ownFrame(m: MlsProvider, conversationId: string, ciphertext: string): Promise<{ moved: boolean; again: boolean }> {
  const state = await getGroup(conversationId);
  const up = await getUpgrade(conversationId);
  if (state && up?.offer?.frame?.ciphertext === ciphertext) {
    await putGroupAndUpgrade(conversationId, state, { ...up, offer: { ...up.offer, stored: true } });
    return { moved: false, again: true };
  }
  if (state && up?.made?.frame.ciphertext === ciphertext) {
    // The rule the others apply to it: someone may have been removed from the old group since it was made.
    if (await m.isSuccessor(state, up.made.state)) {
      await putGroupAndUpgrade(conversationId, up.made.state, moved(state));
      return { moved: true, again: false };
    }
    const { made: _dropped, ...rest } = up;
    await putGroupAndUpgrade(conversationId, state, rest);
    return { moved: false, again: true };
  }
  return { moved: false, again: false };
}

async function handle(req: ChatWorkerRequest): Promise<unknown> {
  const m = await mls();
  switch (req.type) {
    case 'init': {
      userId = req.userId;
      // A linked device's leaves carry `<user id>/<device id>` (ADR-0045); before, the bare user id.
      identity = req.deviceId ? `${req.userId}/${req.deviceId}` : req.userId;
      setChatDbUser(userId); // this account's database, never another account's (ADR-0034)
      return {};
    }
    case 'generateKeyPackages': {
      const published: string[] = [];
      for (let i = 0; i < req.count; i++) {
        const kp = await m.generateKeyPackage(enc.encode(identity));
        await addBundle({ pub: kp.publicPackage, priv: kp.privatePackage });
        published.push(toB64(kp.publicPackage));
      }
      return { published };
    }
    case 'bundleCount': {
      // How many unused KeyPackage private halves this browser holds for the account, of the suite it publishes.
      return { count: (await allBundles()).filter((b) => m.isPostQuantumKeyPackage(b.pub)).length };
    }
    case 'startDm': {
      const self = await m.generateKeyPackage(enc.encode(identity));
      const invite = await m.startDm(enc.encode(pqGroupId(req.conversationId)), self, fromB64(req.peerKeyPackage));
      await putGroup(req.conversationId, invite.groupState);
      return { welcome: toB64(invite.welcome) };
    }
    case 'join': {
      // A Welcome never replaces a group this device is still in: that would let whoever sent it (another member, or
      // the server) seat this device in a group of their own making for an existing conversation. A group that removed
      // this device (it processed the removal) may be replaced: that is being added back.
      const existing = await getGroup(req.conversationId);
      if (existing !== undefined && (await m.groupMembers(existing)).some((x) => [identity, userId].includes(dec.decode(x.identity)))) {
        return { joined: false, reason: 'exists' };
      }
      const welcome = fromB64(req.welcome);
      // The Welcome was encrypted to one of our published KeyPackages — try each until one works.
      for (const b of await allBundles()) {
        let groupState: Uint8Array;
        try {
          groupState = await m.joinGroup(welcome, { publicPackage: b.pub, privatePackage: b.priv });
        } catch {
          continue; // wrong bundle — try the next
        }
        // The MLS group id names the conversation; any other id is not this conversation.
        if (dec.decode(m.groupId(groupState)) !== (m.isPostQuantum(groupState) ? pqGroupId(req.conversationId) : req.conversationId)) return { joined: false, reason: 'mismatch' };
        if (req.allowedUsers) {
          const outsiders = (await m.groupMembers(groupState)).filter((x) => !req.allowedUsers!.includes(userOf(dec.decode(x.identity))));
          if (outsiders.length) return { joined: false, reason: 'mismatch' };
        }
        await putGroup(req.conversationId, groupState);
        if (b.id !== undefined) await deleteBundle(b.id);
        return { joined: true };
      }
      return { joined: false, reason: 'no-bundle' };
    }
    case 'hasGroup': {
      return { has: (await getGroup(req.conversationId)) !== undefined };
    }
    case 'encrypt': {
      const state = await groupOf(req.conversationId);
      const out = await m.encrypt(state, enc.encode(req.payload));
      await putGroup(req.conversationId, out.groupState);
      return { ciphertext: toB64(out.ciphertext) };
    }
    case 'createGroup': {
      // A group starts as a one-member MLS group; members are added after.
      const self = await m.generateKeyPackage(enc.encode(identity));
      const state = await m.createGroup(enc.encode(pqGroupId(req.conversationId)), self);
      await putGroup(req.conversationId, state);
      return {};
    }
    case 'addMember': {
      const state = await groupOf(req.conversationId);
      const res = await m.addMember(state, fromB64(req.peerKeyPackage));
      await putGroup(req.conversationId, res.groupState);
      // The Welcome onboards the new member; the commit MUST reach everyone already in the group,
      // or they stay an epoch behind and can no longer read anything that follows.
      return { welcome: toB64(res.welcome), commit: toB64(res.commit) };
    }
    case 'removeMember': {
      // Every leaf of the person: each of their devices.
      const state = await groupOf(req.conversationId);
      const leaves = (await m.groupMembers(state)).filter((x) => userOf(dec.decode(x.identity)) === req.peerId).map((x) => x.leafIndex);
      if (!leaves.length) return { commit: null };
      const res = await m.removeMembers(state, leaves);
      await putGroup(req.conversationId, res.groupState);
      // Rotating the secrets is what actually revokes their access; relay this to everyone left.
      return { commit: toB64(res.commit) };
    }
    case 'addMembers': {
      const state = await groupOf(req.conversationId);
      const kps = req.keyPackages.map(fromB64);
      // Each KeyPackage must claim exactly the identity it was claimed for (`<user id>/<device id>`, or the bare user id
      // for an account with no devices yet): the server hands them out and could otherwise slip in a leaf of its own.
      if (req.expected) {
        if (req.expected.length !== kps.length) throw new Error('key package count mismatch');
        kps.forEach((kp, i) => {
          const id = m.keyPackageIdentity(kp);
          if (!id || dec.decode(id) !== req.expected![i]) throw new Error(`a key package does not belong to ${req.expected![i]}`);
        });
      }
      const res = await m.addMembers(state, kps);
      await putGroup(req.conversationId, res.groupState);
      return { welcome: toB64(res.welcome), commit: toB64(res.commit) };
    }
    case 'removeIdentities': {
      const state = await getGroup(req.conversationId);
      if (!state) return { commit: null };
      const leaves = (await m.groupMembers(state)).filter((x) => req.identities.includes(dec.decode(x.identity))).map((x) => x.leafIndex);
      if (!leaves.length) return { commit: null };
      const res = await m.removeMembers(state, leaves);
      await putGroup(req.conversationId, res.groupState);
      return { commit: toB64(res.commit) };
    }
    case 'memberIdentities': {
      const state = await getGroup(req.conversationId);
      if (!state) return { identities: [] };
      return { identities: (await m.groupMembers(state)).map((x) => dec.decode(x.identity)) };
    }
    case 'safetyNumber': {
      // Computed here, in the worker, so signature keys never reach the main thread. The number
      // depends only on the two members' MLS identity keys — the same values MLS itself verifies
      // messages against — so a substituted key changes it. That is the MITM check.
      const state = await groupOf(req.conversationId);
      // Over every device of each person: a device added or removed changes the number, as in Signal.
      const members = await m.groupMembers(state);
      const party = (who: string): { identity: Uint8Array; signatureKey: Uint8Array } | null => {
        const keys = members
          .filter((x) => userOf(dec.decode(x.identity)) === who)
          .map((x) => x.signatureKey)
          .sort((a, b) => toB64(a).localeCompare(toB64(b)));
        if (!keys.length) return null;
        const joined = new Uint8Array(keys.reduce((n, k) => n + k.length, 0));
        let at = 0;
        for (const k of keys) {
          joined.set(k, at);
          at += k.length;
        }
        return { identity: enc.encode(who), signatureKey: joined };
      };
      const self = party(userId);
      const peer = party(req.peerId);
      if (!self || !peer) return { number: null };
      return { number: await safetyNumber(self, peer) };
    }
    case 'sealSignal': {
      const { key, epoch } = await signalKey(m, await groupOf(req.conversationId));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const aad = enc.encode(`${req.conversationId}:${epoch}`);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(req.plaintext)));
      return { sealed: JSON.stringify({ v: 1, e: epoch, iv: toB64(iv), c: toB64(ct) }) };
    }
    case 'openSignal': {
      const env = JSON.parse(req.sealed) as { v?: unknown; e?: unknown; iv?: unknown; c?: unknown };
      if (env.v !== 1 || typeof env.e !== 'number' || typeof env.iv !== 'string' || typeof env.c !== 'string') throw new Error('malformed signal');
      const old = (await getUpgrade(req.conversationId))?.old?.state;
      // The old group too: the other side may not have moved to the new one yet.
      for (const state of [await groupOf(req.conversationId), ...(old ? [old] : [])]) {
        const { key, epoch } = await signalKey(m, state);
        // Both sides must be in the same epoch; a member who has not applied a commit yet cannot open it (and vice versa).
        if (env.e !== epoch) continue;
        const aad = enc.encode(`${req.conversationId}:${epoch}`);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv), additionalData: aad }, key, fromB64(env.c)).catch(() => null);
        if (pt) return { plaintext: dec.decode(pt) };
      }
      throw new Error('signal from another epoch');
    }
    case 'decrypt': {
      const current = await groupOf(req.conversationId);
      const bytes = fromB64(req.ciphertext);
      const up = await getUpgrade(req.conversationId);
      // After the move, a message encrypted before it is read with the old group: a device that was offline sends it late.
      const old = up?.old && dec.decode(m.messageGroupId(bytes)) === req.conversationId ? up.old : null;
      const res = await m.decrypt(old ? old.state : current, bytes);
      const senderIdentity = res.senderIdentity ? dec.decode(res.senderIdentity) : undefined;
      if (old && !(await m.groupMembers(current)).some((x) => dec.decode(x.identity) === senderIdentity)) throw new Error('a message in the old group from someone who is not in this one');
      const text = res.type === 'application' ? dec.decode(res.plaintext) : null;
      const step = text !== null && senderIdentity ? upgradeStep(text) : null;
      if (step && !old && !m.isPostQuantum(current)) return takeStep(m, req.conversationId, res.groupState, senderIdentity!, step);
      if (old) await putGroupAndUpgrade(req.conversationId, current, { ...up!, old: { ...old, state: res.groupState } });
      else await putGroup(req.conversationId, res.groupState);
      if (step) return { kind: 'upgrade', moved: false }; // a second new group, or a late offer: the move is over
      if (text !== null) return { kind: 'application', plaintext: text, ...(senderIdentity ? { senderIdentity } : {}) };
      return { kind: 'handshake', ...(senderIdentity ? { senderIdentity } : {}) };
    }
    case 'classical': {
      const now = Date.now();
      for (const [id, up] of await allUpgrades()) if (up.old && up.old.until < now) await deleteUpgrade(id);
      let bundles = 0;
      for (const b of await allBundles()) {
        if (m.isPostQuantumKeyPackage(b.pub)) continue;
        if (b.until === undefined) await putBundle({ ...b, until: now + KEEP_CLASSICAL_MS });
        else if (b.until < now && b.id !== undefined) {
          await deleteBundle(b.id);
          continue;
        }
        bundles += 1;
      }
      const groups = (await allGroups()).filter(([, state]) => !m.isPostQuantum(state)).map(([id]) => id);
      return { groups, bundles };
    }
    case 'upgrade':
      return { frames: await nextFrames(m, req.conversationId, req.users, req.create) };
    case 'ownFrame':
      return ownFrame(m, req.conversationId, req.ciphertext);
  }
}

const ctx = self as unknown as Worker;
let queue: Promise<unknown> = Promise.resolve();

ctx.onmessage = (e: MessageEvent<ChatWorkerRequest>) => {
  const req = e.data;
  queue = queue.then(async () => {
    try {
      const result = await handle(req);
      ctx.postMessage({ id: req.id, ok: true, result } satisfies ChatWorkerResponse);
    } catch (err) {
      ctx.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies ChatWorkerResponse);
    }
  });
};
