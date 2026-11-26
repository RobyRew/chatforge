import type { StorySettings } from '@chatforge/types';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { attachmentUrl, isPlayableVideo, isRenderableImage, type AttachmentRef } from '../../lib/attachments';
import { chatClient, storyReels, type ChatState, type StoryReel, type UiMessage } from '../../lib/chatClient';
import { STORY_BG_COUNT } from '../../lib/chatPayload';
import { contactLabel, useContacts } from '../../lib/contacts';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { Avatar } from './Avatar';
import { shortTime } from './ConversationList';
import { MessageText } from './MessageText';

/** Text-story backgrounds, deep enough for white text in both themes. */
export const STORY_BACKGROUNDS: string[] = [
  'linear-gradient(135deg, #4f46e5, #9333ea)',
  'linear-gradient(135deg, #0f766e, #0e7490)',
  'linear-gradient(135deg, #b91c1c, #c2410c)',
  'linear-gradient(135deg, #1e3a8a, #1d4ed8)',
  'linear-gradient(135deg, #7c2d12, #a16207)',
  'linear-gradient(135deg, #831843, #be185d)',
  'linear-gradient(135deg, #14532d, #15803d)',
  'linear-gradient(135deg, #111827, #374151)',
].slice(0, STORY_BG_COUNT);

const ITEM_MS = 6000;
const QUICK = ['❤️', '😂', '😮', '😢', '👍', '🔥'];

function run(p: Promise<unknown>): void {
  p.catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)));
}

/** A person's name as I know them, for a reel. */
function useOwnerLabel(state: ChatState): (reel: StoryReel) => string {
  const { contacts } = useContacts();
  return (reel) => {
    if (reel.mine) return 'My story';
    const base = reel.conversation.peers.find((p) => p.id === reel.ownerId);
    return base ? contactLabel({ ...base, ...state.profiles[base.id] }, contacts) : 'Someone';
  };
}

/** The row of stories above the chat list: mine first (tap to post when empty), then everyone sharing theirs with me. */
export function StoriesBar({ state, myName, onOpen, onCompose }: { state: ChatState; myName: string; onOpen: (reelIndex: number) => void; onCompose: () => void }): ReactNode {
  const reels = useMemo(() => storyReels(state, chatClient.myId), [state]);
  const label = useOwnerLabel(state);
  const hasMine = reels.some((r) => r.mine && r.items.length);
  return (
    <div className="cf-storybar" role="list" aria-label="Stories">
      {!reels.some((r) => r.mine) && (
        <button type="button" role="listitem" className="cf-storybar__item" onClick={onCompose} aria-label="My story: add one">
          <span className="cf-storybar__ring is-none">
            <Avatar label={myName} size={46} />
            <span className="cf-storybar__plus" aria-hidden="true">
              <Icon name="plusCircle" size={16} />
            </span>
          </span>
          <span className="cf-storybar__name">My story</span>
        </button>
      )}
      {reels.map((r, i) => {
        const peer = r.conversation.peers.find((p) => p.id === r.ownerId);
        const image = r.mine ? null : (state.profiles[r.ownerId]?.image ?? peer?.image ?? null);
        return (
          <button
            key={r.conversation.id}
            type="button"
            role="listitem"
            className="cf-storybar__item"
            onClick={() => (r.mine && !hasMine ? onCompose() : onOpen(i))}
            aria-label={`${label(r)}${r.unseen ? ', new' : ''}`}
          >
            <span className={`cf-storybar__ring${r.unseen ? ' is-new' : r.items.length ? ' is-seen' : ' is-none'}`}>
              <Avatar image={image} label={r.mine ? myName : label(r)} size={46} />
              {r.mine && (
                <span className="cf-storybar__plus" aria-hidden="true">
                  <Icon name="plusCircle" size={16} />
                </span>
              )}
            </span>
            <span className="cf-storybar__name">{label(r)}</span>
          </button>
        );
      })}
    </div>
  );
}

function useUrl(att: AttachmentRef | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!att) return;
    let live = true;
    attachmentUrl(att)
      .then((u) => live && setUrl(u))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [att]);
  return url;
}

