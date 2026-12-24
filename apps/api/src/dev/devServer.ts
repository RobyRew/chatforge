/**
 * Local development server: the real API and chat gateway on an in-process PGlite database (Postgres compiled to
 * WASM, every migration applied), with seeded people and a dev sign-in page in place of Logto. Object storage is
 * in memory. For running the web app locally with several accounts at once.
 *
 *   npm run dev:local -w @chatforge/api                                   # database in memory, gone on exit
 *   DEV_PGLITE_DIR=.data/pglite npm run dev:local -w @chatforge/api       # keeps the database between runs
 *
 * Then `npm run dev:web` and open http://localhost:4321 and http://127.0.0.1:4321: each host has its own cookie
 * jar and IndexedDB, so the two tabs are two devices signed in as two different people.
 *
 * Not part of the production image: esbuild bundles src/server.ts and src/migrate.ts only, PGlite is a dev
 * dependency, and this file refuses to start with NODE_ENV=production.
 */
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createApp } from '../app';
import { createChatGateway } from '../chat/gateway';
import { startExpirySweeper } from '../chat/expiry';
import { DrizzleChatRepo } from '../chat/repo';
import { ensureBuiltinRoles } from '../db/bootstrap';
import { setDb } from '../db/index';
import { openPglite } from '../db/pglite';
import { user } from '../db/schema';
import { startFollowing } from '../integrations/nowService';
import { MemoryBlobStore, setBlobStore } from '../storage/blobStore';
import { stores } from '../stores';
import { demoPlan, seedDemo } from './demo';

if (process.env.NODE_ENV === 'production') throw new Error('src/dev/devServer.ts is for local development only');

const DEV_COOKIE = 'cf_dev';
const PORT = Number(process.env.PORT ?? 8787);

/** The people a dev sign-in can choose from. Alice is the owner, so the admin console is reachable. */
export const DEV_USERS = [
  { id: 'dev-alice', username: 'alice', name: 'Alice Martin', role: 'owner' },
  { id: 'dev-bob', username: 'bob', name: 'Bob Novak', role: 'user' },
  { id: 'dev-carol', username: 'carol', name: 'Carol Ionescu', role: 'user' },
  { id: 'dev-dave', username: 'dave', name: 'Dave Ferrer', role: 'user' },
  { id: 'dev-erin', username: 'erin', name: 'Erin Puig', role: 'moderator' },
] as const;

const known = new Set<string>(DEV_USERS.map((u) => u.id));

const { db } = await openPglite(process.env.DEV_PGLITE_DIR || undefined);
setDb(db);
await ensureBuiltinRoles();
for (const u of DEV_USERS) {
  await db
    .insert(user)
    .values({ id: u.id, logtoSub: `dev:${u.username}`, email: `${u.username}@chatforge.test`, name: u.name, username: u.username, role: u.role })
    .onConflictDoNothing();
  // The API's dev bearer fallback (middleware.ts) resolves these tokens; the proxy below adds one per request.
  stores.sessions.set(`dev:${u.id}`, u.id);
}
setBlobStore(new MemoryBlobStore());
if (process.env.DEV_DEMO) await seedDemo(db);

const app = createApp();
const dev = new Hono();

/** Only local paths, the same rule as the real sign-in's returnTo. */
const safeReturnTo = (v: string | undefined): string => (v && v.startsWith('/') && !v.startsWith('//') ? v : '/chat');
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

dev.get('/api/auth/sign-in', (c) => {
  const rt = safeReturnTo(c.req.query('returnTo'));
  const rows = DEV_USERS.map(
    (u) =>
      `<li><a href="/api/dev/login?as=${u.id}&amp;returnTo=${encodeURIComponent(rt)}"><b>${escapeHtml(u.name)}</b> <span>@${u.username} · ${u.role}</span></a></li>`,
  ).join('');
  return c.html(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ChatForge dev sign-in</title>` +
      `<style>body{font:15px system-ui;max-width:420px;margin:48px auto;padding:0 16px;color-scheme:light dark}ul{list-style:none;padding:0}` +
      `a{display:block;padding:12px 14px;margin:6px 0;border:1px solid #8884;border-radius:10px;text-decoration:none;color:inherit}a:hover{background:#8881}span{opacity:.6}</style>` +
      `<h1>Sign in (local dev)</h1><p>Each browser host keeps its own session: use localhost for one person and 127.0.0.1 for another.</p><ul>${rows}</ul>`,
  );
});

dev.get('/api/dev/login', (c) => {
  const id = c.req.query('as') ?? '';
  if (!known.has(id)) return c.text('unknown dev user', 400);
  setCookie(c, DEV_COOKIE, id, { path: '/', httpOnly: true, sameSite: 'Lax' });
  return c.redirect(safeReturnTo(c.req.query('returnTo')), 302);
});

// The demo account's messages (see demo.ts); 404 unless the server started with DEV_DEMO=1.
dev.get('/api/dev/demo', (c) => {
  const plan = demoPlan();
  return plan ? c.json(plan) : c.json({ error: 'start the dev server with DEV_DEMO=1' }, 404);
});

dev.get('/api/auth/sign-out', (c) => {
  deleteCookie(c, DEV_COOKIE, { path: '/' });
  return c.redirect('/', 302);
});

// Everything else goes to the real app, with the dev user's bearer token added from the cookie.
dev.all('*', (c) => {
  const raw = c.req.raw;
  const headers = new Headers(raw.headers);
  const id = getCookie(c, DEV_COOKIE);
  if (id && known.has(id)) headers.set('Authorization', `Bearer dev:${id}`);
  const init: RequestInit & { duplex?: 'half' } = { method: raw.method, headers };
  if (raw.method !== 'GET' && raw.method !== 'HEAD') {
    init.body = raw.body;
    init.duplex = 'half';
  }
  return app.fetch(new Request(raw.url, init));
});

const server = serve({ fetch: dev.fetch, port: PORT }, (info) => {
  // eslint-disable-next-line no-console
  console.log(`chatforge dev API (PGlite${process.env.DEV_PGLITE_DIR ? `: ${process.env.DEV_PGLITE_DIR}` : ', in memory'}) on http://localhost:${info.port}`);
});

startExpirySweeper(new DrizzleChatRepo(), 15_000);
startFollowing();

createChatGateway({
  server: server as unknown as Server,
  repo: new DrizzleChatRepo(),
  authenticate: async (req) => {
    const id = (req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${DEV_COOKIE}=`))
      ?.slice(DEV_COOKIE.length + 1);
    return id && known.has(id) ? id : null;
  },
});
