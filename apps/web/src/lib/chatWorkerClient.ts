import type { StoredUpgradeFrame } from './chatDb';
import type { ChatWorkerRequest, ChatWorkerResponse, DecryptResult } from './chatProtocol';

/** Main-thread proxy for the MLS chat worker (request/response correlation by id). */
let worker: Worker | null = null;
const pending = new Map<string, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('../worker/chat.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<ChatWorkerResponse>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.result);
      else p.reject(new Error(e.data.error));
    };
  }
  return worker;
}

function call<T>(req: ChatWorkerRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pending.set(req.id, { resolve: resolve as (r: unknown) => void, reject });
    getWorker().postMessage(req);
  });
}
const rid = (): string => crypto.randomUUID();

export const chatWorker = {
  /** Stop the worker (closing its database connection); pending calls reject. The next call starts a new one. */
  terminate: (): void => {
    worker?.terminate();
    worker = null;
    for (const p of pending.values()) p.reject(new Error('chat worker stopped'));
    pending.clear();
  },
  init: (userId: string, deviceId?: string | null): Promise<unknown> => call({ id: rid(), type: 'init', userId, deviceId: deviceId ?? null }),
  generateKeyPackages: (count: number): Promise<{ published: string[] }> => call({ id: rid(), type: 'generateKeyPackages', count }),
  bundleCount: (): Promise<{ count: number }> => call({ id: rid(), type: 'bundleCount' }),
  startDm: (conversationId: string, peerKeyPackage: string): Promise<{ welcome: string }> =>
    call({ id: rid(), type: 'startDm', conversationId, peerKeyPackage }),
  join: (conversationId: string, welcome: string, allowedUsers?: string[] | null): Promise<{ joined: boolean; reason?: 'exists' | 'mismatch' | 'no-bundle' }> =>
    call({ id: rid(), type: 'join', conversationId, welcome, allowedUsers: allowedUsers ?? null }),
  hasGroup: (conversationId: string): Promise<{ has: boolean }> => call({ id: rid(), type: 'hasGroup', conversationId }),
  encrypt: (conversationId: string, payload: string): Promise<{ ciphertext: string }> =>
    call({ id: rid(), type: 'encrypt', conversationId, payload }),
  decrypt: (conversationId: string, ciphertext: string): Promise<DecryptResult> =>
    call({ id: rid(), type: 'decrypt', conversationId, ciphertext }),
  safetyNumber: (conversationId: string, peerId: string): Promise<{ number: string | null }> =>
    call({ id: rid(), type: 'safetyNumber', conversationId, peerId }),
  createGroup: (conversationId: string): Promise<unknown> => call({ id: rid(), type: 'createGroup', conversationId }),
  addMember: (conversationId: string, peerKeyPackage: string): Promise<{ welcome: string; commit: string }> =>
    call({ id: rid(), type: 'addMember', conversationId, peerKeyPackage }),
  removeMember: (conversationId: string, peerId: string): Promise<{ commit: string | null }> =>
    call({ id: rid(), type: 'removeMember', conversationId, peerId }),
  addMembers: (conversationId: string, keyPackages: string[], expected?: string[]): Promise<{ welcome: string; commit: string }> =>
    call({ id: rid(), type: 'addMembers', conversationId, keyPackages, ...(expected ? { expected } : {}) }),
  removeIdentities: (conversationId: string, identities: string[]): Promise<{ commit: string | null }> =>
    call({ id: rid(), type: 'removeIdentities', conversationId, identities }),
  memberIdentities: (conversationId: string): Promise<{ identities: string[] }> => call({ id: rid(), type: 'memberIdentities', conversationId }),
  /** Seal call signaling with a key exported from the group's current epoch (the message ratchet is untouched). */
  sealSignal: (conversationId: string, plaintext: string): Promise<{ sealed: string }> => call({ id: rid(), type: 'sealSignal', conversationId, plaintext }),
  classical: (): Promise<{ groups: string[]; bundles: number }> => call({ id: rid(), type: 'classical' }),
  upgrade: (conversationId: string, users: string[], create: boolean): Promise<{ frames: StoredUpgradeFrame[] }> =>
    call({ id: rid(), type: 'upgrade', conversationId, users, create }),
  ownFrame: (conversationId: string, ciphertext: string): Promise<{ moved: boolean; again: boolean }> =>
    call({ id: rid(), type: 'ownFrame', conversationId, ciphertext }),
  openSignal: (conversationId: string, sealed: string): Promise<{ plaintext: string }> => call({ id: rid(), type: 'openSignal', conversationId, sealed }),
};
