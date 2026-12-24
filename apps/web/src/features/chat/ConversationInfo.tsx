import type { ConversationSummary } from '@chatforge/types';
import { useMemo, useState, type ReactNode } from 'react';
import { formatBytes, isPlayableVideo, isRenderableImage } from '../../lib/attachments';
import type { ChatState, UiMessage } from '../../lib/chatClient';
import { parseMessage, type Inline } from '../../lib/markdown';
import { formatDuration } from '../../lib/media';
import { Segmented } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { Avatar, GroupMark } from './Avatar';
import { shortTime } from './ConversationList';
import { ListeningCard } from './ListeningTo';
import { saveAttachment } from './Media';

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

/** A small decrypting tile for the media grid; decrypts only when shown. */
function MediaTile({ m, onOpen }: { m: UiMessage; onOpen: () => void }): ReactNode {
  const att = m.attachment!;
  return (
    <button type="button" className="cf-grid__tile" onClick={onOpen} aria-label={`Open ${att.name}`}>
      {att.thumb ? <img src={att.thumb} alt="" /> : <Icon name={isPlayableVideo(att.mime) ? 'video' : 'image'} size={20} />}
      {isPlayableVideo(att.mime) && <span className="cf-grid__badge">{att.dur ? formatDuration(att.dur) : 'Video'}</span>}
    </button>
  );
}

/**
 * About a conversation: who it is with, and what was shared in it — photos and videos, files, voice notes and links —
 * from this device's decrypted copy.
 */
export function ConversationInfo({
  conversation,
  state,
  title,
  subtitle,
  onClose,
  onJump,
  onOpenMedia,
}: {
  conversation: ConversationSummary;
  state: ChatState;
  title: string;
  subtitle?: string;
  onClose: () => void;
  onJump: (seq: number) => void;
  onOpenMedia: (seq: number) => void;
}): ReactNode {
  const [tab, setTab] = useState<Tab>('media');
  const messages = state.messages[conversation.id] ?? [];
  const live = messages.filter((m) => !m.deleted && !m.service);
  const media = useMemo(() => live.filter((m) => m.attachment && !m.once && !m.attachment.voice && (isRenderableImage(m.attachment.mime) || isPlayableVideo(m.attachment.mime))).reverse(), [live]);
  const files = useMemo(() => live.filter((m) => m.attachment && !m.attachment.voice && !isRenderableImage(m.attachment.mime) && !isPlayableVideo(m.attachment.mime)).reverse(), [live]);
  const voice = useMemo(() => live.filter((m) => m.attachment?.voice).reverse(), [live]);
  const links = useMemo(() => live.flatMap((m) => linksIn(m.text).map((href) => ({ m, href }))).reverse(), [live]);
  const peer = conversation.peers[0] ? { ...conversation.peers[0], ...state.profiles[conversation.peers[0].id] } : undefined;
  const isGroup = conversation.kind === 'group';
  const profile = !isGroup ? peer : undefined;

  return (
    <Sheet label="Chat info" title="Chat info" onClose={onClose} width={480}>
      <div className="cf-cinfo">
        <div className="cf-cinfo__head">
          {isGroup ? <GroupMark size={64} /> : <Avatar image={peer?.image} label={title} size={64} />}
          <p className="cf-cinfo__title">{title}</p>
          {subtitle && <p className="cf-cinfo__sub">{subtitle}</p>}
          {profile?.username && <p className="cf-cinfo__sub">@{profile.username}</p>}
          {profile && (profile.statusEmoji || profile.statusText) && (
            <p className="cf-cinfo__status">
              {profile.statusEmoji} {profile.statusText}
            </p>
          )}
        </div>
        {profile && state.listening[profile.id] && <ListeningCard song={state.listening[profile.id]!} />}
        <Segmented<Tab>
          label="Shared"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'media', label: 'Media', count: media.length },
            { value: 'files', label: 'Files', count: files.length },
            { value: 'voice', label: 'Voice', count: voice.length },
            { value: 'links', label: 'Links', count: links.length },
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
                    <button type="button" className="cf-cinfo__name cf-cinfo__jump" onClick={() => (onJump(m.seq!), onClose())}>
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
    </Sheet>
  );
}
