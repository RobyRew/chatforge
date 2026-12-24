/**
 * Messaging Layer Security (RFC 9420) provider for real-time E2E group chat.
 *
 * Wraps `ts-mls` (pure-TS RFC 9420) behind a small, swappable `MlsProvider` seam. ts-mls is
 * NOT security-audited (ADR-0018) — the seam exists so production can swap in an audited impl
 * (e.g. AWS `mls-rs` compiled to WASM) with zero changes to the app/worker.
 *
 * Design: every boundary value is a `Uint8Array`. The provider itself is stateless across calls
 * (it only holds the ciphersuite impl); group state, key packages, welcomes and ciphertext all
 * cross the seam as bytes. That lets the caller persist group state encrypted (IndexedDB via the
 * vault) and relay the public artifacts/ciphertext over the CH-2 transport unchanged — the server
 * only ever sees opaque bytes (ADR-0001 zero-knowledge).
 */
import {
  acceptAll,
  ciphersuites,
  createApplicationMessage,
  createCommit,
  createGroup as mlsCreateGroup,
  decodeGroupState,
  decodeMlsMessage,
  defaultCapabilities,
  defaultLifetime,
  emptyPskIndex,
  encodeGroupState,
  encodeMlsMessage,
  generateKeyPackage as mlsGenerateKeyPackage,
  generateKeyPackageWithKey,
  getCiphersuiteFromName,
  getCiphersuiteImpl,
  joinGroup as mlsJoinGroup,
  mlsExporter,
  processMessage,
  zeroOutUint8Array,
  type CiphersuiteImpl,
  type CiphersuiteName,
  type ClientState,
  type Credential,
  type KeyPackage,
  type PrivateKeyPackage,
  type Proposal,
} from 'ts-mls';
import { defaultClientConfig } from 'ts-mls/clientConfig.js';
import { verifyKeyPackage } from 'ts-mls/keyPackage.js';
import { decryptSenderData } from 'ts-mls/privateMessage.js';
import { getCredentialFromLeafIndex } from 'ts-mls/ratchetTree.js';

/**
 * What new groups and KeyPackages use (ADR-0047): X-Wing, which combines X25519 with the post-quantum ML-KEM-768 so that
 * both have to be broken, then AES-256-GCM, SHA-512 and Ed25519 signatures.
 */
export const MLS_CIPHERSUITE = 'MLS_256_XWING_AES256GCM_SHA512_Ed25519' satisfies CiphersuiteName;
/** Its number in ts-mls, which the server files KeyPackages under. The IETF draft has not had numbers assigned yet. */
export const MLS_SUITE_ID: number = ciphersuites[MLS_CIPHERSUITE];
/** Groups from before ADR-0047 (X25519, AES-128). They stay readable and move to a new group; none are made any more. */
export const CLASSICAL_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' satisfies CiphersuiteName;

/** A device's KeyPackage: the public half is published to the server; the private half is sealed client-side. */
export interface KeyPackageBundle {
  /** Wire-encoded public KeyPackage (`mls_key_package`). Publish to the server (`key_packages`). */
  publicPackage: Uint8Array;
  /** Packed private keys for this KeyPackage. Seal client-side — never sent to the server. */
  privatePackage: Uint8Array;
}

/** Result of starting a DM: the creator's group state + the Welcome to relay to the invitee. */
export interface DmInvite {
  /** Serialized group state to persist (sealed). */
  groupState: Uint8Array;
  /** Wire-encoded `mls_welcome` — relay to the invitee, who calls `joinGroup`. */
  welcome: Uint8Array;
}

/** Result of adding a member to an existing group. */
export interface AddResult {
  groupState: Uint8Array;
  /** Wire-encoded `mls_welcome` for the new member. */
  welcome: Uint8Array;
  /** Wire-encoded commit — relay to the group's *existing* members so they advance their epoch. */
  commit: Uint8Array;
}

