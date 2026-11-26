import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { attachmentUrl, formatBytes, isRenderableImage, type AttachmentRef } from '../../lib/attachments';
import { chatClient, type UiMessage } from '../../lib/chatClient';
import { Icon } from '../../ui/Icon';
import { hueOf } from './Avatar';
import { useLongPress } from './ContextMenu';
import { MessageText, type MentionInfo } from './MessageText';

export type Receipt = 'pending' | 'failed' | 'sent' | 'delivered' | 'read';

const RECEIPT_LABEL: Record<Receipt, string> = {
  pending: 'Sending',
  failed: 'Not sent',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
};

export function Bubble({
  m,
  cont,
  who,
  receipt,
  myId,
  conversationId,
  highlight,
  flash,
  replyName,
  resolveMention,
  onMenu,
  onJump,
  onInfo,
}: {
  m: UiMessage;
  cont: boolean;
  who?: string | undefined;
  receipt: Receipt;
  myId: string;
  conversationId: string;
  highlight?: string | undefined;
  flash?: boolean;
  replyName?: string | undefined;
  resolveMention: (handle: string) => MentionInfo | null;
  onMenu: (seq: number, x: number, y: number) => void;
  onJump: (seq: number) => void;
  onInfo: (seq: number) => void;
}): ReactNode {
  const press = useLongPress((x, y) => {
    if (m.seq !== null) onMenu(m.seq, x, y);
  });
  const time = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const mentionsMe = !m.mine && !!m.mentions?.includes(myId);
  return (
    <div
      id={m.seq !== null ? `msg-${conversationId}-${m.seq}` : undefined}
      className={`cf-msg ${m.mine ? 'cf-msg--out' : 'cf-msg--in'}${cont ? ' is-cont' : ''}${m.pending ? ' is-pending' : ''}${m.failed ? ' is-failed' : ''}${flash ? ' is-flash' : ''}${mentionsMe ? ' is-mention' : ''}`}
    >
      <div className="cf-msg__line">
        <div {...press} className={`cf-bubble${m.deleted ? ' is-deleted' : ''}`}>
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
              {m.attachment && <Attachment att={m.attachment} />}
              {m.text && <MessageText text={m.text} resolveMention={resolveMention} highlight={highlight} />}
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
          <button
            type="button"
            className="cf-msg__more"
            aria-label="Message actions"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(m.seq!, m.mine ? r.left - 220 : r.left, r.bottom + 4);
            }}
          >
            <Icon name="more" size={16} />
          </button>
        )}
      </div>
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
    </div>
  );
}

/** A centred line in the timeline for something that happened (a pin), not something someone wrote. */
export function ServiceRow({ m, actor, onJump }: { m: UiMessage; actor: string; onJump: (seq: number) => void }): ReactNode {
  const n = m.service;
  if (!n) return null;
  return (
    <div className="cf-service" id={m.seq !== null ? `msg-${m.conversationId}-${m.seq}` : undefined}>
      <span>
        <Icon name="pin" size={13} />
        {actor} {n.unpin ? 'unpinned' : 'pinned'}{' '}
        <button type="button" onClick={() => onJump(n.targetSeq)}>
          “{n.excerpt}”
        </button>
      </span>
    </div>
  );
}

/**
 * An attachment inside a bubble. Images decrypt and render inline; anything else stays a chip until
 * you ask for it, so a big file isn't downloaded just by scrolling past it.
 */
export function Attachment({ att }: { att: AttachmentRef }): ReactNode {
  const isImage = isRenderableImage(att.mime);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!isImage) return;
    let cancelled = false;
    setLoading(true);
    attachmentUrl(att)
      .then((u) => !cancelled && setUrl(u))
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [att, isImage]);

  if (error) {
    return (
      <p className="cf-bubble__note is-error">
        <Icon name="alert" size={14} /> {error}
      </p>
    );
  }

  if (isImage) {
    if (!url) {
      return <div className="cf-bubble__imgwait">{loading && <span className="cf-spinner" aria-label="Decrypting" />}</div>;
    }
    return (
      <a href={url} target="_blank" rel="noreferrer noopener" className="cf-bubble__imglink">
        <img src={url} alt={att.name} className="cf-bubble__img" />
      </a>
    );
  }

  return (
    <div className="cf-att">
      <span className="cf-att__icon" aria-hidden="true">
        <Icon name="file" size={17} />
      </span>
      <span className="cf-att__text">
        <span className="cf-att__name">{att.name}</span>
        <span className="cf-att__size">{formatBytes(att.size)}</span>
      </span>
      <button
        type="button"
        className="cf-iconbtn"
        aria-label={`Save ${att.name}`}
        title="Decrypt and save"
        disabled={loading}
        onClick={() => {
          setLoading(true);
          setError(null);
          void saveAttachment(att)
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            .finally(() => setLoading(false));
        }}
      >
        {loading ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name="download" size={17} />}
      </button>
    </div>
  );
}

/** Decrypt an attachment and hand it to the browser as a download. */
export async function saveAttachment(att: AttachmentRef): Promise<void> {
  const url = await attachmentUrl(att);
  const a = document.createElement('a');
  a.href = url;
  a.download = att.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
