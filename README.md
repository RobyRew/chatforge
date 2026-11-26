# ChatForge

> Privacy-first **chat converter** + (future) chat platform.
> Import your *own* official chat exports, convert losslessly between formats, keep everything
> end-to-end encrypted. Web now; native macOS/iOS/Android later.

This is a greenfield rewrite of the old `chat-converter` (vanilla JS, WhatsApp⇄Telegram only).
See [`agents.md`](./agents.md) for the architecture decision log — the source of truth.

## What works today (v1)
- **Converter** from [`@robyrew/chat-converter`](https://github.com/RobyRew/chat-converter) (ADR-0031):
  - Reads Telegram Desktop (HTML/JSON), WhatsApp, Instagram, Messenger, Snapchat, VSCO and Hinge exports.
  - Writes the zip Telegram imports, WhatsApp's export layout, **UniversalChat**, HTML, Markdown, JSON.
  - Every conversion produces a **fidelity report** (preserved / approximated / dropped).
  - Runs in the browser (a Web Worker); the export's plaintext stays on the device.
- **Web SPA** (`@chatforge/web`): the converter page hosts `<chat-converter-app>` (folders, zips or files; an
  inbox for multi-chat exports; edit, preview and convert on the device) plus **Save to Vault**; chat, settings, admin.
  Built on the house design system (`@robyrew/ui` via `@robyrew/web-config`) in chat-converter's app-frame layout,
  with Auto / Light / Dark themes (ADR-0033).
- **Crypto** (`@chatforge/crypto`): zero-knowledge `seal`/`open` (Argon2id + XChaCha20-Poly1305), BIP39 recovery,
  and **real MLS (RFC 9420)** via `ts-mls` behind a bytes-only, swappable provider.
- **API** (`@chatforge/api`): Hono + OpenAPI and RBAC admin (roles / feature flags / audit). Identity via self-hosted **Logto** (OIDC),
  data in Postgres/Drizzle, blobs in S3-compatible object storage.
- **Infra**: non-root images, nginx CSP, local `docker compose` (Postgres/Garage/Mailpit), and a separate image-only production compose with gated CI builds.

## Documentation

Full docs live in **[`docs/`](docs/)** — start at [docs/README.md](docs/README.md).

| | |
|---|---|
| [architecture.md](docs/architecture.md) | How it fits together, and exactly what the server can and cannot see |
| [configuration.md](docs/configuration.md) | Every environment variable, and where to set it |
| [storage.md](docs/storage.md) | Attachments, avatars, storage, backups |
| [production-recovery.md](docs/production-recovery.md) | Security gates, Garage replacement, credential rotation and release procedure |
| [auth-logto.md](docs/auth-logto.md) | Sign-in, sessions, roles |
| [operations.md](docs/operations.md) | Production runbook — symptoms → causes → fixes |
| [infra/dokploy/DEPLOY.md](infra/dokploy/DEPLOY.md) | Deploying to the VPS |
| [agents.md](agents.md) | Decision log (ADRs) — *why* each choice was made |

The unit suite contains 87 tests (api 72 · crypto 15); the converter's tests live in chat-converter. The real S3 contract test requires
an explicit disposable endpoint and is run by the image workflow; it is skipped in ordinary unit runs.

## Not yet (next iteration)
MLS safety-number key verification · Spotify “now playing” status · api-client codegen from OpenAPI ·
Discord/Signal importers (in chat-converter) · attachment garbage collection · native apps.
(Running status lives at the bottom of [`agents.md`](./agents.md).)

## Layout
`packages/{types,crypto}` · `apps/{web,api}` · `infra/` · `docs/`
(full map in [`agents.md`](./agents.md)).

## Quickstart
```bash
npm ci --ignore-scripts                   # installs the committed lockfile, npm 11.19.1
npm test                                 # run every workspace's tests (turbo)
npm run dev:web                          # converter UI at http://localhost:4321 (no backend needed)
npm run dev   --workspace @chatforge/api # API at http://localhost:8787 ( /health, /openapi.json )
npm run dev:local --workspace @chatforge/api # API on in-process PGlite, seeded people, dev sign-in (no Logto, no Docker)
docker compose up                        # local web + api + postgres + garage (Mailpit: --profile dev)
```

## Privacy
Conversion runs only in your browser; the export's plaintext is never uploaded (the opt-in server
sandbox was removed, ADR-0034). Saved data is always E2E-encrypted; not even an admin can read it. Admin controls accounts/roles/features — never content.

## License
Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
