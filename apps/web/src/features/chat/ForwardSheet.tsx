import { useMemo, useState, type ReactNode } from 'react';
import { chatClient, type ChatState } from '../../lib/chatClient';
import { fold } from '../../lib/chatSearch';
import { contactLabel, useContacts } from '../../lib/contacts';
import { conversationLabel, peerLabel } from '../../lib/displayPref';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { Avatar, GroupMark } from './Avatar';

/**
 * Choose where to forward messages. Each target gets its own encrypted copy, marked "Forwarded", without the name of
 * whoever wrote it originally.
 */
export function ForwardSheet({
  state,
  sourceId,
  messageIds,
  onClose,
  onDone,
}: {
  state: ChatState;
  sourceId: string;
  messageIds: string[];
  onClose: () => void;
  onDone: (sent: number, targets: string[]) => void;
}): ReactNode {
  const { contacts } = useContacts();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => {
    const q = fold(query.trim());
    return state.conversations
      .map((c) => {
        const base = c.peers[0];
        const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
        const label = c.kind !== 'group' && peer ? contactLabel(peer, contacts) : conversationLabel({ ...c, peers: peer ? [peer] : c.peers });
        return { c, peer, label };
      })
      .filter((r) => !q || fold(r.label).includes(q));
  }, [state.conversations, state.profiles, contacts, query]);

  const toggle = (id: string): void => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const send = async (): Promise<void> => {
    setBusy(true);
    try {
      const sent = await chatClient.forwardMessages(sourceId, messageIds, picked);
      onDone(sent, picked);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet label="Forward" title={messageIds.length > 1 ? `Forward ${messageIds.length} messages` : 'Forward message'} onClose={onClose} width={420}>
      <div className="cf-pick">
        <input className="rw-field" type="search" placeholder="Search chats" aria-label="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} data-autofocus />
        <ul className="cf-pick__list">
          {rows.map(({ c, peer, label }) => {
            const on = picked.includes(c.id);
            return (
              <li key={c.id}>
                <button type="button" className={`cf-pick__row${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => toggle(c.id)}>
                  {c.kind === 'group' ? <GroupMark size={34} /> : <Avatar image={peer?.image} label={peer ? peerLabel(peer) : '?'} size={34} />}
                  <span className="cf-pick__label">{label}</span>
                  <span className="cf-pick__check" aria-hidden="true">
                    {on && <Icon name="check" size={14} />}
                  </span>
                </button>
              </li>
            );
          })}
          {!rows.length && <li className="cf-pick__none">No chats match.</li>}
        </ul>
        <div className="cf-pick__foot">
          <span>{picked.length ? `${picked.length} selected` : 'Choose one or more chats'}</span>
          <button type="button" className="rw-btn rw-btn--primary" disabled={!picked.length || busy} onClick={() => void send()}>
            <Icon name="forward" size={16} />
            {busy ? 'Forwarding…' : 'Forward'}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
