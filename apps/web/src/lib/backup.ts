/**
 * Encrypted chat backups: everything this browser holds for the account — decrypted messages, MLS group state,
 * KeyPackage private halves, cursors, verified safety numbers, pins and drafts — sealed with a passphrase into one
 * file. Restoring it in another browser moves the chats there.
 *
 * The file is AES-256-GCM under a key from PBKDF2-SHA256 (600 000 iterations, a fresh 16-byte salt per file); it
 * never goes to the server. MLS state is per device: after a restore, only one of the two browsers can keep using
 * it, or their ratchets fall out of step and messages stop decrypting.
 */
import { dumpChatDb, restoreChatDb, type BackupStoreName } from './chatDb';

const ITERATIONS = 600_000;
const FORMAT = 'chatforge-backup';

interface BackupFile {
  format: typeof FORMAT;
  v: 1;
  userId: string;
  createdAt: number;
  iterations: number;
  salt: string;
  iv: string;
  data: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(u: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b: string): Uint8Array {
  const bin = atob(b);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** JSON with Uint8Array (group state, keys) kept as tagged base64. */
function pack(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v instanceof Uint8Array ? { __u8: toB64(v) } : v));
}
function unpack(text: string): unknown {
  return JSON.parse(text, (_k, v: unknown) => (v && typeof v === 'object' && '__u8' in v && typeof (v as { __u8: unknown }).__u8 === 'string' ? fromB64((v as { __u8: string }).__u8) : v));
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export const MIN_PASSPHRASE = 10;

/** Seal a payload for `userId` into the backup file format (the encryption alone; exported for tests). */
export async function sealBackup(userId: string, passphrase: string, payload: unknown, iterations = ITERATIONS): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, iterations);
  const plain = enc.encode(pack({ userId, payload }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${FORMAT}:${userId}`) }, key, plain));
  const file: BackupFile = { format: FORMAT, v: 1, userId, createdAt: Date.now(), iterations, salt: toB64(salt), iv: toB64(iv), data: toB64(ct) };
  return JSON.stringify(file);
}

/** Open a backup file's payload for `userId` (the decryption alone; exported for tests). */
export async function openBackup(userId: string, text: string, passphrase: string): Promise<unknown> {
  const f = JSON.parse(text) as BackupFile;
  if (f.format !== FORMAT || f.v !== 1) throw new Error('This is not a ChatForge chat backup.');
  if (f.userId !== userId) throw new Error('This backup belongs to another account.');
  if (!Number.isInteger(f.iterations) || f.iterations < 100_000 || f.iterations > 10_000_000) throw new Error('This backup has an unexpected key setting.');
  const key = await deriveKey(passphrase, fromB64(f.salt), f.iterations);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(fromB64(f.iv)), additionalData: enc.encode(`${FORMAT}:${userId}`) }, key, new Uint8Array(fromB64(f.data)));
  } catch {
    throw new Error('Wrong passphrase, or the file is damaged.');
  }
  const body = unpack(dec.decode(plain)) as { userId?: unknown; payload?: unknown };
  if (body.userId !== userId) throw new Error('This backup belongs to another account.');
  return body.payload;
}

/** Seal this browser's chat data for `userId` into a downloadable file. */
export async function createBackup(userId: string, passphrase: string): Promise<Blob> {
  return new Blob([await sealBackup(userId, passphrase, await dumpChatDb())], { type: 'application/json' });
}

/** Read a backup file's header without the passphrase (whose account, when made). */
export async function inspectBackup(blob: Blob): Promise<{ userId: string; createdAt: number }> {
  const f = JSON.parse(await blob.text()) as Partial<BackupFile>;
  if (f.format !== FORMAT || f.v !== 1 || typeof f.userId !== 'string' || typeof f.createdAt !== 'number') throw new Error('This is not a ChatForge chat backup.');
  return { userId: f.userId, createdAt: f.createdAt };
}

/** Decrypt a backup and replace this browser's chat data for `userId` with it. The page must reload afterwards. */
export async function restoreBackup(userId: string, blob: Blob, passphrase: string): Promise<void> {
  const stores = (await openBackup(userId, await blob.text(), passphrase)) as Partial<Record<BackupStoreName, Array<[IDBValidKey, unknown]>>> | null;
  if (!stores || typeof stores !== 'object') throw new Error('This backup is empty.');
  await restoreChatDb(stores);
}
