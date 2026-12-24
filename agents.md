# ChatForge — Architecture Decision Log & Agent Guide

> **This file is the living source of truth for architectural decisions.**
> Whenever we make a decision (stack, library, pattern, trade-off), append/update an
> **ADR entry** below with: _Context · Decision · Rationale · Status · Date_.
> Agents working in this repo MUST read this file first and keep it current.

ChatForge is a privacy-first **chat converter + (future) chat platform**. It imports
*official self-export files* from messaging apps (the user's own data — no scraping),
converts losslessly between formats, and will grow accounts, encrypted storage, an admin
access-control panel, real-time E2E chat, and native apps. Greenfield rewrite of the old
`chat-converter` (vanilla-JS, WhatsApp⇄Telegram only).

## Core principles
1. **Privacy-first** — conversion runs **client-side**; plaintext stays in the browser. (The opt-in
   ephemeral server sandbox of ADR-0001/ADR-0011 was removed in ADR-0034.) Stored data is
   **always E2E-encrypted blobs**; not even an admin can decrypt. "Admin access" = RBAC over accounts/features/moderation.
2. **Lossless** — a rich canonical model is the single intermediate representation. Nothing is
   silently dropped: unmodeled data is preserved in `raw`, and every conversion emits a
   **fidelity report** (preserved / approximated / dropped).
3. **Modular & reusable** — plugin registry for importers/exporters: adding a platform =
   dropping in one file. Each backend module is independently editable/removable.
4. **API-first** — web is a pure SPA against a typed API; native apps (later) reuse the same
   API + OpenAPI spec + canonical schema.
5. **Isomorphic core** — the conversion engine runs unchanged in the browser (Web Worker) and in
   Node (chat-converter's CLI and tests; ChatForge's API stopped running it in ADR-0034). No
   DOM/Node-only assumptions in core. Since ADR-0031 the engine is
   `@robyrew/chat-converter` (RobyRew/chat-converter), installed by git tag.

## Repository layout
```
chatforge/
├── agents.md                 # this file — the ADR log (*why*)
├── docs/                     # what exists now (*what*) — see docs/README.md
├── package.json              # npm workspaces root + turbo scripts
├── turbo.json · tsconfig.base.json
├── packages/
│   ├── types/    @chatforge/types    — DTOs (zod), wire protocol; re-exports the chat model from @robyrew/chat-converter (ADR-0031)
│   └── crypto/   @chatforge/crypto   — client E2E: vault sealing + the MLS provider (ADR-0020)
│   (api-client / ui / config were planned in M0 and never needed — don't look for them)
├── apps/
│   ├── api/      @chatforge/api      — Hono + zod-openapi + Drizzle + Logto (ADR-0023)
│   └── web/      @chatforge/web      — Vite + React SPA
└── infra/        Dockerfiles, nginx.conf, docker-compose, Dokploy notes
```

Internal packages export **raw TypeScript** (`exports → ./src/index.ts`); consumers
(Vite/Vitest/tsx) transpile on the fly — no build step needed for dev/test. Production apps
bundle their deps.

---

# Decisions (ADR log)

> Status legend: Accepted · Superseded · Proposed. Newest amendments noted inline.

## ADR-0001 — Privacy model: hybrid (2026-06-01) · Accepted
**Context:** User wants both "E2E-encrypt everything" and "convert from social media" and
"admin can grant/revoke access." Pure server-side conversion would expose plaintext; pure
zero-knowledge can't process very large files comfortably.
**Decision:** Conversion is **client-side by default**; large files may **opt in** to an
ephemeral server sandbox. Stored artifacts are always E2E-encrypted blobs + client-wrapped
keys. Admin = RBAC, **never decryption**.
**Rationale:** Maximizes privacy while staying practical; reconciles all three requirements.

## ADR-0002 — Web frontend: Vite + React SPA (2026-06-01) · Accepted
API-first SPA mirrors how native apps will consume the backend; matches the user's
React/Zustand habits; leanest option. (Alternatives weighed: Next.js, SvelteKit, Astro.)

## ADR-0003 — Backend: Node 22 + Hono (2026-06-01) · Accepted
Ultra-light, fast, Dokploy-friendly, TS — enables sharing core/crypto/types with web + native.
**Amended 2026-11-09 (ADR-0032):** Node 26.

## ADR-0004 — Monorepo: npm workspaces + Turborepo (2026-06-01) · Accepted
**Amended from plan:** plan proposed pnpm; pnpm/corepack are **not installed** on the machine
and the user's established convention is **npm + package-lock**. Decision: **npm workspaces**
(zero global install) with **Turborepo** as the task runner. Shared packages: core/crypto/types.

## ADR-0005 — Data: Postgres + Drizzle; encrypted blobs in S3-compatible (2026-06-01) · Accepted
Relational metadata in Postgres via Drizzle; encrypted file blobs in MinIO (local) / Backblaze
B2 (VPS — already in use for Restic). DB/object store hold ciphertext only.

## ADR-0006 — Auth/RBAC: better-auth (2026-06-01) · Accepted
Email+password + passkeys + sessions; admin plugin (user management) + organization/roles
(RBAC). Argon2 hashing. Self-hostable, TS-native.

## ADR-0007 — Crypto: libsodium + Argon2id + BIP39 (2026-06-01) · Accepted
XChaCha20-Poly1305 secretstream for streaming blob enc; passphrase → Argon2id → master key →
wraps per-item DEKs; BIP39 recovery; optional WebAuthn/passkey unlock. MLS (RFC 9420)
interfaces stubbed for future chat. Keys never leave the client.

## ADR-0008 — API contract: @hono/zod-openapi (2026-06-01) · Accepted
zod schemas → typed routes + generated OpenAPI spec → codegen for the TS api-client and
future native (Swift/Kotlin) clients.

## ADR-0009 — Conversion: plugin registry + lossless canonical model + fidelity report (2026-06-01) · Accepted
Importer/Exporter contracts + a registry keyed by platform/format. Streaming async-iterables;
browser runs it in a Web Worker, Node runs the same engine for the server sandbox.

## ADR-0010 — Native readiness (2026-06-01) · Accepted
v1 only guarantees a clean boundary: API-first + OpenAPI spec + language-neutral canonical
schema. Later, native reuses the engine via WASM-compiled core or reimpl against the schema.

## ADR-0011 — Server sandbox hardening (2026-06-01) · Accepted
Opt-in only; tmpfs working dir, zeroized buffers, no plaintext persistence, full audit log;
reuses the isomorphic core. Output returned/stored only as encrypted blobs.

## ADR-0012 — ZIP handling: fflate (2026-06-01) · Accepted
`fflate` (tiny, fast, isomorphic) for reading/writing export archives in both browser and
Node — replaces the old tool's CDN `jszip`. Keeps core dependency footprint minimal.

## ADR-0013 — Internal packages export source TS (2026-06-01) · Accepted
Workspace packages expose `./src/index.ts` via `exports`; no build step for dev/test. Apps
bundle. Revisit if/when we publish packages externally (would add tsup/tsc build).

## ADR-0014 — libsodium consumed via its CJS build (2026-06-01) · Accepted
`libsodium-wrappers-sumo`'s ESM build is broken (its `./libsodium-sumo.mjs` import points to a
file in the separate `libsodium-sumo` package). We alias it to the working CJS build in Vitest
(`packages/crypto/vitest.config.ts`); any app/bundler importing `@chatforge/crypto` must do the same.

## ADR-0015 — WhatsApp inline markup ↔ entities (2026-06-01) · Accepted
WhatsApp's `*bold*` / `_italic_` / `~strike~` / ` ```mono``` ` is parsed into canonical entities on
import and rendered back on export (nesting supported; word-boundary rules avoid mangling `2*3=6` or
`snake_case`). So bold/italic/strike/mono round-trip WhatsApp↔Telegram. Underline/spoiler/links have
no WhatsApp syntax → degrade to plain text (reported as `entities: approximated`).

## ADR-0016 — Telegram polls/locations/contacts textualized (2026-06-01) · Accepted
v1 has no structured poll/location/contact model, so they become readable text (`📊 question…`,
`📍 place…`, `👤 name…`) with an appropriate message `kind`; the original payload stays in `raw`.
Nothing is silently dropped. Inline WhatsApp attachments-with-caption and empty `Sender:` messages
are also handled. Validated against real exports (below).

## ADR-0017 — Conversion = import → edit → export (2026-06-01) · Accepted
The worker's one-shot `convert()` is split into `importConversation()` + `exportConversation()`
(`convert()` stays as a thin wrapper, so the API/tests are unchanged). User edits are a pure, reversible
patch — `applyEdits(conv, Edits)` (rename participants, title/type, date-range filter, drop messages) —
applied between the two; isomorphic, reused by web now and api/native later. The web preview renders the
canonical model directly in React (instant, no re-export); tiny `@chatforge/core/{transforms,richtext}`
subpath exports keep the SPA bundle lean (+~9 KB).

## ADR-0018 — Chat platform: better-auth (passkeys) + ts-mls + ws (2026-06-01) · Accepted
Live E2E chat, foundation-first. **Auth:** better-auth (email+password + passkeys via `@better-auth/passkey`)
on Drizzle/Postgres, owning user/session/account/verification/passkey; a `role` additionalField feeds
`rbac.ts`; cookie sessions (a dev-only bearer fallback is retained so the converter API tests don't need a DB).
**E2E:** MLS (RFC 9420) via `ts-mls` behind the `MlsProvider` seam — unaudited, swappable for mls-rs/WASM.
**Transport:** `ws` attached to the Node server. Gotchas: better-auth's `@better-auth/*` peer chain
(`@better-auth/core`, `better-call`, `@better-auth/utils`) needs explicit installs under `legacy-peer-deps`
(ADR-0019); and `auth` is **lazy-imported** in the API so converter routes/tests never load the auth stack.

## ADR-0019 — legacy-peer-deps for the better-auth/zod split (2026-06-01) · Accepted
better-auth's `better-call` lists zod@^4 as an optional peer while the monorepo uses zod@3 (via
`@hono/zod-openapi`). `.npmrc` sets `legacy-peer-deps=true` so they coexist; the `@better-auth/*` peers are
installed explicitly. App tsconfigs set `declaration:false` (avoids TS2742 from the non-portable zod-v4 type).

## ADR-0020 — MLS realized: ts-mls behind a bytes-only, stateless `MlsProvider` (2026-06-03) · Accepted
**Context:** CH-3 wires real E2E. ADR-0018 chose `ts-mls`; this records the *realized* seam.
**Decision:** `packages/crypto/src/mls.ts` exposes `MlsProvider` where **every value crossing the seam is a
`Uint8Array`** (KeyPackages, group state, Welcomes, ciphertext). The provider is **stateless across calls**
(holds only the ciphersuite impl); the caller persists the returned group-state bytes (sealed via the vault →
IndexedDB) and relays the public bytes over the CH-2 transport unchanged. `createMlsProvider()` resolves
`getCiphersuiteImpl(getCiphersuiteFromName('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519'))` (ts-mls **1.6.2**,
suite ID 1 — only `@hpke/core`, no `@noble`). Group state persists via `encode/decodeGroupState` (the
non-serializable `clientConfig` is reattached from `defaultClientConfig`); the private KeyPackage is
length-prefix-packed (ts-mls has no wire encoder for it). `startDm` = `createGroup` + `createCommit(add,
{ ratchetTreeExtension:true })` so the **Welcome is self-contained** (the joiner needs no external ratchet
tree). MLS is exposed via a **libsodium-free subpath** `@chatforge/crypto/mls` (only imports `ts-mls`), so
consumers — and the api test — pull MLS without the sodium stack/alias.
**Server:** `key_packages` + `mls_welcomes` tables (public artifacts only) + REST under `/api/chat`
(publish/count/claim KeyPackage, relay/list/ack Welcome) on the swappable `ChatRepo`. KeyPackages are
single-use (claim consumes one, `FOR UPDATE SKIP LOCKED`). The CH-2 WS gateway relays the opaque ciphertext
unchanged — MLS just produces it.
**Rationale:** bytes-only keeps all ts-mls types inside `@chatforge/crypto` (swappable for an audited
mls-rs/WASM impl per ADR-0018), makes client-side encrypted persistence trivial, and preserves the
zero-knowledge server (ADR-0001).
**Status:** Accepted. Verified by a crypto vitest (2-member group, bidirectional exchange, reload-from-bytes,
foreign-ciphertext rejection) + an api vitest (REST bootstrap + a real MLS message relayed over the gateway;
DB holds only ciphertext). `ts-mls` remains **unaudited** (ADR-0018 caveat stands).

## ADR-0021 — Admin console: env-bootstrap owner + RBAC (roles + custom roles + grants) (2026-06-03) · Accepted
**Context:** A powerful, modular, hardened admin panel + web auth/dashboard was needed; the admin module
previously ran on the in-memory dev `stores`, not the real DB.
**Decision:**
- **Authorization, three layers** (`rbac.ts`): built-in system roles (owner/admin/moderator/user),
  admin-defined **custom roles** (DB `roles`), and per-user **grants** (DB `user_grants`, allow/deny) =
  *delegation*. Effective = role perms ∪ allow − deny; **owner is omnipotent and unlockable**.
  `requirePermission` checks the computed effective-permission list attached by `resolveUser` (per request).
- **Persistence** behind a swappable **`AdminRepo`** (Drizzle + in-memory), mirroring `ChatRepo`, so the full
  authorization path is tested without a DB. The admin module was migrated off `stores` onto it.
- **better-auth owns credentials:** user creation = `signUpEmail` (server) then set role/flags; new
  `status` + `mustChangePassword` are `input:false` additionalFields. Self-service `POST /api/me/password`
  proxies better-auth then clears the flag. Create-user is a seam (`method: password|invite|ldap` — only
  `password` now; others 501) so SMTP-invite/LDAP drop in later.
- **Bootstrap** (`db/bootstrap.ts`, after `drizzle-kit migrate` in `server.ts`): upsert built-in roles each
  boot; seed the owner from `ADMIN_EMAIL`/`ADMIN_PASSWORD` **only if no owner exists** → changing it in the
  panel makes the env inert.
- **Hardening:** anti-privilege-escalation (can't assign a role / delegate a permission beyond your own;
  only owner touches owner/admin), last-owner + self-suspend protection, suspended ⇒ **zero permissions**,
  every mutation audit-logged, secrets never client-side. Edge brute-force/rate-limiting is the VPS's job
  (Traefik + CrowdSec) plus better-auth's built-in auth rate limit; admin routes are RBAC-gated + SameSite.
