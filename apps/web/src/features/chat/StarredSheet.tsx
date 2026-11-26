import type { ReactNode } from 'react';
import { excerpt, type ChatState } from '../../lib/chatClient';
import { contactLabel, useContacts } from '../../lib/contacts';
import { conversationLabel } from '../../lib/displayPref';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { shortTime } from './ConversationList';

/** Every message starred on this device, newest first. Stars are local: nobody else sees them. */
export function StarredSheet({ state, onOpen, onClose }: { state: ChatState; onOpen: (conversationId: string, seq: number) => void; onClose: () => void }): ReactNode {
  const { contacts } = useContacts();
  const starred = Object.values(state.messages)
    .flat()
    .filter((m) => m.starred && !m.deleted && m.seq !== null)
    .sort((a, b) => b.ts - a.ts);

  const chatName = (id: string): string => {
    const c = state.conversations.find((x) => x.id === id);
    if (!c) return 'Chat';
    const peer = c.peers[0];
    return c.kind !== 'group' && peer ? contactLabel({ ...peer, ...state.profiles[peer.id] }, contacts) : conversationLabel(c);
  };

  return (
    <Sheet label="Starred messages" title="Starred messages" onClose={onClose} width={440}>
      {starred.length ? (
        <ul className="cf-starred">
          {starred.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                className="cf-starred__row"
                onClick={() => {
                  onOpen(m.conversationId, m.seq!);
                  onClose();
                }}
              >
                <span className="cf-starred__top">
                  <strong>{chatName(m.conversationId)}</strong>
                  <span>{shortTime(m.ts)}</span>
                </span>
                <span className="cf-starred__text">{excerpt(m, 160) || 'Message'}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="cf-starred__empty">
          <Icon name="star" size={22} />
          <p>No starred messages yet. Star a message from its menu to find it here; stars stay on this device.</p>
        </div>
      )}
    </Sheet>
  );
}
