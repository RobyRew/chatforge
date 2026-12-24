import type { Listening } from '@chatforge/types';
import { useEffect, useState, type ReactNode } from 'react';
import { formatDuration } from '../../lib/media';
import { Icon } from '../../ui/Icon';

/** Three bars that move while a song plays (still with reduced motion). */
export function PlayingBars({ label }: { label?: string }): ReactNode {
  return (
    <span className="cf-bars" {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
      <i />
      <i />
      <i />
    </span>
  );
}

/** "Title · Artist" on one line, for a chat's header and its row in the list. */
export function ListeningLine({ song }: { song: Listening }): ReactNode {
  const words = song.artist ? `${song.title} · ${song.artist}` : song.title;
  return (
    <span className="cf-listening" title={`Listening to ${words}`}>
      <PlayingBars label="Listening to" />
      <span className="cf-listening__words">{words}</span>
    </span>
  );
}

/** The song with its cover, how far it is, and a link to it. */
export function ListeningCard({ song }: { song: Listening }): ReactNode {
  const [now, setNow] = useState(() => Date.now());
  const [broken, setBroken] = useState<string>();
  const timed = song.startedAt !== undefined && song.durationMs !== undefined;
  useEffect(() => {
    if (!timed) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [timed, song.startedAt]);
  const at = timed ? Math.min(Math.max(now - song.startedAt!, 0), song.durationMs!) : 0;
  return (
    <div className="cf-song">
      {song.cover && song.cover !== broken ? (
        <img className="cf-song__cover" src={`/api/integrations/cover/${song.cover}`} alt="" width={56} height={56} onError={() => setBroken(song.cover)} />
      ) : (
        <span className="cf-song__cover cf-tile--spotify" aria-hidden="true">
          <Icon name="music" size={22} />
        </span>
      )}
      <div className="cf-song__text">
        <p className="cf-song__head">
          <PlayingBars /> Listening to Spotify
        </p>
        <p className="cf-song__title">
          {song.url ? (
            <a href={song.url} target="_blank" rel="noopener noreferrer" title="Open in Spotify">
              {song.title}
            </a>
          ) : (
            song.title
          )}
        </p>
        {song.artist && <p className="cf-song__artist">{song.artist}</p>}
        {timed && (
          <p className="cf-song__time">
            <span>{formatDuration(at / 1000)}</span>
            <span className="cf-song__bar">
              <i style={{ transform: `scaleX(${at / song.durationMs!})` }} />
            </span>
            <span>{formatDuration(song.durationMs! / 1000)}</span>
          </p>
        )}
      </div>
    </div>
  );
}
