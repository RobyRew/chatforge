import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, type Integrations } from '../../../lib/api';
import { Banner } from '../../../ui/controls';
import { Icon } from '../../../ui/Icon';
import { Card } from '../../../ui/kit';
import { ListeningCard } from '../../chat/ListeningTo';

/** Result of the OAuth round trip, passed back as ?spotify=… on the redirect to /settings. */
const OUTCOMES: Record<string, { tone: 'ok' | 'warn'; message: string }> = {
  connected: { tone: 'ok', message: 'Spotify connected. People you chat with can see what you play.' },
  denied: { tone: 'warn', message: 'You declined the Spotify permission, so nothing was connected.' },
  invalid: { tone: 'warn', message: 'That sign-in link expired or was invalid. Try connecting again.' },
  failed: { tone: 'warn', message: 'Spotify rejected the connection. Try again.' },
  unavailable: { tone: 'warn', message: 'The Spotify integration is not configured on this server.' },
};

/** How often the preview of one's own song is asked for again while it is on screen. */
const PREVIEW_MS = 10_000;

export function IntegrationsCard(): ReactNode {
  const [state, setState] = useState<Integrations | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ tone: 'ok' | 'warn'; message: string }>();
  const [address, setAddress] = useState('');

  useEffect(() => {
    const param = new URLSearchParams(location.search).get('spotify');
    if (param && OUTCOMES[param]) {
      setOutcome(OUTCOMES[param]);
      // Drop the query param so a refresh doesn't re-show the banner.
      history.replaceState(null, '', location.pathname);
    }
    void api.integrations().then(setState).catch(() => setState(null));
  }, []);

  const linked = !!state && (!!state.now.host || state.spotify.connected);
  useEffect(() => {
    if (!linked) return;
    const t = setInterval(() => {
      if (!document.hidden) void api.integrations().then(setState).catch(() => undefined);
    }, PREVIEW_MS);
    return () => clearInterval(t);
  }, [linked]);

  /** Run a change, then show what the server has now, with a line on how it went. */
  const change = async (run: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true);
    setOutcome(undefined);
    try {
      await run();
      setState(await api.integrations());
      setAddress('');
      setOutcome({ tone: 'ok', message: done });
    } catch (e) {
      setOutcome({ tone: 'warn', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  const link = (e: FormEvent): void => {
    e.preventDefault();
    void change(() => api.linkNow(address), 'Linked. People you chat with can see what you play.');
  };

  return (
    <>
      {outcome && <Banner tone={outcome.tone}>{outcome.message}</Banner>}
      <Card title="Listening status" description="Show the people you chat with what you are playing on Spotify, as it plays." flush>
        <div className="cf-connect">
          <span className="cf-tile cf-tile--spotify" aria-hidden="true">
            <Icon name="music" size={18} />
          </span>
          <div className="cf-connect__text">
            <p className="cf-connect__name">Your now service</p>
            <p className="cf-connect__desc">{state === null ? 'Checking…' : (state.now.host ?? 'A copy of github.com/RobyRew/now that you run. It reports every song at once.')}</p>
          </div>
          {state?.now.host && (
            <button type="button" className="rw-btn" disabled={busy} onClick={() => void change(api.unlinkNow, 'Unlinked. Your songs are no longer shown from there.')}>
              Unlink
            </button>
          )}
        </div>
        {state && !state.now.host && (
          <form className="cf-connect cf-connect--form" onSubmit={link}>
            <input
              className="rw-field"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="now.example.com"
              aria-label="Address of your now service"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
              maxLength={300}
            />
            <button type="submit" className="rw-btn rw-btn--primary" disabled={busy || !address.trim()}>
              {busy ? 'Asking…' : 'Link'}
            </button>
          </form>
        )}
        {state?.spotify.available && (
          <div className="cf-connect">
            <span className="cf-tile cf-tile--spotify" aria-hidden="true">
              <Icon name="music" size={18} />
            </span>
            <div className="cf-connect__text">
              <p className="cf-connect__name">Spotify account</p>
              <p className="cf-connect__desc">Read-only: only the song that is playing, checked once a minute while ChatForge is open.</p>
            </div>
            {state.spotify.connected ? (
              <button type="button" className="rw-btn" disabled={busy} onClick={() => void change(api.disconnectSpotify, 'Spotify disconnected.')}>
                Disconnect
              </button>
            ) : (
              // A top-level navigation, not a fetch: the OAuth redirect has to leave the SPA.
              <a className="rw-btn rw-btn--primary" href="/api/integrations/spotify/connect">
                Connect
              </a>
            )}
          </div>
        )}
        {linked && (
          <div className="cf-connect">
            {state.song ? <ListeningCard song={state.song} /> : <p className="cf-connect__desc">Nothing is playing right now, so nobody sees a song.</p>}
          </div>
        )}
        <div className="cf-card__foot">
          <p>
            Whoever may see your online status sees the song, even while your ChatForge is closed. Change who that is under Privacy. The song is not end-to-end encrypted like
            your messages: this server reads it to pass it on, and does not store it. A status you type yourself stays as it is.
          </p>
        </div>
      </Card>
    </>
  );
}
