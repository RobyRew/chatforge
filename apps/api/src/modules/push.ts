import { Hono } from 'hono';
import { loadEnv } from '../env';
import { requirePermission, type Vars } from '../middleware';
import { getPushRepo } from '../push/repo';
import { isPushEndpoint } from '../push/webpush';

/**
 * Web Push subscriptions (mounted at /api/push). A browser subscribes with its push service and hands the endpoint
 * and keys here; when a message or call arrives while that person has no connection open, the API sends a push with
 * no content. Off (503 on subscribe) until VAPID keys are configured.
 */
export const pushModule = new Hono<Vars>();

const B64U = /^[A-Za-z0-9_-]+$/;

pushModule.get('/key', requirePermission('chat:use'), (c) => c.json({ key: loadEnv().vapid?.publicKey ?? null }));

pushModule.post('/subscribe', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  if (!loadEnv().vapid) return c.json({ error: 'push notifications are not configured on this server' }, 503);
  const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
  const p256dh = typeof body.keys?.p256dh === 'string' ? body.keys.p256dh : '';
  const auth = typeof body.keys?.auth === 'string' ? body.keys.auth : '';
  // Only known push services: the API makes outbound requests to this URL.
  if (!isPushEndpoint(endpoint)) return c.json({ error: 'not a supported push service endpoint' }, 400);
  if (!B64U.test(p256dh) || Buffer.from(p256dh, 'base64url').length !== 65 || !B64U.test(auth) || Buffer.from(auth, 'base64url').length !== 16) {
    return c.json({ error: 'invalid subscription keys' }, 400);
  }
  await getPushRepo().save(me.id, { endpoint, p256dh, auth });
  return c.json({ ok: true }, 201);
});

pushModule.delete('/subscribe', requirePermission('chat:use'), async (c) => {
  const me = c.get('user')!;
  const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown };
  if (typeof body.endpoint !== 'string') return c.json({ error: 'endpoint required' }, 400);
  await getPushRepo().remove(me.id, body.endpoint);
  return c.json({ ok: true });
});
