/**
 * Linked devices (ADR-0045): issuing and checking the secret a device proves itself with, and link codes. Secrets and
 * codes are stored only as SHA-256 hashes.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { ChatRepo } from './repo';

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export function newDeviceSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** An 8-digit code the new device shows and an existing device types in. */
export function newLinkCode(): string {
  return String(randomInt(0, 100_000_000)).padStart(8, '0');
}

/** Link codes are hashed with the user id, so the same digits for two accounts never collide. */
export function linkCodeHash(userId: string, code: string): string {
  return sha256(`${userId}:${code.replace(/\D/g, '')}`);
}

/** `<id>.<secret>` (header) or `cf-device.<id>.<secret>` (WebSocket subprotocol) → its parts. */
export function parseDeviceToken(raw: string | undefined | null): { id: string; secret: string } | null {
  if (!raw) return null;
  const token = raw.startsWith('cf-device.') ? raw.slice('cf-device.'.length) : raw;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const id = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[A-Za-z0-9_-]{20,128}$/.test(secret)) return null;
  return { id, secret };
}

export interface AuthedDevice {
  id: string;
  approved: boolean;
}

/** The device a token proves, if it is this user's and not removed. Touches its last-seen time. */
export async function authenticateDevice(repo: ChatRepo, userId: string, raw: string | undefined | null): Promise<AuthedDevice | null> {
  const t = parseDeviceToken(raw);
  if (!t) return null;
  const d = await repo.deviceAuth(t.id);
  if (!d || d.revoked || d.userId !== userId) return null;
  const a = Buffer.from(d.secretHash, 'hex');
  const b = Buffer.from(sha256(t.secret), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  void repo.touchDevice(d.id, Date.now()).catch(() => undefined);
  return { id: d.id, approved: d.approved };
}

/** A device name from the browser's user agent: "Firefox on Linux", "Safari on iPhone". */
export function deviceNameFrom(ua: string | undefined): string {
  const u = ua ?? '';
  const browser = /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : 'Browser';
  const os = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Mac OS X/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : /Linux/.test(u) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
