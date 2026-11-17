import { Hono } from 'hono';
import { createLogtoWebhookHandler, type LogtoUserEntity } from '@robyrew/astro-logto/webhook';
import { loadEnv } from '../env';

/**
 * Logto webhooks (mounted at /api/hooks). Logto POSTs `User.Data.Updated` here when someone changes
 * their handle at RobyRew ID; the signature (`logto-signature-sha-256`, HMAC-SHA256 of the raw body
 * with LOGTO_WEBHOOK_SIGNING_KEY) is checked by @robyrew/astro-logto before anything runs. Without
 * a signing key the route answers 503, so an unconfigured deploy accepts nothing.
 */
export interface HooksOptions {
  signingKey: string;
  /** Copies a user's handle; defaults to the Postgres-backed copy in auth/logto.ts. */
  onUserDataUpdated?: (user: LogtoUserEntity) => Promise<void>;
}

async function copyHandle(user: LogtoUserEntity): Promise<void> {
  const { applyLogtoHandle, broadcastProfiles } = await import('../auth/logto');
  const changed = await applyLogtoHandle(user.id, user.username);
  if (changed?.length) await broadcastProfiles(changed).catch(() => undefined);
}

export function createHooksModule(options: HooksOptions): Hono {
  const module = new Hono();
  if (!options.signingKey) {
    module.post('/logto', (c) => c.json({ error: 'webhook not configured' }, 503));
    return module;
  }
  const handler = createLogtoWebhookHandler({
    signingKey: options.signingKey,
    onUserDataUpdated: options.onUserDataUpdated ?? copyHandle,
  });
  module.post('/logto', (c) => handler(c.req.raw));
  return module;
}

export function hooksModule(): Hono {
  return createHooksModule({ signingKey: loadEnv().logtoWebhookSigningKey });
}
