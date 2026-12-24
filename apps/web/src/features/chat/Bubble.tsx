import { useRef, type CSSProperties, type ReactNode } from 'react';
import type { ConversationPeer } from '@chatforge/types';
import { isPlayableVideo, isRenderableImage } from '../../lib/attachments';
import { chatClient, type UiMessage } from '../../lib/chatClient';
import { noticeText } from '../../lib/notices';
import { Icon } from '../../ui/Icon';
import { peerLabel } from '../../lib/displayPref';
import { Avatar, hueOf } from './Avatar';
import { CallCard, ContactCard, LocationCard, PollCard } from './Cards';
import { useLongPress } from './ContextMenu';
import { MediaBlock, StickerImage } from './Media';
import { MessageText, type MentionInfo } from './MessageText';

export type Receipt = 'pending' | 'failed' | 'sent' | 'delivered' | 'read';

const RECEIPT_LABEL: Record<Receipt, string> = {
  pending: 'Sending',
  failed: 'Not sent',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
};

/** How far a message is dragged to the side before letting go replies to it, and the furthest it follows. */
const SWIPE_AT = 52;
const SWIPE_MAX = 76;

/**
 * Drag a message to the right to reply (touch). Vertical movement stays a scroll; the line follows the finger and
 * springs back.
 */
function useSwipeReply(onReply: (() => void) | undefined): {
  ref: React.RefObject<HTMLDivElement | null>;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: () => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(0);
  const place = (x: number): void => {
    moved.current = x;
    ref.current?.style.setProperty('--swipe', `${x}px`);
    ref.current?.classList.toggle('is-armed', x >= SWIPE_AT);
  };
  return {
    ref,
    onTouchStart: (e) => {
      const t = e.touches[0];
      start.current = onReply && e.touches.length === 1 && t ? { x: t.clientX, y: t.clientY } : null;
    },
    onTouchMove: (e) => {
      const t = e.touches[0];
      if (!start.current || !t) return;
      const dx = t.clientX - start.current.x;
      const dy = Math.abs(t.clientY - start.current.y);
      if (!moved.current && dy > 10) start.current = null;
      else if (dx > 12 && dx > dy * 1.5) place(Math.min(SWIPE_MAX, (dx - 12) * 0.7));
      else if (moved.current) place(0);
    },
    onTouchEnd: () => {
      if (moved.current >= SWIPE_AT) onReply?.();
      if (moved.current) place(0);
      start.current = null;
    },
  };
}