- **Web** (`apps/web/src/features/admin/*`): a section **registry** (Users/Roles/Flags/Audit) — adding a
  feature = one entry — each gated by a permission read from `/api/me`; plus a dashboard + change-password.
**Status:** Accepted. Verified: 9 admin vitest (RBAC, delegation end-to-end, anti-escalation, owner
protection, custom roles, flags/audit) + typecheck + web build. DB-backed bits (bootstrap, user creation,
password change) verified live (no Docker here). Migration `0002`.

## ADR-0022 — CH-4 chat UI: MLS in a Web Worker + IndexedDB; hardened gateway (2026-06-03) · Accepted
**Context:** CH-3 shipped the MLS engine, WS transport and REST; CH-4 is the chat UI + client
orchestration, plus server-side abuse hardening ("safety first on the server").
**Decision:**
- **MLS runs in a dedicated Web Worker** (`apps/web/src/worker/chat.worker.ts`) importing the
  libsodium-free `@chatforge/crypto/mls`. All key material + per-conversation group state live in the
  worker and the origin's **IndexedDB** (`lib/chatDb.ts`: `bundles`/`groups`/`messages`), never on the
  main thread or the wire in plaintext. The worker processes ops **strictly serially** so the ratchet
  never races. v1 stores group state unsealed in IndexedDB (origin-isolated; the *server* stays
  zero-knowledge); device-at-rest sealing via `vault` is a follow-up.
- **Forward-secrecy-aware history:** decrypted plaintext is cached locally per message (MLS can't
  re-decrypt old ciphertext); on load the client renders the local cache and decrypts only messages
  with `seq` beyond what it already has, **in order**.
- **Orchestration** (`lib/chatClient.ts`): drives the worker + the same-origin WebSocket (cookie-authed
  upgrade, auto-reconnect) + REST; tops the server KeyPackage pool up to 5; **processes pending Welcomes
  (joins) before decrypting**; optimistic send confirmed by `delivered`; presence/typing/read receipts.
  React via a subscribable snapshot (`useChat`). Components: ConversationList / NewChat / Thread / Composer.
- **Navbar Admin shortcut** shown from server-computed permissions (`/api/me`) — covers owner/admin/
  moderator + any delegated user. The panel + every endpoint enforce server-side regardless of UI.
- **Server hardening (vs a hostile client):** WS `maxPayload` 256 KB + per-socket token-bucket rate limit
  + per-user connection cap; zod frame caps (ciphertext ≤ 256 KB, bounded ids); REST caps on KeyPackage
  size/count + Welcome size; admin pagination clamping; **self-modification of own role/grants blocked**
  (no self-escalation/lockout) — on top of existing anti-escalation, owner-protection, RBAC-on-every-route,
  suspended⇒no-perms, and Drizzle parameterized queries.
**Status:** Accepted. Verified: `turbo run test typecheck` (crypto 7, core 25, api 21, all typechecks) +
web build (the chat worker bundles ts-mls + @hpke/core). The **live two-browser E2E flow needs on-machine
testing** — the client (worker/WS/IndexedDB/MLS ordering) can't be runtime-tested in the sandbox; expect
minor iteration. ts-mls remains unaudited (ADR-0018).

## ADR-0023 — Auth: better-auth → Logto (OIDC Traditional Web) (2026-06-06) · Accepted
**Supersedes ADR-0006 and the auth half of ADR-0018/ADR-0019.**
**Context:** better-auth's peer chain (ADR-0019) needed `legacy-peer-deps` and explicit `@better-auth/*`
installs to coexist with zod@3, and every endpoint under `/api/auth/*` started returning 500 in
production. Meanwhile self-hosted **Logto** already exists as the intended central IdP for every app
(`auth.robyrew.com`) — running a second, hand-maintained identity stack for one of them was the odd
one out.
**Decision:** delegate **all** identity to Logto as a **Traditional Web** (confidential) client.
`@logto/node` in the API owns the OIDC dance and a server-side session table (`logto_sessions`); the
browser holds only an opaque `HttpOnly` **`cf_sid`** cookie — **no access/ID token ever reaches client
JS**. REST (`resolveUser`) and the WebSocket upgrade both resolve the user from that one cookie. The
local `user` row is a thin projection keyed by `logto_sub`, created on first sign-in (`ensureAppUser`);
passwords, passkeys, social login and MFA are Logto's problem now. `jose` and the whole better-auth
dependency chain are gone; admin user-creation is a 501 stub (Logto owns sign-up).
**Rationale:** one IdP for every app, dramatically less auth code to own, tokens out of the browser,
and MFA/passkeys/social become configuration rather than code.
**Consequences:** migration `0007` **drops** `account`/`passkey`/`session`/`verification` and adds
`user.logto_sub NOT NULL UNIQUE` — which requires an **empty `user` table**, so this was a clean
cutover, not a data migration. RBAC (ADR-0021) is untouched and still enforced server-side against
`user.id`. ts-mls declares its own MLS peer deps now (`@noble/*`, `@hpke/*`) — they used to arrive
transitively via better-auth, and removing it broke the web build until they were declared.
**Status:** Accepted. Full details in `docs/auth-logto.md`.

## ADR-0024 — P3 blobs: E2E attachments + plaintext avatars, proxied through the API (2026-08-27) · Accepted
**Context:** Roadmap P3 — chat attachments and profile pictures need real object storage. The user
chose **MinIO on the VPS** (2 GB box, already tight).
**Decision:**
- **Attachments are end-to-end encrypted, avatars deliberately are not.** A file gets a fresh
  AES-256-GCM key in the browser; only ciphertext is uploaded, and the key + filename + MIME type
  ride inside the MLS payload (`chatPayload.ts` gains `t:'file'`). The server therefore stores bytes
  it cannot name, type or open — a blob id is useless to anyone outside the conversation, and useless
  to the server even with database access. Avatars are the explicit exception: they are profile data
  like `name`/`username`/`bio`, which the server already stores in the clear, so encrypting them would
  buy nothing while making them unrenderable for peers. Recorded here so the asymmetry is a decision,
  not an oversight.
- **Bytes proxy through the API, not presigned URLs.** Presigning would mean publishing MinIO on its
  own hostname with CORS and a public route; proxying keeps one origin, one auth path (the `cf_sid`
  cookie), no MinIO exposure, and central quota/rate-limit enforcement. Uploads buffer (hard-capped at
  25 MB attachments / 2 MB avatars); downloads stream straight through as a web `ReadableStream`.
- **Seams, as everywhere else:** `BlobStore` (S3 + memory) for bytes and `BlobRepo` (Drizzle + memory)
  for metadata, so the entire authorization path is tested without MinIO *or* Postgres.
- **`@aws-sdk/client-s3` over a hand-rolled SigV4 signer** — no Docker on the dev machine means a
  hand-rolled signer could not be round-trip verified before shipping, and this stack has already lost
  time to production-only auth failures. The SDK is **lazy-imported inside `S3BlobStore`**, so an
  instance that never serves a blob request never pays its startup cost.
- **Hardening (vs a hostile client):** membership — not ownership — gates attachment reads, so both
  sides of a DM can fetch, and a non-member gets **404, never 403** (the id is never confirmed);
  uuid-shape validation before any repo call; `Content-Length` checked *before* buffering; per-user
  token-bucket upload limit + per-user byte quota; avatars **magic-byte sniffed** against a raster
  allowlist (**SVG rejected** — it can carry script) and served `nosniff` + `default-src 'none'` +
  `Content-Disposition: inline`, attachments always `application/octet-stream` + `attachment`. On the
  client, a peer-supplied MIME type is never applied to a `blob:` URL verbatim (an inline allowlist
  maps everything else to `application/octet-stream`), so a hostile peer can't get a same-origin
  scriptable blob URL rendered. Object keys are freshly generated UUIDs — no user input in a path.
- **Storage isn't a hard dependency:** with no S3 credentials the blob routes answer **503** and the
  rest of the app is unaffected; `put` self-heals a missing bucket rather than staying broken until
  the next restart (MinIO may not be up when the API boots).
**Status:** Accepted. Verified: 12 new API tests (membership gating, 404-not-403, quota, pre-buffer
size cap, SVG + lying-Content-Type rejection, owner-only delete, 503 without a store) + full
`turbo test typecheck` + web build. Migrations `0008` (drop the dead M4 `blobs` scaffolding) + `0009`
(the real table). `MemoryChatRepo` now mints uuid conversation ids — the old `conv_N` doubles hid the
route validation that production ids actually go through.
**Amended 2026-08-27 (first production deploy):** two credentials that had to be kept in sync
(`S3_SECRET_KEY` vs `MINIO_ROOT_PASSWORD`) was a bad design — the first real deploy failed with an
opaque `SignatureDoesNotMatch` for exactly that reason. The API now **falls back to
`MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`** when `S3_ACCESS_KEY`/`S3_SECRET_KEY` are unset, so the
bundled stack has one credential pair; explicit `S3_*` still wins for external S3. Measured footprint
on the VPS: MinIO **~70 MB** RSS, not the ~250 MB budgeted. Also recorded: the compose file had never
forwarded `LOGTO_*`/`APP_BASE_URL` to the api container — a variable set in Dokploy reaches a
container only if that service's `environment:` block lists it.
**Amended again 2026-08-27 (storage volume):** MinIO's `./.data/minio` was a *relative bind mount*,
which resolves inside the directory Dokploy checks the repo out into. A deploy refreshed that
checkout and deleted the directory under the running container; MinIO kept serving `HeadBucket` from
a deleted inode while every write failed `SlowDownRead — Resource requested is unreadable`, and
nothing in the API log said storage was gone. MinIO now uses the **named volume `chatforge-minio`**,
outside the checkout where no git operation can reach it. **Postgres still has the same exposure**
(`./.data/postgres`) and is deliberately left alone: changing that line without copying the data in
the same operation would point Postgres at an empty volume and present as total data loss.

