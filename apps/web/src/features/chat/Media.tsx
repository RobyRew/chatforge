import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { attachmentUrl, formatBytes, isPlayableAudio, isPlayableVideo, isRenderableImage, type AttachmentRef } from '../../lib/attachments';
import { onceKind, type UiMessage } from '../../lib/chatClient';
import { formatDuration } from '../../lib/media';
import { Icon } from '../../ui/Icon';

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

/** Decrypts on demand and reports the blob: URL, its loading state and any error. */
export function useDecrypted(att: AttachmentRef | undefined, auto: boolean): { url: string | null; error: string | null; loading: boolean; load: () => void } {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [wanted, setWanted] = useState(auto);
  useEffect(() => {
    if (!att || !wanted) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    attachmentUrl(att)
      .then((u) => !cancelled && setUrl(u))
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [att, wanted]);
  return { url, error, loading, load: () => setWanted(true) };
}

/**
 * Box size for an image or video from its pixel size, so the bubble keeps its shape while decrypting. The width is
 * in pixels (capped by max-width in CSS): a percentage would let the image's natural width size the bubble.
 */
function boxStyle(att: AttachmentRef): CSSProperties | undefined {
  if (!att.w || !att.h) return undefined;
  const ratio = att.w / att.h;
  const width = Math.round(Math.max(140, Math.min(320, ratio * 300, att.w)));
  return { aspectRatio: `${att.w} / ${att.h}`, width: `${width}px` };
}

/**
 * What a message's attachment looks like in the bubble: a voice note player, a photo, a video, an audio player, a
 * view-once placeholder, or a file chip. Photos decrypt as they scroll in; videos, audio and files only when asked.
 */
export function MediaBlock({ m, onOpen, onOpenOnce }: { m: UiMessage; onOpen: () => void; onOpenOnce: () => void }): ReactNode {
  const att = m.attachment;
  if (m.viewed || (m.once && m.mine)) {
    const kind = m.viewed?.kind ?? onceKind(att?.mime ?? '');
    const opened = m.mine ? (m.openedBy?.length ? 'Opened' : 'Not opened yet') : 'Opened';
    return (
      <div className="cf-once is-done">
        <Icon name={kind === 'video' ? 'video' : 'image'} size={18} />
        <span>
          <strong>{kind === 'video' ? 'Video' : 'Photo'} · view once</strong>
          <small>{opened}</small>
        </span>
      </div>
    );
  }
  if (!att) return null;
  if (m.once) {
    const kind = onceKind(att.mime);
    return (
      <button type="button" className="cf-once" onClick={onOpenOnce}>
        <Icon name="eye" size={18} />
        <span>
          <strong>{kind === 'video' ? 'Video' : 'Photo'} · view once</strong>
          <small>Tap to open. It can be opened one time.</small>
        </span>
      </button>
    );
  }
  if (att.voice) return <VoicePlayer att={att} />;
  if (isRenderableImage(att.mime)) return <Photo att={att} onOpen={onOpen} />;
  if (isPlayableVideo(att.mime)) return <Video att={att} />;
  if (isPlayableAudio(att.mime)) return <AudioFile att={att} />;
  return <FileChip att={att} />;
}

/** A sticker: the image alone, large, with no frame (transparent parts show the chat behind). */
export function StickerImage({ att }: { att: AttachmentRef }): ReactNode {
  const { url, error } = useDecrypted(att, true);
  if (error) return <AttError error={error} />;
  const w = att.w && att.h ? Math.round((160 * att.w) / Math.max(att.w, att.h)) : 160;
  const h = att.w && att.h ? Math.round((160 * att.h) / Math.max(att.w, att.h)) : 160;
  return (
    <span className="cf-sticker" style={{ width: w, height: h }}>
      {url ? <img src={url} alt="Sticker" width={w} height={h} /> : att.thumb ? <img src={att.thumb} alt="" aria-hidden="true" width={w} height={h} className="cf-sticker__thumb" /> : null}
    </span>
  );
}

function Photo({ att, onOpen }: { att: AttachmentRef; onOpen: () => void }): ReactNode {
  const { url, error, loading } = useDecrypted(att, true);
  if (error) return <AttError error={error} />;
  return (
    <button type="button" className={`cf-media${att.w ? ' has-box' : ''}`} style={boxStyle(att)} onClick={onOpen} aria-label={`Open ${att.name}`}>
      {att.thumb && !url && <img className="cf-media__thumb" src={att.thumb} alt="" aria-hidden="true" />}
      {url ? <img className="cf-media__img" src={url} alt={att.name} /> : loading && <span className="cf-spinner cf-media__spin" aria-label="Decrypting" />}
    </button>
  );
}

function Video({ att }: { att: AttachmentRef }): ReactNode {
  const { url, error, loading, load } = useDecrypted(att, false);
  if (error) return <AttError error={error} />;
  if (url) {
    return (
      <div className={`cf-media${att.w ? ' has-box' : ''}`} style={boxStyle(att)}>
        <video className="cf-media__img" src={url} controls autoPlay playsInline />
      </div>
    );
  }
  return (
    <button type="button" className="cf-media has-box" style={boxStyle(att) ?? { width: '256px', aspectRatio: '16 / 9' }} onClick={load} aria-label={`Play ${att.name}`}>
      {att.thumb && <img className="cf-media__thumb" src={att.thumb} alt="" aria-hidden="true" />}
      <span className="cf-media__play">{loading ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name="video" size={22} />}</span>
      <span className="cf-media__badge">
        {att.dur ? formatDuration(att.dur) : 'Video'} · {formatBytes(att.size)}
      </span>
    </button>
  );
}

function AudioFile({ att }: { att: AttachmentRef }): ReactNode {
  const { url, error, loading, load } = useDecrypted(att, false);
  if (error) return <AttError error={error} />;
  return (
    <div className="cf-att">
      <span className="cf-att__icon" aria-hidden="true">
        <Icon name="music" size={17} />
      </span>
      <span className="cf-att__text">
        <span className="cf-att__name">{att.name}</span>
        {url ? (
          <audio className="cf-att__audio" src={url} controls autoPlay />
        ) : (
          <span className="cf-att__size">
            {att.dur ? `${formatDuration(att.dur)} · ` : ''}
            {formatBytes(att.size)}
          </span>
        )}
      </span>
      {!url && (
        <button type="button" className="cf-iconbtn" aria-label={`Play ${att.name}`} onClick={load} disabled={loading}>
          {loading ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name="music" size={17} />}
        </button>
      )}
    </div>
  );
}

function FileChip({ att }: { att: AttachmentRef }): ReactNode {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (error) return <AttError error={error} />;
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

function AttError({ error }: { error: string }): ReactNode {
  return (
    <p className="cf-bubble__note is-error">
      <Icon name="alert" size={14} /> {error}
    </p>
  );
}

/** The voice note that is playing; starting another pauses it, as in every messaging app. */
let playing: HTMLAudioElement | null = null;
const SPEEDS = [1, 1.5, 2];

/** A voice note: play/pause, a waveform that fills as it plays (tap it to seek), the time, and 1×/1.5×/2×. */
export function VoicePlayer({ att }: { att: AttachmentRef }): ReactNode {
  const audio = useRef<HTMLAudioElement | null>(null);
  const { url, error, loading, load } = useDecrypted(att, false);
  const [isPlaying, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [pendingPlay, setPendingPlay] = useState(false);
  const dur = att.dur ?? 0;
  const wave = att.wave?.length ? att.wave : Array.from({ length: 36 }, () => 6);

  useEffect(() => {
    if (!url || !pendingPlay) return;
    setPendingPlay(false);
    void play();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, pendingPlay]);

  useEffect(
    () => () => {
      if (playing === audio.current) playing = null;
      audio.current?.pause();
    },
    [],
  );

  const play = async (): Promise<void> => {
    const a = audio.current;
    if (!a) return;
    if (playing && playing !== a) playing.pause();
    playing = a;
    a.playbackRate = speed;
    await a.play().catch(() => undefined);
  };

  const toggle = (): void => {
    if (!url) {
      setPendingPlay(true);
      load();
      return;
    }
    if (isPlaying) audio.current?.pause();
    else void play();
  };

  const seek = (fraction: number): void => {
    const a = audio.current;
    if (!a || !url) return;
    const total = Number.isFinite(a.duration) ? a.duration : dur;
    a.currentTime = Math.max(0, Math.min(total, fraction * total));
    setProgress(fraction);
  };

  if (error) return <AttError error={error} />;
  return (
    <div className="cf-voice">
      <button type="button" className="cf-voice__play" onClick={toggle} aria-label={isPlaying ? 'Pause voice message' : 'Play voice message'}>
        {loading ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name={isPlaying ? 'pause' : 'play'} size={18} filled />}
      </button>
      <span
        className="cf-voice__wave"
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          seek((e.clientX - r.left) / r.width);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') seek(Math.min(1, progress + 0.05));
          if (e.key === 'ArrowLeft') seek(Math.max(0, progress - 0.05));
        }}
      >
        {wave.map((v, i) => (
          <i key={i} className={i / wave.length < progress ? 'is-on' : undefined} style={{ height: `${18 + (v / 31) * 82}%` }} />
        ))}
      </span>
      <span className="cf-voice__time">{formatDuration(isPlaying || progress > 0 ? progress * (audio.current && Number.isFinite(audio.current.duration) ? audio.current.duration : dur) : dur)}</span>
      <button
        type="button"
        className="cf-voice__speed"
        aria-label={`Playback speed ${speed}×`}
        onClick={() => {
          const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!;
          setSpeed(next);
          if (audio.current) audio.current.playbackRate = next;
        }}
      >
        {speed}×
      </button>
      {url && (
        <audio
          ref={audio}
          src={url}
          preload="auto"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            setPlaying(false);
            setProgress(0);
          }}
          onTimeUpdate={(e) => {
            const a = e.currentTarget;
            const total = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : dur;
            if (total) setProgress(a.currentTime / total);
          }}
        />
      )}
    </div>
  );
}

