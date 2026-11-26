import { useMemo, useState, type ReactNode } from 'react';
import { chatClient, excerpt, type UiMessage } from '../../lib/chatClient';
import type { ReplyRef } from '../../lib/chatPayload';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { MessageText, type MentionInfo } from './MessageText';

/**
 * Reply threads, as Discord and Slack show them: every message that answers another one (or answers an answer) belongs
 * to the thread of the first. Built from the `replyTo` each message already carries, so nothing new goes over the wire.
 */
export function replyThreads(messages: UiMessage[]): {
  counts: Map<number, number>;
  members: (rootSeq: number) => UiMessage[];
} {
  const children = new Map<number, UiMessage[]>();
  for (const m of messages) {
    if (m.deleted || m.service || !m.replyTo) continue;
    const list = children.get(m.replyTo.seq) ?? [];
    list.push(m);
    children.set(m.replyTo.seq, list);
  }
  const members = (rootSeq: number): UiMessage[] => {
    const out: UiMessage[] = [];
    const seen = new Set<number>([rootSeq]);
    const walk = (seq: number): void => {
      for (const c of children.get(seq) ?? []) {
        if (c.seq !== null && seen.has(c.seq)) continue;
        if (c.seq !== null) seen.add(c.seq);
        out.push(c);
        if (c.seq !== null) walk(c.seq);
      }
    };
    walk(rootSeq);
    return out.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) || a.ts - b.ts);
  };
  const counts = new Map<number, number>();
  // Only messages that are not themselves replies get the count, so a thread shows once, under where it started.
  const replied = new Set(messages.filter((m) => m.replyTo && !m.deleted && !m.service).map((m) => m.seq));
  for (const seq of children.keys()) {
    if (replied.has(seq)) continue;
    counts.set(seq, members(seq).length);
  }
  return { counts, members };
}

/** One thread: where it started, every reply in order, and a field to add to it. */
export function RepliesSheet({
  conversationId,
  root,
  replies,
  nameOf,
  resolveMention,
  canWrite,
  onJump,
  onClose,
}: {
  conversationId: string;
  root: UiMessage;
  replies: UiMessage[];
  nameOf: (userId: string) => string;
  resolveMention: (handle: string) => MentionInfo | null;
  canWrite: boolean;
  onJump: (seq: number) => void;
  onClose: () => void;
}): ReactNode {
  const [text, setText] = useState('');
  // A new reply answers the newest message of the thread, so it stays in it (and quotes what it answers).
  const target = useMemo(() => [...replies].reverse().find((m) => m.seq !== null) ?? root, [replies, root]);
  const send = (): void => {
    const body = text.trim();
    if (!body || target.seq === null) return;
    const ref: ReplyRef = {
      seq: target.seq,
      text: excerpt(target, 120),
      senderId: target.senderId,
    };
    void chatClient.sendMessage(conversationId, body, ref);
    setText('');
  };
  const row = (m: UiMessage, first: boolean): ReactNode => (
    <li key={m.id} className={`cf-replies__item${first ? ' is-root' : ''}`}>
      <button type="button" className="cf-replies__meta" onClick={() => m.seq !== null && onJump(m.seq)} title="Show in the chat">
        <strong>{nameOf(m.senderId)}</strong>
        <time>
          {new Date(m.ts).toLocaleString([], {
            hour: '2-digit',
            minute: '2-digit',
            day: 'numeric',
            month: 'short',
          })}
        </time>
      </button>
      {m.text ? <MessageText text={m.text} resolveMention={resolveMention} /> : <p className="cf-replies__media">{excerpt(m, 120)}</p>}
    </li>
  );
  return (
    <Sheet label="Thread" title="Thread" onClose={onClose} width={440}>
      <div className="cf-replies">
        <ol className="cf-replies__list">
          {row(root, true)}
          {replies.map((m) => row(m, false))}
        </ol>
        {canWrite && (
          <form
            className="cf-replies__compose"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <textarea
              className="rw-field"
              rows={2}
              placeholder="Reply in the thread"
              aria-label="Reply in the thread"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              data-autofocus
            />
            <button type="submit" className="cf-send" aria-label="Send reply" disabled={!text.trim()}>
              <Icon name="send" size={18} />
            </button>
          </form>
        )}
      </div>
    </Sheet>
  );
}
