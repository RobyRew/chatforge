/// <reference lib="webworker" />
/**
 * MLS chat worker. All key material + group state live here (and in this origin's IndexedDB) and
 * never touch the main thread or the network in plaintext. Operations are processed strictly
 * serially so the MLS ratchet is never mutated concurrently.
 */
import { createMlsProvider, type MlsProvider } from '@chatforge/crypto/mls';
import { safetyNumber } from '@chatforge/crypto/safety-number';
import { addBundle, allBundles, deleteBundle, getGroup, putGroup, setChatDbUser } from '../lib/chatDb';
import type { ChatWorkerRequest, ChatWorkerResponse } from '../lib/chatProtocol';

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
function fromB64(b: string): Uint8Array {
  const bin = atob(b);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** The exporter label for call signaling keys; bump the version to change the scheme. */
const SIGNAL_LABEL = 'chatforge-signal-v1';

/** AES-256-GCM key for signaling in this conversation's current epoch, plus that epoch (it is bound into the AAD). */
async function signalKey(m: MlsProvider, conversationId: string): Promise<{ key: CryptoKey; epoch: number }> {
  const state = await getGroup(conversationId);
  if (!state) throw new Error('no group state for conversation');
  const { secret, epoch } = await m.exportSecret(state, SIGNAL_LABEL, 32);
  const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { key, epoch };
}

async function mls(): Promise<MlsProvider> {
  if (!provider) provider = await createMlsProvider();
  return provider;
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
      // How many unused KeyPackage private halves this browser holds for the account.
      return { count: (await allBundles()).length };
    }
    case 'startDm': {
      const self = await m.generateKeyPackage(enc.encode(identity));
      const invite = await m.startDm(enc.encode(req.conversationId), self, fromB64(req.peerKeyPackage));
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
        // Groups are created with the conversation id as their MLS group id; any other id is not this conversation.
        if (dec.decode(m.groupId(groupState)) !== req.conversationId) return { joined: false, reason: 'mismatch' };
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
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const out = await m.encrypt(state, enc.encode(req.payload));
      await putGroup(req.conversationId, out.groupState);
      return { ciphertext: toB64(out.ciphertext) };
    }
    case 'createGroup': {
      // A group starts as a one-member MLS group; members are added after.
      const self = await m.generateKeyPackage(enc.encode(identity));
      const state = await m.createGroup(enc.encode(req.conversationId), self);
      await putGroup(req.conversationId, state);
      return {};
    }
    case 'addMember': {
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const res = await m.addMember(state, fromB64(req.peerKeyPackage));
      await putGroup(req.conversationId, res.groupState);
      // The Welcome onboards the new member; the commit MUST reach everyone already in the group,
      // or they stay an epoch behind and can no longer read anything that follows.
      return { welcome: toB64(res.welcome), commit: toB64(res.commit) };
    }
    case 'removeMember': {
      // Every leaf of the person: each of their devices.
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const leaves = (await m.groupMembers(state)).filter((x) => userOf(dec.decode(x.identity)) === req.peerId).map((x) => x.leafIndex);
      if (!leaves.length) return { commit: null };
      const res = await m.removeMembers(state, leaves);
      await putGroup(req.conversationId, res.groupState);
      // Rotating the secrets is what actually revokes their access; relay this to everyone left.
      return { commit: toB64(res.commit) };
    }
    case 'addMembers': {
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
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
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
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
      const { key, epoch } = await signalKey(m, req.conversationId);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const aad = enc.encode(`${req.conversationId}:${epoch}`);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(req.plaintext)));
      return { sealed: JSON.stringify({ v: 1, e: epoch, iv: toB64(iv), c: toB64(ct) }) };
    }
    case 'openSignal': {
      const env = JSON.parse(req.sealed) as { v?: unknown; e?: unknown; iv?: unknown; c?: unknown };
      if (env.v !== 1 || typeof env.e !== 'number' || typeof env.iv !== 'string' || typeof env.c !== 'string') throw new Error('malformed signal');
      const { key, epoch } = await signalKey(m, req.conversationId);
      // Both sides must be in the same epoch; a member who has not applied a commit yet cannot open it (and vice versa).
      if (env.e !== epoch) throw new Error('signal from another epoch');
      const aad = enc.encode(`${req.conversationId}:${epoch}`);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv), additionalData: aad }, key, fromB64(env.c));
      return { plaintext: dec.decode(pt) };
    }
    case 'decrypt': {
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const res = await m.decrypt(state, fromB64(req.ciphertext));
      await putGroup(req.conversationId, res.groupState);
      const senderIdentity = res.senderIdentity ? dec.decode(res.senderIdentity) : undefined;
      if (res.type === 'application') return { kind: 'application', plaintext: dec.decode(res.plaintext), ...(senderIdentity ? { senderIdentity } : {}) };
      return { kind: 'handshake', ...(senderIdentity ? { senderIdentity } : {}) };
    }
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
