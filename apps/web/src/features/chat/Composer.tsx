import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { chatClient } from '../../lib/chatClient';
import type { ReplyRef } from '../../lib/chatPayload';
import { IconButton } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Avatar } from './Avatar';
import { EmojiPicker } from './EmojiPicker';

const MAX_FILES_PER_DROP = 10;
/** The field grows with its text up to this height, then scrolls. */
const MAX_FIELD_PX = 160;
const MAX_SUGGESTIONS = 6;

export interface MentionCandidate {
  id: string;
  username: string;
  label: string;
  image?: string | null;
}

/** Keyboard shortcuts that wrap the selection in a formatting marker. */
const WRAP: Record<string, string> = { b: '*', i: '_', e: '`' };

export function Composer({
  conversationId,
  replyTo,
  replyName,
  onClearReply,
  editing,
  onCancelEdit,
  onEditLast,
  members,
}: {
  conversationId: string;
  replyTo: ReplyRef | null;
  replyName?: string | undefined;
  onClearReply: () => void;
  editing: { seq: number; text: string } | null;
  onCancelEdit: () => void;
  /** Arrow-up in an empty field: edit my last message (Telegram and Discord do this). */
  onEditLast: () => void;
  /** Who can be @mentioned here (people with a handle). */
  members: MentionCandidate[];
}): ReactNode {
  const [text, setText] = useState(() => chatClient.getState().local[conversationId]?.draft ?? '');
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const lastTyping = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const emojiBtn = useRef<HTMLButtonElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const draftBeforeEdit = useRef<string | null>(null);

  // Switching conversations: keep this one's draft and show the next one's.
  const convRef = useRef(conversationId);
  useEffect(() => {
    if (convRef.current === conversationId) return;
    chatClient.commitDraft(convRef.current, draftBeforeEdit.current ?? textRef.current);
    draftBeforeEdit.current = null;
    convRef.current = conversationId;
    setText(chatClient.getState().local[conversationId]?.draft ?? '');
  }, [conversationId]);
  useEffect(() => () => chatClient.commitDraft(convRef.current, draftBeforeEdit.current ?? textRef.current), []);

  // A layout effect, so the field holds the message before the browser handles the next keystroke: with a passive
  // effect, typing straight after Arrow-Up could land in the empty field and replace the text being edited.
  useLayoutEffect(() => {
    if (editing) {
      if (draftBeforeEdit.current === null) draftBeforeEdit.current = textRef.current;
      setText(editing.text);
      requestAnimationFrame(() => {
        const el = field.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(el.value.length, el.value.length);
      });
    } else if (draftBeforeEdit.current !== null) {
      setText(draftBeforeEdit.current);
      draftBeforeEdit.current = null;
    }
  }, [editing]);

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_FIELD_PX)}px`;
  }, [text]);

  useLayoutEffect(() => {
    if (replyTo) field.current?.focus({ preventScroll: true });
  }, [replyTo]);

  // The @word being typed at the caret, if any.
  const mention = useMemo(() => {
    const m = /(^|\s)@([a-z0-9_]{0,20})$/i.exec(text.slice(0, caret));
    return m ? { query: m[2]!.toLowerCase(), start: caret - m[2]!.length - 1 } : null;
  }, [text, caret]);
  const suggestions = useMemo(() => {
    if (!mention) return [];
    return members.filter((p) => p.username.startsWith(mention.query) || p.label.toLowerCase().includes(mention.query)).slice(0, MAX_SUGGESTIONS);
  }, [mention, members]);
  useEffect(() => setPick(0), [mention?.query]);

  const update = (value: string, at?: number): void => {
    setText(value);
    setCaret(at ?? value.length);
    if (!editing) chatClient.saveDraft(conversationId, value);
  };

  const insertMention = (p: MentionCandidate): void => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const insert = `@${p.username} `;
    const next = before + insert + after;
    update(next, before.length + insert.length);
    requestAnimationFrame(() => field.current?.setSelectionRange(before.length + insert.length, before.length + insert.length));
  };

  const insertAtCaret = (s: string): void => {
    const el = field.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const next = text.slice(0, start) + s + text.slice(end);
    update(next, start + s.length);
    requestAnimationFrame(() => {
      el?.focus({ preventScroll: true });
      el?.setSelectionRange(start + s.length, start + s.length);
    });
  };

  const send = (): void => {
    const body = text.trim();
    if (editing) {
      void chatClient.editMessage(conversationId, editing.seq, body);
      onCancelEdit();
      return;
    }
    if (!body) return;
    void chatClient.sendMessage(conversationId, body, replyTo ?? undefined);
    update('');
    onClearReply();
  };

  /** Send files; whatever is typed becomes the caption on the first one. */
  const sendFiles = (files: FileList | File[]): void => {
    const list = Array.from(files).slice(0, MAX_FILES_PER_DROP);
    if (!list.length) return;
    const caption = editing ? '' : text.trim();
    list.forEach((file, i) => void chatClient.sendAttachment(conversationId, file, i === 0 ? caption : '', replyTo ?? undefined));
    if (!editing) update('');
    onClearReply();
  };

  const onChange = (value: string, at: number): void => {
    update(value, at);
    const now = Date.now();
    if (now - lastTyping.current > 1500 && value.trim()) {
      lastTyping.current = now;
      chatClient.sendTyping(conversationId);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (suggestions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMention(suggestions[pick]!);
        return;
      }
    }
    if (e.key === 'Escape') {
      if (editing) {
        e.preventDefault();
        onCancelEdit();
      } else if (replyTo) {
        e.preventDefault();
        onClearReply();
      }
      return;
    }
    if (e.key === 'ArrowUp' && !text && !editing) {
      e.preventDefault();
      onEditLast();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    const wrap = mod && !e.altKey ? (e.shiftKey && e.key.toLowerCase() === 'x' ? '~' : !e.shiftKey ? WRAP[e.key.toLowerCase()] : undefined) : undefined;
    if (wrap) {
      const el = e.currentTarget;
      const { selectionStart: s, selectionEnd: t } = el;
      if (s !== t) {
        e.preventDefault();
        const next = text.slice(0, s) + wrap + text.slice(s, t) + wrap + text.slice(t);
        update(next, t + 2);
        requestAnimationFrame(() => el.setSelectionRange(s + 1, t + 1));
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="cf-composer">
      {suggestions.length > 0 && (
        <ul className="cf-mentions" role="listbox" aria-label="Mention someone">
          {suggestions.map((p, i) => (
            <li key={p.id} role="option" aria-selected={i === pick}>
              <button
                type="button"
                className={`cf-mentions__row${i === pick ? ' is-on' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault(); // keep focus in the field
                  insertMention(p);
                }}
              >
                <Avatar image={p.image} label={p.label} size={26} />
                <span>{p.label}</span>
                <small>@{p.username}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <div className="cf-composer__reply is-edit">
          <Icon name="pencil" size={15} />
          <span className="cf-composer__replytext">
            <strong>Editing message</strong>
            <span>{editing.text.slice(0, 80) || 'Caption'}</span>
          </span>
          <IconButton icon="x" label="Cancel editing (Esc)" onClick={onCancelEdit} />
        </div>
      )}
      {replyTo && !editing && (
        <div className="cf-composer__reply">
          <Icon name="reply" size={15} />
          <span className="cf-composer__replytext">
            <strong>Replying{replyName ? ` to ${replyName}` : ''}</strong>
            <span>{replyTo.text.slice(0, 80)}</span>
          </span>
          <IconButton icon="x" label="Cancel reply" onClick={onClearReply} />
        </div>
      )}
      <div className="cf-composer__row">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) sendFiles(e.target.files);
            e.target.value = ''; // allow re-picking the same file
          }}
        />
        {!editing && <IconButton icon="paperclip" label="Attach a file (encrypted before it leaves your browser)" onClick={() => fileInput.current?.click()} />}
        <div className="cf-composer__fieldwrap">
          <textarea
            ref={field}
            className="cf-composer__field"
            rows={1}
            placeholder={editing ? 'Edit message' : 'Message'}
            aria-label="Message"
            value={text}
            onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={(e) => {
              if (e.clipboardData.files.length && !editing) {
                e.preventDefault();
                sendFiles(e.clipboardData.files);
              }
            }}
            onKeyDown={onKeyDown}
          />
          <button ref={emojiBtn} type="button" className="cf-composer__emoji" aria-label="Insert emoji" title="Emoji" onClick={() => setEmojiOpen(true)}>
            <Icon name="smile" size={19} />
          </button>
        </div>
        <button type="button" className="cf-send" aria-label={editing ? 'Save edit' : 'Send'} title={editing ? 'Save (Enter)' : 'Send (Enter)'} disabled={!text.trim() && !editing} onClick={send}>
          <Icon name={editing ? 'check' : 'send'} size={18} />
        </button>
      </div>
      {emojiOpen && (
        <EmojiPicker
          anchor={emojiBtn.current}
          onClose={() => setEmojiOpen(false)}
          onPick={(e) => {
            setEmojiOpen(false);
            insertAtCaret(e);
          }}
        />
      )}
    </div>
  );
}