## ADR-0025 — P4: safety numbers, Spotify now-playing, settings hub (2026-08-28) · Accepted
**Context:** Roadmap P4. Three unrelated features, but two share a question: *what is the server
allowed to be trusted with?*
**Decision:**
- **Key verification via safety numbers.** The server relays the KeyPackages that bootstrap every
  conversation, so it is the natural position for a man-in-the-middle. A 60-digit safety number
  (`packages/crypto/src/safetyNumber.ts`) derived from both parties' MLS signature keys bound to
  their user ids — iterated SHA-512 (5200 rounds, Signal's construction) so grinding a colliding
  fingerprint costs far more than one hash — makes that attack detectable out-of-band. The MLS seam
  grows one method, `groupMembers()`, returning the *authenticated* identity + signature key MLS
  already verifies every message against. It is computed **inside the Web Worker**, so signature keys
  never reach the main thread, and the verified state is stored **only on the device**: a
  server-stored "verified" flag would be worthless, since the server is what the check is aimed at.
  A previously-verified number that changes is surfaced loudly (usually a reinstall; also what
  interception looks like) and never silently accepted.
- *(The status part below was replaced by ADR-0049.)*
- **Spotify is read-only and server-side.** Scope is `user-read-currently-playing` and nothing else.
  Tokens never reach the browser and are **encrypted at rest** (AES-256-GCM, HKDF from
  `LOGTO_APP_SECRET` with a distinct info label) — the realistic threat is a leaked dump or backup,
  not a live compromise, so keying off a secret the database never contains is what matters. Reusing
  the existing app secret avoids adding another required deploy-time variable; the cost is that
  rotating it invalidates stored tokens, which just means reconnecting.
  The OAuth `state` is an **HMAC over `userId.expiry`** rather than stored session state: nothing to
  clean up, unforgeable, expiring, and not re-pointable at another user. The callback trusts the
  signed state for identity, **not** the session cookie, so a cross-session redirect cannot attach
  someone else's account to your user.
- **The poller polls only online users**, once a minute, sequentially — on a 2 GB VPS, polling every
  account that ever connected is waste, and a status nobody is online to see is pointless. It records
  the status it wrote, so it can distinguish "our stale status" (safe to replace) from "the user
  typed their own" (leave it alone).
- **Settings become a registry** (`features/settings/registry.ts`), mirroring the admin console:
  adding a setting is one entry, and the nav follows. Adds a **Privacy** card stating plainly what is
  and isn't encrypted — including that metadata is not.
**Status:** Accepted. Verified: 6 crypto tests (incl. *both members of a real MLS DM derive the same
number*, and that substituting a key or replaying it under another identity changes it) + 14 API
tests (token sealing round-trip/tamper/wrong-secret, state forgery + payload-swap + wrong-secret
rejection, routes 503/401 when unconfigured). **85 tests total**; typecheck + web build green.
Migration `0010`. The live Spotify round trip needs real credentials and is untested here.

## ADR-0026 — P5: message deletion + attachment GC; volumes in the backup set (2026-08-28) · Accepted
**Context:** Two loose ends. Chat had no way to unsend a message, and P3's attachments had no
lifecycle at all — a blob lived forever. Separately, moving MinIO to a named volume (ADR-0024
amendment) had quietly taken it *out* of the Restic set.
**Decision:**
- **Deleting keeps the row, blanks the ciphertext.** `seq` is the shared id replies and reactions
  reference; removing the row would leave dangling references and a hole in the ordering the client
  walks. So `ciphertext=''` + `deletedAt`, and clients render a tombstone.
- **Sender-only, enforced in the WHERE clause** (`deleteMessage(conversationId, seq, requesterId)`),
  not by a read-then-check-then-write — there is no window between the check and the update.
- **The server cannot discover which blob a message referenced** (it can't read the payload), so the
  link is recorded explicitly: `blobIds` on the send frame → `blobs.messageSeq`. This leaks nothing
  new (the server stored those blobs), and without it "delete" would be a lie about the part that
  actually costs storage. `linkToMessage` only matches the sender's **own, unattached,
  same-conversation** blobs, so naming someone else's id achieves nothing.
- **Two reclaim paths:** attachments die with their message immediately; an hourly sweeper reclaims
  uploads never attached to a message after a **6h grace period** (far longer than any legitimate
  send), covering a browser closed mid-send. Objects are deleted before their rows — the reverse
  would orphan bytes with nothing left pointing at them.
- **Delete for everyone purges the local plaintext cache**, not just the view. MLS is forward-secret
  and plaintext is cached per device, so skipping that would make "delete" merely "hide". A separate
  **Remove for me** is local-only and honest about being so.
- **Backups take volume NAME PATTERNS, not paths** (`backup_docker_volumes` in the infrastructure
  repo). Dokploy's project prefix carries a hash that changes when an app is recreated, so a
  hard-coded path would silently stop matching — the same reasoning as `container_pattern` for the
  pg dumps. A pattern matching nothing warns loudly rather than failing the run: a temporarily
  removed app shouldn't block the whole backup, but "this data is not backed up" must never be
  silent. Backing up a live object store is safe in a way a hot PGDATA is not (objects are written
  once, not mutated), which is why databases keep using logical dumps.
**Status:** Accepted. Verified: 16 blob/GC API tests (incl. *an id belonging to someone else is
ignored when linking*, sweeper spares recent and attached blobs, sender-only deletion, double-delete
refused); **89 tests total**; typecheck + web build green. Migration `0011`. The backup change was
applied with `--tags backup` and verified by a real run — the latest Restic snapshot now lists
`/var/lib/docker/volumes/tools-chatforge-zmz4mf_chatforge-minio/_data`.

## ADR-0027 — P6: group chats over MLS (2026-08-28) · Accepted
**Context:** Chat was DM-only. MLS is a *group* protocol — `addMember` already existed from CH-3 —
so the gap was orchestration and authorization, not cryptography.
**Decision:**
- **Two memberships, and both must be maintained.** The server's `chat_members` decides who messages
  are *delivered* to; MLS's ratchet tree decides who can *read* them. Adding someone means relaying a
  **Welcome** to them and a **commit** to everyone already in the group; removing means a **Remove
  commit** that rotates the group secrets. Dropping a server row alone would leave a removed member
  cryptographically able to read anything they could still obtain — so removal sends the commit
  **first**, then updates the roster.
- **Commits ride the ordinary message stream.** They are relayed through `send` like any ciphertext,
  so they land in the same monotonic `seq` order. A client that processed message N has, by
  construction, already applied every commit before it — no separate ordering channel to get wrong.
  `decrypt()` already returned `handshake` for non-application messages, so receivers needed no change.
- **One owner, deliberately.** The creator is the only member who may add or remove, and **cannot
  leave** (that would orphan a group nobody can manage). Anyone else may leave. Enforced in the repo,
  not the route — `addGroupMember`/`removeGroupMember` take the actor and decide, so there is no path
  that skips the check. A DM is not a group: `addGroupMember` refuses it outright.
- **Safety numbers stay pairwise and are hidden for groups.** A group has no single "other person" to
  compare against; showing a number there would imply a guarantee it doesn't make.
- **Directory lookup moved behind `ChatRepo`** (`findUserIdByEmail`/`findUserIdByUsername`). It was
  reaching into Drizzle directly, which meant every route that resolves a handle needed a live
  database and so was untestable — the group routes made that gap load-bearing.
**Consequences:** a removed member keeps what they already received. That is forward secrecy working
as designed, not a leak, and the UI says so rather than implying otherwise.
**Status:** Accepted. Verified: 2 crypto tests over a real 3-member group (*the commit advances
existing members and all three then share an epoch*; *a removed member can no longer decrypt what
follows*) + 10 API tests (owner-only add/remove, leave, owner-cannot-leave, non-owner 403 over HTTP,
delivery stops after removal, a DM is not a group). **101 tests total**; typecheck + web build green.
Migration `0012`.

---

## ADR-0028 — Self-hosted Garage and digest-selected production images (2026-09-16) · Accepted

**Context:** ChatForge is stopped, its original volumes intact. The previous MinIO image has
security findings and its upstream is archived. The user requires storage to remain on this VPS,
security checks before publishing, and durable deployment/backup configuration.
**Decision:** Garage 2.4.1 with the unchanged official binary, named metadata/data volumes,
bucket-scoped S3 credentials and no public storage/admin ports. Production is a separate image-only
Compose file; CI builds and scans four images off-host and tests synthetic persistence/authentication
before publishing. Operators select all four immutable digests from one successful run. No implicit
deployment on push. Remove the legacy MinIO-root credential fallback and obsolete npm peer bypass.
**Rationale:** preserve existing data and protections, avoid server builds, make future releases
repeatable, and fail closed on missing secrets or the existing database volume.
**Limitations:** one VPS is not HA; upstream recommends redundant Garage nodes for production.
Independent encrypted backups and a restore drill are required. Crypto-library audit and device-at-rest
sealing limitations in prior ADRs are unchanged. The production cutover and credential rotations
must pass the checklist in `docs/production-recovery.md`; adding this code does not complete them.

## ADR-0029 — zod 4 and @hono/zod-openapi 1.x (2026-10-25) · Accepted

**Context:** `npm audit` in CI started failing on GHSA-mrhx-c7xc-m3w5 (high): zod through 4.6.5
accumulates one issue object per failing array element with no cap, so a large array posted to a
schema without a length limit can exhaust memory. zod 3 has no patched release; the fix is 4.6.6.
The same audit flagged hono (serveStatic double decode), vite, vitest's mocker and source-map-js.
**Decision:** move `@chatforge/types`, `@chatforge/core` and `@chatforge/api` to zod ^4.6.7, and the
API to `@hono/zod-openapi` ^1.6.3 (its zod 4 line) and hono ^4.13.14; vite ^6.4.5 and vitest ^4.1.12
stay on their current majors. Two schema changes come with zod 4:
- `z.record(valueSchema)` no longer exists; the five `meta` fields in `canonical.ts` are now
  `z.record(z.string(), z.unknown())`, the same shape as before.
- A record keyed by an enum is exhaustive in zod 4. `CapabilityMatrixSchema` uses `z.partialRecord`
  so a matrix may still omit capabilities, matching the `Partial<Record<…>>` type it validates.
`z.string().uuid()` stays; zod 4 checks RFC 9562 variant bits, which `crypto.randomUUID()` ids satisfy.
**Rationale:** the API validates request bodies with zod, so the memory-exhaustion advisory applies to
production, not only to tooling. ADR-0019's zod@3 constraint came from better-auth, which ADR-0023
removed.
**Status:** Accepted.

## ADR-0030 — Saved contacts; presence answered on subscribe (2026-10-27) · Accepted

**Context:** Users wanted to keep people they had chatted with, and to give them a name. Separately,
online/away/offline was unreliable: the gateway pushed presence only when it *changed* (connect,
away/active, disconnect), so anyone already online when a client connected showed as offline on that
client until they changed state. The existing gateway test waited for a change, so it never caught it.
**Decision:**
- **Contacts are a server-side, one-sided address book** (`chat_contacts`: owner, contact, optional
  nickname). Server-side so the list follows the user across devices. One-sided like a phone contact:
  the contact is not notified, cannot see the entry, and gains nothing from it. No presence, keys or
  conversation come with saving someone.
- **Nicknames are plaintext**, the same tier as display names and usernames. Sealing them with the
  vault key would hide them from the server, but would make the list unreadable until the vault is
  unlocked and add a per-device key problem to a convenience feature. The trade-off is listed in the
  "what the server can see" table.
- **Contacts are named by handle, never by raw user id**, so a client cannot attach an id that does
  not belong to a real user (and cannot use the endpoint to probe ids). Capped at 1000 per user,
  nicknames at 64 chars. Saving again without a `nickname` keeps the existing one.
- **The gateway answers `sub` with the other members' current presence.** Clients already send `sub`
  for every conversation on connect and after each refresh, so this one path covers both "peer was
  online before I connected" and "conversation created after I connected". Presence stays scoped to
  conversation peers; contacts do not widen it.
**Status:** Accepted.

## ADR-0031 — The converter comes from @robyrew/chat-converter (2026-11-07) · Accepted

**Context:** The 2026-09-04 decision was to make the converter usable on its own without copying code.
The engine moved to its own repository, [RobyRew/chat-converter](https://github.com/RobyRew/chat-converter)
(bootstrapped from this repo at `d2e3b2d`), which has since gained Telegram HTML, Instagram, Messenger,
Snapchat, VSCO and Hinge importers, the zip Telegram's importer accepts, UniversalChat, and the converter UI
as a framework-free custom element. ChatForge still carried its own copy in `packages/core` and the model
files in `packages/types`. ADRs 0009, 0012, 0015, 0016 and 0017 continue in chat-converter's `agents.md`
(there, zip.js replaced fflate).
**Decision:**
- `@chatforge/types`, `@chatforge/web` and `@chatforge/api` depend on `github:RobyRew/chat-converter#vX.Y.Z`,
  the git-tag pattern of `@robyrew/ui` and `@robyrew/web-config`. `packages/core` and
  `packages/types/src/{canonical,capabilities,platforms,report}.ts` are deleted; `@chatforge/types`
  re-exports `@robyrew/chat-converter/model`, so code importing the model from `@chatforge/types` is unchanged.
- The converter page hosts `<chat-converter-app>`, the element chat-converter.robyrew.com serves. The React
  converter (Dropzone, DetailsEditor, ChatPreview, ReportView, store, workerClient, convert.worker) is
  removed; `RichText` moved to `features/chat` for the Vault view. **Save to Vault stays ChatForge's**: a
  React portal renders it into a node the element takes as its `slot="actions"` child, and it reads
  `getConversation()` on click. The element is created in an effect rather than as JSX because it moves
  that child into its own DOM, which React must not manage.
- The API's opt-in server-side conversion calls the same package (`convert`).
- Vite serves the package unbundled (`optimizeDeps.exclude`): it starts its worker with
  `new URL('../worker/worker.ts', import.meta.url)`, which dependency pre-bundling would break. The
  production build emits that worker as its own asset.
- The Docker build stages install `git` for the `github:` dependency; the runtime images are unchanged.
- `.github/workflows/bump-chat-converter.yml` (daily, and on demand) moves the three pins to the newest
  `vX.Y.Z` tag, re-locks (with `npm dedupe`: after a git spec changes npm installs one copy per workspace),
  runs the checks of `build-images.yml`, commits to `main` and dispatches `build-images.yml`, since a push
  made with `GITHUB_TOKEN` starts no workflow. Deploying stays manual (ADR-0028).
**Consequences:** The converter's tests live in chat-converter (`packages/core`'s 25 left this repo).
ChatForge type-checks the package's TypeScript source with its own compiler settings: the first switch
failed in `@chatforge/types` (lib ES2023 only) on `structuredClone` in the model, which chat-converter
0.1.1 removed while adding a model-only type check. Vault items saved before the switch keep the message
fields the Vault view reads (`id`, `senderId`, `ts`, `content`). Storing UniversalChat in the Vault is
left for later.
**Status:** Accepted.

## ADR-0032 — Node 26 and TypeScript 7 (2026-11-09) · Accepted

**Amends** the Node 22 of ADR-0003.
**Context:** The owner set the rule on 2026-11-09: the newest Node LTS and TypeScript 7 from now on, and new
releases adopted as they ship. Node 26 has been the newest LTS since 2026-10-28; TypeScript 7.0.2, the Go
compiler, is the newest stable release. `@robyrew/chat-converter` 0.3.0 requires Node ≥26 (its ADR-0011).
ChatForge installs with `engine-strict=false`, so npm only warned about that, and the daily bump (ADR-0031)
ran its checks on Node 22.
**Decision:**
- Node 26 in both workflows (`actions/setup-node`), in the API's build and runtime stages and the web build
  stage (`node:26-alpine`), in `.nvmrc` and as `engines.node` (`>=26`). The API bundle targets `node26`
  (esbuild `--target`). `@types/node` is `^26.6.6` in the root and in `@chatforge/api`.
- `typescript` is `^7.0.2` in the root and all four workspaces; `lint` and `typecheck` stay `tsc --noEmit`.
  The compiler is one npm package plus a platform package per OS and CPU (`@typescript/typescript-linux-x64`
  on the CI runner) and has no install script, so `npm ci --ignore-scripts` installs it. No image runs `tsc`:
  the web image builds with Vite, the API with esbuild.
- No `typescript-6` alias. TypeScript 7's main export is only `version`/`versionMajorMinor`; its new API sits
  under `typescript/unstable/*`. Nothing in ChatForge's build or tests loads TypeScript's JavaScript API:
  Vite, esbuild, tsx, drizzle-kit, `@vitejs/plugin-react` (Babel) and Tailwind (jiti) strip types themselves,
  and Vitest needs `typescript` only for its typecheck mode, which ChatForge does not use. chat-converter
  needed the alias for Astro's checker alone.
- `apps/api/tsconfig.json` drops `outDir`. The API is type-checked with `noEmit` and bundled by esbuild, so
  the option did not affect any output. TypeScript 7 takes the tsconfig's own directory as the default
  `rootDir`, and with `outDir` set it rejected the `paths` targets in `packages/` (TS6059, four errors).
  None of the options TypeScript 7 removed (`baseUrl`, `moduleResolution: node10`, `target: ES5`, …) appear
  in the tsconfigs.
**Consequences:** Contributors and the image builds need Node 26. A tool added later that drives TypeScript's
JavaScript API gets its own `typescript-6` alias (`npm:typescript@^6.0.3`), the way chat-converter's
ADR-0011 runs Astro's checker.
**Status:** Accepted.

## ADR-0033 — The web app in chat-converter's design language (2026-11-09) · Accepted

**Context:** The owner asked for a complete redesign of ChatForge in the design language of chat-converter: its
app frame (chat-converter ADR-0010: a top bar over panes laid out by container queries, opaque menus that become
bottom sheets on phones, SVG icons) on the house design system, `@robyrew/ui` through `@robyrew/web-config`
(Obsidian tokens, glass only for the floating layer, the Apple control set). The web app used hard-coded Tailwind
zinc/sky classes, emoji icons and fixed-position overlays, and hosted `<chat-converter-app>` at v0.1.1, from before
the converter's own redesign.
**Decision:**
- `@chatforge/web` depends on `@robyrew/web-config` (git tag v0.2.0), as bibletype and powerpoint-extractor do, and
  `styles.css` imports its `theme.css` (the ui tokens and controls in the components layer, republished as Tailwind
  theme names). npm installs Astro 7 as that package's peer, as a dev dependency; the web image builds with Vite.
- The chat-converter pin is v0.3.0, the release with its app-frame UI. The element reads the house tokens, so the
  converter page and the rest of ChatForge share one palette. Icons come from `@robyrew/chat-converter/ui/icons`;
  `src/ui/Icon.tsx` adds ChatForge-only paths drawn on the same grid.
- Shared pieces in `src/ui/`: `Sheet` (a modal `<dialog>`: a popover at an anchor or pointer, a centred panel, a
  bottom sheet below 640 px) with `Menu`; `Segmented` (`.rw-seg`), `Switch` (`.rw-switch`), `IconButton`,
  `PageHead`, `Notice`, `Banner`, `Loading`; and `kit.tsx`, formerly `features/admin/ui.tsx` (class names for the
  house controls, `Card`, `ErrorText`, `useAction`).
- Shell: a sticky glass header (brand, the sections the account can open, Auto · Light · Dark, the account menu; a
  menu button below 760 px, avatar-only account between 760 and 1023 px) that measures itself into `--site-head`,
  and a footer. The converter page follows chat-converter's site: a hero over the element's start screen, hidden
  once an export is open, when the element's frame fills the screen. Save to Vault is a section in the element's
  export pane.
- Chat is an app frame: a list pane (Chats · Contacts · Vault) beside the open conversation; container queries on the
  frame's width show one pane at a time below 760 px, with a back button. Conversations get day separators, bubbles
  grouped within five minutes, sender names in groups, a ⋯ button that opens the message menu (beside right-click
  and long-press), a composer that grows with its text, and a drop veil. List rows show the last message and its
  time; a custom status moves to an emoji beside the name. New chat, group members, key verification, the message
  menu and the account menu are sheets. Opening another conversation clears a pending reply.
- Settings, Admin, Dashboard and Account use page heads, `.rw-card` cards, segmented controls and switches.
- Theme: the house bootstrap (`@robyrew/web-config/theme-bootstrap`) stamps `data-theme` before the first paint. The
  package's README inlines it; ChatForge's CSP (`script-src 'self'`) refuses inline scripts, so `vite.config.ts`
  serves the same string as `assets/theme-bootstrap-<hash>.js`, loaded first in `<head>`. The element turns light
  under `data-theme="light"`, so it follows the switch.
- Dark theme without a blue cast (owner's call, 2026-11-09): ChatForge declares neutral greys for the house surface,
  ink, hairline and glass tokens, and neutral fills for selection, own bubbles and the page glow; the accent stays
  for buttons, links, focus rings and switches. The light theme is the house light palette.
- The element's stylesheet is unlayered, so ChatForge's overrides of it (`--cc-app-h`, the edge-to-edge phone frame,
  `--cc-mine` in the dark theme, the Save to Vault button's font) are unlayered too and out-specify its rules.
**Consequences:** The chat client, the API and the crypto are unchanged. The house dark palette in `@robyrew/ui`,
and so on chat-converter.robyrew.com, is still the blue-tinted Obsidian; ChatForge's neutral dark lives in its own
`styles.css`. `--cc-mine` is internal to the element, so a rename there would bring back accent-tinted own bubbles
in the converter preview.
**Status:** Accepted. The shell, chat layout and theme switch were replaced by ADR-0050.
**Amended 2026-11-11:** `@robyrew/web-config` is pinned at v0.3.1, which pins `@robyrew/ui` v0.3.3, whose dark
palette is the neutral greys ChatForge had declared (ui `935edcc`). `styles.css` no longer re-declares the house
tokens; its dark block keeps `--cf-mine` and `--cf-glow`, ChatForge's own fills that would otherwise mix in the
accent. With ui 0.3.3 the glass material is neutral in the light theme too, since its light blocks never set the
material. Re-locking needed the old `@robyrew/ui` entry removed from `package-lock.json` first: npm kept the v0.3.2
checkout as satisfying web-config's new `#v0.3.3` spec and installed web-config once more under `apps/web`.
**Amended again 2026-11-11 (ui 0.4.0, Vite 8):** `@robyrew/web-config` v0.4.0 (`@robyrew/ui` v0.4.0, also a direct
dependency of `@chatforge/web`, which now imports `@robyrew/ui/theme.js`), `@robyrew/chat-converter` v0.3.1, Vite 8
with `@vitejs/plugin-react` 6 (amends ADR-0002's toolchain: Vite 8 bundles with Rolldown, so Rollup left the lockfile).
- The theme store in `lib/theme.ts` is the house runtime: `initThemeControls()` binds the header's
  `data-rw-theme-set="system|light|dark"` buttons (the old id `auto` is `system`), React follows its
  `rw:themechange` event, and the pre-paint bootstrap is still served as a hashed file (CSP `script-src 'self'`).
- Production on the `3f92cce` images showed a dark header bar on light pages: the light-theme `--t-alpha: .86` on
  `.cf-bar`/`.cf-drop` kept the old smoked glass, which ui 0.4.0 replaces with a frosted light glass. The override is
  removed; header control fills mix `--cf-glass-tint` (the rim colour in the dark theme, half-strength `--g-ink` in
  the light one) because white `--rim-rgb` disappears on white glass.
- `--cf-primary` and the `.rw-btn--primary` override are removed: ui 0.4.0 labels accent fills with `--on-accent`
  (dark ink in the dark theme). `.cf-send` and the active settings tile use `--accent` + `--on-accent`, and the
  element's `--cc-primary` / `--cc-on-primary` map to the same pair, as chat-converter.robyrew.com maps them.

## ADR-0034 — Catch-up from the cursor, an outbox, one local database per account; no server-side conversion (2026-11-12) · Accepted

**Context:** A review of the chat client on 2026-11-12 found four problems.
- **History.** On start the client fetched the newest 100 messages and skipped those at or below its cursor,
  so a device away for more than 100 messages never fetched the rows in between; the run also stopped at
  the first message it could not decrypt. A WebSocket reconnect re-sent `sub` and fetched nothing. Groups
  hit the stop on a member's first load: the commits sent before they joined are in their stream and can
  never decrypt for them.
- **Sending.** `wsSend` dropped any frame while the socket was not open. A message typed during a reconnect
  stayed "Sending"; a group commit sent then was lost, leaving the committer an epoch ahead of everyone
  else. The gateway also handles each frame in its own async task, so two frames sent back to back could be
  stored in either order.
- **Local storage.** Every account signed in on a browser shared one IndexedDB database, `chatforge-chat`:
  decrypted messages, MLS group state and KeyPackage private halves. A second account's worker tried the
  first one's bundles, and signing out left all of it on disk.
- **`POST /api/convert`.** Every signed-in user held `convert:server`, no web code called the route, its
  on/off flag lived in the in-memory dev store seeded `true` (the admin console's flags could not turn it
  off), and it decoded up to 32 MB of base64 into an API capped at 112 MB of heap. The README still offered
  it as the opt-in path for large files.

**Decision:**
- **Catch-up from the cursor.** `GET /api/chat/conversations/:id/messages` takes `afterSeq` (the oldest
  messages after it, oldest first); `afterSeq`, `beforeSeq` and `limit` must be integers, and `limit` is
  clamped to 1..200. The client pages forward from its cursor on start, after every WebSocket (re)connect,
  and when a live frame's `seq` is not cursor + 1. Each conversation's ingest runs on one promise chain, so
  live frames and catch-ups never interleave.
- **A failed decrypt no longer stops the run.** The cursor still advances only on success. A message that
  fails is passed over once a later message decrypts (it was not needed for that one: a pre-join commit, a
  frame stored twice) and retried by the next catch-up while nothing after it decrypts (a commit this
  device could not apply yet). Pending Welcomes are re-checked once per run, not once per failure.
- **An outbox.** Every encrypted frame — message, reaction, commit — is written to an IndexedDB `outbox`
  store before sending and stays until the server's `delivered`. One frame is on the wire at a time, which
  keeps the stored order equal to the encryption order without changing the gateway. Before anything is
  sent on a new socket, the catch-up settles frames already on the server by matching the account's own
  messages against the outbox ciphertext instead of resending them (no server-side idempotency key). A
  frame stored after that read, or sent by a second tab too, can still be stored twice; receivers pass over
  the second copy. A frame with no `delivered` after 15 s gets the same check, then is sent again; a 403 or
  404 on the check (the account left the conversation) drops it, and so does leaving a group. The queue is
  replayed in enqueue order after a reload. Messages and reactions give up after 5 sends: a message stays as **Not sent** with Retry
  (encrypted afresh, under a new client id) and Delete; a reaction is dropped. Commits are retried without a
  limit. An add commit is queued as soon as the worker returns it, before the Welcome is relayed (relayed
  with up to three attempts), so frames encrypted after it queue behind it and a failed relay leaves out
  only the new member. Removing a group member waits up to 20 s for its commit to be stored before the
  roster changes (ADR-0027's order); on timeout the commit stays queued and the removal reports it, and a
  repeat while a commit is still queued is refused. Queued messages come back as pending bubbles after a
  reload.
- **One database per account**, `chatforge-chat:<userId>`, selected in both realms (`setChatDbUser`; the
  worker in `init`). On an account's first start its records move out of the shared database: the
  conversations the server lists for it, plus any conversation holding a message it sent. KeyPackage
  bundles are copied — no owner is readable outside MLS, and another account's bundle cannot open this
  account's Welcomes. The shared database is deleted once no conversation records remain in it. On each
  start, a browser holding no bundles while the server lists KeyPackages for the account withdraws those
  and publishes a fresh set (bundles lost with the shared database, or a failed withdrawal at sign-out).
  Connections close on `versionchange`, and a realm that saw its database deleted does not reopen it.
- **Sign-out can delete this browser's chat data.** Opt-in, off by default, in a sign-out sheet: the MLS
  state exists only on the device, so deleting it leaves the account's existing chats unreadable there.
  Deleting also withdraws the account's unclaimed KeyPackages (`DELETE /api/chat/keypackages`), since their
  private halves go with it, and removes the account's records and every bundle from the shared database.
  The vault's device keystore is left alone; items saved with it would be lost.
- **A new conversation appears for its other member without a reload.** Creating a DM sends no
  `conversation` frame; a `message` frame for a conversation missing from the list now refreshes it.
- **The server-side sandbox is removed.** Supersedes the opt-in sandbox of ADR-0001 and ADR-0011 and the
  API half of ADR-0031: `modules/convert.ts`, its route, the `convert:server` permission (stored roles and
  grants naming it are filtered by `isPermission`), the dev store's feature flags, and the API's
  `@robyrew/chat-converter` dependency. `bump-chat-converter.yml` moves two pins.

**Consequences:** No database migration. A frame's ciphertext is fixed when it is encrypted, so a message
queued across several epochs can fail to decrypt for others; Retry re-encrypts only messages that gave up.
Server errors still carry no `clientId`, so a refused send is detected by its missing `delivered`. One
browser per account remains the model: every browser publishes its KeyPackages as device `web`, and a
withdrawal removes those of every browser of the account (each republishes on its next start). A tab still
running the build before ADR-0034 keeps the shared database open; it is deleted once that tab closes, and
what that tab wrote after the migration is not carried over.
**Status:** Accepted. API tests cover `afterSeq` paging, the limit clamp, malformed parameters, KeyPackage
withdrawal and the removed route. `apps/web` has no test suite, so the catch-up, the outbox, the migration
and the sign-out deletion have no automated tests in this repository.

## ADR-0035 — The converter bump takes only a tag whose commit passed chat-converter's tests (2026-11-13) · Accepted

**Amends** the bump workflow of ADR-0031.
**Context:** `bump-chat-converter.yml` moved the pins to the newest `vX.Y.Z` tag and then ran ChatForge's own
checks, which exercise little of the converter: its importer and exporter tests live in chat-converter (ADR-0031),
and until 2026-11-13 chat-converter's CI ran none of them, because its workflow only built the site image. A tag on
a commit that broke an importer could reach ChatForge's `main` on the next daily run. Since `7fded54`,
chat-converter's `build-image.yml` runs a job named `test` (type check and vitest) on pushes to `main` and on `v*`
tag pushes, and builds its image only after that job passes (chat-converter ADR-0013).
**Decision:**
- Before the pins move, the job runs `infra/ci/converter-tests-passed.sh <tag>`. It resolves the tag to its commit
  with `git ls-remote` (the peeled `^{}` line of an annotated tag) and reads that commit's `test` check runs from
  the GitHub API. Each workflow run is one check suite, and a re-run adds its attempt to the same suite; only the
  newest attempt in a suite counts, so a re-run replaces a failed attempt. The tag is accepted when no newest
  attempt is still queued or running, at least one concluded `success`, and none concluded anything else:
  `cancelled`, `skipped`, `neutral`, `stale` and `action_required` (a run waiting for approval) carry no verdict,
  and every other conclusion, `failure` and `timed_out` included, refuses the tag. Before any run exists, or while
  one is queued or running, the script polls every 20 s for up to 10 minutes, so a dispatch right after tagging
  waits for the tag's own run.
- After re-locking, the job requires `package-lock.json` to resolve `@robyrew/chat-converter` to that commit. npm
  resolves the tag again: a tag moved in between, or a lockfile npm left on the previous commit, would otherwise
  install a commit the check never looked at.
- A refused tag fails the run, with the URLs of the check runs it found in the log, and moves nothing. The next
  daily run tries again; no older tag is taken instead.
- `GH_TOKEN` is the job's `GITHUB_TOKEN`, with the workflow's permissions unchanged: the check runs of a public
  repository need no permission (an anonymous request for them answered 200 on 2026-11-13).
- The bump commit's message names the commit the pin resolves to.

**Consequences:** ChatForge depends on chat-converter's job name `test`; if it is renamed there, every bump fails
with "no 'test' run that passed or failed". Tags v0.1.0–v0.3.1 predate the job and have no run, so the bump would
refuse them; ChatForge already pins v0.3.1.
**Status:** Accepted.

## ADR-0036 — The handle is the Logto username, chosen at RobyRew ID (2026-11-17) · Accepted

**Amends** the account work recorded under "Account: profile + unique username" (handles chosen in
ChatForge's own settings).
**Context:** each RobyRew app kept its own handle: ChatForge `[a-z0-9_]{3,20}` with free renames and no
memory of old names, MapSwitch `[a-z0-9_-]{3,30}` with aliases, and a new archive app read Logto's
username. One person could be `@robyrew` in one app and `@robyrew2` in another (production on
2026-11-17 had exactly that), and nothing stopped someone else from taking a handle an app had just
released.
**Decision:**
- The handle is the Logto `username`; RobyRew ID (`id.robyrew.com`, repo RobyRew/robyrew-id) is the
  only place it is chosen or changed (rule `^[a-z_][a-z0-9_]{2,19}$`, reserved words, 30-day
  cooldown, old handles reserved for their owner). The rule comes from the published package
  `@robyrew/astro-logto/handle`, not a copy.
- ChatForge copies it into `user.username`: from the fresh ID token in the sign-in callback, and from
  the signed `User.Data.Updated` webhook (`/api/hooks/logto`, `@robyrew/astro-logto/webhook`). A
  Logto username that breaks the rule is stored as null.
- `POST /api/me/profile` no longer accepts a handle; Settings shows it read-only with a link to
  RobyRew ID.
- A row that still holds an incoming handle is cleared in the same transaction (Logto has already
  given the name to someone else); both users get a `profile` frame.

**Consequences:** handles change only through Logto, so ChatForge's copy can lag when a webhook is
missed (Logto retries a 5xx three times); the next sign-in corrects it. ChatForge's avatars stay its
own private Garage objects; the Logto `picture` is not used here. Deploying this needs the existing
handles reconciled with Logto first (RobyRew ID's migration report): on 2026-11-17 two rows here held
`robyrew` and `robyrew2` the other way round from Logto.
**Status:** Accepted.

## ADR-0037 — Messaging core: edits, pins, forwards, mentions, receipt positions, local search (2026-11-26) · Accepted

**Context:** the owner asked for ChatForge to have the features of Telegram, WhatsApp, Signal and Discord. The
messaging basics those apps share were missing: editing, formatting, forwarding, pinning, starring, search,
@mentions, unread counts, delivery receipts, drafts and reactions beyond six emoji. There was also no way to run
the app locally with several accounts, and no test ran the Drizzle repository against SQL.
**Decision:**
- **A local dev server on PGlite** (`src/dev/devServer.ts`, `npm run dev:local -w @chatforge/api`): the real API
  and gateway on Postgres compiled to WASM with every migration applied, seeded people and a dev sign-in. PGlite is
  a dev dependency and the file is not an esbuild entry. `setDb()` lets tests run the Drizzle repository on it
  (`test/repo.pglite.test.ts`); the first such test found that `createDm` returned a *group* two people shared
  instead of their DM. It now matches DMs only, in both repositories.
- **New payload types inside the ciphertext**: `edit` and `pin` control frames, and `fwd` / `mentions` on content.
  Only the original sender's edit is applied (receivers compare the edit's sender with the message's), earlier
  versions are kept on the device (up to 20) and shown in Message info; the sender may edit for 24 hours (as in
  Signal), enforced in the sender's client. Unknown `t` values parse as `unknown` and are ignored instead of being
  shown as JSON. Malformed control frames change nothing.
- **Pins** are sent to everyone and kept per device (`convState` store, IndexedDB v2), with a timeline notice at the
  pin frame's own `seq`. Someone who joins a group later does not see pins made before they joined.
- **Forwarding** re-encrypts the text for each target and uploads the attachment's ciphertext again, unchanged,
  scoped to the target conversation (a blob is readable only by members of the conversation it was uploaded to).
  The key and IV are reused: the plaintext is identical, so nothing new is encrypted under them. The original
  author is not carried, as in WhatsApp.
- **Receipts as positions** (migration `0014`): `chat_members.receipt_seq` and `delivered_seq` beside
  `last_read_seq`. A `recv` frame (sent half a second after decrypting, highest seq per conversation) moves
  delivery; a `read` frame moves the private position and, unless `quiet`, the shared one. All three only grow.
  `quiet` exists for a "read receipts off" setting; the account's own tabs always receive its `read` frames.
- **`listConversations` in three queries** (it ran two per conversation) and returns `lastSeq`, `lastMessageAt`,
  `createdAt` and every other member's receipt positions, ordered by activity.
- **Unread counts and search are local**, computed from the decrypted cache (the server's `lastSeq` counts control
  frames too). Formatting is parsed at render time into React elements (`lib/markdown.ts`), never HTML; links are
  http(s) only, with `rel="noopener noreferrer nofollow"`.
- **Stars and drafts stay on the device**; the emoji picker is a curated set in the bundle (no data download, no
  third-party CDN).
- `apps/web` gains a Vitest suite for its pure modules.

**Consequences:** the server learns how far each member has received, in addition to how far they read; the
"what the server can see" table says so. Edits and pins are invisible to the server (another ciphertext row).
Pins, stars and edit history do not follow an account to another browser, consistent with one browser per account
(ADR-0034). The timeline is ordered by `seq` instead of the sender's clock.
**Status:** Accepted.

## ADR-0038 — Media and cards: voice notes, photo/video previews, view once, polls, locations, contacts (2026-11-26) · Accepted

**Context:** after ADR-0037, the media features shared by WhatsApp, Telegram and Signal were still missing: voice
notes, inline video and audio, a photo viewer and shared-media gallery, compressed photos with previews, view-once
media, polls, location (static and live) and contact cards.
**Decision:**
- **Everything describing an attachment stays inside the payload**: pixel size, length, a blurred JPEG preview of at
  most 12 KB, a voice note's flag and 48-bar waveform. `sanitizeAttachment` keeps only what checks out (a preview
  must be a `data:image/jpeg|png|webp;base64` URL; numbers are bounded; names lose path separators), since it comes
  from a peer.
- **Photos are scaled to 2560 px / JPEG 0.86 in the browser** unless sent as a file (WhatsApp's and Telegram's
  default). GIFs and small photos are left alone.
- **Voice notes** use `MediaRecorder` with the first supported of Opus/WebM, Opus/Ogg and AAC/MP4 at 32 kbit/s, stop
  by themselves after 15 minutes, and play one at a time.
- **View once** (`once` on a file): the receiver's viewer has no save or navigation; closing it removes the key from
  the stored message and the decrypted copy from the page, and sends `viewed`. The sender's own copy is not shown to
  the sender. It is an app promise against casual re-opening, not protection from screenshots, and the docs say so.
- **Polls** (2–12 answers, multiple choice or a quiz with one right answer) and votes are encrypted; a vote replaces
  the voter's earlier one, a quiz takes the first only, and only the author's `pollclose` closes a poll.
- **Locations** are read by the browser and sent encrypted; no map tiles load (a tile request would tell the tile
  provider where the person is), and tapping the card opens OpenStreetMap. Live locations update from the sharer's
  page (watchPosition, at most every 15 s) until the chosen time or Stop; only the original sender's updates apply.
- **Contact cards** carry a handle and a name; Message opens or starts a chat, Save adds a contact.
- **Forwarding** skips polls, view-once media and live locations, as WhatsApp does.
- **Production headers**: `Permissions-Policy` had `microphone=(), camera=(), geolocation=()`, which would have
  blocked voice notes and location sharing outright; it now allows them (and screen capture, for calls) for the
  app's own origin. The CSP had no `media-src`, so decrypted `blob:` audio and video would have been refused under
  `default-src 'self'`; it now has `media-src 'self' blob:`.

**Consequences:** no server or schema change. The pane used for local testing blocks microphone and geolocation, so
recording and location sharing were exercised only up to their permission errors there; their pure parts
(waveform downsampling, payload parsing) have unit tests.
**Status:** Accepted.

## ADR-0039 — Chat management and privacy: settings, disappearing messages, blocks, requests, reports (2026-11-26) · Accepted

**Context:** the management and safety features WhatsApp, Signal and Telegram share were missing: mute, archive,
pinned chats, mark unread, chat filters, disappearing messages, blocking, message requests, privacy settings and
reporting to moderators.
**Decision:**
- **Per-member settings on `chat_members`** (migration `0015`: `muted_until`, `archived_at`, `pinned_at`,
  `marked_unread`, `accepted`), changed through `PATCH /api/chat/conversations/:id/settings`. Server-side so they
  follow the account across devices. At most 5 pinned chats (409 beyond). Reading clears "marked unread". Muting
  "for good" stores 9999-01-01. Archived chats stay archived when a message arrives (Telegram's behaviour).
- **Disappearing messages are enforced by the server**: `chat_conversations.message_ttl` (30 s – 1 year; the UI
  offers 5 min, 1 h, 8 h, 1 day, 1 week, 4 weeks), `chat_messages.expires_at` set when stored, and a sweeper
  (`chat/expiry.ts`, every minute; 15 s on the dev server) that blanks expired rows like a delete for everyone,
  reclaims their blobs and sends `deleted` to the members. The expiry rides on `message` and `delivered` frames, so
  clients drop their decrypted copy on time and at start. A client-only timer would leave the ciphertext on the
  server forever; this one does not. The change itself is announced with an encrypted `timer` control frame
  (a timeline notice). In a DM either person sets it; in a group the owner.
- **Blocking (`chat_blocks`) is one-directional and silent.** In a DM the blocked person's messages are stored and
  acknowledged (one tick, as in WhatsApp) but not relayed to the blocker, and `listMessages` leaves them out for
  the blocker (`viewerId`). Messages sent while blocked are not delivered after an unblock either: the blocker's
  cursor has passed them. The blocked person stops getting the blocker's presence (a plain "offline" is pushed at
  once), profile frames, typing and receipts, and cannot add the blocker to a group. Groups are otherwise
  unaffected. Blocking by raw id is limited to people one shares a conversation with or saved.
- **Message requests**: a DM opened by someone the recipient has not saved and shares no group with is created
  with `accepted = false` on the recipient's row. Until they accept (or reply, which accepts) the gateway sends none
  of their typing, receipts or presence, and `conversationPeers` leaves the request out of where their presence and
  profile flow. Accepting notifies both sides and the client re-sends the positions held back. The client lists
  requests separately with Accept / Block / Delete.
- **Privacy settings on `user`** (`presence_visibility` everyone/contacts/nobody, `group_add_policy`
  everyone/contacts, `read_receipts`, `typing_indicators`), enforced by the gateway and routes; "contacts" means
  people the user saved. Hidden presence answers `sub` with offline and no last seen. Read receipts off is enforced
  server-side as a quiet read whatever the client sends; the per-device localStorage switch of ADR-0037 is removed.
- **Reports (`chat_reports`)** carry the reason, optional text and up to 20 messages the reporter's device decrypted
  and chose to attach, plus an optional block. New permission `reports:review` (admins, moderators); the admin
  console's Reports tab resolves or dismisses, audited as `report:resolved|dismissed`. Suspending the account stays
  in Users.
- **Client**: filter chips (All, Unread, Personal, Groups), an Archived entry and a Message requests entry, row
  menus (pin, mute 8 h / 1 week / always, mark read/unread, archive, clear chat locally, delete chat = clear +
  archive), a chat ⋯ menu with disappearing messages, block and report, request and blocked banners, and Settings →
  Privacy with the controls and the blocked list.

**Consequences:** the server learns more metadata: each member's settings, who blocked whom, privacy choices, the
timer and expiry times, and any messages a reporter attaches. The "what the server can see" table lists each. A DM
from a stranger shares no receipts or presence until answered; tests that relied on immediate presence in a fresh
DM now accept it first.
**Status:** Accepted.

## ADR-0040 — Groups and channels: admins, info, permissions, invite links (2026-11-26) · Accepted

**Amends** ADR-0027 (one owner who alone adds and removes).
**Context:** groups had one owner and nothing else: no admins, no description or picture, no way to restrict who
posts, no channels, no invite links. Telegram, WhatsApp, Signal and Discord all have these.
**Decision:**
- **Roles** (migration `0016`): `chat_members.role` = owner (exactly one, backfilled from `created_by`), admin or
  member. The owner promotes/demotes admins and transfers ownership (`created_by` follows, so older code paths
  agree); owner and admins add people and remove plain members; only the owner removes admins; the owner cannot
  leave without handing over. Enforced in both repositories.
- **Group info**: `description`, `image` (only an uploaded avatar URL, `/api/blobs/<uuid>`, so members' browsers never
  fetch an arbitrary URL), title. `only_admins_edit` (default on) decides who may change them.
- **Announcement mode** (`only_admins_send`) and **channels** (`broadcast`, always only-admins-send). The gateway
  refuses a non-admin's `send` unless it carries `control: true` (reactions, votes, edits, pins, receipts' kin);
  clients mark every non-message frame that way. Since the flag is the client's word, receiving clients also drop
  content payloads from plain members in such groups.
- **Invite links** (`chat_invites`, one active link per group, 128 random bits as 22 base64url characters; a new
  link revokes the old) and **join requests** (`chat_join_requests`). A link never adds anyone by itself: MLS needs a
  member to commit the add, so any admin's client turns a request into membership — automatically on its next list
  refresh when the group does not require approval (`join_approval`), or when an admin approves. The roster add
  goes first and acts as the lock between two admins processing the same request. The add route takes a `userId`
  only when that person has a pending request, and then skips their group-add policy (joining was their choice).
  A joiner sees what is sent after they join, not earlier history (MLS forward secrecy).
- **Groups may start empty** (fill them by link) and hold up to 200 members (was 50).
- **Timeline events**: an encrypted `event` control frame from whoever made the change (add, join, remove, leave,
  promote, demote, owner, title, info, perm). Leaving sends it first and waits up to 5 s for it to be stored.
- **@all**: an admin's `@all` puts `*` in `mentions`; receivers treat it as mentioning them only when the sender is an
  admin.
- **Disappearing-message timers** in groups: any admin (was the owner).

**Consequences:** someone joining by link with approval off waits until an admin's client is online. Group metadata
(roles, info, permissions, codes, requests) is server-visible; the "what the server can see" table lists it.
**Status:** Accepted.

## ADR-0041 — Calls: WebRTC with MLS-exporter-sealed signaling, configured ICE only (2026-11-26) · Accepted

**Context:** voice and video calls are the largest feature gap against all four reference apps.
**Decision:**
- **1:1 calls over WebRTC** (`lib/calls.ts`): DTLS-SRTP media peer to peer; an audio call still offers to receive
  video, so either side can turn a camera on (renegotiated, the caller's offer wins a glare); screen sharing
  replaces the video track; mute, camera off, a 45 s ring timeout, a 12 s grace for a dropped connection, busy when
  already in a call, "answered on another tab" stops the other tabs ringing.
- **Signaling sealed with the MLS exporter** (`MlsProvider.exportSecret`, RFC 9420 §8.5): the worker derives an
  AES-256-GCM key per epoch (label `chatforge-signal-v1`, AAD = conversation id and epoch) and seals/opens there, so
  no key reaches the main thread and the message ratchet is untouched (MLS application messages would have to be
  stored and ordered). The sealed SDP carries the DTLS fingerprints, which is what stops the server from sitting in
  the middle of the media. Both sides must be in the same epoch (a pending commit fails the call setup).
- **Relay, not storage**: a new `signal` client/server frame, relayed to the target member's connections (and the
  sender's other tabs when addressed to themselves), capped at 64 KB, never written to the database; dropped for a
  non-member target, a block, or an unanswered message request.
- **ICE servers only from configuration** (`GET /api/chat/ice`; `STUN_URLS`, `TURN_URLS`, `TURN_SECRET`): none by
  default rather than a public STUN server, which would learn every caller's address. coturn REST credentials,
  12 h. Forwarded in both compose files.
- **History**: the caller sends an encrypted `call` content message when a call ends; ringing cancelled before an
  answer is recorded as missed.
- **Chat runs on every page** while signed in (`ChatRuntime` in the shell), so calls ring and messages arrive outside
  the Chat page; the call overlay lives there too and can be minimised to a bar.
- **Testing without devices**: `localStorage['chatforge:fakeMedia'] = '1'` swaps in a canvas camera and a tone, so two
  tabs can exercise a real call (this is how calls were exercised for this change).

**Consequences:** without a TURN server, calls between most separate networks will not connect; deploying coturn
is an infrastructure task outside this repository (relay since ADR-0046: Cloudflare). Group calls are not implemented (a mesh would not scale on the
2 GB VPS; an SFU is a separate decision).
**Status:** Accepted.

## ADR-0042 — Platform: Saved messages, live-chat export, encrypted backups, Web Push, PWA, profile links (2026-11-26) · Accepted

**Context:** what remained of the reference apps' everyday features: a chat with yourself, getting a chat out,
keeping chats when changing browser (group state exists only on the device), notifications while the app is
closed, installing it, and sharing a link to yourself.
**Decision:**
- **Saved messages**: conversation kind `self`, one member, one-member MLS group; notes are stored locally as they
  are sent (a sender cannot decrypt its own MLS messages).
- **Export**: the decrypted chat mapped to chat-converter's canonical model (`toCanonical`, validated against its
  `ConversationSchema` in a test) and written by its exporters, or saved to the Vault; attachments listed, not
  included; the engine imported dynamically.
- **Backups**: a passphrase-sealed file (PBKDF2-SHA256 600k, AES-256-GCM, AAD `chatforge-backup:<userId>`) of every
  store but the outbox; restore replaces the account's data in one IndexedDB transaction. Never uploaded. The UI says
  that only one browser may keep using restored keys.
- **Web Push without a library**: RFC 8291 `aes128gcm` and RFC 8292 VAPID on node:crypto (`push/webpush.ts`),
  reproducing RFC 8291's Appendix A byte for byte. Content-free payloads (`msg`/`call` + conversation id); sent only to
  members with no connection, never for control frames, muted chats, blocks or unanswered requests; message pushes
  throttled per person and conversation (30 s); 404/410 subscriptions deleted. Endpoints restricted to known push
  services (the API fetches them: no SSRF to arbitrary URLs). `push_subscriptions` table (migration `0017`). A call
  offer carries `ring`; the caller repeats it every 4 s until the callee's device rings. `VAPID_*` env, off when unset.
- **PWA**: manifest, PNG icons rendered from the favicon, apple-touch icon, app badge; a service worker for push
  only (no caching, so a deploy is never masked by a stale shell). nginx serves `/sw.js` and the manifest with
  `no-cache` (the `.js` rule would have cached the worker as immutable for a year).
- **Profile links**: `/u/<handle>` and `GET /api/chat/users/:handle` (public profile fields, never the email, active
  accounts only).

**Consequences:** the push services learn when notifications are sent to a browser (not what); the "what the server
can see" table lists it. Push needs VAPID keys configured in production to do anything.
**Status:** Accepted.

## ADR-0043 — Organising and sending: folders, slow mode, silent and scheduled sends, stickers, reply threads (2026-11-26) · Accepted

**Context:** after ADR-0042 the reference apps still had ways to organise a long chat list (Telegram's folders,
WhatsApp's lists), to pace a busy group (Telegram's and Discord's slow mode), to send quietly or later (Telegram), to
send stickers (all four), and to follow one conversation inside a group (Discord's and Slack's threads). Calls stay
as ADR-0041 left them (the TURN relay is parked: the hosting provider's firewall blocks its ports).
**Decision:**
- **Chat folders**: one validated document per user (`user.chat_folders` jsonb, at most 10, migration `0018`) of names,
  an optional emoji, chat types (people I saved, others, groups, channels), "leave out" rules (muted, read, archived)
  and chats always or never in it — nothing the server does not already know. `GET`/`PUT /api/chat/folders` replace the
  list whole; a `folders` frame tells the user's other connections to refetch. Message requests never enter a folder
  through a rule. The client shows them as tabs after the built-in filters.
- **Slow mode**: `chat_conversations.slow_mode_sec` (an allowed interval, admins set it; admins are exempt) and
  `chat_members.last_sent_at`. The gateway measures from a member's previous message (control frames do not count)
  and answers a send that comes too early with a new `refused` frame (`reason: 'slow_mode'`, `retryAfter` ms) instead
  of storing it. The client holds that frame and everything queued after it for the same conversation, then sends it
  again; other conversations keep sending. The composer counts down from the member's newest message so a refusal is
  rare. Announcement mode now answers with `refused` (`admins_only`) too, which fails that one message at once.
- **Send without sound**: `silent` on the send frame (the server marks the recipients' push `s: 1`, which the service
  worker shows without sound) and inside the payload (the receiving page's notification is silent, unless it mentions
  them).
- **Send later**: held on the sender's device (`scheduled` IndexedDB store, plaintext there until due) and encrypted
  when it is sent. A server-held ciphertext was rejected: MLS keeps only a short window of past keys (ts-mls retains 4
  epochs and 10 skipped generations), so a message encrypted now would stop decrypting once the sender sent about ten
  more. Consequence: it goes from that browser — the next time ChatForge is open there if it is not open at the time —
  and the UI says so. One tab claims a due message in a single IndexedDB transaction, so it is sent once.
- **Stickers**: an image attachment with `sticker` in the payload, shown large without a bubble. My collection is
  kept on the device (`stickers` store, data URLs so backups stay JSON), normalised to 512 px WebP or PNG with
  transparency (small animated GIF/WebP kept as they are), filled from a picture or from any sticker received
  ("Add to stickers"). Nothing about the collection reaches the server; each send is encrypted for its conversation.
- **Reply threads**: built from the `replyTo` every reply already carries — replies to replies belong to the first
  message's thread. The first message shows "N replies"; the thread opens in a sheet with a field that answers its
  newest message. No protocol change.
- **Outdated tabs**: IndexedDB moved to version 3. A tab still on an older build closes its connection when a newer
  one upgrades the database and now says to reload, instead of every read failing silently.

**Consequences:** the server learns which chats a user groups together (it already knew the chats) and when a message
was sent silently. Scheduled messages are not sent while no tab of that browser is open.
**Status:** Accepted.

## ADR-0044 — Stories (2026-11-26) · Accepted

**Context:** WhatsApp (Status), Telegram and Signal all have stories: posts that last a day, seen by a chosen audience,
answered privately.
**Decision:**
- **One story conversation per person** (`kind = 'story'`, `createdBy` = owner, `message_ttl` fixed at a day, so the
  existing expiry sweeper deletes posts). Its members are the audience; it is an MLS group like any other, so each post
  is encrypted once for everyone. Only the owner posts (the gateway refuses others with `refused: admins_only`); posts
  never push.
- **Audience**: the owner's client builds it from their story settings (`user.story_settings`, migration `0019`:
  everyone I saved / all but some / only some) and keeps the MLS group in step — adds through the usual KeyPackage +
  Welcome + commit, removals as an MLS commit first. The server lets someone in only when they are connected to the
  owner (they saved the owner, share a group, or have an accepted DM) and neither blocked the other, so saving a
  stranger does not push stories at them.
- **The audience stays apart in ChatForge**: a viewer's summary lists only the owner, with only the owner's receipts;
  viewers are not each other's peers (no presence or profile updates between them); a viewer's read receipt goes to the
  owner only; nobody types in a story.
- **Views** are read receipts on the story conversation (quiet when the viewer turned receipts off, so they are not
  listed). **Replies and reactions** go to the DM with the owner (made if needed), quoting the story (`story` in the
  payload); text stories carry a background index (`bg`).
- The client keeps story conversations out of the chat list, folders, pickers and unread counts (`state.stories`), but
  syncs them like every conversation.

**Consequences:** each viewer's device holds the MLS group's member list, so a modified client could list who else
is in the audience; ChatForge never shows it, and the server does not send it. Posting to an audience of N for the
first time is N MLS adds. A story started in one browser can only be posted to from there (group state is per device),
as with groups.
**Status:** Accepted.

## ADR-0045 — Linked devices (2026-11-26) · Accepted

**Context:** every reference app lets one account use several devices. Here group state lived in one browser per
account (ADR-0034); a second browser published KeyPackages into the same pool, so a new conversation reached only
whichever device's package was claimed, and its start withdrew the first browser's packages.
**Decision:**
- **Each browser is a device** (`chat_devices`, migration `0020`) with its own MLS leaves: credential identity
  `<user id>/<device id>` (the account's first device keeps the bare user id in conversations from before; the server
  flags it `legacy`). A device proves itself with a secret (`x-cf-device: <id>.<secret>`; WebSocket subprotocol
  `cf-device.<id>.<secret>`), stored as a SHA-256 hash. The first device is approved on registration; a later one waits
  until a device already approved enters the 8-digit code it shows (10 minutes, five wrong codes per 10 minutes). A
  stolen session alone cannot add a device that receives anything.
- **Adding a person adds every approved device of theirs** in one commit with one Welcome
  (`MlsProvider.addMembers`), relayed to each device (`mls_welcomes.recipient_device_id`); new conversations also take
  my own other devices. `POST /keypackages/claim-devices` hands out one KeyPackage per approved device (the older single
  package for someone with no devices yet).
- **Only my own devices add my new device** to existing conversations, never other members (so the server cannot
  slip a device in through them): the approving device does it at once, any of my devices repairs a gap at start, and
  a server lock per conversation and device (`chat_device_adds`) keeps two of mine from committing at the same epoch.
- **Messages carry the sending device** (`chat_messages.sender_device_id`, `senderDevice` on the wire): my other devices
  decrypt what I send (a separate leaf) and show it as mine; only this device's own sends are skipped.
- **Removing a device** revokes it on the server (its sockets close with 4401, it can no longer fetch history, publish
  KeyPackages or connect) and my remaining device removes its leaves from every conversation in one commit each
  (`MlsProvider.removeMembers`), which is what stops it decrypting anything new. Removing a person removes all their
  leaves. Signing out with "remove my chats" removes the device too.
- **Safety numbers** cover all of a person's devices (their signature keys, sorted and joined); for a single device the
  number is unchanged, so existing verifications stand.
- A new device starts empty (as in Signal): messages from before it was linked stay on the devices that have them.

**Consequences:** the server knows each account's devices (names from the user agent, when added, last seen) and which
device sent each message. Concurrent commits from different members can still split a group (an existing limit of the
group design: the server does not enforce epoch order). Restoring a backup moves a device to another browser rather
than adding one. Fixed while testing: a send whose `delivered` was lost after the cursor had moved past it was resent
(a resent commit splits the group) — queued frames are now settled from the newest history before any resend, and the
device sync no longer waits on its own commit while holding the conversation's queue.
**Status:** Accepted.

## ADR-0046 — Calls relayed by Cloudflare Realtime TURN, capped at 990 GB a month (2026-12-24) · Accepted

**Context:** ADR-0041 left calls without a reachable relay: coturn runs on the VPS, but the hosting provider's
firewall drops its ports, so two people behind strict NATs could not be connected. Cloudflare relays on ports 80 and
443 too and gives 1,000 GB of egress a month, then bills $0.05 per GB. It has no spending limit, and the owner's rule
is that nothing here may ever be billed.
**Decision:**
- **Cloudflare's TURN and STUN replace `STUN_URLS`/`TURN_URLS`** when `CF_ACCOUNT_ID`, `CF_TURN_KEY_ID`,
  `CF_TURN_KEY_SECRET` and `CF_ANALYTICS_TOKEN` are all set; with any of them missing there is no relay, because a
  relay whose usage cannot be read would have no cap. coturn stays available to a deployment that prefers it.
- **The cap is code** (`apps/api/src/calls/relay.ts`) and a constant, not a setting. `GET /api/chat/ice` reads the
  account's TURN and SFU egress (GraphQL, `callsTurnUsageAdaptiveGroups` + `callsUsageAdaptiveGroups`: they share the free
  1,000 GB) and mints a credential only while
  `used + 0.25 GB/s × (age of the reading + 15 minutes) < 990 GB`. With a fresh reading that stops at 765 GB. The
  fifteen minutes are five for Cloudflare's figures to catch up (two and a half were measured on 2026-12-24; its FAQ
  says 30 seconds) and the ten a credential handed out now can go on for.
- **Every reading asks a different question** (a random name is excluded from the sum): Cloudflare answers a repeated
  usage query from a cache, 0.16 MB for over ten minutes after the figure had passed 14 MB, and ending the range at the
  current second did not get past it. A cached figure would have blinded the cap.
- **The month is the last 31 days (UTC, today included)**, not the calendar month: the day Cloudflare's billing month starts on is
  then irrelevant, since any such month up to today lies inside that window.
- **A credential lives ten minutes and a relayed call renews it** (`renewRelay` in `apps/web/src/lib/calls.ts`): at half
  its life the caller asks for a new one, restarts ICE and marks the offer `renew`, and the other side takes one too.
  Media changes over when the new path is up. Past the cap there is no renewal, so a call still on the relay ends when
  its credential does. A call on a direct path renews nothing.
- **Expiry is the cut-off, not revocation.** The first version handed out four-hour credentials and revoked them at the
  threshold. Cloudflare answered 204, and on 2026-12-24 a revoked credential went on carrying traffic that was counted,
  and opening new connections, for over four minutes; an expired one stopped. Nothing about credentials is stored.
- **Unreadable usage is never taken as zero.** The formula ages the last reading at the worst rate, so with an empty
  month the relay runs on for under an hour without figures; after a restart with none at all it hands out nothing.
- **Past the cap the answer is STUN only** (Cloudflare does not bill STUN): calls still connect where a direct path
  exists. `iceTransportPolicy` stays `all`, so a relay is used only when a direct path fails.
- **The UDP relay is named by its IPv4 address**, looked up for each credential: a browser's handshake packet (1,236
  bytes in TURN framing) does not fit through an IPv6 tunnel limited to 1,280 bytes, such as Tailscale's; ICE's small
  checks pass there and the call hung at "connecting". An answered call now gives up after 30 seconds without a
  connection.
- At most 60 credentials an hour per person: a call takes one, and one more per five minutes on the relay. The browser
  no longer caches the answer.

**Consequences:** Cloudflare sees the addresses, ports and times of people calling (it already fronts the site) and
forwards media it cannot decrypt; no user id is sent to it. The cap rests on two
assumptions: that traffic does not exceed 2 Gbit/s and that Cloudflare's figures are not more than five minutes behind.
Other projects in the same Cloudflare account that use its TURN or SFU count against this cap, but only this
relay is stopped by it.
One person can use up the month's allowance for everyone; that costs nothing, and calls fall back to direct paths.
**Status:** Accepted.

## ADR-0047 — Post-quantum encryption for messages (2026-12-24) · Accepted

**Context:** `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` agrees keys with X25519 alone. Ciphertext recorded today
could be opened by a future quantum computer ("harvest now, decrypt later"). The owner asked for chats that stay sealed
against that. AES, SHA-2 and PBKDF2, which protect attachments, the vault and backups, are not affected at 256 bits.
**Decision:**
- **Suite `MLS_256_XWING_AES256GCM_SHA512_Ed25519`** (ts-mls id 83, `draft-ietf-mls-pq-ciphersuites`): X-Wing, a hybrid of
  X25519 and ML-KEM-768, so a flaw in the younger algorithm alone opens nothing. A suite with ML-DSA signatures was not taken:
  signatures only matter against an attacker with a quantum computer at the time, they are 3 KB each, and changing the
  signature key would void every compared safety number.
- **`packages/crypto` knows two suites and no others.** Existing classical groups go on in theirs; every new group, and every
  KeyPackage published, is post-quantum. A Welcome in another suite than the KeyPackage it answers is refused.
- **`key_packages.cipher_suite`** (migration `0022`, default 1, the classical id): older apps go on claiming classical KeyPackages and
  never receive one they cannot parse.
- **Existing chats move through their old group.** MLS's ReInit proposal is not in ts-mls, and a new group started by
  a plain Welcome would have to trust the server for who is in it. Instead: an *offer* (`pq-offer`, a post-quantum
  KeyPackage signed with the device's present signature key) goes through the classical group; a device holding every
  other device's offer creates the group and sends its Welcome through the classical group too (`pq-group`). The first valid one in `seq` order wins, on
  every device including its maker's. Valid means: every member is in the old group with the same signature key.
  Offers and groups already sent are repeated after a reload, never made anew.
- **Group ids differ** (`<conversation>/pq1`), so a Welcome for one cannot pass for the other.
- **The old group is kept for 30 days** for messages encrypted before the move and stored after it, read only from people who are still in the new
  group; its private KeyPackages go after the same time.
- **Nobody is added to a classical group** any more, and it says above the messages that it is one. Stories needed nothing: no released version made classical ones.
- **Padding**: 256 bytes, powers of two to 4 KB, multiples of 4 KB after that.
- `MAX_CIPHERTEXT` is 512 KB and a Welcome 1 MB: with 200 members a removal takes 325 KB and a Welcome 715 KB (22 KB and 107 KB before; measured).
- Key changes (`send` with `keys: true`) are stored without the disappearing timer: a device offline for longer than the timer would have missed one and lost the chat.

**Consequences:** a DM's KeyPackage is 4 KB and its Welcome 6 KB; a short message has the size it had. The
browser database moves to version 4, which earlier versions refuse to open. A chat with someone who never comes back
stays classical. The draft may still change its encoding, which would need another move of the same kind.
**Status:** Accepted.

## ADR-0048 — Call media sealed by ChatForge, not only by the browser (2026-12-24) · Accepted

**Context:** ADR-0041 rests call media on DTLS-SRTP. Whether that key exchange is post-quantum is the browser's choice:
Chrome 156 offers X25519MLKEM768, Firefox turned it off for WebRTC in 158, and Safari 27.2 negotiated DTLS 1.2 with
ECDHE (measured 2026-12-24). SRTP is AES-128 in all of them. The relay (ADR-0046) and anyone on the path can record it.
**Decision:**
- **Every encoded frame is sealed with AES-256-GCM** in a worker (`RTCRtpScriptTransform`) before it is packetized. The two
  directions have a key each, from HKDF-SHA-512 over 32 random bytes of each side, salted with the call id. The bytes travel in the offer and answer,
  sealed with the conversation's MLS exporter key, so they inherit its post-quantum key agreement.
- **Both sides contribute**, because one offer rings several devices: two that answer at once would otherwise seal with the same key.
- **Nonces are a counter in one worker per call**, for all tracks, never reset; a second set of keys for that worker is ignored. Relay renewals, camera
  changes and screen sharing keep the connection, the worker and the keys.
- **The worker derives the keys** from the secrets it is sent. Cloning a `CryptoKey` into a worker made WebKit ask for an entry in the system keychain.
- **VP8 and Opus only**: packetizers of other video codecs parse the frame. VP8's first bytes (10 of a key frame, 3 of any other) stay readable and are
  authenticated. Audio is padded to multiples of 160 bytes, since Opus sizes follow the speech.
- **No fallback**: a browser without the API, or a peer whose signal has no secret, ends the attempt with a message.

**Consequences:** H.264 hardware encoding is not used, so video takes more CPU. A receiver drops what does not open, so a wrong key is silence, not noise.
Frame sizes and timing of video stay visible to the relay. Frames replayed by someone who broke SRTP would open again; SRTP's own replay protection is what stops that today.
**Status:** Accepted.

## ADR-0049 — A live listening status, from a person's own now service (2026-12-24) · Accepted

**Context:** ADR-0025 wrote the current track into the typed status once a minute, needed an app in Spotify's dashboard (never configured in
production, no rows) and carried logic to leave a hand-written status alone. RobyRew/now reports every change of song over server-sent events, without credentials.
**Decision:**
- **The song is its own thing**, `ServerFrame` `listening`, held in memory (`integrations/listening.ts`). It never enters the typed status, the database or a log. The old
  poller feeds the same status; `last_status_text` and its clobber logic are gone (migration `0023`).
- **A person links their now service by address** (`user.now_host`, shown only to them). The server holds one stream per linked person, whether or not they are online.
- **The audience is that of the online status** (`canSeePresence`), checked on every change and again when the visibility changes or someone is blocked.
- **A request to a typed address goes only to the public internet** (`integrations/publicHttps.ts`): host names only, addresses checked in the connection's own lookup, no
  redirects, one error message for all failures.
- **Covers pass through the API** by id, so viewers' addresses stay from Spotify and `img-src` stays `'self'`.

**Consequences:** The server learns the songs of those who link a source, which the now service already publishes. Nobody proves that an address is theirs. One API
process holds the streams and songs; a second one would need to share them. A restart loses the songs until the streams reopen, within seconds.
On narrow screens the chat header moved search, save contact and verify into the More menu to give the name and this line room; the verify button stays when a key changed.
**Status:** Accepted. Replaces the status part of ADR-0025.

## ADR-0050 — The web app redrawn: navigation rail, chat as the main surface, addressable state (2026-12-24) · Accepted

**Context:** The owner asked for a redesign that is modern, professional and quick to use. The ADR-0033 interface was the converter's app frame with chat
added inside it: a site header above a framed app, the theme switch in that header, uppercase labels and an icon tile on every card, a contact's details behind
menus, and no address for an open chat, so a reload or Back lost it.
**Decision:**
- **Frame** (`src/app/`): a rail with labelled icons at the left, a tab bar below 760 px. The site header is gone; the theme and the other display preferences are
  in Settings → Appearance (`lib/appearance.ts`: colour of own bubbles, text size, spacing, per browser). `lib/session.ts` reads `/api/me` once for the whole app
  and remembers only whether the last answer was signed in, to draw the same rail while the next one is out.
- **Chat:** two panes from 680 px, a list whose width can be dragged or set with the arrow keys, and a third pane with the chat's info from 860 px of thread
  width (a sheet below that). The open chat, a message in it, a vault item and New chat are in the URL hash (`#c=`, `&m=`, `#v=`, `#new`), which never reaches
  the server. No chat opens by itself, so nothing is marked as read that nobody looked at. Each chat mounts its own `Thread`: with one shared thread the reset
  ran after the first messages had been marked as read, and the "new messages" line could be missing.
- **The seal** (`features/chat/Seal.tsx`): the 60 digits of the safety number as a ring of 60 marks around the contact's picture, grey until the number has been
  compared, green after, amber when it changed. It carries the same information as the digits; comparing is still done with the digits. While the number is being
  worked out the interface says "Checking…", not "Not compared".
- **Keyboard:** ⌘K / Ctrl K goes to any chat, page or action, `?` lists the shortcuts, ⌥↑/↓ changes chat, ⌘F searches the chat, ⌘. shows or hides its info.
  Reply and react buttons appear beside a message under the pointer; on touch, dragging a message to the right replies.
- **Dark stays neutral** (owner's call in ADR-0033): own bubbles are grey in the dark theme and blue in the light one unless a colour is chosen.
- **Styles** are split into `styles/shell.css` and `styles/chat.css` in the components layer; rules without a user were removed from `styles.css`.
- **Start-up:** stored messages, pins and drafts are read in one go as soon as the server says the device is approved, before the key upkeep and catch-up requests.
- **Safety-number fingerprints are kept in memory** by version, key and id (`packages/crypto/src/safetyNumber.ts`). Each took 5,200 hash rounds after every
  message, on the worker that also encrypts. The derivation is unchanged, and a test pins one number.
- **Demo data for design work:** `npm run dev:demo -w @chatforge/api` seeds people and chats; see `docs/development.md`.

**Consequences:** The protocol, the API routes and the database are unchanged. Links to `/settings` and `/admin` sections are hashes now. The converter element keeps
its own interface; ChatForge restyles its start screen and labels from outside, so a class renamed there loses that styling.
**Status:** Accepted. Replaces the shell, chat layout and theme-switch parts of ADR-0033.

# Conventions
- **TypeScript strict** everywhere (`noUncheckedIndexedAccess`, `noUnusedLocals`, etc.) — see
  `tsconfig.base.json`. Parsers must be defensive: never assume a regex group/array index exists.
- **zod** is the single source of truth for shapes shared across packages (canonical model,
  DTOs). Derive TS types via `z.infer`.
- **Deterministic IDs** — hash-based, never `Math.random()` (the old tool's bug).
- **Timezone-correct** timestamps; store as epoch ms + optional original tz offset.
- **Tests** — every importer/exporter has Vitest round-trip tests against real fixtures.
- **Lossless first** — when a target format can't represent something, record it in the
  fidelity report; never drop silently.

# Validated source formats (app versions)
Export formats drift across app versions — these are the versions the v1 parsers were verified
against (2026-06-01):
- **WhatsApp** — macOS **26.19.76 (974675497)** / iOS **2.26.20.73**. Both emit the **iOS-style**
  `.txt` export: `[DD/MM/YYYY, HH:MM:SS] Sender:` + `‎<attached: …>` + U+200E marks +
  `*bold*`/`_italic_`/`~strike~`/```` ```mono``` ```` markup. The Android dash dialect
  (`DD/MM/YYYY, HH:MM - Sender:`) is handled in code but **not yet checked against a real Android export**.
- **Telegram** — exports are produced by **Telegram Desktop 6.8.2** (macOS); the iOS app
  (**12.7 / 32933**) can't produce full chat exports. Use **Machine-readable JSON** (`result.json`),
  not HTML. Verified roots: `personal_chat`, `private_supergroup`, `public_channel`.

# Status (v1 progress)
- [x] M0 monorepo scaffold + this log
- [x] M1 core engine — WhatsApp/Telegram importers, 5 exporters, registry, fidelity report (8/8 tests, strict-clean)
- [x] M2 web converter UI — client-only SPA, builds clean (worker bundles the engine)
- [x] M3 crypto — Argon2id + XChaCha20 seal/open + BIP39 recovery (4/4 tests); MLS stubbed (realized in CH-3)
- [x] M4 api — Hono + RBAC admin + opt-in server-side conversion sandbox + OpenAPI (smoke-tested); better-auth + Drizzle wiring next
- [x] M7 infra — Dockerfiles (web→nginx-unprivileged, api→node:22), nginx CSP, docker-compose (pg/minio/mailpit), Dokploy notes
- [x] Validated against **real exports** — WhatsApp DM+group, Telegram supergroup/channel/DM (JSON). Message count, text & attachments preserved 1:1 across conversions (incl. a 690-msg supergroup); formatting degrades only per-format and is reported. Telegram **HTML** export (no `result.json`) is not supported — export as JSON. 19 core tests.
- [x] **Details editor + live preview** — import → edit (rename chatters, title/type, date-range filter, drop/redact messages) → export, with a live chat-bubble preview (hover a message to remove/restore). Worker split into import/export actions; pure `applyEdits` transform in core. 25 core tests; web builds clean (+~9 KB bundle).
- [x] **CH-1 chat foundation** — better-auth (email+password + **passkeys**) on Drizzle/Postgres, cookie sessions + RBAC role; web login/passkey UI + TanStack Router. Typecheck/build clean, 6 API tests; live DB/passkey verified on-machine (no Docker in CI sandbox).
- [x] **CH-2 realtime transport** — `ws` gateway (session-authed upgrade) + chat schema (conversations/members/messages/presence) behind a swappable `ChatRepo`; message relay + delivered + typing + read receipts + presence. Server stores **opaque ciphertext** only. **9 API tests** incl. an in-process 2-client WS integration test (no Docker). Shared wire protocol in `@chatforge/types`.
- [x] **CH-3 MLS end-to-end** — real `MlsProvider` over **ts-mls 1.6.2** (`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`) behind a bytes-only, stateless seam (ADR-0020): `generateKeyPackage`/`createGroup`/`startDm`/`addMember`/`joinGroup`/`encrypt`/`decrypt`, group state persisted via `encode/decodeGroupState`. Server adds `key_packages` + `mls_welcomes` (public-only) + REST under `/api/chat` (publish/claim KeyPackage, relay/ack Welcome) on the swappable `ChatRepo`; committed migration `0001_flawless_madrox.sql`. **Verified here (no Docker):** crypto vitest (2-member group, both-way exchange, reload-from-bytes, foreign-ciphertext reject) + api vitest (REST bootstrap + a real MLS message over the CH-2 gateway; DB stores only ciphertext). **crypto 7 + api 11 tests** green; web builds clean.
- [x] **Admin console + RBAC delegation (ADR-0021)** — env-bootstrap owner (`ADMIN_EMAIL`/`ADMIN_PASSWORD`, first-run only); built-in roles + **custom roles** + per-user **grants** (allow/deny delegation) behind a swappable `AdminRepo` (Drizzle + in-memory); hardened (anti-escalation, last-owner/self-suspend protection, suspended⇒no perms, full audit). Admin module migrated off `stores` to the real DB. Modular web console (`features/admin/*` registry: Users/Roles/Flags/Audit) + dashboard + change-password; `/api/me` drives permission-gated UI; `mustChangePassword` flow + `method:password|invite|ldap` seam. Migration `0002`. **9 admin tests** (incl. delegation end-to-end) + typecheck + web build green; DB-backed bootstrap/creation/password verified live.
- [x] **CH-4 chat UI (ADR-0022)** — MLS in a Web Worker + IndexedDB persistence (`worker/chat.worker.ts`, `lib/chat{Db,Client,WorkerClient,Protocol}.ts`); same-origin cookie-authed WS client w/ reconnect; `features/chat/` ConversationList / NewChat (by email) / Thread / Composer; presence + typing + read receipts; optimistic send; navbar **Admin** shortcut from `/api/me`. Server hardened: WS `maxPayload` + per-socket rate limit + per-user conn cap, zod frame caps, REST KeyPackage/Welcome size caps, admin pagination clamp + **self role/grant guards**. `turbo test typecheck` + web build green; **live 2-browser E2E pending on-machine** (untestable in sandbox).
- [x] **Account: profile + unique username + passkey inventory** — `/api/me` is now an `accountModule` (GET me, change password, **POST /profile** = unique `username` handle + display `name`, **GET/DELETE /passkeys** = inventory + revoke). Chats startable by **email OR @username** (`resolvePeerId`). Web **Settings** page (`features/settings`) + nav link. `username` is an `input:false` better-auth field set only via the validated profile endpoint; migration `0003`.
- [x] **Chat stability + lean deploy** — gateway hardened against crashes (try/catch on connect/close + `ws error` + process-level `unhandledRejection`/`uncaughtException`) and a 30s ping/pong **heartbeat** (fixes the 502/"connection lost" drops); `newChat` repairs half-set-up DMs + clear error when a peer has no published keys. Prod compose trimmed to **postgres + api + web** (MinIO/Mailpit gated behind the `dev` profile) to fit the 2 GB VPS.
- [x] **Vault Conversations** — save an imported/edited chat to an E2E vault (`vault_conversations`, server stores only ciphertext; migration `0004`) and view/link it to a live DM. Client encrypts in one of two modes (envelope-tagged `d1:`/`p1:` so they coexist): **device key** (WebCrypto AES-256-GCM, non-extractable, IndexedDB — device-local) or **passphrase** (WebCrypto PBKDF2-SHA256 600k → AES-GCM with a per-user server salt `user.vault_salt`, session-cached — cross-device; set/unlock in Settings). Migration `0005`. "Save to Vault" in the converter; **Vault** section + read-only decrypt view + link-to-DM in chat. `/api/vault` REST (save/list/get/link/delete, ownership-scoped + size-capped).
- [x] **Rich-chat roadmap P1 — message interactions** (plan: `~/.claude/plans/i-waant-if-someone-shiny-kazoo.md`) — structured E2E payload (`lib/chatPayload.ts`: `{t:'msg'|'reaction'}`, replies/reactions referenced by **`seq`** = the stable shared id; worker now encrypts an opaque payload string). **Reactions** (optimistic + persisted on the target message), **replies** (quoted), **right-click/long-press context menus** (`features/chat/ContextMenu.tsx`), **browser notifications** (off by default, Settings toggle, fires only when hidden). IndexedDB bumped to v2 with a `cursors` store so already-processed control messages aren't re-decrypted on reload.
- [x] **Rich-chat roadmap P2 — profiles + live propagation + presence** — user `bio`/`about`/`statusEmoji`/`statusText` (+ existing `image`); `GET/POST /api/me/profile` (avatar URL/bio/about/status) **broadcasts a live `profile` frame** to conversation peers via a `chat/broadcast.ts` seam the gateway registers; `ConversationPeer` now carries name/username/image/status (Drizzle join in `listConversations`); **away** presence (`active` client frame on `visibilitychange` → `presence.state`); web: avatars (image/initials, `features/chat/Avatar.tsx`), custom status, online/away dots in the list + thread header, **display-as Name/Username/Email** preference (`lib/displayPref.ts`), fuller Settings profile editor. Migration `0006`.
- [x] **Auth cutover to Logto (ADR-0023)** — all identity delegated to self-hosted Logto via a Traditional Web (confidential) client; server-side session in `logto_sessions`, browser holds only the opaque `cf_sid` cookie (REST **and** the WS upgrade resolve from it). `user` re-keyed on `logto_sub`; `account`/`passkey`/`session`/`verification` dropped (migration `0007`, clean cutover — requires an empty `user` table). better-auth + `jose` removed; ts-mls's MLS peer deps now declared explicitly. Docs: `docs/auth-logto.md`.
- [x] **Rich-chat roadmap P3 — object storage, encrypted attachments, avatar uploads (ADR-0024)** — MinIO promoted out of the `dev` profile onto the VPS; `blobs` table + `/api/blobs` (upload attachment scoped to a conversation, upload avatar, download, delete) behind swappable `BlobStore` (S3/memory) + `BlobRepo` (Drizzle/memory). **Attachments are E2E**: fresh AES-256-GCM key per file in the browser, only ciphertext uploaded, key/name/MIME carried in the MLS payload (`t:'file'`); **avatars are plaintext profile data** by design. Web: 📎 button + drag-and-drop + paste-to-send, inline image previews, on-demand decrypt/Save for other files, avatar upload in Settings (replacing an avatar GCs the old blob). Server hardening: membership-gated reads answering 404-not-403, pre-buffer size caps, per-user quota + upload rate limit, magic-byte image allowlist (no SVG), `nosniff`/`default-src 'none'`; 503 when storage isn't configured. nginx `client_max_body_size 32m`. **12 new API tests** (33 total) + typecheck + web build green; migrations `0008`+`0009`.
- [x] **Documentation set** (`docs/`) — `README.md` (index) + `architecture.md` (topology, the three
  independent security layers, message flow, **an honest "what the server can and cannot see" table**,
  seams) + `configuration.md` (every env var, where to set it in Dokploy, and the "compose must forward
  it" rule) + `storage.md` (blob design, limits, ops, symptoms→cause) + `operations.md` (production
  runbook) alongside the existing `auth-logto.md`. Root `README.md` refreshed (it still claimed MLS was
  stubbed and 18 tests). Division of labour: **`agents.md` records *why* (append-only ADRs); `docs/`
  describes *what exists now* (edited in place).**
- [x] **Rich-chat roadmap P4 — key verification, Spotify, settings hub (ADR-0025)** — **safety numbers**: `MlsProvider.groupMembers()` + `@chatforge/crypto/safety-number` (60 digits, iterated SHA-512), computed in the Web Worker, verified state stored per-device only (IndexedDB v3), with a header badge that turns amber when a verified key changes. **Spotify now-playing**: read-only scope, server-side OAuth with an HMAC-signed `state`, tokens sealed at rest (`user_integrations`, migration `0010`), a poller that only runs for users with a live WebSocket and never clobbers a manual status. **Settings hub**: registry-driven sections (Profile / Chat / Privacy / Vault / Integrations) mirroring the admin console, plus a Privacy card that states plainly what is and isn't encrypted. 85 tests green; docs in `docs/integrations.md`.
- [x] **P5 — message deletion, attachment GC, backup gap closed (ADR-0026)** — delete for everyone (sender-only, enforced in the WHERE clause) blanks the ciphertext but keeps the row so `seq` references stay valid; clients purge their local plaintext cache and render a tombstone, plus a local-only **Remove for me**. Attachments are linked to their message via `blobIds` on the send frame (the server can't read the payload, so it can't infer the link) and are reclaimed on delete, with an hourly sweeper for uploads abandoned >6h. Migration `0011`. **Restic now covers Docker named volumes** by name pattern (`backup_docker_volumes`), verified by a real backup run.
- [x] **P6 — group chats over MLS (ADR-0027)** — create a group, add/remove members, leave. Each add relays a **Welcome** to the newcomer and a **commit** to everyone already in; each remove sends a **Remove commit** that rotates the group secrets *before* the roster changes, so access is revoked cryptographically and not just at the transport. Commits ride the ordinary message stream, so they arrive in `seq` order. One owner (creator) may add/remove and cannot leave; enforced in the repo, not the route. `ConversationSummary` gains `kind`/`title`/`createdBy`; new `conversation` frame tells members to refetch. Web: group tab in New chat, group header + roster panel, group rows in the list. Directory lookup moved behind `ChatRepo` so handle-resolving routes are testable. Migration `0012`.
- [x] **Contacts + presence on subscribe (ADR-0030)** — one-sided saved contacts with an optional private nickname (`chat_contacts`, `/api/chat/contacts`, migration `0013`): ☆ save from a DM header, a Contacts section in the sidebar (add by email/@username, open chat, rename, remove), nicknames shown in the chat list and thread header. The gateway answers `sub` with the other members' current presence, so peers who were online before you connected no longer show as offline.
- [x] **Converter from @robyrew/chat-converter (ADR-0031)** — `packages/core` and the model files removed; `@chatforge/{types,web,api}` pin `github:RobyRew/chat-converter#v0.1.1`; the converter page hosts `<chat-converter-app>` with Save to Vault in its actions slot; Docker build stages install git; daily `bump-chat-converter.yml` moves the pin and dispatches the image build.
- [x] **Node 26 + TypeScript 7 (ADR-0032)** — workflows, Dockerfiles, `.nvmrc`, `engines` and the esbuild target on Node 26; `typescript` ^7.0.2 and `@types/node` ^26.6.6; `outDir` removed from the API's no-emit tsconfig.
- [x] **Redesign in chat-converter's design language (ADR-0033)** — `@robyrew/web-config` theme, chat-converter v0.3.0 and its icons; `src/ui/` (sheets, menus, segmented controls, cards); glass header with Auto · Light · Dark; chat as a container-query app frame; neutral dark theme; theme bootstrap served as a file under the CSP.
- [x] **House tokens from @robyrew/ui 0.3.3 (ADR-0033, amended 2026-11-11)** — `@robyrew/web-config` v0.3.1; the dark block in `styles.css` keeps only ChatForge's own fills (`--cf-mine`, `--cf-glow`).
- [x] **ui 0.4.0, Vite 8, chat-converter 0.3.1 (ADR-0033, amended again 2026-11-11)** — the house theme runtime drives the Auto · Light · Dark switch; light glass without the old dark-bar override; accent fills labelled with `--on-accent`, the converter element's buttons included.
- [x] **Delivery and local storage (ADR-0034)** — catch-up from the cursor (`afterSeq`, `limit` ≤ 200, validated); a persistent outbox with one frame on the wire, settled against the server's history before any resend, and Not sent / Retry / Delete; one IndexedDB database per account, moved out of the shared one on first start; an opt-in "remove my chats from this browser" at sign-out that also withdraws unclaimed KeyPackages; `/api/convert`, `convert:server` and the API's chat-converter dependency removed.
- [x] **Converter bump requires chat-converter's tests (ADR-0035)** — `infra/ci/converter-tests-passed.sh` refuses a tag unless chat-converter's CI `test` job passed on its commit (waiting up to 10 minutes for a run still going); the lockfile must resolve that commit; a refused tag fails the bump run and moves nothing.
- [x] **Messaging core (ADR-0037)** — local dev server on PGlite + SQL tests (found and fixed `createDm` returning a shared group); edits with history, formatting, forwarding, pins with timeline notices, stars, local search (per chat and global), @mentions with suggestions, per-member delivery and read positions (migration `0014`), unread badges + "New messages" divider + tab-title count, drafts, any-emoji reactions; web unit tests.
- [x] **Media and cards (ADR-0038)** — voice notes with waveform and speed, inline video/audio, a photo/video viewer, shared media/files/voice/links per chat, photo downscaling with blurred previews, view once, polls and quizzes, static and live location without map tiles, contact cards; `Permissions-Policy` and CSP `media-src` fixed for them.
- [x] **Chat management and privacy (ADR-0039)** — mute/archive/pin/mark unread per member, chat filters, server-enforced disappearing messages with an expiry sweeper, silent one-way blocking, message requests, privacy settings (presence visibility, group-add policy, read receipts, typing), reports with attached evidence and an admin Reports tab (`reports:review`); migration `0015`.
- [x] **Groups and channels (ADR-0040)** — owner/admin/member roles with transfer, group description and picture, only-admins-send and only-admins-edit, channels, invite links with optional approval and join requests added by an admin's client, membership events in the timeline, @all, 200 members; migration `0016`.
- [x] **Calls (ADR-0041)** — 1:1 voice and video over WebRTC with screen sharing, signaling sealed with the MLS exporter and relayed without storage, ICE servers only from configuration (coturn REST credentials), call history messages, chat and calls running on every page.
- [x] **Platform (ADR-0042)** — Saved messages, live-chat export to WhatsApp/Telegram/HTML/Markdown/UniversalChat or the Vault, passphrase-sealed chat backups and restore, Web Push (RFC 8291/8292 on node:crypto, content-free) with a service worker, installable PWA with app badge, profile links; migration `0017`.
- [x] **ADR-0043 — organising and sending** — chat folders (server-stored document, tabs), slow mode (server-enforced, `refused` frame, client holds and resends), send without sound, send later (device-held, encrypted when due), stickers (device collection, sent encrypted), reply threads (from `replyTo`), outdated-tab notice. Migration `0018`.
- [x] **ADR-0044 — stories** — one story conversation per person (24 h, owner-only posting, no pushes), audience from story settings with a server connection check, viewers kept apart (summaries, peers, receipts), views from read receipts, replies to the DM. Migration `0019`.
- [x] **ADR-0045 — linked devices** — a device per browser with its own MLS leaves, approval by code from an existing device, every device added in one commit, sender device on messages, removal revokes and removes leaves, safety numbers over all devices. Migration `0020`.
- [x] **ADR-0046 — call relay with a cap** — Cloudflare Realtime TURN behind `GET /api/chat/ice`, ten-minute credentials that a relayed call renews, 990 GB over the last 31 days enforced by `calls/relay.ts` (no credentials from 765 GB read, unreadable usage counts at the worst rate).
- [x] **ADR-0047 — post-quantum messages** — X-Wing (X25519 + ML-KEM-768) + AES-256 MLS suite for every new group, KeyPackages stored by suite, existing chats moved through their old group (offers, first group in `seq` order, same members and signature keys), padding, banner while a chat is classical. Migration `0022`.
- [x] **ADR-0048 — sealed call media** — AES-256-GCM per frame in `worker/media.worker.ts`, a secret from each side in the sealed signals, VP8/Opus, no fallback.
- [x] **ADR-0049 — listening status** — `listening` frame, now service by address or Spotify's API, cover route, settings card; migration `0023`. See `docs/integrations.md`.
- [x] **ADR-0050 — interface redesign** — rail and tab bar, resizable list, docked chat info, seal, ⌘K palette, chats in the URL, Settings → Appearance, stored messages shown before the start-up requests.
- [ ] Roadmap next: group calls (needs an SFU decision; it shares the relay's allowance, ADR-0046); server-enforced commit ordering, device-at-rest sealing of chat group state, Argon2id vault KDF, api-client codegen.