/** One story: text on its background, or a photo or video with its caption. */
function StoryItem({ m, paused, onVideoLength }: { m: UiMessage; paused: boolean; onVideoLength: (ms: number) => void }): ReactNode {
  const url = useUrl(m.attachment);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    if (paused) v.pause();
    else void v.play().catch(() => undefined);
  }, [paused, url]);
  if (m.attachment && isRenderableImage(m.attachment.mime)) {
    return (
      <div className="cf-story__media">
        {url ? <img src={url} alt="" /> : m.attachment.thumb ? <img src={m.attachment.thumb} alt="" className="is-thumb" /> : <span className="cf-spinner" />}
        {m.text && <p className="cf-story__caption">{m.text}</p>}
      </div>
    );
  }
  if (m.attachment && isPlayableVideo(m.attachment.mime)) {
    return (
      <div className="cf-story__media">
        {url ? <video ref={video} src={url} playsInline autoPlay onLoadedMetadata={(e) => onVideoLength(e.currentTarget.duration * 1000)} /> : <span className="cf-spinner" />}
        {m.text && <p className="cf-story__caption">{m.text}</p>}
      </div>
    );
  }
  return (
    <div className="cf-story__text" style={{ background: STORY_BACKGROUNDS[m.bg ?? 0] ?? STORY_BACKGROUNDS[0] } as CSSProperties}>
      <div className="cf-story__words">
        <MessageText text={m.text} resolveMention={() => null} />
      </div>
    </div>
  );
}

/**
 * Stories full screen: one at a time with progress bars, tap the sides to move, hold to pause. On someone else's, a
 * reply field and quick reactions (both go to our DM); on mine, who viewed it, delete, and who can see my stories.
 */
