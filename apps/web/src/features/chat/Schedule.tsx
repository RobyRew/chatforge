import type { ReactNode } from 'react';
import { useState } from 'react';
import { chatClient, excerpt, type ChatState } from '../../lib/chatClient';
import type { ReplyRef } from '../../lib/chatPayload';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';

/** `YYYY-MM-DDTHH:mm` in local time, for a datetime-local field. */
function localInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "Today 21:00", "Tomorrow 09:00", "Sat 28 Nov 14:30". */
export function whenLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = new Date(now);
  if (d.toDateString() === day.toDateString()) return `Today ${time}`;
  day.setDate(day.getDate() + 1);
  if (d.toDateString() === day.toDateString()) return `Tomorrow ${time}`;
  return `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

/** Quick choices: in an hour, this evening at 21:00 (or tomorrow's if past), tomorrow at 09:00, next Monday at 09:00. */
export function quickTimes(now = Date.now()): Array<{ label: string; at: number }> {
  const at = (days: number, h: number): number => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(h, 0, 0, 0);
    return d.getTime();
  };
  const evening = at(0, 21) > now + 10 * 60_000 ? at(0, 21) : at(1, 21);
  const monday = (8 - new Date(now).getDay()) % 7 || 7;
  const options = [
    { label: 'In 1 hour', at: now + 3_600_000 },
    { label: whenLabel(evening, now), at: evening },
    { label: whenLabel(at(1, 9), now), at: at(1, 9) },
    { label: `Monday ${new Date(at(monday, 9)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, at: at(monday, 9) },
  ];
  // Soonest first (late in the evening, tomorrow morning comes before tomorrow evening); a Monday that is tomorrow is
  // offered once.
  return options.sort((a, b) => a.at - b.at).filter((o, i, all) => i === 0 || o.at !== all[i - 1]!.at);
}

/** Pick when to send what is typed. */
export function ScheduleSheet({
  conversationId,
  text,
  replyTo,
  silent,
  onScheduled,
  onClose,
}: {
  conversationId: string;
  text: string;
  replyTo?: ReplyRef | undefined;
  silent?: boolean;
  onScheduled: () => void;
  onClose: () => void;
}): ReactNode {
  const [custom, setCustom] = useState(() => localInput(Date.now() + 3_600_000));
  const [busy, setBusy] = useState(false);
  const pick = async (at: number): Promise<void> => {
    if (at <= Date.now()) return;
    setBusy(true);
    try {
      await chatClient.scheduleMessage(conversationId, text, at, {
        ...(replyTo ? { replyTo } : {}),
        ...(silent ? { silent: true } : {}),
      });
      onScheduled();
      onClose();
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const customAt = new Date(custom).getTime();
  return (
    <Sheet label="Send later" title="Send later" onClose={onClose} width={380}>
      <div className="cf-form">
        <div className="cf-optlist">
          {quickTimes().map((q) => (
            <button key={q.label} type="button" className="cf-optlist__row" disabled={busy} onClick={() => void pick(q.at)}>
              <span>{q.label}</span>
              <Icon name="clock" size={15} />
            </button>
          ))}
        </div>
        <form
          className="cf-form__row"
          onSubmit={(e) => {
            e.preventDefault();
            void pick(customAt);
          }}
        >
          <label className="cf-form__field cf-form__field--grow">
            <span>Another time</span>
            <input className="rw-field" type="datetime-local" value={custom} min={localInput(Date.now())} onChange={(e) => setCustom(e.target.value)} />
          </label>
          <button type="submit" className="rw-btn rw-btn--primary cf-form__rowbtn" disabled={busy || !(customAt > Date.now())}>
            Schedule
          </button>
        </form>
        <p className="cf-form__note">
          It waits on this device and goes from this browser: if ChatForge is not open here at that time, it is sent the next time you open it.
        </p>
      </div>
    </Sheet>
  );
}

/** The messages waiting to go in one conversation: send one now, or cancel it. */
export function ScheduledSheet({ state, conversationId, onClose }: { state: ChatState; conversationId: string; onClose: () => void }): ReactNode {
  const list = state.scheduled.filter((s) => s.conversationId === conversationId);
  const run = (p: Promise<unknown>): void => {
    p.catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)));
  };
  return (
    <Sheet label="Scheduled messages" title="Scheduled messages" onClose={onClose} width={420}>
      <div className="cf-form">
        {list.length ? (
          <ul className="cf-scheduled">
            {list.map((s) => (
              <li key={s.id}>
                <span className="cf-scheduled__when">
                  <Icon name="clock" size={13} />
                  {whenLabel(s.at)}
                  {s.silent ? ' · without sound' : ''}
                </span>
                <span className="cf-scheduled__text">{excerpt({ text: s.text }, 200)}</span>
                <span className="cf-scheduled__actions">
                  <button type="button" className="rw-btn rw-btn--sm" onClick={() => run(chatClient.sendScheduledNow(s.id))}>
                    <Icon name="send" size={13} />
                    Send now
                  </button>
                  <button type="button" className="rw-btn rw-btn--sm" onClick={() => run(chatClient.cancelScheduled(s.id))}>
                    <Icon name="trash" size={13} />
                    Cancel
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="cf-form__note">Nothing is scheduled here.</p>
        )}
        <div className="cf-form__actions">
          <button type="button" className="rw-btn rw-btn--primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Sheet>
  );
}
