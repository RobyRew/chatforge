import { MESSAGE_TTLS, REPORT_REASONS, type ConversationSummary, type ReportReason } from '@chatforge/types';
import { useState, type ReactNode } from 'react';
import { chatClient, excerpt, isMuted, ttlLabel, type ChatState } from '../../lib/chatClient';
import { plainText } from '../../lib/markdown';
import { Icon } from '../../ui/Icon';
import type { MenuEntry } from '../../ui/Sheet';
import { Sheet } from '../../ui/Sheet';

const HOUR = 3_600_000;

function run(p: Promise<unknown>): void {
  p.catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)));
}

/**
 * The actions on a conversation shared by its row in the list and the ⋯ menu in its header: pin, mute, archive, mark
 * read/unread, clear, delete. All are my own view of it; nobody else sees them.
 */
export function conversationEntries(c: ConversationSummary, opts: { unread: number; onCleared?: () => void; onFolders?: () => void } = { unread: 0 }): MenuEntry[] {
  const s = c.settings;
  const muted = isMuted(c);
  const isDm = c.kind !== 'group';
  return [
    { label: s?.pinned ? 'Unpin' : 'Pin to top', icon: 'tack', onSelect: () => run(chatClient.setPinned(c.id, !s?.pinned)) },
    muted
      ? { label: 'Unmute', icon: 'bell', onSelect: () => run(chatClient.setMuted(c.id, null)) }
      : { label: 'Mute for 8 hours', icon: 'bellOff', onSelect: () => run(chatClient.setMuted(c.id, Date.now() + 8 * HOUR)) },
    !muted && { label: 'Mute for 1 week', icon: 'bellOff', onSelect: () => run(chatClient.setMuted(c.id, Date.now() + 7 * 24 * HOUR)) },
    !muted && { label: 'Mute always', icon: 'bellOff', hint: 'Mentions still notify you', onSelect: () => run(chatClient.setMuted(c.id, 'forever')) },
    opts.unread > 0 || s?.markedUnread
      ? { label: 'Mark as read', icon: 'checks', onSelect: () => run(chatClient.setUnread(c.id, false)) }
      : { label: 'Mark as unread', icon: 'message', onSelect: () => run(chatClient.setUnread(c.id, true)) },
    { label: s?.archived ? 'Unarchive' : 'Archive', icon: 'archive', onSelect: () => run(chatClient.setArchived(c.id, !s?.archived)) },
    opts.onFolders && { label: 'Add to folder…', icon: 'folder', onSelect: opts.onFolders },
    'separator',
    {
      label: 'Clear chat',
      icon: 'minusCircle',
      hint: 'Only on this device',
      onSelect: () => {
        if (window.confirm('Remove every message of this chat from this device? Others keep theirs, and this cannot be undone here.')) {
          run(chatClient.clearChat(c.id).then(() => opts.onCleared?.()));
        }
      },
    },
    isDm && {
      label: 'Delete chat',
      icon: 'trash',
      danger: true,
      hint: 'Clears it here and archives it',
      onSelect: () => {
        if (window.confirm('Delete this chat from this device? A new message brings it back.')) run(chatClient.deleteChat(c.id));
      },
    },
  ].filter(Boolean) as MenuEntry[];
}

/** Choose the disappearing-message timer; everyone in the chat sees the change as a notice. */
export function TimerSheet({ conversation, onClose }: { conversation: ConversationSummary; onClose: () => void }): ReactNode {
  const current = conversation.messageTtl ?? null;
  const [busy, setBusy] = useState(false);
  const pick = async (seconds: number | null): Promise<void> => {
    setBusy(true);
    try {
      await chatClient.setTimer(conversation.id, seconds);
      onClose();
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <Sheet label="Disappearing messages" title="Disappearing messages" onClose={onClose} width={380}>
      <div className="cf-optlist">
        <p className="cf-form__note">
          New messages disappear for everyone this long after they are sent. The server deletes them too, so it holds even for someone who is offline.
          Anyone can still copy or photograph a message before then.
        </p>
        {[null, ...MESSAGE_TTLS].map((sec) => (
          <button key={sec ?? 'off'} type="button" className={`cf-optlist__row${current === sec ? ' is-on' : ''}`} disabled={busy} onClick={() => void pick(sec)} aria-pressed={current === sec}>
            <span>{sec === null ? 'Off' : ttlLabel(sec)}</span>
            {current === sec && <Icon name="check" size={16} />}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

const REASON_LABEL: Record<ReportReason, string> = {
  spam: 'Spam or scam',
  harassment: 'Harassment or bullying',
  abuse: 'Hate or abuse',
  impersonation: 'Pretending to be someone else',
  illegal: 'Illegal content',
  other: 'Something else',
};

/**
 * Report someone to the moderators. The server cannot read the chat, so the report carries only what you choose here:
 * the reason, your words, and (if ticked) their last few messages as decrypted on this device.
 */
export function ReportSheet({
  conversation,
  userId,
  userLabel,
  state,
  onClose,
}: {
  conversation: ConversationSummary;
  userId: string;
  userLabel: string;
  state: ChatState;
  onClose: () => void;
}): ReactNode {
  const [reason, setReason] = useState<ReportReason>('spam');
  const [details, setDetails] = useState('');
  const [attach, setAttach] = useState(true);
  const [block, setBlock] = useState(true);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const theirs = (state.messages[conversation.id] ?? []).filter((m) => m.senderId === userId && !m.deleted && !m.service && (m.text || m.attachment || m.poll)).slice(-5);

  const send = async (): Promise<void> => {
    setBusy(true);
    try {
      await chatClient.report({
        conversationId: conversation.id,
        userId,
        reason,
        ...(details.trim() ? { details: details.trim() } : {}),
        ...(attach && theirs.length ? { evidence: theirs.map((m) => ({ senderId: m.senderId, text: plainText(m.text) || excerpt(m, 300), ts: m.ts })) } : {}),
        block,
      });
      setDone(true);
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Sheet label="Report sent" title="Report sent" onClose={onClose} width={400}>
        <p className="cf-form__note">Thanks. The moderators will look at it{block ? `, and ${userLabel} is blocked` : ''}.</p>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn rw-btn--primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet label={`Report ${userLabel}`} title={`Report ${userLabel}`} onClose={onClose} width={440}>
      <form
        className="cf-form"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <fieldset className="cf-form__field">
          <legend>What is wrong?</legend>
          <div className="cf-optlist">
            {REPORT_REASONS.map((r) => (
              <label key={r} className={`cf-optlist__row${reason === r ? ' is-on' : ''}`}>
                <input type="radio" name="reason" checked={reason === r} onChange={() => setReason(r)} />
                <span>{REASON_LABEL[r]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="cf-form__field">
          <span>Anything to add (optional)</span>
          <textarea className="rw-field" rows={3} maxLength={2000} value={details} onChange={(e) => setDetails(e.target.value)} />
        </label>
        <label className="cf-form__check">
          <input type="checkbox" checked={attach} disabled={!theirs.length} onChange={(e) => setAttach(e.target.checked)} />
          <span>
            Include their last {theirs.length || ''} message{theirs.length === 1 ? '' : 's'}
            <small>Decrypted on this device and sent with the report; the moderators see nothing else from this chat.</small>
          </span>
        </label>
        <label className="cf-form__check">
          <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />
          <span>Also block {userLabel}</span>
        </label>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="rw-btn rw-btn--danger" disabled={busy}>
            <Icon name="flag" size={16} />
            {busy ? 'Sending…' : 'Send report'}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
