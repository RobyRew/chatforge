import type { ChatFolder, ConversationSummary } from '@chatforge/types';
import { useMemo, useState, type ReactNode } from 'react';
import { excerpt, inFolder, isMuted, typingUsers, unreadCount, type ChatState, type UiMessage } from '../../lib/chatClient';
import { fold, searchMessages, type SearchHit } from '../../lib/chatSearch';
import { contactLabel, useContacts } from '../../lib/contacts';
import { conversationLabel, peerLabel } from '../../lib/displayPref';
import { plainText } from '../../lib/markdown';
import { noticeText } from '../../lib/notices';
import { Icon } from '../../ui/Icon';
import { Avatar, GroupMark, PresenceDot, presenceKind, SavedMark } from './Avatar';
import { conversationEntries } from './ChatActions';
import { ContextMenu, useLongPress } from './ContextMenu';
import { FolderPickSheet } from './Folders';
import { ListeningLine, PlayingBars } from './ListeningTo';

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
  if (m.service) return <em>{noticeText(m.service, m.mine ? 'You' : 'Someone', () => 'someone')}</em>;
  const who = m.mine ? 'You: ' : '';
  if (m.poll || m.location || m.contact || m.once || m.viewed || m.call || (m.attachment && !m.text)) return `${who}${excerpt(m, 120)}`;
  return `${who}${plainText(m.text).replace(/\s+/g, ' ')}`;
}

/** Pinned chats first, then most recent first: the newest message here (as this device knows it) or the server's time. */
export function sortConversations(state: ChatState): ConversationSummary[] {
  const at = (c: ConversationSummary): number => Math.max(lastShown(state, c.id)?.ts ?? 0, c.lastMessageAt ?? c.createdAt ?? 0);
  return [...state.conversations].sort((a, b) => Number(!!b.settings?.pinned) - Number(!!a.settings?.pinned) || at(b) - at(a));
}

/** A built-in filter, or one of my folders as `f:<id>`. */
export type ListFilter = 'all' | 'unread' | 'personal' | 'groups' | `f:${string}`;

/** The chats a folder shows (message requests never; archived ones unless the folder leaves them out). */
export function folderRows(state: ChatState, folder: ChatFolder, contactIds: ReadonlySet<string>): ConversationSummary[] {
  return sortConversations(state).filter((c) => inFolder(state, folder, c, contactIds));
}
/** Which part of the list is shown: the main list, the archive, or message requests. */
export type ListView = 'main' | 'archived' | 'requests';

const isRequest = (c: ConversationSummary): boolean => c.settings?.accepted === false;
const isArchived = (c: ConversationSummary): boolean => !!c.settings?.archived && !isRequest(c);

/** Unread for the badge: real unread messages, or 1 when marked unread by hand. */
export function badgeCount(state: ChatState, c: ConversationSummary): number {
  const n = unreadCount(state, c.id);
  return n || (c.settings?.markedUnread ? 1 : 0);
}

export function ConversationList({
  state,
  activeId,
  query,
  filter,
  view,
  onView,
  onSelect,
  onOpenHit,
  onNew,
}: {
  state: ChatState;
  activeId: string | null;
  query: string;
  filter: ListFilter;
  view: ListView;
  onView: (v: ListView) => void;
  onSelect: (id: string) => void;
  onOpenHit: (hit: SearchHit) => void;
  onNew: () => void;
}): ReactNode {
  const { contacts } = useContacts();
  const contactIds = useMemo(() => new Set(contacts.map((c) => c.id)), [contacts]);
  const sorted = useMemo(() => sortConversations(state), [state]);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [foldersFor, setFoldersFor] = useState<string | null>(null);
  const folder = filter.startsWith('f:') ? state.folders.find((f) => f.id === filter.slice(2)) : undefined;

  const labelOf = (c: ConversationSummary): { label: string; peer: ConversationSummary['peers'][number] | undefined } => {
    const base = c.peers[0];
    const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
    const label = c.kind !== 'group' && peer ? contactLabel(peer, contacts) : conversationLabel({ ...c, peers: peer ? [peer] : c.peers });
    return { label, peer };
  };

  const q = fold(query.trim());
  const archived = sorted.filter(isArchived);
  const requests = sorted.filter(isRequest);
  const pool = q
    ? sorted
    : view === 'archived'
      ? archived
      : view === 'requests'
        ? requests
        : folder
          ? sorted.filter((c) => inFolder(state, folder, c, contactIds))
          : sorted.filter((c) => !isArchived(c) && !isRequest(c));
  const rows = pool.filter((c) => {
    if (q) return fold(labelOf(c).label).includes(q);
    if (view !== 'main' || folder) return true;
    if (filter === 'unread') return badgeCount(state, c) > 0;
    if (filter === 'groups') return c.kind === 'group';
    if (filter === 'personal') return c.kind !== 'group';
    return true;
  });
  const hits = useMemo(() => (query.trim().length >= 2 ? searchMessages(Object.values(state.messages).flat(), query, 60) : []), [state.messages, query]);
  const menuConv = menu ? state.conversations.find((c) => c.id === menu.id) : undefined;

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
      {!q && view !== 'main' && (
        <button type="button" className="cf-listback" onClick={() => onView('main')}>
          <Icon name="chevronLeft" size={16} />
          {view === 'archived' ? 'Archived chats' : 'Message requests'}
        </button>
      )}
      {!q && view === 'main' && requests.length > 0 && (
        <button type="button" className="cf-listentry" onClick={() => onView('requests')}>
          <span className="cf-tile" aria-hidden="true">
            <Icon name="userPlus" size={17} />
          </span>
          <span>Message requests</span>
          <span className="cf-badge">{requests.length}</span>
        </button>
      )}
      {!q && view === 'main' && archived.length > 0 && filter === 'all' && (
        <button type="button" className="cf-listentry" onClick={() => onView('archived')}>
          <span className="cf-tile" aria-hidden="true">
            <Icon name="archive" size={17} />
          </span>
          <span>Archived</span>
          <span className="cf-listentry__count">
            {archived.reduce((n, c) => n + badgeCount(state, c), 0) || archived.length}
          </span>
        </button>
      )}
      {view === 'requests' && !q && <p className="cf-list-note">People you have not saved, writing to you for the first time. They see no read receipts, typing or online status from you until you accept or reply.</p>}
      {q && <p className="cf-list-head">Chats</p>}
      <ul className="cf-rows">
        {rows.map((c) => (
          <Row
            key={c.id}
            c={c}
            state={state}
            active={c.id === activeId}
            label={labelOf(c).label}
            peer={labelOf(c).peer}
            onSelect={onSelect}
            onMenu={(x, y) => setMenu({ id: c.id, x, y })}
          />
        ))}
        {!rows.length && <li className="cf-list-none">{q ? 'No chats match.' : filter === 'unread' ? 'Nothing unread.' : folder ? 'No chats in this folder.' : 'Nothing here.'}</li>}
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
      {menu && menuConv && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label="Chat actions"
          onClose={() => setMenu(null)}
          entries={conversationEntries(menuConv, { unread: badgeCount(state, menuConv), onFolders: () => setFoldersFor(menuConv.id) })}
        />
      )}
      {foldersFor && state.conversations.some((c) => c.id === foldersFor) && (
        <FolderPickSheet state={state} conversation={state.conversations.find((c) => c.id === foldersFor)!} onClose={() => setFoldersFor(null)} />
      )}
    </>
  );
}

