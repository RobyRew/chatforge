import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { SID_COOKIE } from './auth/logto';
import { createChatGateway } from './chat/gateway';
import { DrizzleChatRepo } from './chat/repo';
import { bootstrap } from './db/bootstrap';
import { loadEnv } from './env';

const env = loadEnv();
const app = createApp();

// Safety net: log unexpected async errors instead of letting them crash the process (which would
// drop every live WebSocket). The chat gateway also guards its own handlers.
process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  // eslint-disable-next-line no-console
  console.error('uncaughtException:', err);
});

// Seed built-in roles + the env-defined owner (first run only). Runs after `drizzle-kit migrate`.
void bootstrap();

// Object storage for attachments/avatars. Without credentials the blob routes answer 503 rather
// than accepting uploads we can't persist — everything else keeps working.
if (env.s3.configured) {
  void import('./storage/blobStore').then(({ initBlobStore }) => initBlobStore(env.s3));
  // Reclaim uploads that were never attached to a message (browser closed mid-send, etc.).
  void import('./storage/blobGc').then(({ startBlobSweeper }) => startBlobSweeper());
} else {
  // eslint-disable-next-line no-console
  console.warn('[blobs] S3_ACCESS_KEY/S3_SECRET_KEY not set — attachments and avatar uploads are disabled');
}

// Listening status (ADR-0049): Spotify's own API is polled for users with a live WebSocket, a no-op without credentials;
// the now services people linked are followed all the time.
void import('./integrations/nowPlaying').then(({ startNowPlayingPoller }) => startNowPlayingPoller());
void import('./integrations/nowService').then(({ startFollowing }) => startFollowing());

const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  // eslint-disable-next-line no-console
  console.log(`chatforge-api listening on http://localhost:${info.port}`);
});

// A relay without its cap is no relay (calls/relay.ts), so a partial set of settings turns it off.
if (process.env.CF_TURN_KEY_ID && !env.cloudflareRelay) {
  // eslint-disable-next-line no-console
  console.warn('[calls] relay: off, CF_ACCOUNT_ID, CF_TURN_KEY_SECRET or CF_ANALYTICS_TOKEN is not set');
}

// Disappearing messages: blank what expired, every minute (chat/expiry.ts).
void import('./chat/expiry').then(({ startExpirySweeper }) => startExpirySweeper(new DrizzleChatRepo()));

createChatGateway({
  server: server as unknown as Server,
  repo: new DrizzleChatRepo(),
  authenticate: async (req) => {
    // Same-origin WebSocket → the browser sends the `cf_sid` session cookie on the upgrade request.
    // Resolve it to verified Logto claims, then to the app user id. No token ever lives in client JS.
    const cookie = req.headers.cookie ?? '';
    const sid = cookie
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${SID_COOKIE}=`))
      ?.slice(SID_COOKIE.length + 1);
    if (!sid) return null;
    try {
      const { sessionClaims, appUserIdForSub } = await import('./auth/logto');
      const claims = await sessionClaims(decodeURIComponent(sid));
      return claims ? await appUserIdForSub(claims.sub) : null;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[ws/auth] session resolution failed:', err instanceof Error ? err.message : err);
      return null;
    }
  },
});
