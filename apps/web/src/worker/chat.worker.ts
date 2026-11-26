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
      setChatDbUser(userId); // this account's database, never another account's (ADR-0034)
      return {};
    }
    case 'generateKeyPackages': {
      const published: string[] = [];
      for (let i = 0; i < req.count; i++) {
        const kp = await m.generateKeyPackage(enc.encode(userId));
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
      const self = await m.generateKeyPackage(enc.encode(userId));
      const invite = await m.startDm(enc.encode(req.conversationId), self, fromB64(req.peerKeyPackage));
      await putGroup(req.conversationId, invite.groupState);
      return { welcome: toB64(invite.welcome) };
    }
    case 'join': {
      const welcome = fromB64(req.welcome);
      // The Welcome was encrypted to one of our published KeyPackages — try each until one works.
      for (const b of await allBundles()) {
        try {
          const groupState = await m.joinGroup(welcome, { publicPackage: b.pub, privatePackage: b.priv });
          await putGroup(req.conversationId, groupState);
          if (b.id !== undefined) await deleteBundle(b.id);
          return { joined: true };
        } catch {
          // wrong bundle — try the next
        }
      }
      return { joined: false };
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
      // A group starts as a one-member MLS group; members are added one at a time below.
      const self = await m.generateKeyPackage(enc.encode(userId));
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
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const target = (await m.groupMembers(state)).find((x) => dec.decode(x.identity) === req.peerId);
      if (!target) return { commit: null };
      const res = await m.removeMember(state, target.leafIndex);
      await putGroup(req.conversationId, res.groupState);
      // Rotating the secrets is what actually revokes their access; relay this to everyone left.
      return { commit: toB64(res.commit) };
    }
    case 'safetyNumber': {
      // Computed here, in the worker, so signature keys never reach the main thread. The number
      // depends only on the two members' MLS identity keys — the same values MLS itself verifies
      // messages against — so a substituted key changes it. That is the MITM check.
      const state = await getGroup(req.conversationId);
      if (!state) throw new Error('no group state for conversation');
      const members = await m.groupMembers(state);
      const self = members.find((x) => dec.decode(x.identity) === userId);
      const peer = members.find((x) => dec.decode(x.identity) === req.peerId);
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
      if (res.type === 'application') return { kind: 'application', plaintext: dec.decode(res.plaintext) };
      return { kind: 'handshake' };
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
