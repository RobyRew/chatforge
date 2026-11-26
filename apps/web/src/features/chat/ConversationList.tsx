import type { ConversationSummary } from '@chatforge/types';
import { useMemo, type ReactNode } from 'react';
import { typingUsers, unreadCount, type ChatState, type UiMessage } from '../../lib/chatClient';
import { fold, searchMessages, type SearchHit } from '../../lib/chatSearch';
import { contactLabel, useContacts } from '../../lib/contacts';
import { conversationLabel, peerLabel } from '../../lib/displayPref';
import { plainText } from '../../lib/markdown';
import { Icon } from '../../ui/Icon';
import { Avatar, GroupMark, PresenceDot, presenceKind } from './Avatar';

/** "14:05" today, the weekday within a week, otherwise the date. */
export function shortTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: '2-digit' }) });
}

/** The newest thing shown in a conversation's row: a message someone wrote (notices are skipped). */
function lastShown(state: ChatState, id: string): UiMessage | undefined {
  const list = state.messages[id] ?? [];
  for (let i = list.length - 1; i >= 0; i--) if (!list[i]!.service) return list[i];
  return list.at(-1);
}

function preview(m: UiMessage): ReactNode {
  if (m.deleted) return <em>Message deleted</em>;
  if (m.service) return <em>{m.service.unpin ? 'Unpinned a message' : 'Pinned a message'}</em>;
  const who = m.mine ? 'You: ' : '';
  if (m.attachment && !m.text) {
    return (
      <>
        {who}
        <Icon name="paperclip" size={13} className="cf-row__glyph" />
        {m.attachment.name}
      </>
    );
  }
  return `${who}${plainText(m.text).replace(/\s+/g, ' ')}`;
}

/** Most recent first: the newest message here (as this device knows it) or the server's activity time. */
export function sortConversations(state: ChatState): ConversationSummary[] {
  const at = (c: ConversationSummary): number => Math.max(lastShown(state, c.id)?.ts ?? 0, c.lastMessageAt ?? c.createdAt ?? 0);
  return [...state.conversations].sort((a, b) => at(b) - at(a));
}

export interface ConversationLabelInfo {
  label: string;
  peer: (ConversationSummary['peers'][number] & Record<string, unknown>) | undefined;
}

export function ConversationList({
  state,
  activeId,
  query,
  onSelect,
  onOpenHit,
  onNew,
}: {
  state: ChatState;
  activeId: string | null;
  query: string;
  onSelect: (id: string) => void;
  onOpenHit: (hit: SearchHit) => void;
  onNew: () => void;
}): ReactNode {
  const { contacts } = useContacts();
  const sorted = useMemo(() => sortConversations(state), [state]);

  const labelOf = (c: ConversationSummary): { label: string; peer: ConversationSummary['peers'][number] | undefined } => {
    const base = c.peers[0];
    const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
    const label = c.kind !== 'group' && peer ? contactLabel(peer, contacts) : conversationLabel({ ...c, peers: peer ? [peer] : c.peers });
    return { label, peer };
  };

  const q = fold(query.trim());
  const rows = q ? sorted.filter((c) => fold(labelOf(c).label).includes(q)) : sorted;
  const hits = useMemo(() => (query.trim().length >= 2 ? searchMessages(Object.values(state.messages).flat(), query, 60) : []), [state.messages, query]);

  if (!state.conversations.length) {
    return (
      <div className="cf-list-empty">
        <p>No conversations yet.</p>
        <button type="button" className="rw-btn rw-btn--sm" onClick={onNew}>
          <Icon name="pencil" size={14} />
          Start one
        </button>
      </div>
    );
  }

  return (
    <>
      {q && <p className="cf-list-head">Chats</p>}
      <ul className="cf-rows">
        {rows.map((c) => {
          const isGroup = c.kind === 'group';
          const { label, peer } = labelOf(c);
          const kind = peer && !isGroup ? presenceKind(state.presence[peer.id]) : 'offline';
          const active = c.id === activeId;
          const last = lastShown(state, c.id);
          const typists = typingUsers(state, c.id);
          const unread = unreadCount(state, c.id);
          const draft = !active ? state.local[c.id]?.draft : undefined;
          const typingText = typists.length ? (isGroup ? `${typists.length === 1 ? (c.peers.find((p) => p.id === typists[0])?.name ?? 'Someone') : `${typists.length} people`} typing…` : 'typing…') : null;
          // A group's subtitle is its size; a custom status only makes sense for one person.
          const status = isGroup ? `${c.peers.length + 1} members` : peer?.statusEmoji || peer?.statusText ? `${peer?.statusEmoji ?? ''} ${peer?.statusText ?? ''}`.trim() : null;
          return (
            <li key={c.id}>
              <button type="button" onClick={() => onSelect(c.id)} className={`cf-row${active ? ' is-active' : ''}${unread ? ' is-unread' : ''}`} aria-current={active ? 'true' : undefined}>
                <span className="cf-row__avatar">
                  {isGroup ? (
                    <GroupMark size={40} />
                  ) : (
                    <>
                      <Avatar image={peer?.image} label={peer ? peerLabel(peer) : '?'} size={40} />
                      <PresenceDot kind={kind} />
                    </>
                  )}
                </span>
                <span className="cf-row__main">
                  <span className="cf-row__top">
                    <span className="cf-row__title">{label}</span>
                    {/* The emoji beside the name only when the line below shows a message, not the status itself. */}
                    {!isGroup && peer?.statusEmoji && (last || typists.length > 0) && (
                      <span className="cf-row__emoji" title={peer.statusText ?? undefined}>
                        {peer.statusEmoji}
                      </span>
                    )}
                    {last && <span className="cf-row__time">{shortTime(last.ts)}</span>}
                  </span>
                  <span className="cf-row__bottom">
                    <span className={`cf-row__sub${typingText ? ' is-typing' : ''}`}>
                      {typingText ??
                        (draft ? (
                          <>
                            <span className="cf-row__draft">Draft: </span>
                            {plainText(draft).replace(/\s+/g, ' ')}
                          </>
                        ) : last ? (
                          preview(last)
                        ) : (
                          (status ?? 'No messages yet')
                        ))}
                    </span>
                    {unread > 0 && (
                      <span className="cf-badge" aria-label={`${unread} unread`}>
                        {unread > 99 ? '99+' : unread}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
        {q && !rows.length && <li className="cf-list-none">No chats match.</li>}
      </ul>
      {q && (
        <>
          <p className="cf-list-head">Messages</p>
          {hits.length ? (
            <ul className="cf-rows">
              {hits.map((h) => {
                const c = state.conversations.find((x) => x.id === h.conversationId);
                if (!c) return null;
                return (
                  <li key={`${h.conversationId}:${h.id}`}>
                    <button type="button" className="cf-row cf-row--hit" onClick={() => onOpenHit(h)}>
                      <span className="cf-row__main">
                        <span className="cf-row__top">
                          <span className="cf-row__title">{labelOf(c).label}</span>
                          <span className="cf-row__time">{shortTime(h.ts)}</span>
                        </span>
                        <span className="cf-row__sub">
                          {h.snippet.slice(0, h.start)}
                          <mark className="cf-hit">{h.snippet.slice(h.start, h.start + h.length)}</mark>
                          {h.snippet.slice(h.start + h.length)}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="cf-list-none">{query.trim().length < 2 ? 'Type at least two characters.' : 'No messages on this device match.'}</p>
          )}
        </>
      )}
    </>
  );
}
