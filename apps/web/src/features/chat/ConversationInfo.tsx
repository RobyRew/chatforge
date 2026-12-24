import type { ConversationSummary } from '@chatforge/types';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatBytes, isPlayableVideo, isRenderableImage } from '../../lib/attachments';
import type { ChatState, UiMessage } from '../../lib/chatClient';
import { parseMessage, type Inline } from '../../lib/markdown';
import { formatDuration } from '../../lib/media';
import { Icon, type IconName } from '../../ui/Icon';
import { IconButton, Segmented } from '../../ui/controls';
import type { VerificationState } from '../../lib/keyVerification';
import { Sheet } from '../../ui/Sheet';
import { Avatar, GroupMark, SavedMark } from './Avatar';
import { shortTime } from './ConversationList';
import { ListeningCard } from './ListeningTo';
import { saveAttachment, useDecrypted } from './Media';
import { Seal } from './Seal';

type Tab = 'media' | 'files' | 'voice' | 'links';

function linksIn(text: string): string[] {
  const out: string[] = [];
  const walk = (nodes: Inline[]): void => {
    for (const n of nodes) {
      if (n.t === 'link') out.push(n.href);
      else if ('c' in n) walk(n.c);
    }
  };
  for (const b of parseMessage(text)) if (b.t !== 'pre') walk(b.c);
  return out;
}

/** One tile of the media grid: the blurred preview the message carries, then the picture once the tile is on screen. */
function MediaTile({ m, onOpen }: { m: UiMessage; onOpen: () => void }): ReactNode {
  const att = m.attachment!;
  const ref = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      setSeen(true);
      io.disconnect();
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const { url } = useDecrypted(seen && isRenderableImage(att.mime) ? att : undefined, true);
  return (
    <button ref={ref} type="button" className="cf-grid__tile" onClick={onOpen} aria-label={`Open ${att.name}`}>
      {url || att.thumb ? <img src={url ?? att.thumb} alt="" className={url ? undefined : 'is-preview'} /> : <Icon name={isPlayableVideo(att.mime) ? 'video' : 'image'} size={20} />}
      {isPlayableVideo(att.mime) && <span className="cf-grid__badge">{att.dur ? formatDuration(att.dur) : 'Video'}</span>}
    </button>
  );
}

/** A line of the panel that opens something, with its current value on the right. */
export interface InfoRow {
  icon: IconName;
  label: string;
  value?: string;
  tone?: 'ok' | 'warn';
  onSelect: () => void;
}

/**
 * About a conversation: who it is with, its seal and settings, and what was shared in it (photos and videos, files,
 * voice notes and links) from this device's decrypted copy. Docked beside the conversation where there is room,
 * a sheet over it otherwise.
 */