export function StoryViewer({ state, start, onClose, onOpenChat }: { state: ChatState; start: number; onClose: () => void; onOpenChat: (conversationId: string) => void }): ReactNode {
  const reels = useMemo(() => storyReels(state, chatClient.myId), [state]);
  const label = useOwnerLabel(state);
  const { contacts } = useContacts();
  const [reelIndex, setReelIndex] = useState(start);
  const reel = reels[reelIndex];
  const [item, setItem] = useState(() => {
    const r = reels[start];
    if (!r || r.mine) return 0;
    const read = state.myRead[r.conversation.id] ?? 0;
    const i = r.items.findIndex((m) => m.seq !== null && m.seq > read);
    return i === -1 ? 0 : i;
  });
  const [paused, setPaused] = useState(false);
  const [reply, setReply] = useState('');
  const [viewersOpen, setViewersOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [progress, setProgress] = useState(0);
  const [length, setLength] = useState(ITEM_MS);
  const current = reel?.items[item];

  const next = useCallback(() => {
    if (!reel) return onClose();
    if (item < reel.items.length - 1) {
      setItem(item + 1);
      return;
    }
    // On to the next person's stories, as the apps do; mine is only reached by tapping it.
    const after = reels.findIndex((r, i) => i > reelIndex && !r.mine && r.items.length);
    if (after === -1) return onClose();
    setReelIndex(after);
    setItem(0);
  }, [reel, item, reels, reelIndex, onClose]);
  const prev = (): void => {
    if (item > 0) setItem(item - 1);
    else setProgress(0);
  };

  // Viewed: a read receipt on the story conversation (quiet when read receipts are off).
  useEffect(() => {
    if (reel && !reel.mine && current?.seq) chatClient.markRead(reel.conversation.id, current.seq);
  }, [reel, current]);
  useEffect(() => {
    setProgress(0);
    setLength(ITEM_MS);
  }, [reelIndex, item]);
  // Paused while typing a reply, holding, or a sheet is open.
  const held = paused || reply.length > 0 || viewersOpen || settingsOpen;
  useEffect(() => {
    if (held || !current) return;
    const step = 100;
    const t = setInterval(() => setProgress((p) => p + step), step);
    return () => clearInterval(t);
  }, [held, current]);
  useEffect(() => {
    if (progress >= length) next();
  }, [progress, length, next]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') next();
      else if (e.key === 'ArrowLeft') prev();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!reel || !current) {
    return null;
  }
  const viewers = reel.mine && current.seq !== null ? reel.conversation.peers.filter((p) => (state.reads[reel.conversation.id]?.[p.id] ?? 0) >= current.seq!) : [];
  const send = (text: string): void => {
    if (!text.trim()) return;
    run(chatClient.replyToStory(reel.ownerId, current, text).then(() => setReply('')));
  };

  return (
    <div className="cf-story" role="dialog" aria-label={`Stories: ${label(reel)}`}>
      <div className="cf-story__frame">
        <div className="cf-story__bars" aria-hidden="true">
          {reel.items.map((m, i) => (
            <span key={m.id} className="cf-story__bar">
              <i style={{ transform: `scaleX(${i < item ? 1 : i > item ? 0 : Math.min(1, progress / length)})` }} />
            </span>
          ))}
        </div>
        <div className="cf-story__head">
          <Avatar image={reel.mine ? null : (state.profiles[reel.ownerId]?.image ?? null)} label={label(reel)} size={34} />
          <span className="cf-story__who">
            <strong>{label(reel)}</strong>
            <small>{shortTime(current.ts)}</small>
          </span>
          {reel.mine && (
            <>
              <button type="button" className="cf-story__btn" aria-label="Who can see my stories" title="Who can see my stories" onClick={() => setSettingsOpen(true)}>
                <Icon name="users" size={18} />
              </button>
              <button
                type="button"
                className="cf-story__btn"
                aria-label="Delete this story"
                title="Delete this story"
                onClick={() => {
                  if (current.seq !== null && window.confirm('Delete this story for everyone?')) {
                    chatClient.deleteMessage(reel.conversation.id, current.seq);
                    if (reel.items.length <= 1) onClose();
                  }
                }}
              >
                <Icon name="trash" size={18} />
              </button>
            </>
          )}
          <button type="button" className="cf-story__btn" aria-label="Close" onClick={onClose}>
            <Icon name="x" size={20} />
          </button>
        </div>
        <div
          className="cf-story__stage"
          onPointerDown={() => setPaused(true)}
          onPointerUp={(e) => {
            setPaused(false);
            const r = e.currentTarget.getBoundingClientRect();
            if (e.clientX - r.left < r.width / 3) prev();
            else next();
          }}
          onPointerLeave={() => setPaused(false)}
        >
          <StoryItem m={current} paused={held} onVideoLength={(ms) => Number.isFinite(ms) && ms > 0 && setLength(Math.min(ms, 60_000))} />
        </div>
        {reel.mine ? (
          <div className="cf-story__foot">
            <button type="button" className="cf-story__views" onClick={() => setViewersOpen(true)}>
              <Icon name="eye" size={16} />
              {viewers.length ? `Viewed by ${viewers.length}` : 'No views yet'}
            </button>
          </div>
        ) : (
          <form
            className="cf-story__foot"
            onSubmit={(e) => {
              e.preventDefault();
              send(reply);
            }}
          >
            <div className="cf-story__quick">
              {QUICK.map((q) => (
                <button key={q} type="button" onClick={() => send(q)} aria-label={`React ${q}`}>
                  {q}
                </button>
              ))}
            </div>
            <div className="cf-story__reply">
              <input className="rw-field" placeholder={`Reply to ${label(reel)}`} aria-label="Reply" value={reply} onChange={(e) => setReply(e.target.value)} />
              <button type="submit" className="cf-send" aria-label="Send reply" disabled={!reply.trim()}>
                <Icon name="send" size={18} />
              </button>
            </div>
          </form>
        )}
      </div>
      {viewersOpen && (
        <Sheet label="Viewed by" title="Viewed by" onClose={() => setViewersOpen(false)} width={340}>
          <div className="cf-optlist">
            {viewers.map((p) => (
              <button
                key={p.id}
                type="button"
                className="cf-optlist__row cf-optlist__row--start"
                onClick={() => {
                  setViewersOpen(false);
                  onClose();
                  const dm = state.conversations.find((c) => c.kind === 'dm' && c.peers[0]?.id === p.id);
                  if (dm) onOpenChat(dm.id);
                }}
              >
                <Avatar image={state.profiles[p.id]?.image ?? p.image} label={contactLabel(p, contacts)} size={28} />
                <span>{contactLabel(p, contacts)}</span>
              </button>
            ))}
            {!viewers.length && <p className="cf-form__note">Nobody has viewed it yet. People who turned read receipts off are not listed.</p>}
          </div>
        </Sheet>
      )}
      {settingsOpen && <StorySettingsSheet state={state} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

/** Post a story: text on a background, or a photo or video with a caption. */
export function StoryComposer({ state, onClose }: { state: ChatState; onClose: () => void }): ReactNode {
  const [mode, setMode] = useState<'text' | 'photo'>('text');
  const [text, setText] = useState('');
  const [bg, setBg] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!file) return setPreview(null);
    const u = URL.createObjectURL(file);
    setPreview(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  const audience = state.storySettings.audience === 'only' ? `Only ${state.storySettings.list.length} people` : state.storySettings.audience === 'except' ? `My contacts except ${state.storySettings.list.length}` : 'My contacts';
  const post = async (): Promise<void> => {
    setBusy(true);
    try {
      await chatClient.postStory(mode === 'photo' && file ? { file, caption: text.trim() } : { text, bg });
      onClose();
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const ready = mode === 'photo' ? !!file : !!text.trim();

  if (settingsOpen) return <StorySettingsSheet state={state} onClose={() => setSettingsOpen(false)} />;
  return (
    <Sheet label="New story" title="New story" onClose={onClose} width={400}>
      <div className="cf-form">
        <div className="cf-emoji__mode" role="tablist" aria-label="Story type">
          <button type="button" role="tab" aria-selected={mode === 'text'} className={mode === 'text' ? 'is-on' : ''} onClick={() => setMode('text')}>
            Text
          </button>
          <button type="button" role="tab" aria-selected={mode === 'photo'} className={mode === 'photo' ? 'is-on' : ''} onClick={() => setMode('photo')}>
            Photo or video
          </button>
        </div>
        {mode === 'text' ? (
          <>
            <div className="cf-storyprev" style={{ background: STORY_BACKGROUNDS[bg] }}>
              <textarea className="cf-storyprev__field" placeholder="Type a status" aria-label="Story text" maxLength={700} value={text} onChange={(e) => setText(e.target.value)} data-autofocus />
            </div>
            <div className="cf-storyswatches" role="radiogroup" aria-label="Background">
              {STORY_BACKGROUNDS.map((b, i) => (
                <button key={b} type="button" role="radio" aria-checked={bg === i} aria-label={`Background ${i + 1}`} className={bg === i ? 'is-on' : ''} style={{ background: b }} onClick={() => setBg(i)} />
              ))}
            </div>
          </>
        ) : (
          <>
            <input ref={input} type="file" accept="image/*,video/*" hidden onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <button type="button" className="cf-storyprev cf-storyprev--media" onClick={() => input.current?.click()}>
              {preview && file?.type.startsWith('image/') ? (
                <img src={preview} alt="" />
              ) : preview ? (
                <video src={preview} muted playsInline />
              ) : (
                <span>
                  <Icon name="image" size={26} />
                  Choose a photo or video
                </span>
              )}
            </button>
            <input className="rw-field" placeholder="Add a caption" aria-label="Caption" maxLength={700} value={text} onChange={(e) => setText(e.target.value)} />
          </>
        )}
        <button type="button" className="cf-storyaudience" onClick={() => setSettingsOpen(true)}>
          <Icon name="users" size={15} />
          <span>Who sees it: {audience}</span>
          <Icon name="chevronRight" size={15} />
        </button>
        <p className="cf-form__note">Gone after 24 hours. Encrypted end to end; viewers reply in your private chat.</p>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="rw-btn rw-btn--primary" disabled={busy || !ready} onClick={() => void post()}>
            {busy ? 'Posting…' : 'Post'}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

/** Who sees my stories: everyone I saved, all but some, or only some. */
export function StorySettingsSheet({ state, onClose }: { state: ChatState; onClose: () => void }): ReactNode {
  const { contacts } = useContacts();
  const [draft, setDraft] = useState<StorySettings>(state.storySettings);
  const [busy, setBusy] = useState(false);
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await chatClient.setStorySettings(draft);
      onClose();
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const OPTIONS: Array<[StorySettings['audience'], string, string]> = [
    ['contacts', 'My contacts', 'Everyone you saved'],
    ['except', 'My contacts except…', 'Everyone you saved but the people you pick'],
    ['only', 'Only share with…', 'Just the people you pick'],
  ];
  return (
    <Sheet label="Who sees my stories" title="Who sees my stories" onClose={onClose} width={400}>
      <div className="cf-form">
        <div className="cf-optlist">
          {OPTIONS.map(([value, title, hint]) => (
            <label key={value} className={`cf-optlist__row cf-optlist__row--start${draft.audience === value ? ' is-on' : ''}`}>
              <input type="radio" name="story-audience" checked={draft.audience === value} onChange={() => setDraft({ ...draft, audience: value })} />
              <span className="cf-optlist__text">
                <span>{title}</span>
                <small>{hint}</small>
              </span>
            </label>
          ))}
        </div>
        {draft.audience !== 'contacts' && (
          <div className="cf-optlist cf-optlist--scroll">
            {contacts.map((c) => (
              <label key={c.id} className={`cf-optlist__row cf-optlist__row--start${draft.list.includes(c.id) ? ' is-on' : ''}`}>
                <input
                  type="checkbox"
                  checked={draft.list.includes(c.id)}
                  onChange={(e) => setDraft({ ...draft, list: e.target.checked ? [...draft.list, c.id] : draft.list.filter((x) => x !== c.id) })}
                />
                <span>{contactLabel(c, contacts)}</span>
              </label>
            ))}
            {!contacts.length && <p className="cf-form__note">Save people in Contacts first.</p>}
          </div>
        )}
        <p className="cf-form__note">
          Only people connected to you can be in the audience: they saved you, share a group with you, or chat with you. The people who see your stories do not
          see each other in ChatForge.
        </p>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="rw-btn rw-btn--primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
