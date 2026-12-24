# Local development

## The local dev server

`npm run dev:local -w @chatforge/api` starts the real API and chat gateway on **PGlite** — Postgres compiled to
WASM, running inside the Node process — with every migration in `apps/api/drizzle/` applied. Nothing else is
needed: no Docker, no Postgres, no Logto.

- **Sign-in** is a local page at `/api/auth/sign-in` listing seeded people (Alice is the owner, Erin a moderator,
  Bob, Carol and Dave are users). Choosing one sets an `HttpOnly` `cf_dev` cookie; the dev server turns it into the
  API's dev bearer token (`middleware.ts`) on every request, and the gateway reads it on the WebSocket upgrade.
- **Storage** is in memory (`MemoryBlobStore`), so attachments and avatars work until the process exits.
- **Data** lives in memory by default. `DEV_PGLITE_DIR=.data/pglite` keeps the database between runs (`.data/` is
  gitignored).

Then start the web app (`npm run dev:web`, port 4321; it proxies `/api` and `/ws` to `:8787`).

### A full account to look at

`npm run dev:demo -w @chatforge/api` starts the same server with about thirty people, groups and a channel around Alice, and no file watcher (a restart would drop
the in-memory database). Sign in as Alice, then fill this browser with the matching messages from the console:

```js
await import('/src/dev/demo.ts')
```

Those chats have no encryption keys, so they show "No keys yet" and cannot be written to. For sending, calls and safety numbers use two people, as below.

### Two people at once

Each browser host has its own cookie jar and IndexedDB. Sign in as one person on `http://localhost:4321` and as
another on `http://127.0.0.1:4321`: they are two devices with separate MLS state, which is what an end-to-end test
of a DM or a group needs. A third person needs another host name that resolves to this machine, or another browser
profile.

### Calls without a camera

A browser with no camera or microphone (or one that blocks them, like an embedded preview) cannot place a call.
For testing, `localStorage.setItem('chatforge:fakeMedia', '1')` in both tabs makes calls use a synthetic camera (an
animated canvas) and microphone (a quiet tone); remove the key to go back to real devices. On one machine no ICE
servers are needed.

### What it is not

`src/dev/devServer.ts` refuses to start with `NODE_ENV=production`, imports PGlite (a dev dependency), and is not
an esbuild entry point, so it never reaches the production image. The Logto flow, Garage and the nightly jobs are
not exercised by it.

## Tests

```bash
npx turbo run test typecheck build     # everything
npx vitest run -w @chatforge/api       # one workspace
```

API tests use the in-memory repositories by default. Tests of SQL behaviour open a migrated PGlite database with
`openPglite()` (`apps/api/src/db/pglite.ts`) and point the repositories at it with `setDb()`.