export function ConversationInfo({
  conversation,
  state,
  title,
  subtitle,
  pairwise,
  verification,
  actions,
  rows,
  docked,
  onClose,
  onJump,
  onOpenMedia,
  onVerify,
}: {
  conversation: ConversationSummary;
  state: ChatState;
  title: string;
  subtitle?: string;
  /** The pairwise safety number of a direct chat; null for groups and Saved messages. */
  /** A chat with one other person, which has a safety number. */
  pairwise: boolean;
  /** Null while it is worked out. */
  verification: VerificationState | null;
  actions: InfoRow[];
  rows: InfoRow[];
  docked: boolean;
  onClose: () => void;
  onJump: (seq: number) => void;
  onOpenMedia: (seq: number) => void;
  onVerify: () => void;
}): ReactNode {
  const [tab, setTab] = useState<Tab>('media');
  const messages = state.messages[conversation.id] ?? [];
  const live = useMemo(() => messages.filter((m) => !m.deleted && !m.service), [messages]);
  const media = useMemo(() => live.filter((m) => m.attachment && !m.once && !m.sticker && !m.attachment.voice && (isRenderableImage(m.attachment.mime) || isPlayableVideo(m.attachment.mime))).reverse(), [live]);
  const files = useMemo(() => live.filter((m) => m.attachment && !m.attachment.voice && !isRenderableImage(m.attachment.mime) && !isPlayableVideo(m.attachment.mime)).reverse(), [live]);
  const voice = useMemo(() => live.filter((m) => m.attachment?.voice).reverse(), [live]);
  const links = useMemo(() => live.flatMap((m) => linksIn(m.text).map((href) => ({ m, href }))).reverse(), [live]);
  const peer = conversation.peers[0] ? { ...conversation.peers[0], ...state.profiles[conversation.peers[0].id] } : undefined;
  const isGroup = conversation.kind === 'group';
  const profile = !isGroup && conversation.kind !== 'self' ? peer : undefined;
  /** Jumping closes a sheet; a docked panel stays. */
  const jump = (seq: number): void => {
    onJump(seq);
    if (!docked) onClose();
  };

  const body = (
      <div className="cf-cinfo">
        <div className="cf-cinfo__head">
          {pairwise ? (
            <button type="button" className="cf-cinfo__seal" onClick={onVerify} title="Compare safety numbers">
              <Seal number={verification?.current ?? null} status={verification?.status} size={132}>
                <Avatar image={peer?.image} label={title} size={84} />
              </Seal>
            </button>
          ) : isGroup ? (
            <GroupMark size={84} image={conversation.group?.image} channel={conversation.group?.broadcast} />
          ) : (
            <SavedMark size={84} />
          )}
          <p className="cf-cinfo__title">{title}</p>
          {subtitle && <p className="cf-cinfo__sub">{subtitle}</p>}
          {profile?.username && <p className="cf-cinfo__sub">@{profile.username}</p>}
          {profile && (profile.statusEmoji || profile.statusText) && (
            <p className="cf-cinfo__status">
              {profile.statusEmoji} {profile.statusText}
            </p>
          )}
          {isGroup && conversation.group?.description && <p className="cf-cinfo__about">{conversation.group.description}</p>}
        </div>
        {actions.length > 0 && (
          <div className="cf-cinfo__actions">
            {actions.map((a) => (
              <button key={a.label} type="button" onClick={a.onSelect}>
                <Icon name={a.icon} size={19} />
                {a.label}
              </button>
            ))}
          </div>
        )}
        {profile && state.listening[profile.id] && <ListeningCard song={state.listening[profile.id]!} />}
        <ul className="cf-cinfo__rows">
          {rows.map((r) => (
            <li key={r.label}>
              <button type="button" onClick={r.onSelect}>
                <Icon name={r.icon} size={18} />
                <span>{r.label}</span>
                {r.value && <small className={r.tone ? `is-${r.tone}` : undefined}>{r.value}</small>}
                <Icon name="chevronRight" size={15} />
              </button>
            </li>
          ))}
        </ul>
        <Segmented<Tab>
          label="Shared"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'media', label: 'Media' },
            { value: 'files', label: 'Files' },
            { value: 'voice', label: 'Voice' },
            { value: 'links', label: 'Links' },
          ]}
        />
        <div className="cf-cinfo__body">
          {tab === 'media' &&
            (media.length ? (
              <div className="cf-grid">
                {media.map((m) => (
                  <MediaTile key={m.id} m={m} onOpen={() => onOpenMedia(m.seq!)} />
                ))}
              </div>
            ) : (
              <p className="cf-cinfo__none">No photos or videos on this device.</p>
            ))}
          {tab === 'files' &&
            (files.length ? (
              <ul className="cf-cinfo__list">
                {files.map((m) => (
                  <li key={m.id}>
                    <Icon name="file" size={17} />
                    <span className="cf-cinfo__name">
                      {m.attachment!.name}
                      <small>
                        {formatBytes(m.attachment!.size)} · {shortTime(m.ts)}
                      </small>
                    </span>
                    <button type="button" className="cf-iconbtn" aria-label={`Save ${m.attachment!.name}`} onClick={() => void saveAttachment(m.attachment!)}>
                      <Icon name="download" size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cf-cinfo__none">No files on this device.</p>
            ))}
          {tab === 'voice' &&
            (voice.length ? (
              <ul className="cf-cinfo__list">
                {voice.map((m) => (
                  <li key={m.id}>
                    <Icon name="mic" size={17} />
                    <button type="button" className="cf-cinfo__name cf-cinfo__jump" onClick={() => jump(m.seq!)}>
                      Voice message{m.attachment!.dur ? ` · ${formatDuration(m.attachment!.dur)}` : ''}
                      <small>{shortTime(m.ts)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cf-cinfo__none">No voice messages on this device.</p>
            ))}
          {tab === 'links' &&
            (links.length ? (
              <ul className="cf-cinfo__list">
                {links.map(({ m, href }, i) => (
                  <li key={`${m.id}-${i}`}>
                    <Icon name="link" size={17} />
                    <a className="cf-cinfo__name" href={href} target="_blank" rel="noopener noreferrer nofollow">
                      {href.replace(/^https?:\/\//, '')}
                      <small>{shortTime(m.ts)}</small>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cf-cinfo__none">No links on this device.</p>
            ))}
        </div>
      </div>
  );

  if (docked) {
    return (
      <aside className="cf-dock" aria-label="Chat info">
        <header className="cf-dock__head">
          <h2>{isGroup ? (conversation.group?.broadcast ? 'Channel info' : 'Group info') : 'Chat info'}</h2>
          <IconButton icon="x" label="Close chat info" onClick={onClose} />
        </header>
        <div className="cf-dock__scroll">{body}</div>
      </aside>
    );
  }
  return (
    <Sheet label="Chat info" title="Chat info" onClose={onClose} width={440}>
      {body}
    </Sheet>
  );
}
