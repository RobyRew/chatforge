# Integrations: listening status

What someone is listening to on Spotify, shown to the people they chat with while it plays: a line in the chat's header, moving bars in the
chat list, and a card with cover, progress and a link in the chat info. Optional, per person, under **Settings → Integrations**.

There are two sources. They feed one status (`apps/api/src/integrations/listening.ts`), and a person needs one of them.

| | Your now service | Spotify account |
|---|---|---|
| What it is | An install of [RobyRew/now](https://github.com/RobyRew/now), linked by its address | Spotify's own API, through OAuth |
| Set up by the operator | Nothing | An app in Spotify's dashboard and two settings (below) |
| How soon a change shows | At once (server-sent events) | Within a minute (polling) |
| While ChatForge is closed | Yes | No |

A linked now service goes first; the poller skips people who have one.

## Who sees it, and what is kept

- The audience is that of the online status: everyone in a conversation with the person, only their contacts, or nobody (Settings → Privacy). A
  blocked person, and someone whose message request is unanswered, see nothing. Hiding the online status removes the song from open chats at once.
- The song is **not end-to-end encrypted**: the server reads it from the source and passes it on. It is held in memory, never written to the database or a log.
- It is separate from the status people type themselves, which integrations no longer touch.
- A song ends when its source says so, when the source cannot be reached again (first retry after 5 seconds), or two minutes past its length.

## Linking a now service

Enter its address, like `now.example.com`. The server asks `https://<host>/api/events` once and links it if a now service answers within 10 seconds.
From then on it holds one connection per linked person, 200 at most, and reconnects after 5 s, 30 s, 2 min, then every 10 min.

The now service is public and has no owner check, so nothing stops a person from linking someone else's address. The status then shows that person's songs.

**The address is typed by a user and requested by the server**, which sits beside its database and other containers. `integrations/publicHttps.ts` therefore:

- takes a host name only: https on port 443, no IP address, credentials, port or single-label name;
- resolves the name itself, refuses it when any of its addresses is private, loopback, link-local, carrier-grade NAT (tailnets) or otherwise not public, and connects
  to the address it checked, so a second lookup cannot answer differently;
- follows no redirect, reads 64 KB per event at most, and gives up after 70 seconds of silence;
- answers with one message for every kind of failure.

Every field that arrives is checked: text is trimmed to 200 characters, the link must be a track or episode on `open.spotify.com`, and the cover an id on
Spotify's picture host. Browsers load covers from `GET /api/integrations/cover/:id`, so Spotify does not see viewers' addresses and the
page's content policy stays closed to other hosts. The server needs outbound HTTPS to the linked hosts and to `i.scdn.co`.

## Connecting a Spotify account

Off until configured: without credentials the routes answer `503` and the settings card does not offer it.

| | |
|---|---|
| Scope requested | `user-read-currently-playing` only: no playback control, no library |
| Where tokens live | On the server, encrypted at rest (AES-256-GCM, key derived from `LOGTO_APP_SECRET` via HKDF) |
| What the browser receives | No token |
| When it polls | Once a minute, for people with a live WebSocket |

1. Create an app at [developer.spotify.com](https://developer.spotify.com/dashboard).
2. Add the redirect URI **exactly**:
   ```
   https://chat.robyrew.com/api/integrations/spotify/callback
   ```
   (`<APP_BASE_URL>/api/integrations/spotify/callback` in general. Spotify requires an exact match.)
3. Set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in Dokploy → Environment, then deploy.
4. In the app: **Settings → Integrations → Connect**.

## How the OAuth flow is secured

The `state` parameter is an **HMAC** over `userId.expiry`, signed with the app secret — not a random
value stashed in a session. That means:

- a callback cannot be replayed after 10 minutes,
- a state issued for one user cannot be re-pointed at another (the payload is inside the MAC),
- there is no server-side state to store or clean up.

The callback deliberately does **not** trust the session cookie for identity — it trusts the signed
state — so a cross-session redirect can't attach someone else's Spotify account to your user.

## Troubleshooting

| Symptom | Cause |
|---|---|
| "No now service answered at …" | The address does not answer `/api/events` over https with a now service's events, or its name leads to a private address |
| Linked, but no song shows | Nothing is playing, the service lost its Spotify session, or the viewer may not see the online status. `curl https://<host>/api/now` shows what it reports |
| No "Spotify account" row | `SPOTIFY_CLIENT_ID`/`SECRET` are not set |
| Redirected back with `spotify=invalid` | The state expired (>10 min) or was tampered with. Connect again |
| Redirected back with `spotify=failed` | Spotify rejected the code exchange, usually over a redirect URI that does not match character for character |
| Spotify account connected, status does not change | It is polled only while the app is open. Check the API log for `[spotify]` warnings |
| Accounts disconnected after rotating `LOGTO_APP_SECRET` | The token encryption key derives from it. Reconnect. Linked now services are not affected |

## Adding another source

Call `setListening(userId, song | null)` with a song built by `songOf()`; audience, end of the song and delivery follow from there. For a source with tokens,
`tokenCrypto.ts` is provider-agnostic and `user_integrations` is keyed by `(userId, provider)`.