export function Bubble({
  m,
  cont,
  last,
  avatar,
  who,
  receipt,
  myId,
  conversationId,
  highlight,
  flash,
  replyName,
  resolveMention,
  onMenu,
  onReact,
  onReply,
  onJump,
  onInfo,
  onOpenMedia,
  onOpenOnce,
  onOpenChat,
  nameOf,
  replyCount,
  onOpenReplies,
}: {
  m: UiMessage;
  cont: boolean;
  /** The last message of its sender's group: it carries the corner and, in group chats, the sender's picture. */
  last: boolean;
  /** In a group, the sender (null for someone who left); undefined where no picture is shown. */
  avatar?: Pick<ConversationPeer, 'email' | 'name' | 'username' | 'image'> | null | undefined;
  who?: string | undefined;
  receipt: Receipt;
  myId: string;
  conversationId: string;
  highlight?: string | undefined;
  flash?: boolean;
  replyName?: string | undefined;
  resolveMention: (handle: string) => MentionInfo | null;
  onMenu: (seq: number, x: number, y: number) => void;
  onReact: (seq: number, x: number, y: number) => void;
  onReply: () => void;
  onJump: (seq: number) => void;
  onInfo: (seq: number) => void;
  onOpenMedia: (seq: number) => void;
  onOpenOnce: (seq: number) => void;
  onOpenChat: (handle: string) => void;
  nameOf: (userId: string) => string;
  /** How many messages reply to this one (directly or further down the thread). */
  replyCount?: number;
  onOpenReplies?: (seq: number) => void;
}): ReactNode {
  const press = useLongPress((x, y) => {
    if (m.seq !== null) onMenu(m.seq, x, y);
  });
  const time = new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const mentionsMe = !m.mine && !!m.mentions?.includes(myId);
  const sticker = !!m.sticker && !!m.attachment && !m.deleted;
  const live = m.seq !== null && !m.deleted;
  const swipe = useSwipeReply(live ? onReply : undefined);
  // A photo or video fills its bubble; alone, it is the bubble, with the time on top of it.
  const photo = !sticker && !m.deleted && !m.once && !m.viewed && !!m.attachment && !m.attachment.voice && (isRenderableImage(m.attachment.mime) || isPlayableVideo(m.attachment.mime));
  const bare = photo && !m.text && !m.replyTo && !m.story && !m.forwarded && !who && !m.uploading;
  const text = !!m.text && !m.poll && !m.deleted;
  // The time sits at the end of the last line of text: a spacer this wide keeps the words off it.
  const metaWidth = time.length * 6.2 + (m.mine ? 19 : 0) + (m.editedAt ? 40 : 0) + (m.starred ? 14 : 0) + 8;
  return (
    <div
      id={m.seq !== null ? `msg-${conversationId}-${m.seq}` : undefined}
      className={`cf-msg ${m.mine ? 'cf-msg--out' : 'cf-msg--in'}${cont ? ' is-cont' : ''}${m.pending ? ' is-pending' : ''}${m.failed ? ' is-failed' : ''}${flash ? ' is-flash' : ''}${mentionsMe ? ' is-mention' : ''}${last ? ' is-last' : ''}${avatar !== undefined ? ' has-avatar' : ''}`}
    >
      <div
        ref={swipe.ref}
        className="cf-msg__line"
        onTouchStart={swipe.onTouchStart}
        onTouchMove={swipe.onTouchMove}
        onTouchEnd={swipe.onTouchEnd}
        onTouchCancel={swipe.onTouchEnd}
      >
        {live && (
          <span className="cf-msg__swipe" aria-hidden="true">
            <Icon name="reply" size={16} />
          </span>
        )}
        {avatar !== undefined && <span className="cf-msg__avatar">{last && <Avatar image={avatar?.image} label={avatar ? peerLabel(avatar) : '?'} size={28} />}</span>}
        <div
          {...press}
          className={`cf-bubble${m.deleted ? ' is-deleted' : ''}${m.poll || m.location ? ' is-card' : ''}${sticker ? ' is-sticker' : ''}${photo ? ' is-photo' : ''}${bare ? ' is-bare' : ''}${text ? ' is-inline' : ''}`}
          style={text ? ({ '--meta-w': `${(metaWidth / 16).toFixed(3)}rem` } as CSSProperties) : undefined}
        >
          {who && (
            <p className="cf-bubble__who" style={{ '--who-hue': hueOf(who) } as CSSProperties}>
              {who}
            </p>
          )}
          {m.forwarded && !m.deleted && (
            <p className="cf-bubble__fwd">
              <Icon name="forward" size={13} />
              Forwarded
            </p>
          )}
          {m.story && !m.deleted && (
            <p className="cf-bubble__story">
              <span className="cf-bubble__replywho">
                <Icon name="clock" size={12} /> {m.mine ? 'You replied to their story' : 'Replied to your story'}
              </span>
              <span className="cf-bubble__replytext">{m.story.text.slice(0, 120)}</span>
            </p>
          )}
          {m.replyTo && !m.deleted && (
            <button type="button" className="cf-bubble__reply" onClick={() => onJump(m.replyTo!.seq)} title="Show the original message">
              <span className="cf-bubble__replywho">{replyName ?? 'Reply'}</span>
              <span className="cf-bubble__replytext">{m.replyTo.text.slice(0, 120) || 'Message'}</span>
            </button>
          )}
          {m.uploading && (
            <p className="cf-bubble__note">
              <span className="cf-spinner" aria-hidden="true" /> Encrypting and uploading…
            </p>
          )}
          {m.deleted ? (
            <p className="cf-bubble__deleted">
              <Icon name="minusCircle" size={14} />
              This message was deleted
            </p>
          ) : (
            <>
              {sticker ? (
                <StickerImage att={m.attachment!} />
              ) : (
                (m.attachment || m.once || m.viewed) && <MediaBlock m={m} onOpen={() => m.seq !== null && onOpenMedia(m.seq)} onOpenOnce={() => m.seq !== null && onOpenOnce(m.seq)} />
              )}
              {m.poll && <PollCard m={m} myId={myId} conversationId={conversationId} nameOf={nameOf} />}
              {m.location && <LocationCard m={m} conversationId={conversationId} />}
              {m.contact && <ContactCard m={m} onOpenChat={onOpenChat} />}
              {m.call && <CallCard m={m} />}
              {m.text && !m.poll && <MessageText text={m.text} resolveMention={resolveMention} highlight={highlight} />}
            </>
          )}
          <span className="cf-bubble__time">
            {m.starred && <Icon name="star" size={11} filled className="cf-bubble__star" />}
            {m.editedAt && !m.deleted && (
              <button type="button" className="cf-bubble__edited" onClick={() => m.seq !== null && onInfo(m.seq)} title="Show earlier versions">
                edited
              </button>
            )}
            {time}
            {m.mine && !m.deleted && (
              <span className={`cf-ticks is-${receipt}`} aria-label={RECEIPT_LABEL[receipt]} title={RECEIPT_LABEL[receipt]}>
                <Icon name={receipt === 'failed' ? 'alert' : receipt === 'pending' ? 'clock' : receipt === 'sent' ? 'check' : 'checks'} size={13} />
              </span>
            )}
          </span>
        </div>
        {m.seq !== null && (
          <span className="cf-msg__tools">
            {live && (
              <>
                <button
                  type="button"
                  aria-label="React"
                  title="React"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    onReact(m.seq!, m.mine ? r.left - 260 : r.left, r.bottom + 6);
                  }}
                >
                  <Icon name="smile" size={17} />
                </button>
                <button type="button" aria-label="Reply" title="Reply" onClick={onReply}>
                  <Icon name="reply" size={17} />
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="Message actions"
              title="More"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                onMenu(m.seq!, m.mine ? r.left - 220 : r.left, r.bottom + 4);
              }}
            >
              <Icon name="more" size={17} />
            </button>
          </span>
        )}
      </div>
      {!m.deleted && m.reactions && m.reactions.length > 0 && (
        <div className="cf-reactions">
          {m.reactions.map((r) => (
            <button
              key={r.emoji}
              type="button"
              onClick={() => m.seq !== null && void chatClient.sendReaction(conversationId, m.seq, r.emoji)}
              className={`cf-reaction${r.by.includes(myId) ? ' is-mine' : ''}`}
              aria-pressed={r.by.includes(myId)}
            >
              {r.emoji} <span>{r.by.length}</span>
            </button>
          ))}
        </div>
      )}
      {!!replyCount && m.seq !== null && !m.deleted && (
        <button type="button" className="cf-msg__replies" onClick={() => onOpenReplies?.(m.seq!)}>
          <Icon name="message" size={13} />
          {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
        </button>
      )}
      {m.failed && (
        <div className="cf-msg__failed" role="status">
          <span>Not sent</span>
          <button type="button" onClick={() => void chatClient.retrySend(conversationId, m.id)}>
            Retry
          </button>
          <button type="button" onClick={() => void chatClient.discardUnsent(conversationId, m.id)}>
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

/** A centred line in the timeline for something that happened (a pin, a timer change, a group event). */
export function ServiceRow({ m, actor, onJump, nameOf }: { m: UiMessage; actor: string; onJump: (seq: number) => void; nameOf: (userId: string) => string }): ReactNode {
  const n = m.service;
  if (!n) return null;
  const id = m.seq !== null ? `msg-${m.conversationId}-${m.seq}` : undefined;
  if (n.kind === 'pin') {
    return (
      <div className="cf-service" id={id}>
        <span>
          <Icon name="tack" size={13} />
          {actor} {n.unpin ? 'unpinned' : 'pinned'}{' '}
          <button type="button" onClick={() => onJump(n.targetSeq)}>
            “{n.excerpt}”
          </button>
        </span>
      </div>
    );
  }
  return (
    <div className="cf-service" id={id}>
      <span>
        <Icon name={n.kind === 'timer' ? 'timer' : n.kind === 'pq' ? 'shield' : 'users'} size={13} />
        {noticeText(n, actor, nameOf)}
      </span>
    </div>
  );
}
