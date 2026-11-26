import { eq } from 'drizzle-orm';
import { getDb } from '../db';
import { pushSubscriptions } from '../db/schema';
import type { Subscription } from './webpush';

/** Web Push subscriptions, per user. Drizzle in production, in memory for tests (the same seam as the other repos). */
export interface PushRepo {
  /** Save a subscription; an endpoint already known moves to this user (a browser re-subscribing after a sign-in). */
  save(userId: string, sub: Subscription): Promise<void>;
  remove(userId: string, endpoint: string): Promise<boolean>;
  /** Drop a subscription the push service reported as gone (404/410). */
  forget(endpoint: string): Promise<void>;
  list(userId: string): Promise<Subscription[]>;
}

export class DrizzlePushRepo implements PushRepo {
  async save(userId: string, sub: Subscription): Promise<void> {
    await getDb()
      .insert(pushSubscriptions)
      .values({ userId, ...sub })
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId, p256dh: sub.p256dh, auth: sub.auth } });
  }
  async remove(userId: string, endpoint: string): Promise<boolean> {
    const rows = await getDb().delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).returning({ u: pushSubscriptions.userId });
    return rows.some((r) => r.u === userId);
  }
  async forget(endpoint: string): Promise<void> {
    await getDb().delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
  }
  async list(userId: string): Promise<Subscription[]> {
    return getDb().select({ endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  }
}

export class MemoryPushRepo implements PushRepo {
  private subs = new Map<string, Subscription & { userId: string }>();
  async save(userId: string, sub: Subscription): Promise<void> {
    this.subs.set(sub.endpoint, { ...sub, userId });
  }
  async remove(userId: string, endpoint: string): Promise<boolean> {
    const s = this.subs.get(endpoint);
    if (!s || s.userId !== userId) return false;
    this.subs.delete(endpoint);
    return true;
  }
  async forget(endpoint: string): Promise<void> {
    this.subs.delete(endpoint);
  }
  async list(userId: string): Promise<Subscription[]> {
    return [...this.subs.values()].filter((s) => s.userId === userId).map(({ endpoint, p256dh, auth }) => ({ endpoint, p256dh, auth }));
  }
}

let current: PushRepo | undefined;
export function getPushRepo(): PushRepo {
  current ??= new DrizzlePushRepo();
  return current;
}
export function setPushRepo(repo: PushRepo): void {
  current = repo;
}
