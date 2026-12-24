import type { Listening } from '@chatforge/types';
import { setListening, songOf } from './listening';
import { getPublic } from './publicHttps';

/**
 * A person's own "now" service (github.com/RobyRew/now) as the source of their listening status. It answers
 * `GET /api/events` with server-sent events: the song at once, then every change. One stream is held open per person
 * who linked an address.
 */
const PATH = '/api/events';
/** The service sends a sign of life every 25 seconds. */
const SILENCE_MS = 70_000;
const FIRST_ANSWER_MS = 10_000;
const MAX_EVENT = 64 * 1024;
const RETRY_MS = [5_000, 30_000, 120_000, 600_000];
const MAX_STREAMS = 200;

export type OpenStream = typeof getPublic;
let open: OpenStream = getPublic;
/** Tests replace the network. */
export function setOpenStream(o: OpenStream | null): void {
  open = o ?? getPublic;
}

/** The song in one of the service's answers: null when nothing plays, undefined when it is not such an answer. */
export function songFrom(data: string, now = Date.now()): Listening | null | undefined {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null || !('now' in body) || !('live' in body)) return undefined;
  const n = body.now as Record<string, unknown> | null;
  if (n === null) return null;
  if (typeof n !== 'object' || typeof n['playing'] !== 'boolean') return undefined;
  if (!n['playing']) return null;
  return songOf({ title: n['title'], artist: n['artist'], url: n['song_url'], cover: n['cover'], progressMs: n['progress_ms'], durationMs: n['duration_ms'] }, now);
}

/** Read a now service's stream. `onEnd` is called once, when it closes, breaks or turns out to be something else. */
function listen(host: string, onSong: (song: Listening | null) => void, onEnd: () => void): () => void {
  let ended = false;
  let buffer = '';
  const end = (): void => {
    if (ended) return;
    ended = true;
    clearTimeout(first);
    req.destroy();
    onEnd();
  };
  const first = setTimeout(end, FIRST_ANSWER_MS);
  const req = open(host, PATH, { accept: 'text/event-stream' }, (res) => {
    if (res.statusCode !== 200 || !/^text\/event-stream\b/i.test(res.headers['content-type'] ?? '')) return end();
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      if (buffer.length > MAX_EVENT) return end();
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data || ended) continue;
        const song = songFrom(data);
        if (song === undefined) return end();
        clearTimeout(first);
        onSong(song);
      }
    });
    res.on('close', end);
    res.on('error', end);
  });
  req.setTimeout(SILENCE_MS, end);
  req.on('error', end);
  return end;
}

/** Ask an address once: the song it reports (null: nothing plays), or undefined when no now service answers there. */
export function askNow(host: string): Promise<Listening | null | undefined> {
  return new Promise((resolve) => {
    const stop = listen(
      host,
      (song) => {
        resolve(song);
        stop();
      },
      () => resolve(undefined),
    );
  });
}

const streams = new Map<string, { host: string; stop: () => void }>();

/** Follow a person's service from now on, or stop with `host` null. */
export function follow(userId: string, host: string | null): void {
  const had = streams.get(userId);
  if (had?.host === host) return;
  had?.stop();
  streams.delete(userId);
  if (!host || streams.size >= MAX_STREAMS) return setListening(userId, null);

  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close = (): void => undefined;
  const connect = (): void => {
    let heard = false;
    close = listen(
      host,
      (song) => {
        heard = true;
        failures = 0;
        setListening(userId, song);
      },
      () => {
        if (stopped) return;
        // A stream that breaks is opened again before its song goes: a restart of the service should not blink.
        if (!heard) setListening(userId, null);
        timer = setTimeout(connect, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
        timer.unref();
      },
    );
  };
  streams.set(userId, {
    host,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      close();
    },
  });
  connect();
}

/** Hold exactly the streams the database asks for: at start, and now and then, since an account can be deleted. */
export async function followLinked(): Promise<void> {
  try {
    const { getDb } = await import('../db');
    const { user } = await import('../db/schema');
    const { isNotNull } = await import('drizzle-orm');
    const rows = await getDb().select({ id: user.id, host: user.nowHost }).from(user).where(isNotNull(user.nowHost)).limit(MAX_STREAMS);
    const linked = new Map(rows.map((r) => [r.id, r.host]));
    for (const id of [...streams.keys()]) if (!linked.has(id)) follow(id, null);
    for (const [id, host] of linked) follow(id, host);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[listening] linked services could not be read:', err instanceof Error ? err.message : err);
  }
}

const RECHECK_MS = 10 * 60_000;

export function startFollowing(): void {
  void followLinked();
  setInterval(() => void followLinked(), RECHECK_MS).unref();
}

export function followsNow(userId: string): boolean {
  return streams.has(userId);
}