/** Result of encrypting an application message. */
export interface EncryptResult {
  /** New group state after sending (ratchet advanced). */
  groupState: Uint8Array;
  /** Wire-encoded `mls_private_message` — the opaque ciphertext relayed over the CH-2 transport. */
  ciphertext: Uint8Array;
}

/** Result of processing inbound ciphertext: either a decrypted app message or a handshake (epoch change). */
/**
 * `senderIdentity`: the credential identity of the leaf that sent it, whose signature key processMessage verified the
 * message against (absent when the sender data could not be read, e.g. a message from a past epoch).
 */
export type DecryptResult =
  | { type: 'application'; groupState: Uint8Array; plaintext: Uint8Array; senderIdentity?: Uint8Array }
  | { type: 'handshake'; groupState: Uint8Array; senderIdentity?: Uint8Array };

/**
 * The swappable E2E seam. All inputs/outputs are bytes; implementations hold no per-group state.
 * `ts-mls` is one implementation; an audited `mls-rs`/WASM impl would satisfy the same contract.
 */
export interface MlsProvider {
  readonly ciphersuite: CiphersuiteName;
  /** Generate a fresh KeyPackage for a device. `identity` is the credential identity (e.g. a user/device id). */
  generateKeyPackage(identity: Uint8Array): Promise<KeyPackageBundle>;
  /** Create a new single-member group. Returns the serialized group state. */
  createGroup(groupId: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array>;
  /** Add a member to an existing group (commit an Add proposal). */
  addMember(groupState: Uint8Array, peerKeyPackage: Uint8Array): Promise<AddResult>;
  /**
   * Add several leaves in one commit (every device of a person, say). One Welcome serves all of them: relay the same
   * bytes to each new device.
   */
  addMembers(groupState: Uint8Array, keyPackages: Uint8Array[]): Promise<AddResult>;
  /** Convenience: create a group and add one peer in a single step (the 1:1 DM path). */
  startDm(groupId: Uint8Array, self: KeyPackageBundle, peerKeyPackage: Uint8Array): Promise<DmInvite>;
  /** Join a group from a relayed Welcome. Returns the serialized group state. */
  joinGroup(welcome: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array>;
  /** Encrypt an application message; returns ciphertext to relay + the advanced group state. */
  encrypt(groupState: Uint8Array, plaintext: Uint8Array): Promise<EncryptResult>;
  /** Process inbound ciphertext; returns the plaintext (application) or just the advanced state (handshake). */
  decrypt(groupState: Uint8Array, ciphertext: Uint8Array): Promise<DecryptResult>;
  /**
   * The group's current members, as the *authenticated* identity + signature key that MLS itself
   * uses to verify every message. This is the input to a safety number (P4): comparing it
   * out-of-band is what detects a man-in-the-middle, because a substituted key changes it.
   */
  groupMembers(groupState: Uint8Array): Promise<MlsMember[]>;
  /**
   * Remove a member by leaf index. The returned commit **must** reach every remaining member: it
   * rotates the group secrets, which is what actually stops the removed device from reading what
   * comes next. Dropping them from the server's member list alone would not.
   */
  removeMember(groupState: Uint8Array, leafIndex: number): Promise<RemoveResult>;
  /** Remove several leaves (every device of a person, or one removed device) in one commit. */
  removeMembers(groupState: Uint8Array, leafIndexes: number[]): Promise<RemoveResult>;
  /**
   * A secret every current member derives identically (RFC 9420 §8.5, MLS-Exporter) for `label`, and the epoch it
   * belongs to. It changes with each commit and reveals nothing about message keys. Used to seal call signaling,
   * which must not advance the message ratchet.
   */
  exportSecret(groupState: Uint8Array, label: string, length: number): Promise<{ secret: Uint8Array; epoch: number }>;
  /** The credential identity a KeyPackage claims (null for a non-basic credential). */
  keyPackageIdentity(keyPackage: Uint8Array): Uint8Array | null;
  /** The MLS group id of a group state. */
  groupId(groupState: Uint8Array): Uint8Array;
  /** The MLS group id a ciphertext was made for (readable without any key). */
  messageGroupId(ciphertext: Uint8Array): Uint8Array;
  /** Whether a group's key exchange is the post-quantum one. */
  isPostQuantum(groupState: Uint8Array): boolean;
  /** The same for a KeyPackage. */
  isPostQuantumKeyPackage(publicPackage: Uint8Array): boolean;
  /** The identity of this device's own leaf. */
  selfIdentity(groupState: Uint8Array): Uint8Array;
  /**
   * Moving a classical group to a post-quantum one, step 1: this member's KeyPackage for the new group. It keeps the
   * member's identity and signature key, so the others can tell it is theirs and safety numbers stay the same.
   */
  upgradeOffer(groupState: Uint8Array): Promise<KeyPackageBundle>;
  /** Whether an offer belongs to the member with this identity: same signature key, valid signature, the new suite. */
  isUpgradeOffer(groupState: Uint8Array, identity: Uint8Array, offer: Uint8Array): Promise<boolean>;
  /** Step 2: the new group, holding this member and the ones who sent `offers`. `welcome` is null when alone in it. */
  createUpgrade(groupState: Uint8Array, newGroupId: Uint8Array, self: KeyPackageBundle, offers: Uint8Array[]): Promise<{ groupState: Uint8Array; welcome: Uint8Array | null }>;
  /** Whether everyone in `next` is in this group with the same signature key: the condition for taking it as its successor. */
  isSuccessor(groupState: Uint8Array, next: Uint8Array): Promise<boolean>;
  /** Step 3, for the others: join it. Refused unless it is a post-quantum successor. */
  joinUpgrade(groupState: Uint8Array, welcome: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array>;
}

/** One member of a group, as recorded in the ratchet tree's leaf node. */
export interface MlsMember {
  /** Credential identity — for us, the user id passed to `generateKeyPackage`. */
  identity: Uint8Array;
  /** The Ed25519 public key MLS verifies this member's messages against. */
  signatureKey: Uint8Array;
  /** Position in the ratchet tree — the handle a Remove proposal needs. */
  leafIndex: number;
}

/** Result of removing a member: the new state plus the commit every remaining member must apply. */
export interface RemoveResult {
  groupState: Uint8Array;
  /** Wire-encoded commit — relay to the group's remaining members. */
  commit: Uint8Array;
}

// ── byte packing for the private KeyPackage (ts-mls has no wire encoder for it) ──

function packParts(parts: Uint8Array[]): Uint8Array {
  let total = 4;
  for (const p of parts) total += 4 + p.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let off = 0;
  view.setUint32(off, parts.length);
  off += 4;
  for (const p of parts) {
    view.setUint32(off, p.length);
    off += 4;
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function unpackParts(buf: Uint8Array): Uint8Array[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  const n = view.getUint32(off);
  off += 4;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const len = view.getUint32(off);
    off += 4;
    parts.push(buf.slice(off, off + len));
    off += len;
  }
  return parts;
}

function packPrivate(p: PrivateKeyPackage): Uint8Array {
  return packParts([p.initPrivateKey, p.hpkePrivateKey, p.signaturePrivateKey]);
}

function unpackPrivate(b: Uint8Array): PrivateKeyPackage {
  const [initPrivateKey, hpkePrivateKey, signaturePrivateKey] = unpackParts(b);
  if (!initPrivateKey || !hpkePrivateKey || !signaturePrivateKey) {
    throw new Error('malformed private KeyPackage');
  }
  return { initPrivateKey, hpkePrivateKey, signaturePrivateKey };
}

// ── wire (de)serialization helpers ──

function decodeKeyPackage(wire: Uint8Array): KeyPackage {
  const decoded = decodeMlsMessage(wire, 0);
  if (!decoded) throw new Error('failed to decode KeyPackage');
  const [msg] = decoded;
  if (msg.wireformat !== 'mls_key_package') throw new Error(`expected mls_key_package, got ${msg.wireformat}`);
  return msg.keyPackage;
}

function encodeKeyPackageWire(keyPackage: KeyPackage): Uint8Array {
  return encodeMlsMessage({ keyPackage, wireformat: 'mls_key_package', version: 'mls10' });
}

function serializeState(state: ClientState): Uint8Array {
  return encodeGroupState(state);
}

function deserializeState(bytes: Uint8Array): ClientState {
  const decoded = decodeGroupState(bytes, 0);
  if (!decoded) throw new Error('failed to decode group state');
  const [groupState] = decoded;
  // encodeGroupState persists only the GroupState; reattach the (non-serializable) default config.
  return { ...groupState, clientConfig: defaultClientConfig };
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The length a message is padded to before encryption, so its size says less about what it holds: at least 256 bytes,
 * then the next power of two, and from 4 KB on the next multiple of 4 KB. The 128 are for what MLS adds around the text.
 */
function paddedLength(plaintextLength: number): number {
  const n = plaintextLength + 128;
  return n > 4096 ? Math.ceil(n / 4096) * 4096 : Math.max(256, 2 ** Math.ceil(Math.log2(n)));
}

/** This device's own leaf (leaves sit at the even places of the tree). */
function ownLeaf(state: ClientState) {
  const own = state.ratchetTree[state.privatePath.leafIndex * 2];
  if (own?.nodeType !== 'leaf') throw new Error('this device has no leaf in the group');
  return own;
}

const impls = new Map<CiphersuiteName, Promise<CiphersuiteImpl>>();

/** The implementation of a suite this app uses. Any other is refused, whatever a Welcome or a stored state names. */
function implOf(name: CiphersuiteName): Promise<CiphersuiteImpl> {
  if (name !== MLS_CIPHERSUITE && name !== CLASSICAL_CIPHERSUITE) return Promise.reject(new Error(`unsupported encryption: ${name}`));
  let impl = impls.get(name);
  if (!impl) impls.set(name, (impl = getCiphersuiteImpl(getCiphersuiteFromName(name))));
  return impl;
}

/** Makes KeyPackages and groups in one suite (`impl`); an existing group is always worked on in its own. */
class TsMlsProvider implements MlsProvider {
  constructor(private readonly impl: CiphersuiteImpl) {}

  get ciphersuite(): CiphersuiteName {
    return this.impl.name;
  }

  async generateKeyPackage(identity: Uint8Array): Promise<KeyPackageBundle> {
    const credential: Credential = { credentialType: 'basic', identity };
    const { publicPackage, privatePackage } = await mlsGenerateKeyPackage(
      credential,
      defaultCapabilities(),
      defaultLifetime,
      [],
      this.impl,
    );
    return { publicPackage: encodeKeyPackageWire(publicPackage), privatePackage: packPrivate(privatePackage) };
  }

  async createGroup(groupId: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array> {
    const state = await mlsCreateGroup(
      groupId,
      decodeKeyPackage(self.publicPackage),
      unpackPrivate(self.privatePackage),
      [],
      this.impl,
    );
    return serializeState(state);
  }

  async addMember(groupState: Uint8Array, peerKeyPackage: Uint8Array): Promise<AddResult> {
    const state = deserializeState(groupState);
    const proposal: Proposal = { proposalType: 'add', add: { keyPackage: decodeKeyPackage(peerKeyPackage) } };
    const res = await createCommit({ state, cipherSuite: await implOf(state.groupContext.cipherSuite) }, { extraProposals: [proposal], ratchetTreeExtension: true });
    res.consumed.forEach(zeroOutUint8Array);
    if (!res.welcome) throw new Error('Add commit produced no Welcome');
    return {
      groupState: serializeState(res.newState),
      welcome: encodeMlsMessage({ welcome: res.welcome, wireformat: 'mls_welcome', version: 'mls10' }),
      commit: encodeMlsMessage(res.commit),
    };
  }

  async addMembers(groupState: Uint8Array, keyPackages: Uint8Array[]): Promise<AddResult> {
    if (!keyPackages.length) throw new Error('addMembers needs at least one KeyPackage');
    const state = deserializeState(groupState);
    const proposals: Proposal[] = keyPackages.map((kp) => ({ proposalType: 'add', add: { keyPackage: decodeKeyPackage(kp) } }));
    const res = await createCommit({ state, cipherSuite: await implOf(state.groupContext.cipherSuite) }, { extraProposals: proposals, ratchetTreeExtension: true });
    res.consumed.forEach(zeroOutUint8Array);
    if (!res.welcome) throw new Error('Add commit produced no Welcome');
    return {
      groupState: serializeState(res.newState),
      welcome: encodeMlsMessage({ welcome: res.welcome, wireformat: 'mls_welcome', version: 'mls10' }),
      commit: encodeMlsMessage(res.commit),
    };
  }

  async removeMembers(groupState: Uint8Array, leafIndexes: number[]): Promise<RemoveResult> {
    if (!leafIndexes.length) throw new Error('removeMembers needs at least one leaf');
    const state = deserializeState(groupState);
    const proposals: Proposal[] = leafIndexes.map((removed) => ({ proposalType: 'remove', remove: { removed } }));
    const res = await createCommit({ state, cipherSuite: await implOf(state.groupContext.cipherSuite) }, { extraProposals: proposals, ratchetTreeExtension: true });
    res.consumed.forEach(zeroOutUint8Array);
    return { groupState: serializeState(res.newState), commit: encodeMlsMessage(res.commit) };
  }

  async startDm(groupId: Uint8Array, self: KeyPackageBundle, peerKeyPackage: Uint8Array): Promise<DmInvite> {
    const created = await mlsCreateGroup(
      groupId,
      decodeKeyPackage(self.publicPackage),
      unpackPrivate(self.privatePackage),
      [],
      this.impl,
    );
    const proposal: Proposal = { proposalType: 'add', add: { keyPackage: decodeKeyPackage(peerKeyPackage) } };
    const res = await createCommit({ state: created, cipherSuite: this.impl }, { extraProposals: [proposal], ratchetTreeExtension: true });
    res.consumed.forEach(zeroOutUint8Array);
    if (!res.welcome) throw new Error('DM commit produced no Welcome');
    return {
      groupState: serializeState(res.newState),
      welcome: encodeMlsMessage({ welcome: res.welcome, wireformat: 'mls_welcome', version: 'mls10' }),
    };
  }

  async joinGroup(welcome: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array> {
    const decoded = decodeMlsMessage(welcome, 0);
    if (!decoded) throw new Error('failed to decode Welcome');
    const [msg] = decoded;
    if (msg.wireformat !== 'mls_welcome') throw new Error(`expected mls_welcome, got ${msg.wireformat}`);
    // The committer set ratchetTreeExtension, so the Welcome is self-contained (no external tree needed).
    const keyPackage = decodeKeyPackage(self.publicPackage);
    if (keyPackage.cipherSuite !== msg.welcome.cipherSuite) throw new Error('the Welcome is for a KeyPackage of another suite');
    const state = await mlsJoinGroup(msg.welcome, keyPackage, unpackPrivate(self.privatePackage), emptyPskIndex, await implOf(msg.welcome.cipherSuite));
    return serializeState(state);
  }

  async encrypt(groupState: Uint8Array, plaintext: Uint8Array): Promise<EncryptResult> {
    const state = deserializeState(groupState);
    const padded: ClientState = { ...state, clientConfig: { ...defaultClientConfig, paddingConfig: { kind: 'padUntilLength', padUntilLength: paddedLength(plaintext.length) } } };
    const res = await createApplicationMessage(padded, plaintext, await implOf(state.groupContext.cipherSuite));
    res.consumed.forEach(zeroOutUint8Array);
    const ciphertext = encodeMlsMessage({ privateMessage: res.privateMessage, wireformat: 'mls_private_message', version: 'mls10' });
    return { groupState: serializeState(res.newState), ciphertext };
  }

  async decrypt(groupState: Uint8Array, ciphertext: Uint8Array): Promise<DecryptResult> {
    const state = deserializeState(groupState);
    const decoded = decodeMlsMessage(ciphertext, 0);
    if (!decoded) throw new Error('failed to decode MLS message');
    const [msg] = decoded;
    if (msg.wireformat !== 'mls_private_message' && msg.wireformat !== 'mls_public_message') {
      throw new Error(`unexpected wireformat ${msg.wireformat}`);
    }
    const impl = await implOf(state.groupContext.cipherSuite);
    // Who sent it: the sender data names a leaf, and processMessage below verifies the signature with that leaf's key,
    // so its credential identity is the authenticated sender (the server's attribution is only a label).
    let senderIdentity: Uint8Array | undefined;
    if (msg.wireformat === 'mls_private_message') {
      const sd = await decryptSenderData(msg.privateMessage, state.keySchedule.senderDataSecret, impl).catch(() => undefined);
      if (sd) {
        try {
          const cred = getCredentialFromLeafIndex(state.ratchetTree, sd.leafIndex as Parameters<typeof getCredentialFromLeafIndex>[1]);
          if (cred.credentialType === 'basic') senderIdentity = cred.identity;
        } catch {
          senderIdentity = undefined;
        }
      }
    }
    const result = await processMessage(msg, state, emptyPskIndex, acceptAll, impl);
    result.consumed.forEach(zeroOutUint8Array);
    if (result.kind === 'applicationMessage') {
      return { type: 'application', groupState: serializeState(result.newState), plaintext: result.message, ...(senderIdentity ? { senderIdentity } : {}) };
    }
    return { type: 'handshake', groupState: serializeState(result.newState), ...(senderIdentity ? { senderIdentity } : {}) };
  }

  async removeMember(groupState: Uint8Array, leafIndex: number): Promise<RemoveResult> {
    const state = deserializeState(groupState);
    const proposal: Proposal = { proposalType: 'remove', remove: { removed: leafIndex } };
    const res = await createCommit({ state, cipherSuite: await implOf(state.groupContext.cipherSuite) }, { extraProposals: [proposal], ratchetTreeExtension: true });
    res.consumed.forEach(zeroOutUint8Array);
    return { groupState: serializeState(res.newState), commit: encodeMlsMessage(res.commit) };
  }

  keyPackageIdentity(keyPackage: Uint8Array): Uint8Array | null {
    const cred = decodeKeyPackage(keyPackage).leafNode.credential;
    return cred.credentialType === 'basic' ? cred.identity : null;
  }

  groupId(groupState: Uint8Array): Uint8Array {
    return deserializeState(groupState).groupContext.groupId;
  }

  messageGroupId(ciphertext: Uint8Array): Uint8Array {
    const msg = decodeMlsMessage(ciphertext, 0)?.[0];
    if (msg?.wireformat === 'mls_private_message') return msg.privateMessage.groupId;
    if (msg?.wireformat === 'mls_public_message') return msg.publicMessage.content.groupId;
    throw new Error('not a group message');
  }

  isPostQuantum(groupState: Uint8Array): boolean {
    return deserializeState(groupState).groupContext.cipherSuite === MLS_CIPHERSUITE;
  }

  isPostQuantumKeyPackage(publicPackage: Uint8Array): boolean {
    return decodeKeyPackage(publicPackage).cipherSuite === MLS_CIPHERSUITE;
  }

  selfIdentity(groupState: Uint8Array): Uint8Array {
    const { leaf } = ownLeaf(deserializeState(groupState));
    if (leaf.credential.credentialType !== 'basic') throw new Error('unsupported credential');
    return leaf.credential.identity;
  }

  async upgradeOffer(groupState: Uint8Array): Promise<KeyPackageBundle> {
    const state = deserializeState(groupState);
    const own = ownLeaf(state);
    const { publicPackage, privatePackage } = await generateKeyPackageWithKey(
      own.leaf.credential,
      defaultCapabilities(),
      defaultLifetime,
      [],
      { signKey: state.signaturePrivateKey, publicKey: own.leaf.signaturePublicKey },
      await implOf(MLS_CIPHERSUITE),
    );
    return { publicPackage: encodeKeyPackageWire(publicPackage), privatePackage: packPrivate(privatePackage) };
  }

  async isUpgradeOffer(groupState: Uint8Array, identity: Uint8Array, offer: Uint8Array): Promise<boolean> {
    const kp = decodeKeyPackage(offer);
    if (kp.cipherSuite !== MLS_CIPHERSUITE || kp.leafNode.credential.credentialType !== 'basic' || !same(kp.leafNode.credential.identity, identity)) return false;
    const member = (await this.groupMembers(groupState)).some((m) => same(m.identity, identity) && same(m.signatureKey, kp.leafNode.signaturePublicKey));
    // The signature over the whole package, by the key the member already has in the group.
    return member && verifyKeyPackage(kp, (await implOf(MLS_CIPHERSUITE)).signature);
  }

  async createUpgrade(groupState: Uint8Array, newGroupId: Uint8Array, self: KeyPackageBundle, offers: Uint8Array[]): Promise<{ groupState: Uint8Array; welcome: Uint8Array | null }> {
    for (const offer of offers) {
      const id = this.keyPackageIdentity(offer);
      if (!id || !(await this.isUpgradeOffer(groupState, id, offer))) throw new Error('an offer does not belong to a member');
    }
    const impl = await implOf(MLS_CIPHERSUITE);
    const created = await mlsCreateGroup(newGroupId, decodeKeyPackage(self.publicPackage), unpackPrivate(self.privatePackage), [], impl);
    if (!offers.length) return { groupState: serializeState(created), welcome: null };
    const { groupState: next, welcome } = await this.addMembers(serializeState(created), offers);
    return { groupState: next, welcome };
  }

  async joinUpgrade(groupState: Uint8Array, welcome: Uint8Array, self: KeyPackageBundle): Promise<Uint8Array> {
    const next = await this.joinGroup(welcome, self);
    if (!this.isPostQuantum(next)) throw new Error('the new group is not a post-quantum one');
    if (!(await this.isSuccessor(groupState, next))) throw new Error('the new group holds someone who is not in this one');
    return next;
  }

  async isSuccessor(groupState: Uint8Array, next: Uint8Array): Promise<boolean> {
    const before = await this.groupMembers(groupState);
    return (await this.groupMembers(next)).every((m) => before.some((b) => same(b.identity, m.identity) && same(b.signatureKey, m.signatureKey)));
  }

  async exportSecret(groupState: Uint8Array, label: string, length: number): Promise<{ secret: Uint8Array; epoch: number }> {
    const state = deserializeState(groupState);
    const secret = await mlsExporter(state.keySchedule.exporterSecret, label, new Uint8Array(0), length, await implOf(state.groupContext.cipherSuite));
    return { secret, epoch: Number(state.groupContext.epoch) };
  }

  groupMembers(groupState: Uint8Array): Promise<MlsMember[]> {
    const state = deserializeState(groupState);
    const members: MlsMember[] = [];
    // The ratchet tree interleaves parent and leaf nodes and contains blanks for removed members;
    // only populated leaves are current members. Leaves sit at even array positions, so the leaf
    // index — what a Remove proposal addresses — is half the array position.
    for (let i = 0; i < state.ratchetTree.length; i += 2) {
      const node = state.ratchetTree[i];
      if (!node || node.nodeType !== 'leaf') continue;
      const { credential, signaturePublicKey } = node.leaf;
      if (credential.credentialType !== 'basic') continue; // we only issue basic credentials
      members.push({ identity: credential.identity, signatureKey: signaturePublicKey, leafIndex: i / 2 });
    }
    return Promise.resolve(members);
  }
}

/** A stateless provider making new KeyPackages and groups in `name`: the classical suite is for tests of the upgrade. */
export async function createMlsProvider(name: CiphersuiteName = MLS_CIPHERSUITE): Promise<MlsProvider> {
  return new TsMlsProvider(await implOf(name));
}
