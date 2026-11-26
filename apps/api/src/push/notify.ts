import { loadEnv } from '../env';
import { getPushRepo } from './repo';
import { sendPush, type Subscription, type VapidKeys } from './webpush';

/** What a push says. No content: the service worker shows "New message" or "Incoming call". */
export interface PushNote {
  t: 'msg' | 'call';
  /** The conversation, so tapping opens Chat (an opaque id, inside the encrypted payload). */
  c: string;
  /** Sent without sound: the service worker shows it silently. */
  s?: 1;
}

/** At most one message push per person and conversation in this window; calls always go. */
const THROTTLE_MS = 30_000;
const recent = new Map<string, number>();

/** For tests: a stand-in for the HTTP send. */
type Sender = (sub: Subscription, note: PushNote, keys: VapidKeys, opts: { ttl: number; urgency: 'normal' | 'high'; topic?: string }) => Promise<number>;
let sender: Sender = (sub, note, keys, opts) => sendPush(sub, note, keys, opts);
export function setPushSender(s: Sender | null): void {
  sender = s ?? ((sub, note, keys, opts) => sendPush(sub, note, keys, opts));
}

/**
 * Push to every browser the person subscribed, best-effort. A no-op when VAPID is not configured. A subscription the
 * push service reports gone (404/410) is deleted.
 */
export async function notifyUser(userId: string, note: PushNote): Promise<number> {
  const keys = loadEnv().vapid;
  if (!keys) return 0;
  if (note.t === 'msg') {
    const k = `${userId}:${note.c}`;
    const last = recent.get(k) ?? 0;
    if (Date.now() - last < THROTTLE_MS) return 0;
    recent.set(k, Date.now());
    if (recent.size > 5000) for (const [key, at] of recent) if (Date.now() - at > THROTTLE_MS) recent.delete(key);
  }
  const subs = await getPushRepo().list(userId);
  let sent = 0;
  await Promise.all(
    subs.map(async (sub) => {
      try {
        const status = await sender(sub, note, keys, note.t === 'call' ? { ttl: 45, urgency: 'high' } : { ttl: 3600, urgency: 'normal', topic: note.c.replace(/-/g, '').slice(0, 32) });
        if (status === 404 || status === 410) await getPushRepo().forget(sub.endpoint);
        else if (status >= 200 && status < 300) sent += 1;
      } catch {
        /* the push service is unreachable: nothing to do */
      }
    }),
  );
  return sent;
}