function Row({
  c,
  state,
  active,
  label,
  peer,
  onSelect,
  onMenu,
}: {
  c: ConversationSummary;
  state: ChatState;
  active: boolean;
  label: string;
  peer: ConversationSummary['peers'][number] | undefined;
  onSelect: (id: string) => void;
  onMenu: (x: number, y: number) => void;
}): ReactNode {
  const press = useLongPress(onMenu);
  const isGroup = c.kind === 'group';
  const kind = peer && !isGroup ? presenceKind(state.presence[peer.id]) : 'offline';
  const last = lastShown(state, c.id);
  const typists = typingUsers(state, c.id);
  const song = peer && !isGroup && c.kind !== 'self' ? state.listening[peer.id] : undefined;
  const unread = badgeCount(state, c);
  const muted = isMuted(c);
  const draft = !active ? state.local[c.id]?.draft : undefined;
  const blocked = !isGroup && !!peer && state.blocked.includes(peer.id);
  const typingText = typists.length ? (isGroup ? `${typists.length === 1 ? (c.peers.find((p) => p.id === typists[0])?.name ?? 'Someone') : `${typists.length} people`} typing…` : 'typing…') : null;
  // A group's subtitle is its size; a custom status only makes sense for one person.
  const status = c.kind === 'self' ? 'Notes to yourself' : isGroup ? `${c.peers.length + 1} ${c.group?.broadcast ? 'subscribers' : 'members'}` : peer?.statusEmoji || peer?.statusText ? `${peer?.statusEmoji ?? ''} ${peer?.statusText ?? ''}`.trim() : null;
  return (
    <li className="cf-rowwrap">
      <button
        type="button"
        {...press}
        onClick={() => onSelect(c.id)}
        className={`cf-row${active ? ' is-active' : ''}${unread ? ' is-unread' : ''}${muted ? ' is-muted' : ''}`}
        aria-current={active ? 'true' : undefined}
      >
        <span className="cf-row__avatar">
          {c.kind === 'self' ? (
            <SavedMark size={40} />
          ) : isGroup ? (
            <GroupMark size={40} image={c.group?.image} channel={c.group?.broadcast} />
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
            {song && (last || typists.length > 0) && (
              <span className="cf-row__glyph" title={`Listening to ${song.title}${song.artist ? ` · ${song.artist}` : ''}`}>
                <PlayingBars label={`Listening to ${song.title}`} />
              </span>
            )}
            {c.messageTtl ? <Icon name="timer" size={12} className="cf-row__glyph" /> : null}
            {muted && <Icon name="bellOff" size={12} className="cf-row__glyph" />}
            {last && <span className="cf-row__time">{shortTime(last.ts)}</span>}
          </span>
          <span className="cf-row__bottom">
            <span className={`cf-row__sub${typingText ? ' is-typing' : ''}`}>
              {blocked ? (
                <em>Blocked</em>
              ) : (
                (typingText ??
                (draft ? (
                  <>
                    <span className="cf-row__draft">Draft: </span>
                    {plainText(draft).replace(/\s+/g, ' ')}
                  </>
                ) : last ? (
                  preview(last)
                ) : (
                  (status ?? (song ? <ListeningLine song={song} /> : 'No messages yet'))
                )))
              )}
            </span>
            {c.settings?.pinned && !unread && <Icon name="pin" size={13} className="cf-row__pin" />}
            {unread > 0 && (
              <span className={`cf-badge${muted ? ' is-muted' : ''}`} aria-label={`${unread} unread`}>
                {c.settings?.markedUnread && !unreadCount(state, c.id) ? '' : unread > 99 ? '99+' : unread}
              </span>
            )}
          </span>
        </span>
      </button>
      <button
        type="button"
        className="cf-row__more"
        aria-label={`Actions for ${label}`}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onMenu(r.left - 200, r.bottom + 4);
        }}
      >
        <Icon name="more" size={16} />
      </button>
    </li>
  );
}
