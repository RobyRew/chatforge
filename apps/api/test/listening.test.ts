import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Listening } from '@chatforge/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setViewerSharer } from '../src/chat/broadcast';
import { listeningOf, setListening, songOf } from '../src/integrations/listening';
import { askNow, follow, setOpenStream, songFrom } from '../src/integrations/nowService';
import { getPublic, isPublicAddress, publicHost } from '../src/integrations/publicHttps';

// The listening status (ADR-0049): what a linked address may be, what is taken from it, and when it changes.

describe('addresses a server may be sent to', () => {
  it('takes a host name, in whatever way it was typed', () => {
    for (const s of ['now.example.com', ' https://now.example.com/ ', 'https://NOW.example.com/api/now?x=1', 'now.example.com.', 'https://now.example.com:443']) expect(publicHost(s)).toBe('now.example.com');
  });

  it('refuses everything else', () => {
    for (const s of [
      '', 'localhost', 'http://now.example.com', 'ftp://now.example.com', 'https://now.example.com:8443', 'https://user:pw@now.example.com', '127.0.0.1', 'https://10.0.0.5', 'https://[::1]/',
      'https://0x7f.1', 'https://2130706433', 'https://0177.0.0.1', 'postgres', 'https://a b.com', 'javascript:alert(1)', `${'a'.repeat(400)}.com`,
    ])
      expect(publicHost(s), s).toBeNull();
  });

  it('knows a public address from one inside', () => {
    for (const a of ['104.19.192.29', '94.143.138.233', '2606:4700::6810:1', '2a01:4f8::1']) expect(isPublicAddress(a), a).toBe(true);
    for (const a of [
      '0.0.0.0', '10.1.2.3', '100.64.0.7', '127.0.0.1', '169.254.169.254', '172.17.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1', 'fd7a:115c:a1e0::1',
      '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', 'nonsense',
    ])
      expect(isPublicAddress(a), a).toBe(false);
  });

  it('does not connect to a public name that leads inside', async () => {
    // Resolved by the system without the network: always the loopback address.
    const error = await new Promise<Error>((resolve) => getPublic('localhost', '/', {}, () => undefined).on('error', resolve));
    expect(error.message).toBe('not a public address');
  });
});

const answer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  now: {
    playing: true, paused: false, title: 'Vestige', artist: 'MIRAJ, Øtherside.', cover: 'https://i.scdn.co/image/ab67616d00001e0233d869670d6fe553f7842602',
    song_url: 'https://open.spotify.com/track/6Uft9gQuJa7MBlQB3CoVG3', progress_ms: 60_000, duration_ms: 199_435, ...over,
  },
  live: 1,
  at: '2026-12-24T04:00:00Z',
});
const NOW = 1_800_000_000_000;
const song = (over?: Record<string, unknown>) => songFrom(JSON.stringify(answer(over)), NOW);

describe('what is taken from an answer', () => {
  it('reads the song, its cover, link and place', () => {
    expect(song()).toEqual({
      title: 'Vestige', artist: 'MIRAJ, Øtherside.', url: 'https://open.spotify.com/track/6Uft9gQuJa7MBlQB3CoVG3', cover: 'ab67616d00001e0233d869670d6fe553f7842602', startedAt: NOW - 60_000, durationMs: 199_435,
    });
  });

  it('has no song when nothing plays, and tells other pages apart', () => {
    expect(song({ playing: false })).toBeNull();
    expect(songFrom(JSON.stringify({ now: null, live: 0, at: '' }))).toBeNull();
    for (const s of ['', 'hello', '[]', '{}', '"x"', '{"now":{}}', '{"now":{"title":"x"},"live":1}', '{"now":7,"live":1}']) expect(songFrom(s), s).toBeUndefined();
  });

  it('drops links and covers that are not Spotify, control characters, and numbers that make no sense', () => {
    for (const song_url of ['javascript:alert(1)', 'https://open.spotify.com.evil.example/track/6Uft9gQuJa7MBlQB3CoVG3', 'https://open.spotify.com/track/6Uft9gQuJa7MBlQB3CoVG3?x', 5]) expect(song({ song_url })?.url).toBeUndefined();
    for (const cover of ['https://evil.example/x.jpg', 'https://i.scdn.co/image/../../x', '', null]) expect(song({ cover })?.cover).toBeUndefined();
    expect(song({ title: ` a\u0000\nb${'x'.repeat(500)}` })?.title).toHaveLength(200);
    expect(song({ title: 'a\n\u2028b' })?.title).toBe('a b');
    for (const over of [{ progress_ms: -1 }, { duration_ms: 'x' }, { duration_ms: 1e12 }]) expect(song(over)?.startedAt).toBeUndefined();
    expect(song({ title: '   ' })).toBeNull();
    expect(songOf({ title: 'x', artist: 7, url: 1, cover: 2, progressMs: null, durationMs: null })).toEqual({ title: 'x', artist: '' });
  });
});