/**
 * Full-screen viewer for the conversation's photos and videos, with previous/next (arrow keys too), download and the
 * caption. For a view-once item there is no navigation or download, and closing it is what consumes it.
 */
export function Lightbox({
  items,
  index,
  once,
  onIndex,
  onClose,
}: {
  items: UiMessage[];
  index: number;
  once?: boolean;
  onIndex: (i: number) => void;
  onClose: () => void;
}): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const item = items[index];
  const att = item?.attachment;
  const { url, error, loading } = useDecrypted(att, true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!d.open) d.showModal();
    // The viewer itself, not its first button: Escape and the arrows work at once and no button starts ringed.
    d.focus();
    // `close` is dispatched asynchronously; React's development double mount reopens the dialog in between, so only a
    // close that left it shut counts (the same guard as ui/Sheet).
    const closed = (): void => {
      if (!d.open) onCloseRef.current();
    };
    d.addEventListener('close', closed);
    return () => {
      d.removeEventListener('close', closed);
      if (d.open) d.close();
    };
  }, []);

  useEffect(() => {
    if (once) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
      if (e.key === 'ArrowRight' && index < items.length - 1) onIndex(index + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, items.length, onIndex, once]);

  return (
    <dialog
      ref={ref}
      className="cf-lightbox"
      tabIndex={-1}
      aria-label="Media viewer"
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('cf-lightbox__stage')) ref.current?.close();
      }}
    >
      <div className="cf-lightbox__bar">
        <span className="cf-lightbox__count">{once ? 'View once' : `${index + 1} of ${items.length}`}</span>
        {!once && att && (
          <button type="button" className="cf-lightbox__btn" aria-label="Save" onClick={() => void saveAttachment(att)}>
            <Icon name="download" size={20} />
          </button>
        )}
        <button type="button" className="cf-lightbox__btn" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="x" size={20} />
        </button>
      </div>
      <div className="cf-lightbox__stage">
        {error ? (
          <p className="cf-lightbox__note">{error}</p>
        ) : !url ? (
          loading && <span className="cf-spinner" aria-label="Decrypting" />
        ) : att && isPlayableVideo(att.mime) ? (
          <video className="cf-lightbox__media" src={url} controls autoPlay playsInline />
        ) : (
          <img className="cf-lightbox__media" src={url} alt={att?.name ?? ''} />
        )}
      </div>
      {!once && index > 0 && (
        <button type="button" className="cf-lightbox__nav is-prev" aria-label="Previous" onClick={() => onIndex(index - 1)}>
          <Icon name="chevronLeft" size={26} />
        </button>
      )}
      {!once && index < items.length - 1 && (
        <button type="button" className="cf-lightbox__nav is-next" aria-label="Next" onClick={() => onIndex(index + 1)}>
          <Icon name="chevronRight" size={26} />
        </button>
      )}
      {item?.text && !once && <p className="cf-lightbox__caption">{item.text}</p>}
    </dialog>
  );
}
