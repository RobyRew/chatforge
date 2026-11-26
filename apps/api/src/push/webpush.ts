/**
 * Web Push without a library: payload encryption (RFC 8291, `aes128gcm` from RFC 8188) and VAPID authentication
 * (RFC 8292), on node:crypto. The payload is encrypted to the browser's subscription key, so the push service
 * (Google, Mozilla, Apple, Microsoft) relays bytes it cannot read; ChatForge sends only "a message or a call
 * arrived in conversation X", never message content.
 */
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';

const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url');

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** HKDF-Expand for one 32-byte block (every output here is at most 32 bytes). */
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

export interface Subscription {
  endpoint: string;
  /** The browser's P-256 public key, uncompressed, base64url (`keys.p256dh`). */
  p256dh: string;
  /** The 16-byte authentication secret, base64url (`keys.auth`). */
  auth: string;
}

/** For tests: a fixed sender key pair and salt instead of fresh random ones. */
export interface EncryptFixture {
  senderPrivate: string;
  salt: string;
}

/** Encrypt a push message body (RFC 8291 §3.4): header (salt, record size, sender key) then one AES-128-GCM record. */
export function encryptPayload(payload: Uint8Array, sub: Pick<Subscription, 'p256dh' | 'auth'>, fixture?: EncryptFixture): Buffer {
  const uaPublic = fromB64u(sub.p256dh);
  const authSecret = fromB64u(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('subscription key must be an uncompressed P-256 point');
  if (authSecret.length !== 16) throw new Error('subscription auth secret must be 16 bytes');

  const ecdh = createECDH('prime256v1');
  if (fixture) ecdh.setPrivateKey(fromB64u(fixture.senderPrivate));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = fixture ? fromB64u(fixture.salt) : randomBytes(16);

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const prkKey = hmac(authSecret, ecdhSecret);
  const ikm = expand(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);

  // One record: the payload then the 0x02 delimiter of a final record.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (what browsers get as `applicationServerKey`). */
  publicKey: string;
  /** The private scalar d, base64url. */
  privateKey: string;
  /** `mailto:` or `https:` contact for the push services. */
  subject: string;
}

/** A VAPID `Authorization` header for one push service origin (RFC 8292): an ES256 JWT valid 12 hours. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const pub = fromB64u(keys.publicKey);
  const key = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject })));
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.publicKey}`;
}

/** Push services ChatForge sends to. Anything else is refused at subscription time, so the API cannot be pointed at an arbitrary URL. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname)) && endpoint.length <= 1024;
  } catch {
    return false;
  }
}

/**
 * Send one push. Resolves to the push service's status: 201 accepted; 404 or 410 means the subscription is gone and
 * should be deleted.
 */
export async function sendPush(sub: Subscription, payload: unknown, keys: VapidKeys, opts: { ttl?: number; urgency?: 'normal' | 'high'; topic?: string } = {}): Promise<number> {
  const body = encryptPayload(Buffer.from(JSON.stringify(payload)), sub);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthorization(sub.endpoint, keys),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(opts.ttl ?? 3600),
      Urgency: opts.urgency ?? 'normal',
      ...(opts.topic ? { Topic: opts.topic } : {}),
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  return res.status;
}

/** A fresh VAPID key pair (for `npm run vapid`). */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}
