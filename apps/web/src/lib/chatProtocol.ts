/**
 * Worker protocol for the MLS chat worker. Deliberately uses only plain values (strings, base64,
 * numbers) so the main thread never imports `ts-mls`/crypto types — all key material stays inside
 * the worker (and the worker's IndexedDB). Public artifacts cross as base64.
 */
export type ChatWorkerRequest =
  | { id: string; type: 'init'; userId: string; deviceId?: string | null }
  | { id: string; type: 'generateKeyPackages'; count: number }
  | { id: string; type: 'bundleCount' }
  | { id: string; type: 'startDm'; conversationId: string; peerKeyPackage: string }
  /**
   * Join from a Welcome. Refused when this conversation already has group state, when the Welcome's group id is not the
   * conversation id, or (with `allowedUsers`) when any leaf belongs to someone outside that list.
   */
  | { id: string; type: 'join'; conversationId: string; welcome: string; allowedUsers?: string[] | null }
  | { id: string; type: 'hasGroup'; conversationId: string }
  | { id: string; type: 'encrypt'; conversationId: string; payload: string }
  | { id: string; type: 'decrypt'; conversationId: string; ciphertext: string }
  | { id: string; type: 'safetyNumber'; conversationId: string; peerId: string }
  | { id: string; type: 'createGroup'; conversationId: string }
  | { id: string; type: 'addMember'; conversationId: string; peerKeyPackage: string }
  | { id: string; type: 'removeMember'; conversationId: string; peerId: string }
  /** Add several leaves (every device of a person) in one commit; one Welcome for all of them. */
  | { id: string; type: 'addMembers'; conversationId: string; keyPackages: string[]; expected?: string[] }
  /** Remove the leaves with these exact identities (a removed device) in one commit. */
  | { id: string; type: 'removeIdentities'; conversationId: string; identities: string[] }
  /** The MLS identities in the group (`<user id>` or `<user id>/<device id>`). */
  | { id: string; type: 'memberIdentities'; conversationId: string }
  | { id: string; type: 'sealSignal'; conversationId: string; plaintext: string }
  | { id: string; type: 'openSignal'; conversationId: string; sealed: string }
  // The move from a classical group to a post-quantum one (ADR-0047; the steps are described in the worker).
  /** The conversations still in a classical group, and how many classical KeyPackages are left. Deletes what is past its time. */
  | { id: string; type: 'classical' }
  /** The frames this device has to send for the move; `users` is who is in the conversation, `create` allows making the group. */
  | { id: string; type: 'upgrade'; conversationId: string; users: string[]; create: boolean }
  /** One of this device's own frames was reached in the conversation, in order. */
  | { id: string; type: 'ownFrame'; conversationId: string; ciphertext: string };

// The worker treats the payload as an opaque string; the structured `ChatPayload` (replies,
// reactions, attachments) is built/parsed on the main thread (see lib/chatPayload.ts).
/**
 * `senderIdentity`: the MLS identity of the leaf that sent it (authenticated), when it could be read. `upgrade`: a step of
 * the move to post-quantum encryption, which the worker acted on; `moved` when the conversation is in the new group now.
 */
export type DecryptResult = { kind: 'application'; plaintext: string; senderIdentity?: string } | { kind: 'handshake'; senderIdentity?: string } | { kind: 'upgrade'; moved: boolean };

export type ChatWorkerResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: string };