describe('following a service', () => {
  type Conn = { host: string; path: string; destroyed: boolean; respond: (status?: number, type?: string) => void; say: (body: unknown) => void; raw: (s: string) => void; drop: () => void };
  let conns: Conn[];
  let sent: Array<Listening | null>;

  beforeEach(() => {
    vi.useFakeTimers();
    conns = [];
    sent = [];
    setViewerSharer((_, f) => void (f.t === 'listening' && sent.push(f.song)));
    setOpenStream((host, path, _headers, onResponse) => {
      const req = Object.assign(new EventEmitter(), { setTimeout: () => req, destroy: () => ((conn.destroyed = true), req) }) as unknown as ClientRequest;
      const res = Object.assign(new EventEmitter(), { setEncoding: () => undefined, statusCode: 200, headers: {} as Record<string, string> });
      const conn: Conn = {
        host, path, destroyed: false,
        respond: (status = 200, type = 'text/event-stream; charset=utf-8') => {
          Object.assign(res, { statusCode: status, headers: { 'content-type': type } });
          onResponse(res as unknown as IncomingMessage);
        },
        say: (body) => conn.raw(`event: now\ndata: ${JSON.stringify(body)}\n\n`),
        raw: (s) => void res.emit('data', s),
        drop: () => void res.emit('close'),
      };
      conns.push(conn);
      return req;
    });
  });
  afterEach(() => {
    follow('u1', null);
    setOpenStream(null);
    setViewerSharer(null);
    vi.useRealTimers();
  });

  it('passes on every change, over events split anywhere and signs of life between them', () => {
    follow('u1', 'now.example.com');
    expect([conns[0]!.host, conns[0]!.path]).toEqual(['now.example.com', '/api/events']);
    conns[0]!.respond();
    const text = `retry: 5000\nevent: now\ndata: ${JSON.stringify(answer())}\n\n: still here\n\nevent: now\r\ndata: ${JSON.stringify(answer({ title: 'Next' }))}\r\n\r\n`;
    for (const part of text.match(/.{1,37}/gs)!) conns[0]!.raw(part);
    conns[0]!.say(answer({ playing: false }));
    expect(sent.map((s) => s?.title ?? null)).toEqual(['Vestige', 'Next', null]);
    expect(listeningOf('u1')).toBeNull();
  });

  it('keeps the song over a break, clears it when the service stays away, and comes back', () => {
    follow('u1', 'now.example.com');
    conns[0]!.respond();
    conns[0]!.say(answer());
    conns[0]!.drop();
    expect(listeningOf('u1')?.title).toBe('Vestige');
    vi.advanceTimersByTime(5_000);
    expect(conns).toHaveLength(2);
    conns[1]!.respond(502, 'text/html');
    expect(listeningOf('u1')).toBeNull();
    vi.advanceTimersByTime(30_000);
    expect(conns).toHaveLength(3);
    conns[2]!.respond();
    conns[2]!.say(answer());
    expect(sent.map((s) => s?.title ?? null)).toEqual(['Vestige', null, 'Vestige']);
  });

  it('stops at once when unlinked, and moves to a new address', () => {
    follow('u1', 'now.example.com');
    conns[0]!.respond();
    conns[0]!.say(answer());
    follow('u1', 'now.example.com'); // the same: nothing to do
    expect(conns).toHaveLength(1);
    follow('u1', 'other.example.com');
    expect([conns[0]!.destroyed, conns[1]!.host]).toEqual([true, 'other.example.com']);
    conns[0]!.say(answer({ title: 'Late' }));
    expect(sent.at(-1)?.title).not.toBe('Late');
    follow('u1', null);
    vi.advanceTimersByTime(3_600_000);
    expect([conns.length, conns[1]!.destroyed, listeningOf('u1')]).toEqual([2, true, null]);
  });

  it('gives up on something that is not a now service, or sends without end', async () => {
    const asks = [
      { act: (c: Conn) => c.respond(200, 'text/html') },
      { act: (c: Conn) => (c.respond(), c.say({ hello: 1 })) },
      { act: (c: Conn) => (c.respond(), c.raw('data: '.padEnd(70_000, 'x'))) },
      { act: () => vi.advanceTimersByTime(10_000) },
    ];
    for (const { act } of asks) {
      const asked = askNow('x.example.com');
      const conn = conns.at(-1)!;
      act(conn);
      expect(await asked).toBeUndefined();
      expect(conn.destroyed).toBe(true);
    }
    const ok = askNow('x.example.com');
    conns.at(-1)!.respond();
    conns.at(-1)!.say(answer({ playing: false }));
    expect(await ok).toBeNull();
    expect(conns.at(-1)!.destroyed).toBe(true);
  });

  it('lets a song go some time after its end when its source fell silent', () => {
    setListening('u2', { title: 'x', artist: '', startedAt: Date.now() - 100_000, durationMs: 100_000 });
    vi.advanceTimersByTime(60_000);
    setListening('u2', { title: 'x', artist: '', startedAt: Date.now() - 159_000, durationMs: 100_000 }); // the same song, a second off
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(59_000);
    expect(listeningOf('u2')).not.toBeNull();
    vi.advanceTimersByTime(3_000);
    expect([listeningOf('u2'), sent.at(-1), sent.length]).toEqual([null, null, 2]);
  });
});
