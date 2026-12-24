import type { Listening } from '@chatforge/types';
import { shareWithViewers } from '../chat/broadcast';

/**
 * What people are listening to at this moment, whichever integration says so (ADR-0049). It is kept in memory and
 * goes only to those who may see the person online; the database never holds a song.
 */
const songs = new Map<string, { song: Listening; over: ReturnType<typeof setTimeout> }>();

/** How long a song shows past its end (a pause the source did not report, a slow next song), and one of unknown length. */
const OVERRUN_MS = 2 * 60_000;
const UNKNOWN_LENGTH_MS = 60 * 60_000;
/** Two reports of one song place its start a little apart; only more than this is a jump in the song. */
const SAME_START_MS = 3000;

export function listeningOf(userId: string): Listening | null {
  return songs.get(userId)?.song ?? null;
}

/** A song began (or goes on), or none plays. Its own timer ends it when the source falls silent. */
export function setListening(userId: string, song: Listening | null): void {
  const had = songs.get(userId);
  if (!had && !song) return;
  clearTimeout(had?.over);
  const was = had?.song;
  const same = !!was && !!song && was.title === song.title && was.artist === song.artist && Math.abs((was.startedAt ?? 0) - (song.startedAt ?? 0)) < SAME_START_MS;
  if (song) {
    const left = song.startedAt && song.durationMs ? song.startedAt + song.durationMs + OVERRUN_MS - Date.now() : UNKNOWN_LENGTH_MS;
    songs.set(userId, { song: same ? was : song, over: setTimeout(() => setListening(userId, null), Math.max(left, 0)).unref() });
  } else songs.delete(userId);
  if (!same) shareWithViewers(userId, { t: 'listening', userId, song });
}

const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, 200) : '');
const ms = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 86_400_000 ? Math.round(v) : undefined);

/** Spotify's picture host names a cover by 40 hex digits; viewers get it through this server (GET /cover/:id). */
export const COVER_ID = /^ab67[0-9a-f]{36}$/;

/** A song from a source outside this server: every field is checked, and links and covers only point to Spotify. */
export function songOf(from: { title: unknown; artist: unknown; url: unknown; cover: unknown; progressMs: unknown; durationMs: unknown }, now = Date.now()): Listening | null {
  const title = text(from.title);
  if (!title) return null;
  const progress = ms(from.progressMs);
  const durationMs = ms(from.durationMs);
  const url = typeof from.url === 'string' && /^https:\/\/open\.spotify\.com\/(track|episode)\/[A-Za-z0-9]{22}$/.test(from.url) ? from.url : undefined;
  const cover = typeof from.cover === 'string' ? from.cover.replace('https://i.scdn.co/image/', '') : '';
  return {
    title,
    artist: text(from.artist),
    ...(url ? { url } : {}),
    ...(COVER_ID.test(cover) ? { cover } : {}),
    ...(progress !== undefined && durationMs ? { startedAt: now - progress, durationMs } : {}),
  };
}
