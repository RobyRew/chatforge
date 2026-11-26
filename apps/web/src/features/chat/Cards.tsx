import type { ReactNode } from 'react';
import { chatClient, type UiMessage } from '../../lib/chatClient';
import { contactsStore } from '../../lib/contacts';
import { formatDuration } from '../../lib/media';
import { Icon } from '../../ui/Icon';

/**
 * A poll in a bubble. Tap an answer to vote (tap again to take it back); with multiple answers each tap toggles one.
 * In a quiz the right answer shows once you voted. The author can stop the poll.
 */
export function PollCard({ m, myId, conversationId, nameOf }: { m: UiMessage; myId: string; conversationId: string; nameOf: (id: string) => string }): ReactNode {
  const poll = m.poll!;
  const votes = m.votes ?? {};
  const mine = votes[myId] ?? [];
  const voters = Object.keys(votes);
  const counts = poll.opts.map((_, i) => voters.filter((v) => votes[v]!.includes(i)).length);
  const total = voters.length;
  const reveal = mine.length > 0 || poll.closed || m.mine;
  const isQuiz = poll.quiz !== undefined;

  const choose = (i: number): void => {
    if (poll.closed || m.seq === null) return;
    if (isQuiz && mine.length) return; // a quiz answer is final
    const next = poll.multi ? (mine.includes(i) ? mine.filter((x) => x !== i) : [...mine, i].sort()) : mine[0] === i ? [] : [i];
    void chatClient.vote(conversationId, m.seq, next);
  };

  return (
    <div className="cf-poll">
      <p className="cf-poll__q">{poll.q}</p>
      <p className="cf-poll__kind">
        {isQuiz ? 'Quiz' : poll.multi ? 'Poll · multiple answers' : 'Poll'}
        {poll.closed ? ' · closed' : ''}
      </p>
      <ul className="cf-poll__opts">
        {poll.opts.map((opt, i) => {
          const pct = total ? Math.round((counts[i]! / total) * 100) : 0;
          const chosen = mine.includes(i);
          const right = isQuiz && reveal && poll.quiz === i;
          const wrong = isQuiz && chosen && poll.quiz !== i;
          return (
            <li key={i}>
              <button
                type="button"
                className={`cf-poll__opt${chosen ? ' is-chosen' : ''}${right ? ' is-right' : ''}${wrong ? ' is-wrong' : ''}`}
                onClick={() => choose(i)}
                disabled={poll.closed || (isQuiz && mine.length > 0)}
                aria-pressed={chosen}
              >
                <span className="cf-poll__fill" style={{ width: reveal ? `${pct}%` : '0%' }} aria-hidden="true" />
                <span className="cf-poll__mark" aria-hidden="true">
                  {right ? <Icon name="check" size={13} /> : wrong ? <Icon name="x" size={13} /> : chosen ? <Icon name="check" size={13} /> : null}
                </span>
                <span className="cf-poll__label">{opt}</span>
                {reveal && <span className="cf-poll__pct">{pct}%</span>}
              </button>
              {reveal && counts[i]! > 0 && (
                <p className="cf-poll__who">
                  {voters
                    .filter((v) => votes[v]!.includes(i))
                    .map((v) => (v === myId ? 'You' : nameOf(v)))
                    .join(', ')}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <div className="cf-poll__foot">
        <span>{total === 1 ? '1 vote' : `${total} votes`}</span>
        {m.mine && !poll.closed && m.seq !== null && (
          <button type="button" className="cf-linkbtn" onClick={() => void chatClient.closePoll(conversationId, m.seq!)}>
            Stop poll
          </button>
        )}
      </div>
    </div>
  );
}

const ago = (ts: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

/**
 * A shared location. No map tiles load here — showing a map would tell a tile provider where the person is — so the
 * card shows the coordinates and opens OpenStreetMap only when tapped.
 */
export function LocationCard({ m, conversationId }: { m: UiMessage; conversationId: string }): ReactNode {
  const loc = m.location!;
  const live = !!loc.live;
  const active = live && !loc.stopped && Date.now() < loc.live!;
  const href = `https://www.openstreetmap.org/?mlat=${loc.lat.toFixed(6)}&mlon=${loc.lon.toFixed(6)}#map=17/${loc.lat.toFixed(6)}/${loc.lon.toFixed(6)}`;
  return (
    <div className={`cf-loc${active ? ' is-live' : ''}`}>
      <a className="cf-loc__map" href={href} target="_blank" rel="noopener noreferrer" aria-label="Open in OpenStreetMap">
        <span className="cf-loc__pin" aria-hidden="true">
          <Icon name="pin" size={22} filled />
        </span>
        <span className="cf-loc__coords">
          {loc.lat.toFixed(5)}, {loc.lon.toFixed(5)}
        </span>
      </a>
      <div className="cf-loc__info">
        <strong>{live ? (active ? 'Live location' : 'Live location ended') : 'Location'}</strong>
        <small>
          {loc.acc !== undefined ? `Within ${loc.acc} m` : ''}
          {live && loc.updatedAt ? `${loc.acc !== undefined ? ' · ' : ''}updated ${ago(loc.updatedAt)}` : ''}
          {active ? ` · until ${new Date(loc.live!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
        </small>
        {m.mine && active && m.seq !== null && (
          <button type="button" className="cf-linkbtn" onClick={() => void chatClient.stopLiveLocation(conversationId, m.seq!)}>
            Stop sharing
          </button>
        )}
      </div>
    </div>
  );
}

/** A contact card: open a chat with that person, or save them to your contacts. */
export function ContactCard({ m, onOpenChat }: { m: UiMessage; onOpenChat: (handle: string) => void }): ReactNode {
  const c = m.contact!;
  return (
    <div className="cf-contactcard">
      <span className="cf-tile" aria-hidden="true">
        <Icon name="contact" size={18} />
      </span>
      <span className="cf-contactcard__text">
        <strong>{c.name ?? c.handle}</strong>
        <small>{c.handle}</small>
      </span>
      <span className="cf-contactcard__actions">
        <button type="button" className="rw-btn rw-btn--sm" onClick={() => onOpenChat(c.handle)}>
          Message
        </button>
        {!m.mine && (
          <button type="button" className="rw-btn rw-btn--sm" onClick={() => void contactsStore.save(c.handle).catch(() => undefined)}>
            Save
          </button>
        )}
      </span>
    </div>
  );
}

/** A call in the history: voice or video, how long it lasted, or that it was missed or declined (from my side). */
export function CallCard({ m }: { m: UiMessage }): ReactNode {
  const c = m.call!;
  const missed = c.status === 'missed' || c.status === 'cancelled';
  const label = missed
    ? m.mine
      ? 'No answer'
      : `Missed ${c.video ? 'video' : 'voice'} call`
    : c.status === 'declined'
      ? m.mine
        ? 'Call declined'
        : 'You declined'
      : c.status === 'busy'
        ? 'Busy'
        : c.status === 'failed'
          ? 'Call failed'
          : `${c.video ? 'Video' : 'Voice'} call`;
  return (
    <div className={`cf-callcard${missed && !m.mine ? ' is-missed' : ''}`}>
      <span className="cf-callcard__icon" aria-hidden="true">
        <Icon name={c.video ? 'video' : 'phone'} size={17} />
      </span>
      <span className="cf-callcard__text">
        <strong>{label}</strong>
        <small>{c.dur ? formatDuration(c.dur) : m.mine ? 'Outgoing' : 'Incoming'}</small>
      </span>
    </div>
  );
}
