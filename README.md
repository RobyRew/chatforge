# ChatForge

> Privacy-first **chat converter** + end-to-end encrypted chat platform.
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
- **End-to-end encrypted chat** (MLS, RFC 9420, with post-quantum key agreement: X25519 + ML-KEM-768; the server stores
  ciphertext only):
  - DMs, groups with owner/admins, channels, invite links (with optional approval), Saved messages.
  - Replies, reactions with any emoji, edits with history, delete for everyone, forwarding, pins, stars, @mentions,
    formatting (bold, italic, strike, code, spoilers, quotes, links), drafts, local search per chat and across chats.
  - Photos (scaled, with blurred previews), video, audio, files, voice notes, view-once media, polls and quizzes,
    static and live location (no map tiles), contact cards, a media viewer and shared-media gallery.
  - Sent / delivered / read receipts per member, typing names, presence, unread badges.
  - Mute, archive, pin chats, filters and chat folders, disappearing messages enforced by the server, silent
    blocking, message requests, privacy settings, reports to moderators.
  - Slow mode in groups, send without sound, send later, stickers (your own, kept on the device), reply threads.
  - Stories that last a day, for an audience you choose, with views and private replies.
  - Several devices per account: each browser has its own keys and is linked with a code from one you already use.
  - 1:1 voice and video calls with screen sharing (WebRTC; signaling sealed with an MLS-exported key, every media frame
    sealed again with AES-256-GCM), with an optional Cloudflare relay under a monthly traffic cap.
  - Web Push with no content, an installable PWA, encrypted chat backups to move browsers, export of a live chat
    to WhatsApp / Telegram / HTML / Markdown / UniversalChat or the Vault, safety-number verification.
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

Unit suites: `apps/api` (HTTP, gateway and, on PGlite, the SQL repository), `packages/crypto` (vault, MLS,
safety numbers, exporter) and `apps/web` (formatting, payloads, search, export, backups); the converter's tests live in
chat-converter. The real S3 contract test requires an explicit disposable endpoint and is run by the image workflow;
it is skipped in ordinary unit runs. `npm run dev:local -w @chatforge/api` runs the whole app locally without Docker
or Logto ([docs/development.md](docs/development.md)).

## Not yet (next iteration)
Group calls (needs an SFU) · api-client codegen from OpenAPI ·
native apps.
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
