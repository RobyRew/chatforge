import { useState, type ReactNode } from 'react';
import { chatClient } from '../../lib/chatClient';
import { contactLabel, handleFor, useContacts } from '../../lib/contacts';
import { peerLabel } from '../../lib/displayPref';
import { Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { Avatar } from './Avatar';

const MAX_OPTIONS = 12;

/** Build a poll: a question, 2–12 answers, single or multiple choice, or a quiz with one right answer. */
export function PollSheet({ conversationId, onClose }: { conversationId: string; onClose: () => void }): ReactNode {
  const [q, setQ] = useState('');
  const [opts, setOpts] = useState(['', '']);
  const [multi, setMulti] = useState(false);
  const [quiz, setQuiz] = useState<number | null>(null);
  const filled = opts.map((o) => o.trim()).filter(Boolean);
  const ok = q.trim().length > 0 && filled.length >= 2 && (quiz === null || !!opts[quiz]?.trim());

  const setOpt = (i: number, v: string): void => {
    const next = [...opts];
    next[i] = v;
    // A new empty row appears as the last one is used, up to the limit.
    if (i === next.length - 1 && v.trim() && next.length < MAX_OPTIONS) next.push('');
    setOpts(next);
  };

  const send = (): void => {
    if (!ok) return;
    const clean = opts.map((o) => o.trim());
    const kept = clean.filter(Boolean);
    const quizIndex = quiz === null ? undefined : kept.indexOf(clean[quiz]!);
    void chatClient.sendPoll(conversationId, { q: q.trim(), opts: kept, multi: multi && quizIndex === undefined, ...(quizIndex !== undefined && quizIndex >= 0 ? { quiz: quizIndex } : {}) });
    onClose();
  };

  return (
    <Sheet label="New poll" title="New poll" onClose={onClose} width={420}>
      <form
        className="cf-form"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label className="cf-form__field">
          <span>Question</span>
          <input className="rw-field" value={q} maxLength={300} onChange={(e) => setQ(e.target.value)} placeholder="Ask something" data-autofocus />
        </label>
        <fieldset className="cf-form__field cf-poll-opts">
          <legend>Answers{quiz !== null ? ' — tick the right one' : ''}</legend>
          {opts.map((o, i) => (
            <div key={i} className="cf-poll-opts__row">
              {quiz !== null && (
                <input type="radio" name="quiz" aria-label={`Answer ${i + 1} is right`} checked={quiz === i} disabled={!o.trim()} onChange={() => setQuiz(i)} />
              )}
              <input className="rw-field" value={o} maxLength={200} placeholder={`Answer ${i + 1}`} onChange={(e) => setOpt(i, e.target.value)} />
              {opts.length > 2 && (
                <button type="button" className="cf-iconbtn" aria-label={`Remove answer ${i + 1}`} onClick={() => setOpts(opts.filter((_, j) => j !== i))}>
                  <Icon name="x" size={15} />
                </button>
              )}
            </div>
          ))}
        </fieldset>
        <div className="cf-form__switch">
          <span>Multiple answers</span>
          <Switch checked={multi && quiz === null} disabled={quiz !== null} label="Multiple answers" onChange={setMulti} />
        </div>
        <div className="cf-form__switch">
          <span>Quiz (one right answer)</span>
          <Switch checked={quiz !== null} label="Quiz mode" onChange={(on) => setQuiz(on ? Math.max(0, opts.findIndex((x) => x.trim())) : null)} />
        </div>
        <p className="cf-form__note">Votes are end-to-end encrypted like messages; everyone in the chat sees who voted for what.</p>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="rw-btn rw-btn--primary" disabled={!ok}>
            <Icon name="poll" size={16} />
            Send poll
          </button>
        </div>
      </form>
    </Sheet>
  );
}

const LIVE_OPTIONS: Array<{ minutes: number; label: string }> = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 480, label: '8 hours' },
];

/**
 * Share where I am, once or live. The position is read by the browser (it asks first) and sent encrypted; no map
 * tiles are loaded, so no map provider learns it. A live location updates while this page stays open.
 */
export function LocationSheet({ conversationId, onClose }: { conversationId: string; onClose: () => void }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const share = async (minutes?: number): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await chatClient.sendLocation(conversationId, minutes);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet label="Share location" title="Share location" onClose={onClose} width={380}>
      <div className="cf-locsheet">
        <button type="button" className="cf-locsheet__btn" disabled={busy} onClick={() => void share()}>
          <span className="cf-tile" aria-hidden="true">
            <Icon name="pin" size={18} />
          </span>
          <span>
            <strong>Send my current location</strong>
            <small>Once, as it is now</small>
          </span>
        </button>
        <p className="cf-locsheet__head">Share live location for</p>
        <div className="cf-locsheet__live">
          {LIVE_OPTIONS.map((o) => (
            <button key={o.minutes} type="button" className="rw-btn" disabled={busy} onClick={() => void share(o.minutes)}>
              {o.label}
            </button>
          ))}
        </div>
        <p className="cf-form__note">A live location keeps updating while this page is open, until the time runs out or you stop it.</p>
        {error && (
          <p className="cf-form__error" role="alert">
            {error}
          </p>
        )}
        {busy && <p className="cf-form__note">Getting your location…</p>}
      </div>
    </Sheet>
  );
}

/** Send one of my saved contacts as a card the other person can message or save. */
export function ContactPicker({ conversationId, onClose }: { conversationId: string; onClose: () => void }): ReactNode {
  const { contacts } = useContacts();
  return (
    <Sheet label="Share a contact" title="Share a contact" onClose={onClose} width={400}>
      {contacts.length ? (
        <ul className="cf-pick__list">
          {contacts.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="cf-pick__row"
                onClick={() => {
                  void chatClient.sendContact(conversationId, { handle: handleFor(c), name: c.name || contactLabel(c, contacts) });
                  onClose();
                }}
              >
                <Avatar image={c.image} label={peerLabel(c)} size={34} />
                <span className="cf-pick__label">{contactLabel(c, contacts)}</span>
                <small className="cf-pick__hint">{handleFor(c)}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="cf-form__note">You have no saved contacts yet. Save someone from their chat (☆) or the Contacts tab first.</p>
      )}
    </Sheet>
  );
}
