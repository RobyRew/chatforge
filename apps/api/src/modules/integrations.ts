import { Hono, type Context } from 'hono';
import { requireAuth, type Vars } from '../middleware';
import { take } from '../rateLimit';
import { COVER_ID, listeningOf, setListening } from '../integrations/listening';
import { askNow, follow } from '../integrations/nowService';
import { publicHost } from '../integrations/publicHttps';
import { authorizeUrl, exchangeCode, spotifyConfig, verifyState } from '../integrations/spotify';

/**
 * Third-party integrations: where someone's listening status comes from (ADR-0049). Either their own now service, by its
 * address, or Spotify's API.
 *
 * The OAuth dance runs entirely server-side: the browser is redirected to Spotify and back, and the
 * tokens never leave the server (they are sealed before they touch the database). With no
 * `SPOTIFY_CLIENT_ID`/`SECRET` configured every route answers 503 and the rest of the app is
 * unaffected — the same "optional capability" pattern as object storage.
 */
export const integrationsModule = new Hono<Vars>();

/** What the Settings UI needs to render the card. */
integrationsModule.get('/', requireAuth(), async (c) => {
  const me = c.get('user')!;
  const { configured } = spotifyConfig();
  let connected = false;
  if (configured) {
    const { getDb } = await import('../db');
    const { userIntegrations } = await import('../db/schema');
    const { and, eq } = await import('drizzle-orm');
    const rows = await getDb()
      .select({ id: userIntegrations.id })
      .from(userIntegrations)
      .where(and(eq(userIntegrations.userId, me.id), eq(userIntegrations.provider, 'spotify')))
      .limit(1)
      .catch(() => []);
    connected = rows.length > 0;
  }
  return c.json({ spotify: { available: configured, connected }, now: { host: await nowHostOf(me.id) }, song: listeningOf(me.id) });
});

async function nowHostOf(userId: string): Promise<string | null> {
  const { getDb } = await import('../db');
  const { user } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const rows = await getDb().select({ host: user.nowHost }).from(user).where(eq(user.id, userId)).limit(1).catch(() => []);
  return rows[0]?.host ?? null;
}

async function linkNow(userId: string, host: string | null): Promise<void> {
  const { getDb } = await import('../db');
  const { user } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  await getDb().update(user).set({ nowHost: host, updatedAt: new Date() }).where(eq(user.id, userId));
  follow(userId, host);
}

/** Link a now service by its address, after asking it once. The answers do not tell why an address failed. */
integrationsModule.put('/now', requireAuth(), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const host = typeof body['address'] === 'string' ? publicHost(body['address']) : null;
  if (!host) return c.json({ error: 'Enter the address of your now service, like now.example.com. It must use https.' }, 400);
  if (!take(`now-link:${me.id}`, 10, 10 * 60_000)) return c.json({ error: 'Too many tries. Wait a few minutes.' }, 429);
  const song = await askNow(host);
  if (song === undefined) return c.json({ error: `No now service answered at ${host}.` }, 422);
  await linkNow(me.id, host);
  setListening(me.id, song);
  return c.json({ now: { host }, song });
});

integrationsModule.delete('/now', requireAuth(), async (c) => {
  await linkNow(c.get('user')!.id, null);
  return c.json({ ok: true });
});

const COVER_MAX = 512 * 1024;

/**
 * A song's cover, fetched from Spotify's picture host by its id. Loading it through this server keeps viewers' addresses from Spotify
 * and the page's content policy closed to other hosts.
 */
integrationsModule.get('/cover/:id', requireAuth(), async (c: Context<Vars, '/cover/:id'>) => {
  const id = c.req.param('id');
  if (!COVER_ID.test(id)) return c.json({ error: 'not a cover' }, 400);
  if (!take(`cover:${c.get('user')!.id}`, 120, 60_000)) return c.json({ error: 'Too many requests' }, 429);
  const res = await fetch(`https://i.scdn.co/image/${id}`, { redirect: 'error', signal: AbortSignal.timeout(8000) }).catch(() => null);
  const size = Number(res?.headers.get('content-length') ?? 0);
  if (!res?.ok || res.headers.get('content-type') !== 'image/jpeg' || !size || size > COVER_MAX) {
    await res?.body?.cancel();
    return c.json({ error: 'cover not available' }, 502);
  }
  return c.body(await res.arrayBuffer(), 200, {
    'Content-Type': 'image/jpeg',
    'Cache-Control': 'private, max-age=2592000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
});

/** Start the OAuth flow — a top-level navigation, not a fetch. */
integrationsModule.get('/spotify/connect', requireAuth(), (c) => {
  const me = c.get('user')!;
  if (!spotifyConfig().configured) return c.json({ error: 'spotify integration is not configured' }, 503);
  return c.redirect(authorizeUrl(me.id));
});

/**
 * OAuth callback. Note this does NOT use the session: the `state` parameter is an HMAC that already
 * proves which user started the flow, so a cross-session redirect can't attach someone else's
 * Spotify account to your user.
 */
integrationsModule.get('/spotify/callback', async (c) => {
  const { appBaseUrl } = (await import('../env')).loadEnv();
  const settings = `${appBaseUrl}/settings`;
  if (!spotifyConfig().configured) return c.redirect(`${settings}?spotify=unavailable`);

  const error = c.req.query('error');
  if (error) return c.redirect(`${settings}?spotify=denied`);

  const code = c.req.query('code');
  const state = c.req.query('state');
  const userId = state ? verifyState(state) : null;
  if (!code || !userId) return c.redirect(`${settings}?spotify=invalid`);

  try {
    const tokens = await exchangeCode(code);
    const { getDb } = await import('../db');
    const { userIntegrations } = await import('../db/schema');
    await getDb()
      .insert(userIntegrations)
      .values({ userId, provider: 'spotify', accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt })
      .onConflictDoUpdate({
        target: [userIntegrations.userId, userIntegrations.provider],
        set: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt, updatedAt: new Date() },
      });
    return c.redirect(`${settings}?spotify=connected`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[spotify] callback failed:', err instanceof Error ? err.message : err);
    return c.redirect(`${settings}?spotify=failed`);
  }
});

/** Disconnect: drop the tokens and the song they reported. */
integrationsModule.delete('/spotify', requireAuth(), async (c) => {
  const me = c.get('user')!;
  const { getDb } = await import('../db');
  const { userIntegrations } = await import('../db/schema');
  const { and, eq } = await import('drizzle-orm');
  await getDb().delete(userIntegrations).where(and(eq(userIntegrations.userId, me.id), eq(userIntegrations.provider, 'spotify')));
  if (!(await nowHostOf(me.id))) setListening(me.id, null);
  return c.json({ ok: true });
});
