import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { canManageGroup, chatClient, slowModeWait } from '../../lib/chatClient';
import type { ReplyRef } from '../../lib/chatPayload';
import { formatDuration, startVoiceRecording, type VoiceRecording } from '../../lib/media';
import { slowLabel } from '../../lib/notices';
import { IconButton } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Menu, Sheet } from '../../ui/Sheet';
import { Avatar } from './Avatar';
import { ContactPicker, LocationSheet, PollSheet } from './ComposeSheets';
import { useLongPress } from './ContextMenu';
import { EmojiPicker } from './EmojiPicker';
import { ScheduleSheet } from './Schedule';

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

/**
 * Slow mode: ms until I may send here again, re-rendering every second while it counts down, and the group's interval
 * (null when I am not held to it). Based on my newest message on this device; the server keeps the real clock.
 */
function useSlowWait(conversationId: string): { wait: number; sec: number | null } {
  const state = useSyncExternalStore(
    (cb) => chatClient.subscribe(cb),
    () => chatClient.getState(),
  );
  const [, tick] = useState(0);
  const conv = state.conversations.find((c) => c.id === conversationId);
  const wait = slowModeWait(state, conv);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => tick((n) => n + 1), Math.min(1000, wait));
    return () => clearTimeout(t);
  });
  return { wait, sec: canManageGroup(conv) ? null : (conv?.group?.slowModeSec ?? null) };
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
  const [attachOpen, setAttachOpen] = useState(false);
  const [sheet, setSheet] = useState<'poll' | 'location' | 'contact' | null>(null);
  const [recording, setRecording] = useState<VoiceRecording | null>(null);
  const [recTick, setRecTick] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const attachBtn = useRef<HTMLButtonElement>(null);
  /** Which picker the hidden file input serves: photos/videos (compressed), a camera capture, documents, view once. */
  const pickMode = useRef<'media' | 'camera' | 'file' | 'once'>('media');
  const lastTyping = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const emojiBtn = useRef<HTMLButtonElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const draftBeforeEdit = useRef<string | null>(null);
  const { wait: slowWait, sec: slowSec } = useSlowWait(conversationId);
  const [sendMenu, setSendMenu] = useState<{ x: number; y: number } | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const sendPress = useLongPress((x, y) => {
    if (!editing && text.trim()) setSendMenu({ x, y });
  });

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

  const send = (opts: { silent?: boolean } = {}): void => {
    const body = text.trim();
    if (editing) {
      void chatClient.editMessage(conversationId, editing.seq, body);
      onCancelEdit();
      return;
    }
    if (!body || slowWait > 0) return;
    void chatClient.sendMessage(conversationId, body, replyTo ?? undefined, opts);
    update('');
    onClearReply();
  };

  /** Send files; whatever is typed becomes the caption on the first one. */
  const sendFiles = (files: FileList | File[], mode: 'media' | 'camera' | 'file' | 'once' = 'media'): void => {
    const list = Array.from(files).slice(0, mode === 'once' ? 1 : MAX_FILES_PER_DROP);
    if (!list.length) return;
    const caption = editing || mode === 'once' ? '' : text.trim();
    list.forEach(
      (file, i) =>
        void chatClient.sendAttachment(conversationId, file, {
          caption: i === 0 ? caption : '',
          ...(replyTo ? { replyTo } : {}),
          ...(mode === 'file' ? { asFile: true } : {}),
          ...(mode === 'once' ? { once: true } : {}),
        }),
    );
    if (!editing && mode !== 'once') update('');
    onClearReply();
  };

  const pickFiles = (mode: 'media' | 'camera' | 'file' | 'once'): void => {
    pickMode.current = mode;
    const input = fileInput.current;
    if (!input) return;
    input.accept = mode === 'file' ? '' : 'image/*,video/*';
    if (mode === 'camera') input.setAttribute('capture', 'environment');
    else input.removeAttribute('capture');
    input.multiple = mode === 'media' || mode === 'file';
    input.click();
  };

  // Voice notes: the meter and timer re-render a few times a second while recording.
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setRecTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [recording]);
  useEffect(() => () => recording?.cancel(), [recording]);

  const startRecording = async (): Promise<void> => {
    setMicError(null);
    try {
      setRecording(await startVoiceRecording());
    } catch (e) {
      setMicError(e instanceof Error && e.name === 'NotAllowedError' ? 'Microphone access was refused. Allow it for this site to record.' : e instanceof Error ? e.message : String(e));
    }
  };
  const finishRecording = async (send: boolean): Promise<void> => {
    const rec = recording;
    if (!rec) return;
    setRecording(null);
    if (!send) {
      rec.cancel();
      return;
    }
    const note = await rec.stop();
    if (note) void chatClient.sendAttachment(conversationId, note.file, { voice: { dur: note.dur, wave: note.wave }, ...(replyTo ? { replyTo } : {}) });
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
      <div className="cf-composer__box">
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
            if (e.target.files) sendFiles(e.target.files, pickMode.current);
            e.target.value = ''; // allow re-picking the same file
          }}
        />
        {recording ? (
          <div className="cf-rec" role="status" aria-live="off">
            <button type="button" className="cf-iconbtn cf-rec__cancel" aria-label="Discard recording" onClick={() => void finishRecording(false)}>
              <Icon name="trash" size={18} />
            </button>
            <span className="cf-rec__dot" aria-hidden="true" />
            <span className="cf-rec__time" data-tick={recTick}>
              {formatDuration(recording.elapsed())}
            </span>
            <span className="cf-rec__meter" aria-hidden="true">
              <i style={{ transform: `scaleX(${0.05 + recording.level() * 0.95})` }} />
            </span>
            <span className="cf-rec__hint">Recording…</span>
          </div>
        ) : (
          <>
            {!editing && (
              <button ref={attachBtn} type="button" className="cf-iconbtn" aria-label="Attach (encrypted before it leaves your browser)" title="Attach" onClick={() => setAttachOpen(true)}>
                <Icon name="paperclip" size={18} />
              </button>
            )}
        <div className="cf-composer__fieldwrap">
          <textarea
            ref={field}
            className="cf-composer__field"
            rows={1}
            placeholder={editing ? 'Edit message' : slowSec ? `Message · slow mode, one every ${slowLabel(slowSec)}` : 'Message'}
            aria-label="Message"
            value={text}
            onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={(e) => {
              if (e.clipboardData.files.length && !editing) {
                e.preventDefault();
                sendFiles(e.clipboardData.files, 'media');
              }
            }}
            onKeyDown={onKeyDown}
          />
          <button ref={emojiBtn} type="button" className="cf-composer__emoji" aria-label="Insert emoji" title="Emoji" onClick={() => setEmojiOpen(true)}>
            <Icon name="smile" size={19} />
          </button>
        </div>
          </>
        )}
        {recording ? (
          <button type="button" className="cf-send" aria-label="Send voice message" title="Send voice message" onClick={() => void finishRecording(true)}>
            <Icon name="send" size={18} />
          </button>
        ) : !text.trim() && !editing ? (
          <button type="button" className="cf-send cf-send--mic" aria-label="Record a voice message" title="Record a voice message" onClick={() => void startRecording()}>
            <Icon name="mic" size={19} />
          </button>
        ) : slowWait > 0 && !editing ? (
          <span
            className="cf-send cf-send--wait"
            role="timer"
            aria-label={`Slow mode: you can send in ${Math.ceil(slowWait / 1000)} seconds`}
            title={slowSec ? `Slow mode: one message every ${slowLabel(slowSec)}` : 'Slow mode'}
          >
            {formatDuration(Math.ceil(slowWait / 1000))}
          </span>
        ) : (
          <button
            type="button"
            className="cf-send"
            aria-label={editing ? 'Save edit' : 'Send'}
            title={editing ? 'Save (Enter)' : 'Send (Enter) · right-click or hold for more'}
            onClick={() => send()}
            {...sendPress}
          >
            <Icon name={editing ? 'check' : 'send'} size={18} />
          </button>
        )}
      </div>
      </div>
      {sendMenu && (
        <Sheet label="Send options" at={sendMenu} width={250} onClose={() => setSendMenu(null)}>
          <Menu
            label="Send options"
            onClose={() => setSendMenu(null)}
            entries={[
              { label: 'Send without sound', icon: 'bellOff', hint: 'A notification with no sound', onSelect: () => send({ silent: true }) },
              { label: 'Send later…', icon: 'calendar', hint: 'Choose a day and time', onSelect: () => setScheduling(true) },
            ]}
          />
        </Sheet>
      )}
      {scheduling && (
        <ScheduleSheet
          conversationId={conversationId}
          text={text}
          replyTo={replyTo ?? undefined}
          onScheduled={() => {
            update('');
            onClearReply();
          }}
          onClose={() => setScheduling(false)}
        />
      )}
      {micError && (
        <p className="cf-composer__error" role="alert">
          {micError}
        </p>
      )}
      {attachOpen && (
        <Sheet label="Attach" anchor={attachBtn.current} width={260} onClose={() => setAttachOpen(false)}>
          <Menu
            label="Attach"
            onClose={() => setAttachOpen(false)}
            entries={[
              { label: 'Photo or video', icon: 'image', onSelect: () => pickFiles('media') },
              { label: 'Camera', icon: 'video', onSelect: () => pickFiles('camera') },
              { label: 'File', icon: 'file', hint: 'Sent as is, not compressed', onSelect: () => pickFiles('file') },
              { label: 'View once', icon: 'eye', hint: 'A photo or video they can open one time', onSelect: () => pickFiles('once') },
              'separator',
              { label: 'Location', icon: 'pin', onSelect: () => setSheet('location') },
              { label: 'Contact', icon: 'contact', onSelect: () => setSheet('contact') },
              { label: 'Poll', icon: 'poll', onSelect: () => setSheet('poll') },
            ]}
          />
        </Sheet>
      )}
      {sheet === 'poll' && <PollSheet conversationId={conversationId} onClose={() => setSheet(null)} />}
      {sheet === 'location' && <LocationSheet conversationId={conversationId} onClose={() => setSheet(null)} />}
      {sheet === 'contact' && <ContactPicker conversationId={conversationId} onClose={() => setSheet(null)} />}
      {emojiOpen && (
        <EmojiPicker
          anchor={emojiBtn.current}
          onClose={() => setEmojiOpen(false)}
          onPick={(e) => {
            setEmojiOpen(false);
            insertAtCaret(e);
          }}
          {...(editing
            ? {}
            : {
                onSticker: (st) => {
                  setEmojiOpen(false);
                  void chatClient.sendSticker(conversationId, st, replyTo ?? undefined);
                  onClearReply();
                },
              })}
        />
      )}
    </div>
  );
}
