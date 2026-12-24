import { onlineUserIds } from '../chat/broadcast';
import { setListening } from './listening';
import { followsNow } from './nowService';
import { nowPlaying, refresh, spotifyConfig, UnauthorizedError } from './spotify';

/**
 * The "now playing" poller.
 *
 * Polls **only users who currently have a live WebSocket** — on a 2 GB VPS, polling every account
 * that ever connected Spotify would be pure waste, and a status nobody is online to see is
 * pointless anyway. One pass every `POLL_INTERVAL_MS`, sequential rather than parallel, so a burst
 * of users can't fan out into a spike of outbound requests.
 *
 * What it finds becomes the listening status (listening.ts). Someone who linked their own now service is skipped: that
 * one reports at once.
 */
const POLL_INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;

export function startNowPlayingPoller(): void {
  if (timer || !spotifyConfig().configured) return;
  timer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  if (typeof timer === 'object' && 'unref' in timer) timer.unref(); // never hold the process open
}

export function stopNowPlayingPoller(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** One pass over the online users who have connected Spotify. Exported for tests. */
export async function pollOnce(): Promise<void> {
  const online = onlineUserIds().filter((id) => !followsNow(id));
  if (!online.length) return;
  try {
    const { getDb } = await import('../db');
    const { userIntegrations } = await import('../db/schema');
    const { and, eq, inArray } = await import('drizzle-orm');
    const rows = await getDb()
      .select()
      .from(userIntegrations)
      .where(and(eq(userIntegrations.provider, 'spotify'), inArray(userIntegrations.userId, online)));
    for (const row of rows) {
      try {
        await syncUser(row);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[spotify] sync failed for a user:', err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[spotify] poll failed:', err instanceof Error ? err.message : err);
  }
}

type IntegrationRow = {
  id: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
};

async function syncUser(row: IntegrationRow): Promise<void> {
  const { getDb } = await import('../db');
  const { userIntegrations } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const db = getDb();

  let accessToken = row.accessToken;
  // Refresh a little early rather than waiting for a 401 round trip.
  if (row.expiresAt.getTime() - Date.now() < 60_000) {
    const t = await refresh(row.refreshToken);
    accessToken = t.accessToken;
    await db.update(userIntegrations).set({ accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, updatedAt: new Date() }).where(eq(userIntegrations.id, row.id));
  }

  let playing;
  try {
    playing = await nowPlaying(accessToken);
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
    const t = await refresh(row.refreshToken);
    await db.update(userIntegrations).set({ accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, updatedAt: new Date() }).where(eq(userIntegrations.id, row.id));
    playing = await nowPlaying(t.accessToken);
  }

  setListening(row.userId, playing);
}
