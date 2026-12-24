import type { ConversationSummary } from '@chatforge/types';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { canManageGroup, canSend, chatClient, EDIT_WINDOW_MS, excerpt, firstUnreadSeq, isMuted, ttlLabel, typingUsers, unreadCount, type ChatState, type UiMessage } from '../../lib/chatClient';
import type { ReplyRef } from '../../lib/chatPayload';
import { isPlayableVideo, isRenderableImage } from '../../lib/attachments';
import { callManager } from '../../lib/calls';
import { searchMessages } from '../../lib/chatSearch';
import { contactLabel, contactsStore, handleFor, useContacts } from '../../lib/contacts';
import { conversationLabel, peerLabel } from '../../lib/displayPref';
import { loadVerification, type VerificationStatus } from '../../lib/keyVerification';
import { Banner, IconButton } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import type { MenuEntry } from '../../ui/Sheet';
import { Avatar, GroupMark, PresenceDot, presenceKind, SavedMark } from './Avatar';
import { Bubble, ServiceRow, type Receipt } from './Bubble';
import { conversationEntries, ReportSheet, TimerSheet } from './ChatActions';
import { Composer, type MentionCandidate } from './Composer';
import { ContextMenu } from './ContextMenu';
import { Menu, Sheet } from '../../ui/Sheet';
import { ConversationInfo } from './ConversationInfo';
import { ExportSheet } from './ExportSheet';
import { FolderPickSheet } from './Folders';
import { EmojiPicker } from './EmojiPicker';
import { ForwardSheet } from './ForwardSheet';
import { GroupPanel } from './GroupPanel';
import { Lightbox, saveAttachment } from './Media';
import { ListeningLine } from './ListeningTo';
import { MessageInfo } from './MessageInfo';
import type { MentionInfo } from './MessageText';
import { PinnedBar } from './PinnedBar';
import { replyThreads, RepliesSheet } from './Replies';
import { ScheduledSheet, whenLabel } from './Schedule';
import { VerifyKeys } from './VerifyKeys';

const QUICK_EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
/** Consecutive messages from one sender within this window share a bubble group, as in chat-converter's preview. */
const GROUP_WINDOW_MS = 5 * 60_000;
/** Rows rendered at first; "Show earlier messages" adds this many more. Keeps long chats quick to open. */
const WINDOW = 150;
/** Within this distance of the bottom, the view counts as "at the bottom" and follows new messages. */
const NEAR_BOTTOM_PX = 120;

/**
 * Scroll the thread so `el` sits in its middle. Element.scrollIntoView would also scroll every scrollable ancestor,
 * the page included, which moves the whole app frame.
 */
function centerIn(container: HTMLElement, el: HTMLElement, smooth: boolean): void {
  const top = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
  container.scrollTo({ top: Math.max(0, top - container.clientHeight / 2 + el.offsetHeight / 2), behavior: smooth ? 'smooth' : 'auto' });
}

type Row =
  | { type: 'day'; key: string; label: string }
  | { type: 'unread'; key: string; count: number }
  | { type: 'msg'; key: string; m: UiMessage; cont: boolean };

