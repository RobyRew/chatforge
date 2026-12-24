/**
 * ChatForge's own encryption of call media (ADR-0048), under the browser's DTLS-SRTP: every audio and video frame is
 * sealed with AES-256-GCM before it is packetized and opened after it is put together again. The keys come from a secret
 * of each side, exchanged in the sealed call signals, so they are as well protected as the conversation's messages.
 *
 * A sealed frame is `clear header | ciphertext and tag | counter`. The header is authenticated but readable: a VP8 frame's
 * first bytes, which the receiving browser needs to put packets together. Nonces are a counter, never used twice with a
 * key: the keys belong to one call and direction, and one worker does all the counting (worker/media.worker.ts).
 */
export type MediaKind = 'audio' | 'video';
/** What a transform in the call's worker does to its track. */
export interface MediaTransformOptions {
  op: 'seal' | 'open';
  kind: MediaKind;
}
/** What a call's keys are made of: its id, both sides' secrets, and which side this is. */
export type MediaKeyInput = [callId: string, callerSecret: Uint8Array, calleeSecret: Uint8Array, caller: boolean];
export interface MediaKeys {
  seal: CryptoKey;
  open: CryptoKey;
}

const COUNTER_BYTES = 6;
const TAG_BYTES = 16;
/**
 * Audio is padded to a multiple of this: Opus makes quieter and simpler sounds smaller, and the sizes alone can give away
 * phrases of an encrypted call. Speech at the bitrate browsers use fits in one unit almost always.
 */
const AUDIO_UNIT = 160;

/** This side's half of the call secret. */
export function newMediaSecret(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** The two keys of a call. Both sides' secrets go in, so two devices answering the same call never share a key. */
export async function mediaKeys(...[callId, callerSecret, calleeSecret, caller]: MediaKeyInput): Promise<MediaKeys> {
  if (callerSecret.length !== 32 || calleeSecret.length !== 32) throw new Error('malformed call secret');
  const secret = new Uint8Array(64);
  secret.set(callerSecret);
  secret.set(calleeSecret, 32);
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const enc = new TextEncoder();
  const key = (from: 'caller' | 'callee', use: 'encrypt' | 'decrypt'): Promise<CryptoKey> =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-512', salt: enc.encode(callId), info: enc.encode(`chatforge-media-v1 ${from}`) }, base, { name: 'AES-GCM', length: 256 }, false, [use]);
  return { seal: await key(caller ? 'caller' : 'callee', 'encrypt'), open: await key(caller ? 'callee' : 'caller', 'decrypt') };
}

/** How much of a frame stays readable: of a VP8 key frame its tag, start code and size, of any other its tag; of audio nothing. */
function clearBytes(kind: MediaKind, data: Uint8Array): number {
  if (kind === 'audio') return 0;
  const n = (data[0]! & 1) === 0 ? 10 : 3;
  if (data.length < n) throw new Error('not a VP8 frame');
  return n;
}

function nonce(n: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(4, Math.floor(n / 2 ** 32));
  new DataView(iv.buffer).setUint32(8, n % 2 ** 32);
  return iv;
}

/** `n` is the frame's number: a different one for every frame sealed with this key. */
export async function sealFrame(key: CryptoKey, kind: MediaKind, data: Uint8Array, n: number): Promise<ArrayBuffer> {
  const head = data.slice(0, clearBytes(kind, data));
  let body = data.slice(head.length);
  if (kind === 'audio') {
    const padded = new Uint8Array(Math.ceil((body.length + 2) / AUDIO_UNIT) * AUDIO_UNIT);
    new DataView(padded.buffer).setUint16(0, body.length);
    padded.set(body, 2);
    body = padded;
  }
  const iv = nonce(n);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: head }, key, body));
  const out = new Uint8Array(head.length + sealed.length + COUNTER_BYTES);
  out.set(head);
  out.set(sealed, head.length);
  out.set(iv.subarray(12 - COUNTER_BYTES), out.length - COUNTER_BYTES);
  return out.buffer;
}

/** The frame inside, or an exception when it was not sealed by the other side of this call. */
export async function openFrame(key: CryptoKey, kind: MediaKind, data: Uint8Array): Promise<ArrayBuffer> {
  const head = data.slice(0, clearBytes(kind, data));
  if (data.length < head.length + TAG_BYTES + COUNTER_BYTES) throw new Error('not a sealed frame');
  const iv = new Uint8Array(12);
  iv.set(data.subarray(data.length - COUNTER_BYTES), 12 - COUNTER_BYTES);
  const body = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: head }, key, data.slice(head.length, data.length - COUNTER_BYTES)),
  );
  if (kind === 'audio') return body.buffer.slice(2, 2 + new DataView(body.buffer).getUint16(0));
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out.buffer;
}
