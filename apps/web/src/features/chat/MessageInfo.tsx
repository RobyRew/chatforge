import type { ConversationSummary } from '@chatforge/types';
import type { ReactNode } from 'react';
import { excerpt, type ChatState, type UiMessage } from '../../lib/chatClient';
import { contactLabel, useContacts } from '../../lib/contacts';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { MessageText } from './MessageText';

const when = (ts: number): string => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Message details: when it was sent, every earlier version if it was edited, and — for my own messages — who has
 * received and read it. Receipts are positions, not timestamps: the server records how far each member got.
 */
export function MessageInfo({ m, conversation, state, onClose }: { m: UiMessage; conversation: ConversationSummary; state: ChatState; onClose: () => void }): ReactNode {
  const { contacts } = useContacts();
  const seq = m.seq ?? 0;
  const reads = state.reads[conversation.id] ?? {};
  const delivered = state.delivered[conversation.id] ?? {};
  const people = conversation.peers.map((p) => ({ ...p, ...state.profiles[p.id] }));
  const readBy = people.filter((p) => (reads[p.id] ?? 0) >= seq);
  const gotIt = people.filter((p) => (reads[p.id] ?? 0) < seq && (delivered[p.id] ?? 0) >= seq);
  const waiting = people.filter((p) => (delivered[p.id] ?? 0) < seq && (reads[p.id] ?? 0) < seq);

  return (
    <Sheet label="Message info" title="Message info" onClose={onClose} width={420}>
      <div className="cf-info">
        <blockquote className="cf-info__quote">{m.text ? <MessageText text={m.text} /> : excerpt(m) || 'Message'}</blockquote>
        <dl className="cf-info__meta">
          <dt>Sent</dt>
          <dd>{when(m.ts)}</dd>
          {m.editedAt && (
            <>
              <dt>Edited</dt>
              <dd>{when(m.editedAt)}</dd>
            </>
          )}
          {m.forwarded && (
            <>
              <dt>Forwarded</dt>
              <dd>from another chat</dd>
            </>
          )}
        </dl>

        {m.edits && m.edits.length > 0 && (
          <section className="cf-info__section">
            <h3>Earlier versions</h3>
            <ol className="cf-info__edits">
              {[...m.edits].reverse().map((e, i) => (
                <li key={i}>
                  <span className="cf-info__time">{when(e.ts)}</span>
                  <MessageText text={e.text || '(no text)'} />
                </li>
              ))}
            </ol>
          </section>
        )}

        {m.mine && m.seq !== null && (
          <section className="cf-info__section">
            <h3>Receipts</h3>
            <ul className="cf-info__receipts">
              {readBy.map((p) => (
                <li key={p.id}>
                  <Icon name="checks" size={15} className="is-read" />
                  {contactLabel(p, contacts)} <span>read</span>
                </li>
              ))}
              {gotIt.map((p) => (
                <li key={p.id}>
                  <Icon name="checks" size={15} />
                  {contactLabel(p, contacts)} <span>received</span>
                </li>
              ))}
              {waiting.map((p) => (
                <li key={p.id}>
                  <Icon name="check" size={15} />
                  {contactLabel(p, contacts)} <span>not yet received</span>
                </li>
              ))}
            </ul>
            <p className="cf-info__note">Someone who turned read receipts off shows as received once their device has it.</p>
          </section>
        )}
      </div>
    </Sheet>
  );
}
