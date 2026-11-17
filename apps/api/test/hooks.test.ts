import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { LogtoUserEntity } from '@robyrew/astro-logto/webhook';
import { createHooksModule } from '../src/modules/hooks';

const KEY = 'test-signing-key';

function delivery(payload: Record<string, unknown>, key = KEY): Request {
  const body = JSON.stringify({ createdAt: new Date().toISOString(), ...payload });
  return new Request('http://chat.test/logto', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'logto-signature-sha-256': createHmac('sha256', key).update(body).digest('hex') },
    body,
  });
}

describe('Logto webhook (/api/hooks/logto)', () => {
  it('copies the handle from a signed User.Data.Updated delivery', async () => {
    const copied: LogtoUserEntity[] = [];
    const hooks = createHooksModule({ signingKey: KEY, onUserDataUpdated: async (u) => void copied.push(u) });
    const res = await hooks.request(delivery({ event: 'User.Data.Updated', deliveryId: 'd1', data: { id: 'w2nbkvwmzzyp', username: 'robyrew' } }));
    expect(res.status).toBe(200);
    expect(copied).toEqual([expect.objectContaining({ id: 'w2nbkvwmzzyp', username: 'robyrew' })]);
  });

  it('refuses a delivery signed with another key and runs nothing', async () => {
    const onUserDataUpdated = vi.fn(async () => {});
    const hooks = createHooksModule({ signingKey: KEY, onUserDataUpdated });
    const res = await hooks.request(delivery({ event: 'User.Data.Updated', data: { id: 'x', username: 'mallory' } }, 'wrong-key'));
    expect(res.status).toBe(401);
    expect(onUserDataUpdated).not.toHaveBeenCalled();
  });

  it('answers 500 when the copy fails, so Logto retries the delivery', async () => {
    const hooks = createHooksModule({
      signingKey: KEY,
      onUserDataUpdated: async () => {
        throw new Error('database unavailable');
      },
    });
    const res = await hooks.request(delivery({ event: 'User.Data.Updated', deliveryId: 'd2', data: { id: 'x', username: 'bob' } }));
    expect(res.status).toBe(500);
  });

  it('accepts nothing without a signing key', async () => {
    const hooks = createHooksModule({ signingKey: '' });
    expect((await hooks.request(delivery({ event: 'User.Data.Updated', data: { id: 'x' } }))).status).toBe(503);
  });
});