function dayLabel(d: Date): string {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/** Day separators, the "New messages" divider, plus a `cont` flag for messages that continue the previous one's group. */
function toRows(messages: UiMessage[], unreadFrom: number | null, unread: number): Row[] {
  const rows: Row[] = [];
  let day = '';
  let prev: UiMessage | undefined;
  for (const m of messages) {
    const d = new Date(m.ts);
    if (d.toDateString() !== day) {
      day = d.toDateString();
      rows.push({ type: 'day', key: `day-${day}`, label: dayLabel(d) });
      prev = undefined;
    }
    if (unreadFrom !== null && m.seq === unreadFrom) {
      rows.push({ type: 'unread', key: 'unread', count: unread });
      prev = undefined;
    }
    const cont = !!prev && !prev.service && !m.service && prev.senderId === m.senderId && m.ts - prev.ts < GROUP_WINDOW_MS && !prev.deleted && !m.deleted;
    rows.push({ type: 'msg', key: m.id, m, cont });
    prev = m;
  }
  return rows;
}

export function Thread({
  conversation,
  state,
  myId,
  onBack,
  jump,
  onOpenChat,
}: {
  conversation: ConversationSummary;
  state: ChatState;
  myId: string;
  onBack: () => void;
  /** Start or open a chat with someone (a contact card's Message button). */
  onOpenChat: (handle: string) => void;
  /** Show this message once the thread is open (search results, starred messages). */
  jump?: { seq: number; n: number } | null;
}): ReactNode {
  const convId = conversation.id;
  const messages = state.messages[convId] ?? [];
  const base = conversation.peers[0];
  const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
  const presence = base ? state.presence[base.id] : undefined;
  const typists = typingUsers(state, convId);
  const reads = state.reads[convId] ?? {};
  const delivered = state.delivered[convId] ?? {};
  const pins = state.local[convId]?.pins ?? [];
  const isGroup = conversation.kind === 'group';
  const isSelf = conversation.kind === 'self';
  const { contacts } = useContacts();
  const saved = !!peer && contacts.some((c) => c.id === peer.id);

  const bodyRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const atBottomRef = useRef(true);
  const lastCount = useRef(0);
  const [menu, setMenu] = useState<{ seq: number; x: number; y: number } | null>(null);
  const [reactPicker, setReactPicker] = useState<{ seq: number; x: number; y: number } | null>(null);
  const [replyTo, setReplyTo] = useState<ReplyRef | null>(null);
  const [editing, setEditing] = useState<{ seq: number; text: string } | null>(null);
  const [forwarding, setForwarding] = useState<string[] | null>(null);
  const [infoSeq, setInfoSeq] = useState<number | null>(null);
  const [repliesOf, setRepliesOf] = useState<number | null>(null);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const scheduledHere = state.scheduled.filter((s) => s.conversationId === convId);
  const [dragging, setDragging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyStatus, setVerifyStatus] = useState<VerificationStatus>('unverified');
  const [showGroup, setShowGroup] = useState(false);
  const [savingContact, setSavingContact] = useState(false);
  const [limit, setLimit] = useState(WINDOW);
  const [atBottom, setAtBottom] = useState(true);
  const [flashSeq, setFlashSeq] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hitIndex, setHitIndex] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [viewer, setViewer] = useState<{ index: number; once?: number } | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null);
  // Where the "New messages" divider sits: fixed when the conversation opens, so it does not move while reading.
  const [unreadFrom, setUnreadFrom] = useState<number | null>(() => firstUnreadSeq(state, convId));
  const [unreadAtOpen, setUnreadAtOpen] = useState(() => unreadCount(state, convId));

  const people = useMemo(() => conversation.peers.map((p) => ({ ...p, ...state.profiles[p.id] })), [conversation.peers, state.profiles]);
  const unread = unreadCount(state, convId);

  /** Who sent a message, for names over incoming bubbles, reply quotes and notices. */
  const senderLabel = useCallback(
    (senderId: string): string => {
      if (senderId === myId) return 'You';
      const p = people.find((x) => x.id === senderId);
      return p ? contactLabel(p, contacts) : 'Former member';
    },
    [people, contacts, myId],
  );

  const resolveMention = useCallback(
    (handle: string): MentionInfo | null => {
      const p = people.find((x) => x.username?.toLowerCase() === handle);
      return p ? { label: contactLabel(p, contacts), isMe: false } : null;
    },
    [people, contacts],
  );
  const myHandle = useMemo(() => chatClient.myUsername, []);
  const resolveWithMe = useCallback(
    (handle: string): MentionInfo | null => (myHandle && handle === myHandle.toLowerCase() ? { label: 'You', isMe: true } : resolveMention(handle)),
    [myHandle, resolveMention],
  );

  const mentionable: MentionCandidate[] = useMemo(
    () => [
      // @all, for group admins (counted only from an admin, as Discord's @everyone).
      ...(isGroup && canManageGroup(conversation) ? [{ id: '*', username: 'all', label: 'Everyone in this group', image: null }] : []),
      ...people.filter((p) => !!p.username).map((p) => ({ id: p.id, username: p.username!.toLowerCase(), label: contactLabel(p, contacts), image: p.image ?? null })),
    ],
    [people, contacts, isGroup, conversation],
  );

  // Photos and videos the viewer pages through (view-once items open on their own).
  const gallery = useMemo(
    () => messages.filter((m) => !m.deleted && !m.once && !m.viewed && m.attachment && !m.attachment.voice && (isRenderableImage(m.attachment.mime) || isPlayableVideo(m.attachment.mime))),
    [messages],
  );
  const threads = useMemo(() => replyThreads(messages), [messages]);
  /** The message a reply's thread started from: up the chain of replies, as far as this device has them. */
  const rootOf = (m: UiMessage): number => {
    let cur = m;
    const seen = new Set<number>();
    while (cur.replyTo && !seen.has(cur.replyTo.seq)) {
      seen.add(cur.replyTo.seq);
      const up = messages.find((x) => x.seq === cur.replyTo!.seq && !x.deleted);
      if (!up) break;
      cur = up;
    }
    return cur.seq ?? m.seq ?? 0;
  };
  const hits = useMemo(() => (searchOpen ? searchMessages(messages.map((m) => ({ ...m })), query) : []), [searchOpen, messages, query]);
  const visible = useMemo(() => messages.slice(Math.max(0, messages.length - limit)), [messages, limit]);
  const rows = useMemo(() => toRows(visible, unreadFrom, unreadAtOpen), [visible, unreadFrom, unreadAtOpen]);
  const hidden = messages.length - visible.length;

  // A new conversation: reset what belongs to the previous one, place the divider, start at it (or the bottom).
  useEffect(() => {
    const st = chatClient.getState();
    setReplyTo(null);
    setEditing(null);
    setSearchOpen(false);
    setQuery('');
    setLimit(WINDOW);
    setUnreadFrom(firstUnreadSeq(st, convId));
    setUnreadAtOpen(unreadCount(st, convId));
    lastCount.current = 0;
  }, [convId]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = bodyRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  /** Show a message: widen the window if it is older than what is rendered, scroll it to the middle, flash it. */
  const jumpTo = useCallback(
    (seq: number) => {
      const idx = messages.findIndex((m) => m.seq === seq);
      if (idx === -1) {
        setToast('That message is not on this device.');
        return;
      }
      const needed = messages.length - idx + 10;
      if (needed > limit) setLimit(needed);
      setFlashSeq(seq);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const el = document.getElementById(`msg-${convId}-${seq}`);
          if (el && bodyRef.current) centerIn(bodyRef.current, el, true);
        }),
      );
    },
    [messages, limit, convId],
  );

  useEffect(() => {
    if (jump) setTimeout(() => jumpTo(jump.seq), 60);
    // Only a new request (its counter) jumps; later renders must not pull the reader back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump?.n]);

  useEffect(() => {
    if (flashSeq === null) return;
    const t = setTimeout(() => setFlashSeq(null), 1600);
    return () => clearTimeout(t);
  }, [flashSeq]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // Follow new messages when at the bottom (or when I sent one); otherwise leave the reader where they are.
  useLayoutEffect(() => {
    const count = messages.length;
    const first = lastCount.current === 0;
    const grew = count > lastCount.current;
    lastCount.current = count;
    if (first) {
      const el = unreadFrom !== null ? document.getElementById(`msg-${convId}-${unreadFrom}`) : null;
      if (el && bodyRef.current) centerIn(bodyRef.current, el, false);
      else scrollToBottom();
      return;
    }
    const last = messages.at(-1);
    if (grew && (atBottomRef.current || (last?.mine && last.pending))) scrollToBottom(true);
  }, [messages, convId, unreadFrom, scrollToBottom]);
  useEffect(() => {
    if (typists.length && atBottomRef.current) scrollToBottom(true);
  }, [typists.length, scrollToBottom]);

  /** Mark read up to the newest message on screen, when the page is visible. */
  const markVisible = useCallback(() => {
    const el = bodyRef.current;
    if (!el || document.visibilityState !== 'visible') return;
    const bottom = el.getBoundingClientRect().bottom;
    const nodes = el.querySelectorAll<HTMLElement>('[data-seq]');
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]!;
      if (n.getBoundingClientRect().top < bottom - 8) {
        const seq = Number(n.dataset['seq']);
        if (seq > 0) chatClient.markRead(convId, seq);
        break;
      }
    }
  }, [convId]);

  useEffect(() => {
    markVisible();
  }, [messages, markVisible]);
  useEffect(() => {
    const onVis = (): void => markVisible();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
    };
  }, [markVisible]);

  const onScroll = (): void => {
    const el = bodyRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    atBottomRef.current = near;
    if (near !== atBottom) setAtBottom(near);
    markVisible();
  };

  // Search: jump to the current hit whenever the query or position changes.
  useEffect(() => {
    if (!searchOpen) return;
    const hit = hits[hitIndex];
    if (hit?.seq != null) jumpTo(hit.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hitIndex, query, searchOpen]);
  useEffect(() => setHitIndex(0), [query]);

  const toggleContact = async (): Promise<void> => {
    if (!peer) return;
    setSavingContact(true);
    try {
      if (saved) {
        if (window.confirm(`Remove ${contactLabel(peer, contacts)} from your contacts? This chat stays.`)) await contactsStore.remove(peer.id);
      } else {
        await contactsStore.save(handleFor(peer));
      }
    } catch {
      /* the contacts section shows load errors; a failed toggle just leaves the star as it was */
    } finally {
      setSavingContact(false);
    }
  };

  // Surface a changed key in the header without the user having to open the panel — a silent
  // key swap is exactly what this feature exists to catch.
  useEffect(() => {
    // Safety numbers are pairwise; a group has no single "the other person" to compare against.
    if (!base || isGroup) return;
    let cancelled = false;
    void loadVerification(convId, base.id).then((v) => !cancelled && setVerifyStatus(v.status));
    return () => {
      cancelled = true;
    };
  }, [convId, base, isGroup, messages.length]);

  const receiptOf = (m: UiMessage): Receipt => {
    if (m.failed) return 'failed';
    if (m.pending || m.seq === null) return 'pending';
    const others = conversation.peers.map((p) => p.id);
    if (!others.length) return 'sent';
    if (others.every((id) => (reads[id] ?? 0) >= m.seq!)) return 'read';
    if (others.every((id) => (delivered[id] ?? 0) >= m.seq! || (reads[id] ?? 0) >= m.seq!)) return 'delivered';
    return 'sent';
  };

  const editable = (m: UiMessage): boolean => m.mine && m.seq !== null && !m.deleted && !m.service && Date.now() - m.ts < EDIT_WINDOW_MS;
  const editLast = (): void => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (editable(m) && m.text) {
        setEditing({ seq: m.seq!, text: m.text });
        return;
      }
    }
  };

  const menuMsg = menu ? messages.find((m) => m.seq === menu.seq) : undefined;
  const infoMsg = infoSeq !== null ? messages.find((m) => m.seq === infoSeq) : undefined;
  const title = !isGroup && peer ? contactLabel(peer, contacts) : conversationLabel({ ...conversation, peers: peer ? [peer] : conversation.peers });
  const kind = presenceKind(presence);
  const typingLine = typists.length
    ? isGroup
      ? typists.length === 1
        ? `${senderLabel(typists[0]!)} is typing…`
        : typists.length === 2
          ? `${senderLabel(typists[0]!)} and ${senderLabel(typists[1]!)} are typing…`
          : `${typists.length} people are typing…`
      : 'typing…'
    : null;
  const subtitle =
    typingLine ??
    (isSelf
      ? 'Notes to yourself, kept on this device'
      : isGroup
      ? `${conversation.group?.broadcast ? 'Channel · ' : ''}${conversation.peers.length + 1} ${conversation.group?.broadcast ? 'subscribers' : 'members'}`
      : kind === 'away'
        ? 'Away'
        : kind === 'online'
          ? 'Online'
          : presence?.lastSeenAt
            ? `Last seen ${new Date(presence.lastSeenAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
            : 'Offline');
  const song = !isGroup && peer ? state.listening[peer.id] : undefined;
  const status = !isGroup && (peer?.statusEmoji || peer?.statusText) ? `${peer?.statusEmoji ?? ''} ${peer?.statusText ?? ''}`.trim() : null;
  const isRequest = conversation.settings?.accepted === false;
  const blocked = !isGroup && !!base && state.blocked.includes(base.id);
  const canSetTimer = !isGroup || conversation.createdBy === myId;
  const moreEntries: MenuEntry[] = [
    { label: 'Search in chat', icon: 'search', onSelect: () => setSearchOpen(true) },
    { label: 'Chat info and media', icon: 'info', onSelect: () => setInfoOpen(true) },
    !isSelf && !isGroup && { label: verifyStatus === 'verified' ? 'Safety number (verified)' : 'Verify safety number', icon: 'shield', onSelect: () => setVerifying(true) },
    !isSelf && !isGroup && peer && { label: saved ? 'Remove from contacts' : 'Save to contacts', icon: 'star', hint: saved ? undefined : 'They are not told', onSelect: () => void toggleContact() },
    canSetTimer && {
      label: 'Disappearing messages',
      icon: 'timer',
      hint: conversation.messageTtl ? ttlLabel(conversation.messageTtl) : 'Off',
      onSelect: () => setTimerOpen(true),
    },
    { label: 'Export chat…', icon: 'download', hint: 'WhatsApp, Telegram, HTML, Vault', onSelect: () => setExporting(true) },
    'separator',
    ...conversationEntries(conversation, { unread: unreadCount(state, convId), onFolders: () => setFoldersOpen(true) }),
    !isGroup && base && 'separator',
    !isGroup &&
      base &&
      (blocked
        ? { label: 'Unblock', icon: 'block', onSelect: () => void chatClient.unblock(base.id).catch((e: unknown) => chatClient.showError(String(e))) }
        : {
            label: 'Block',
            icon: 'block',
            danger: true,
            hint: 'They are not told',
            onSelect: () => {
              if (window.confirm(`Block ${title}? Their messages stop reaching you, and they stop seeing your online status, profile changes and receipts. They are not told.`)) {
                void chatClient.block(base.id).catch((e: unknown) => chatClient.showError(String(e)));
              }
            },
          }),
    !isGroup && base && { label: 'Report…', icon: 'flag', danger: true, onSelect: () => setReporting(true) },
  ].filter(Boolean) as MenuEntry[];

  const menuEntries: MenuEntry[] =
    menu && menuMsg
      ? [
          ...(menuMsg.deleted
            ? []
            : ([
                {
                  label: 'Reply',
                  icon: 'reply',
                  onSelect: () => {
                    setEditing(null);
                    setReplyTo({ seq: menu.seq, text: excerpt(menuMsg, 120), senderId: menuMsg.senderId });
                  },
                },
                editable(menuMsg) ? { label: 'Edit', icon: 'pencil', onSelect: () => setEditing({ seq: menu.seq, text: menuMsg.text }) } : null,
                menuMsg.text ? { label: 'Copy text', icon: 'copy', onSelect: () => void navigator.clipboard?.writeText(menuMsg.text) } : null,
                { label: 'Forward', icon: 'forward', onSelect: () => setForwarding([menuMsg.id]) },
                { label: pins.includes(menu.seq) ? 'Unpin' : 'Pin', icon: 'pin', hint: 'For everyone', onSelect: () => void chatClient.togglePin(convId, menu.seq) },
                { label: menuMsg.starred ? 'Unstar' : 'Star', icon: 'star', hint: 'Only on this device', onSelect: () => chatClient.toggleStar(convId, menu.seq) },
                menuMsg.attachment ? { label: 'Save file', icon: 'download', onSelect: () => void saveAttachment(menuMsg.attachment!) } : null,
                menuMsg.sticker && menuMsg.attachment
                  ? {
                      label: 'Add to stickers',
                      icon: 'smile',
                      hint: 'Kept on this device',
                      onSelect: () => void chatClient.saveSticker(menuMsg.attachment!).catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e))),
                    }
                  : null,
                threads.counts.get(menu.seq) || menuMsg.replyTo ? { label: 'View thread', icon: 'message', onSelect: () => setRepliesOf(rootOf(menuMsg)) } : null,
                { label: 'Info', icon: 'info', onSelect: () => setInfoSeq(menu.seq) },
                'separator',
                // Only my own messages can be unsent — the server enforces this too.
                menuMsg.mine ? { label: 'Delete for everyone', icon: 'trash', danger: true, onSelect: () => chatClient.deleteMessage(convId, menu.seq) } : null,
              ] satisfies MenuEntry[])),
          { label: 'Remove for me', icon: 'minusCircle', hint: 'Only on this device', onSelect: () => void chatClient.hideMessage(convId, menu.seq) },
        ]
      : [];

  return (
    <div
      className="cf-thread"
      // Depth-counted so moving over child elements doesn't flicker the overlay off.
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        for (const file of Array.from(e.dataTransfer.files).slice(0, 10)) {
          void chatClient.sendAttachment(convId, file, replyTo ? { replyTo } : {});
        }
        setReplyTo(null);
      }}
    >
      <header className="cf-topbar">
        <button type="button" className="cf-back" onClick={onBack} aria-label="Back to conversations">
          <Icon name="chevronLeft" size={20} />
          <span>Chats</span>
        </button>
        <span className="cf-topbar__avatar">
          {isSelf ? (
            <SavedMark size={38} />
          ) : isGroup ? (
            <GroupMark size={38} image={conversation.group?.image} channel={conversation.group?.broadcast} />
          ) : (
            <>
              <Avatar image={peer?.image} label={peer ? peerLabel(peer) : '?'} size={38} />
              <PresenceDot kind={kind} />
            </>
          )}
        </span>
        <button type="button" className="cf-topbar__titles" onClick={() => setInfoOpen(true)} title="Chat info and shared media">
          <span className="cf-topbar__title">{title}</span>
          <span className="cf-topbar__sub">
            <span className={typingLine ? 'is-typing' : kind === 'online' && !isGroup ? 'is-online' : undefined}>{subtitle}</span>
            {status && !typingLine && <span>{status}</span>}
            {song && !typingLine && <ListeningLine song={song} />}
            {conversation.messageTtl && !typingLine ? (
              <span className="cf-topbar__timer">
                <Icon name="timer" size={12} /> {ttlLabel(conversation.messageTtl)}
              </span>
            ) : null}
            {isMuted(conversation) && !typingLine ? (
              <span className="cf-topbar__timer">
                <Icon name="bellOff" size={12} /> Muted
              </span>
            ) : null}
          </span>
        </button>
        <div className="cf-topbar__actions">
          {!isGroup && base && !blocked && !isRequest && (
            <>
              <IconButton icon="phone" label="Voice call" onClick={() => void callManager.start(convId, base.id, false).catch((e: unknown) => setToast(e instanceof Error ? e.message : String(e)))} />
              <IconButton icon="video" label="Video call" onClick={() => void callManager.start(convId, base.id, true).catch((e: unknown) => setToast(e instanceof Error ? e.message : String(e)))} />
            </>
          )}
          {/* On a narrow screen the name needs the room: what is marked cf-topbar__wide is in the More menu too. */}
          <span className="cf-topbar__wide">
            <IconButton icon="search" label="Search in this chat" onClick={() => setSearchOpen((s) => !s)} />
          </span>
          <button ref={moreBtn} type="button" className="cf-iconbtn" aria-label="More" title="More" onClick={() => setMoreOpen(true)}>
            <Icon name="more" size={18} />
          </button>
          {isSelf ? null : isGroup ? (
            <button type="button" className="cf-chipbtn" onClick={() => setShowGroup(true)}>
              <Icon name="users" size={16} />
              <span>{conversation.group?.broadcast ? 'Info' : 'Members'}</span>
              {canManageGroup(conversation) && (conversation.group?.joinRequests?.length ?? 0) > 0 && <span className="cf-badge">{conversation.group!.joinRequests!.length}</span>}
            </button>
          ) : (
            <span className={verifyStatus === 'changed' ? undefined : 'cf-topbar__wide'}>
              <IconButton
                icon="star"
                filled={saved}
                tone={saved ? 'accent' : undefined}
                disabled={savingContact || !peer}
                label={saved ? 'Saved to your contacts — remove' : 'Save to your contacts (they are not notified)'}
                onClick={() => void toggleContact()}
              />
              <button
                type="button"
                className={`cf-chipbtn is-${verifyStatus}`}
                onClick={() => setVerifying(true)}
                title="Compare safety numbers to confirm nobody is intercepting this chat"
              >
                <Icon name={verifyStatus === 'changed' ? 'alert' : 'shield'} size={16} />
                <span>{verifyStatus === 'verified' ? 'Verified' : verifyStatus === 'changed' ? 'Key changed' : 'Verify'}</span>
              </button>
            </span>
          )}
        </div>
      </header>

      {searchOpen && (
        <div className="cf-tsearch" role="search">
          <Icon name="search" size={16} />
          <input
            className="cf-tsearch__field"
            type="search"
            placeholder="Search this chat"
            aria-label="Search this chat"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearchOpen(false);
              if (e.key === 'Enter' && hits.length) setHitIndex((i) => (e.shiftKey ? (i - 1 + hits.length) % hits.length : (i + 1) % hits.length));
            }}
          />
          <span className="cf-tsearch__count" aria-live="polite">
            {query.trim().length >= 2 ? (hits.length ? `${hitIndex + 1} of ${hits.length}` : 'No results') : ''}
          </span>
          <IconButton icon="chevronDown" label="Older match" disabled={!hits.length} onClick={() => setHitIndex((i) => (i + 1) % hits.length)} />
          <IconButton icon="chevronLeft" label="Newer match" disabled={!hits.length} onClick={() => setHitIndex((i) => (i - 1 + hits.length) % hits.length)} />
          <IconButton icon="x" label="Close search" onClick={() => setSearchOpen(false)} />
        </div>
      )}

      {pins.length > 0 && <PinnedBar pins={pins} messages={messages} onJump={jumpTo} onUnpin={(seq) => void chatClient.togglePin(convId, seq)} />}

      <div className="cf-thread__viewport">
      <div className="cf-thread__body" ref={bodyRef} onScroll={onScroll}>
        <div className="cf-thread__inner">
          {messages.length === 0 && (
            <div className="cf-thread__hello">
              <Icon name="lock" size={18} />
              <p>Messages here are end-to-end encrypted. Say hi.</p>
            </div>
          )}
          {hidden > 0 && (
            <button type="button" className="cf-earlier" onClick={() => setLimit((l) => l + WINDOW)}>
              Show earlier messages ({hidden})
            </button>
          )}
          {rows.map((row) =>
            row.type === 'day' ? (
              <div key={row.key} className="cf-day">
                <span>{row.label}</span>
              </div>
            ) : row.type === 'unread' ? (
              <div key={row.key} className="cf-unread-divider" role="separator">
                <span>{row.count > 0 ? `${row.count} new message${row.count === 1 ? '' : 's'}` : 'New messages'}</span>
              </div>
            ) : row.m.service ? (
              <div key={row.key} data-seq={row.m.seq ?? undefined}>
                <ServiceRow m={row.m} actor={senderLabel(row.m.senderId)} onJump={jumpTo} nameOf={(id) => (id === myId ? 'you' : senderLabel(id))} />
              </div>
            ) : (
              <div key={row.key} data-seq={row.m.seq ?? undefined}>
                <Bubble
                  m={row.m}
                  cont={row.cont}
                  who={isGroup && !row.m.mine && !row.cont ? senderLabel(row.m.senderId) : undefined}
                  receipt={receiptOf(row.m)}
                  myId={myId}
                  conversationId={convId}
                  highlight={searchOpen ? query : undefined}
                  flash={flashSeq !== null && row.m.seq === flashSeq}
                  replyName={row.m.replyTo ? senderLabel(row.m.replyTo.senderId) : undefined}
                  resolveMention={resolveWithMe}
                  onMenu={(seq, x, y) => setMenu({ seq, x, y })}
                  onJump={jumpTo}
                  onInfo={setInfoSeq}
                  onOpenMedia={(seq) => {
                    const i = gallery.findIndex((g) => g.seq === seq);
                    if (i !== -1) setViewer({ index: i });
                  }}
                  onOpenOnce={(seq) => setViewer({ index: 0, once: seq })}
                  onOpenChat={onOpenChat}
                  nameOf={senderLabel}
                  replyCount={row.m.seq !== null ? threads.counts.get(row.m.seq) : undefined}
                  onOpenReplies={setRepliesOf}
                />
              </div>
            ),
          )}
          {state.classical.includes(convId) && (
            <Banner icon="lock">
              This chat still uses ChatForge’s earlier encryption. It moves to post-quantum encryption by itself once{' '}
              {isGroup ? 'everyone in it has' : conversation.kind === 'self' ? 'each of your devices has' : `${peer ? contactLabel(peer, contacts) : 'the other person'} has`} opened the
              current version.
            </Banner>
          )}
          {typists.length > 0 && (
            <div className="cf-typing">
              <span className="cf-typing__dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {isGroup ? typingLine : `${peer ? contactLabel(peer, contacts) : 'They'} is typing…`}
            </div>
          )}
        </div>
      </div>

      {!atBottom && (
        <button type="button" className="cf-tobottom" aria-label={unread ? `${unread} unread — go to the newest message` : 'Go to the newest message'} onClick={() => scrollToBottom(true)}>
          <Icon name="chevronDown" size={20} />
          {unread > 0 && <span className="cf-tobottom__badge">{unread > 99 ? '99+' : unread}</span>}
        </button>
      )}

      {toast && (
        <div className="cf-toast" role="status">
          {toast}
        </div>
      )}
      </div>

      {isRequest && base ? (
        <div className="cf-request">
          <p>
            <strong>{title}</strong> wants to message you. Until you accept or reply, they see no read receipts, typing or online status from you.
          </p>
          <div className="cf-request__actions">
            <button type="button" className="rw-btn" onClick={() => void chatClient.deleteChat(convId).catch(() => undefined)}>
              Delete
            </button>
            <button type="button" className="rw-btn rw-btn--danger" onClick={() => void chatClient.block(base.id).then(() => chatClient.deleteChat(convId)).catch(() => undefined)}>
              Block
            </button>
            <button type="button" className="rw-btn rw-btn--primary" onClick={() => void chatClient.acceptRequest(convId).catch(() => undefined)}>
              Accept
            </button>
          </div>
        </div>
      ) : null}

      {!canSend(conversation) && !blocked ? (
        <div className="cf-blockedbar">
          <Icon name="lock" size={15} />
          <span>{conversation.group?.broadcast ? 'Only admins post in this channel. You can react and vote.' : 'Only admins can send messages in this group. You can react and vote.'}</span>
        </div>
      ) : blocked ? (
        <div className="cf-blockedbar">
          <span>You blocked {title}.</span>
          <button type="button" className="rw-btn rw-btn--sm" onClick={() => void chatClient.unblock(base!.id).catch(() => undefined)}>
            Unblock
          </button>
        </div>
      ) : (
        <>
          {scheduledHere.length > 0 && (
            <button type="button" className="cf-scheduledbar" onClick={() => setScheduledOpen(true)}>
              <Icon name="calendar" size={14} />
              {scheduledHere.length === 1
                ? `1 message scheduled for ${whenLabel(scheduledHere[0]!.at)}`
                : `${scheduledHere.length} scheduled messages, the next ${whenLabel(scheduledHere[0]!.at)}`}
            </button>
          )}
      <Composer
        conversationId={convId}
        replyTo={replyTo}
        replyName={replyTo ? (replyTo.senderId === myId ? 'yourself' : senderLabel(replyTo.senderId)) : undefined}
        onClearReply={() => setReplyTo(null)}
        editing={editing}
        onCancelEdit={() => setEditing(null)}
        onEditLast={editLast}
        members={mentionable}
      />
        </>
      )}

      {moreOpen && (
        <Sheet label="Chat menu" anchor={moreBtn.current} width={260} onClose={() => setMoreOpen(false)}>
          <Menu label="Chat menu" entries={moreEntries} onClose={() => setMoreOpen(false)} />
        </Sheet>
      )}
      {timerOpen && <TimerSheet conversation={conversation} onClose={() => setTimerOpen(false)} />}
      {foldersOpen && <FolderPickSheet state={state} conversation={conversation} onClose={() => setFoldersOpen(false)} />}
      {scheduledOpen && <ScheduledSheet state={state} conversationId={convId} onClose={() => setScheduledOpen(false)} />}
      {repliesOf !== null &&
        (() => {
          const root = messages.find((m) => m.seq === repliesOf);
          if (!root) return null;
          return (
            <RepliesSheet
              conversationId={convId}
              root={root}
              replies={threads.members(repliesOf)}
              nameOf={senderLabel}
              resolveMention={resolveWithMe}
              canWrite={canSend(conversation)}
              onJump={(seq) => {
                setRepliesOf(null);
                jumpTo(seq);
              }}
              onClose={() => setRepliesOf(null)}
            />
          );
        })()}
      {exporting && (
        <ExportSheet
          conversation={conversation}
          title={title}
          messages={messages}
          me={{ id: myId, label: 'Me', username: chatClient.myUsername }}
          people={people.map((p) => ({ id: p.id, label: contactLabel(p, contacts), username: p.username ?? null }))}
          onClose={() => setExporting(false)}
        />
      )}
      {reporting && base && <ReportSheet conversation={conversation} userId={base.id} userLabel={title} state={state} onClose={() => setReporting(false)} />}

      {dragging && (
        <div className="cf-dropveil">
          <div className="cf-dropveil__card">
            <Icon name="upload" size={26} />
            <p>Drop to send</p>
            <small>Encrypted before it leaves your browser</small>
          </div>
        </div>
      )}

      {showGroup && <GroupPanel conversation={conversation} state={state} myId={myId} onClose={() => setShowGroup(false)} />}

      {verifying && base && (
        <VerifyKeys
          conversationId={convId}
          peerId={base.id}
          peerLabel={peer ? peerLabel(peer) : 'them'}
          classical={state.classical.includes(convId)}
          onClose={() => {
            setVerifying(false);
            void loadVerification(convId, base.id).then((v) => setVerifyStatus(v.status));
          }}
        />
      )}

      {forwarding && (
        <ForwardSheet
          state={state}
          sourceId={convId}
          messageIds={forwarding}
          onClose={() => setForwarding(null)}
          onDone={(sent, targets) => {
            setForwarding(null);
            setToast(sent ? `Forwarded to ${targets.length} chat${targets.length === 1 ? '' : 's'}` : 'Nothing was forwarded');
          }}
        />
      )}

      {infoOpen && (
        <ConversationInfo
          conversation={conversation}
          state={state}
          title={title}
          subtitle={isGroup ? `${conversation.peers.length + 1} members` : undefined}
          onClose={() => setInfoOpen(false)}
          onJump={jumpTo}
          onOpenMedia={(seq) => {
            const i = gallery.findIndex((g) => g.seq === seq);
            if (i !== -1) setViewer({ index: i });
          }}
        />
      )}

      {infoMsg && <MessageInfo m={infoMsg} conversation={conversation} state={state} onClose={() => setInfoSeq(null)} />}

      {viewer &&
        (viewer.once !== undefined ? (
          (() => {
            const item = messages.find((m) => m.seq === viewer.once);
            return item?.attachment ? (
              <Lightbox
                items={[item]}
                index={0}
                once
                onIndex={() => undefined}
                onClose={() => {
                  setViewer(null);
                  void chatClient.consumeViewOnce(convId, viewer.once!);
                }}
              />
            ) : null;
          })()
        ) : (
          <Lightbox items={gallery} index={Math.min(viewer.index, gallery.length - 1)} onIndex={(index) => setViewer({ index })} onClose={() => setViewer(null)} />
        ))}

      {reactPicker && (
        <EmojiPicker
          at={{ x: reactPicker.x, y: reactPicker.y }}
          label="React with any emoji"
          onClose={() => setReactPicker(null)}
          onPick={(e) => {
            void chatClient.sendReaction(convId, reactPicker.seq, e);
            setReactPicker(null);
          }}
        />
      )}

      {menu && menuMsg && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label="Message actions"
          onClose={() => setMenu(null)}
          header={
            menuMsg.deleted ? undefined : (
              <div className="cf-quick" role="group" aria-label="React">
                {QUICK_EMOJI.map((e) => (
                  <button
                    key={e}
                    type="button"
                    className="cf-quick__btn"
                    aria-label={`React with ${e}`}
                    onClick={() => {
                      void chatClient.sendReaction(convId, menu.seq, e);
                      setMenu(null);
                    }}
                  >
                    {e}
                  </button>
                ))}
                <button
                  type="button"
                  className="cf-quick__btn cf-quick__more"
                  aria-label="More reactions"
                  onClick={() => {
                    setReactPicker({ seq: menu.seq, x: menu.x, y: menu.y });
                    setMenu(null);
                  }}
                >
                  <Icon name="plusCircle" size={18} />
                </button>
              </div>
            )
          }
          entries={menuEntries}
        />
      )}
    </div>
  );
}
