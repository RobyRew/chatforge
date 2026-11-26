/**
 * The structured, versioned message payload carried INSIDE the E2E (MLS) ciphertext. The server only
 * ever sees the worker's opaque bytes — never this. Replies, reactions, edits and pins reference a message by its
 * `seq` (the stable per-conversation id both peers share; local ids differ between sender/receiver).
 * Attachments ride here too: the blob's decryption key, filename and MIME type are part of the
 * payload, so the server holds ciphertext it cannot name, type or open (see lib/attachments.ts).
 *
 * Two families:
 *  - content (`msg`, `file`, `poll`, `location`, `contact`): something someone sent; it becomes a message;
 *  - control (`reaction`, `edit`, `pin`, `vote`, `pollclose`, `locupd`, `viewed`): changes an earlier message or the
 *    conversation, referenced by `seq`.
 * A `t` this build does not know parses as `unknown` and is ignored, so a newer client's control frames never
 * show up as raw JSON in an older one.
 */
import { isAttachmentRef, sanitizeAttachment, type AttachmentRef } from './attachments';

export interface ReplyRef {
  seq: number;
  text: string;
  senderId: string;
}

/** Fields any content payload may carry. */
export interface ContentMeta {
  ts: number;
  replyTo?: ReplyRef;
  /** Forwarded from another conversation. Who wrote it originally is not carried (as in WhatsApp). */
  fwd?: true;
  /** User ids the text mentions (`@handle`), so a mention can notify even in a muted conversation. */
  mentions?: string[];
  /** View once (a photo or video): the receiver can open it one time, then this device forgets its key. */
  once?: true;
  /** Sent without sound: the receiver's notification makes none. */
  silent?: true;
  /** A sticker: an image shown large, without a bubble, that the receiver can add to their own stickers. */
  sticker?: true;
  /** A text story's background: an index into the story palette. */
  bg?: number;
  /** A reply (sent in our DM) to one of the receiver's stories: what that story showed. */
  story?: StoryRef;
}

/** What a reply to a story quotes: the story's text (or a label for a photo or video) and when it was posted. */
export interface StoryRef {
  text: string;
  ts: number;
}

/** Number of text-story backgrounds (see STORY_BACKGROUNDS in the UI). */
export const STORY_BG_COUNT = 8;

export interface PollSpec {
  q: string;
  opts: string[];
  /** More than one answer per person. */
  multi: boolean;
  /** Quiz mode: the index of the right answer, revealed to each person once they voted. */
  quiz?: number;
}

export interface LocationSpec {
  lat: number;
  lon: number;
  /** Accuracy radius in metres. */
  acc?: number;
  /** Live location: updates follow as `locupd` frames until this time (ms). */
  live?: number;
}

export interface ContactSpec {
  /** `@username` or email, the way a chat is started. */
  handle: string;
  name?: string;
}

export type CallStatusName = 'ended' | 'missed' | 'declined' | 'busy' | 'failed' | 'cancelled';
const CALL_STATUSES: CallStatusName[] = ['ended', 'missed', 'declined', 'busy', 'failed', 'cancelled'];

/** A call's history entry, sent by the caller when the call is over. */
export interface CallSpec {
  video: boolean;
  /** Seconds connected (0 when it never connected). */
  dur: number;
  status: CallStatusName;
}

export type ContentPayload =
  | ({ v: 1; t: 'msg'; text: string } & ContentMeta)
  | ({ v: 1; t: 'call'; call: CallSpec; text: string } & ContentMeta)
  | ({ v: 1; t: 'file'; file: AttachmentRef; text: string } & ContentMeta)
  | ({ v: 1; t: 'poll'; poll: PollSpec; text: string } & ContentMeta)
  | ({ v: 1; t: 'location'; loc: LocationSpec; text: string } & ContentMeta)
  | ({ v: 1; t: 'contact'; contact: ContactSpec; text: string } & ContentMeta);

export type ControlPayload =
  | { v: 1; t: 'reaction'; targetSeq: number; emoji: string; remove?: boolean; ts: number }
  /** The sender replaces the text of one of their own messages. Receivers ignore an edit from anyone else. */
  | { v: 1; t: 'edit'; targetSeq: number; text: string; mentions?: string[]; ts: number }
  | { v: 1; t: 'pin'; targetSeq: number; unpin?: boolean; ts: number }
  /** A vote on a poll; replaces the voter's earlier choice. An empty list withdraws it. */
  | { v: 1; t: 'vote'; targetSeq: number; choices: number[]; ts: number }
  /** The poll's author stops voting. */
  | { v: 1; t: 'pollclose'; targetSeq: number; ts: number }
  /** A live location moved, or (`stop`) stopped being shared. Only its sender's updates are applied. */
  | { v: 1; t: 'locupd'; targetSeq: number; lat: number; lon: number; acc?: number; stop?: boolean; ts: number }
  /** The receiver opened a view-once photo or video. */
  | { v: 1; t: 'viewed'; targetSeq: number; ts: number }
  /** The disappearing-message timer changed (the server holds the setting; this frame is the timeline notice). */
  | { v: 1; t: 'timer'; seconds: number | null; ts: number }
  /** A group change, announced by whoever made it (the roster itself is the server's). */
  | { v: 1; t: 'event'; event: GroupEventName; target?: string; value?: string; ts: number }
  | { v: 1; t: 'unknown'; ts: number };

export type ChatPayload = ContentPayload | ControlPayload;

/** What a content payload is built from. */
export interface ContentInput {
  text: string;
  file?: AttachmentRef;
  poll?: PollSpec;
  loc?: LocationSpec;
  contact?: ContactSpec;
  call?: CallSpec;
  replyTo?: ReplyRef;
  fwd?: boolean;
  mentions?: string[];
  once?: boolean;
  silent?: boolean;
  sticker?: boolean;
  bg?: number;
  story?: StoryRef;
}

const MAX_TEXT = 65_536;
const MAX_MENTIONS = 50;

export function encodeContent(input: ContentInput): string {
  const meta: ContentMeta = {
    ts: Date.now(),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(input.fwd ? { fwd: true as const } : {}),
    ...(input.mentions?.length ? { mentions: input.mentions.slice(0, MAX_MENTIONS) } : {}),
    ...(input.once && input.file ? { once: true as const } : {}),
    ...(input.silent ? { silent: true as const } : {}),
    ...(input.sticker && input.file ? { sticker: true as const } : {}),
    ...(input.bg !== undefined ? { bg: input.bg } : {}),
    ...(input.story ? { story: { text: input.story.text.slice(0, 200), ts: input.story.ts } } : {}),
  };
  const p: ContentPayload = input.file
    ? { v: 1, t: 'file', file: input.file, text: input.text, ...meta }
    : input.poll
      ? { v: 1, t: 'poll', poll: input.poll, text: input.text, ...meta }
      : input.loc
        ? { v: 1, t: 'location', loc: input.loc, text: input.text, ...meta }
        : input.contact
          ? { v: 1, t: 'contact', contact: input.contact, text: input.text, ...meta }
          : input.call
            ? { v: 1, t: 'call', call: input.call, text: input.text, ...meta }
            : { v: 1, t: 'msg', text: input.text, ...meta };
  return JSON.stringify(p);
}

export function encodeVote(targetSeq: number, choices: number[]): string {
  return JSON.stringify({ v: 1, t: 'vote', targetSeq, choices, ts: Date.now() } satisfies ChatPayload);
}

export function encodePollClose(targetSeq: number): string {
  return JSON.stringify({ v: 1, t: 'pollclose', targetSeq, ts: Date.now() } satisfies ChatPayload);
}

export function encodeLocUpdate(targetSeq: number, loc: { lat: number; lon: number; acc?: number }, stop = false): string {
  return JSON.stringify({ v: 1, t: 'locupd', targetSeq, lat: loc.lat, lon: loc.lon, ...(loc.acc !== undefined ? { acc: loc.acc } : {}), ...(stop ? { stop: true } : {}), ts: Date.now() } satisfies ChatPayload);
}

export type GroupEventName = 'add' | 'join' | 'remove' | 'leave' | 'promote' | 'demote' | 'owner' | 'title' | 'info' | 'perm' | 'slow';
const GROUP_EVENTS: GroupEventName[] = ['add', 'join', 'remove', 'leave', 'promote', 'demote', 'owner', 'title', 'info', 'perm', 'slow'];

export function encodeEvent(event: GroupEventName, target?: string, value?: string): string {
  return JSON.stringify({ v: 1, t: 'event', event, ...(target ? { target } : {}), ...(value ? { value } : {}), ts: Date.now() } satisfies ChatPayload);
}

export function encodeTimer(seconds: number | null): string {
  return JSON.stringify({ v: 1, t: 'timer', seconds, ts: Date.now() } satisfies ChatPayload);
}

export function encodeViewed(targetSeq: number): string {
  return JSON.stringify({ v: 1, t: 'viewed', targetSeq, ts: Date.now() } satisfies ChatPayload);
}

export function encodeReaction(targetSeq: number, emoji: string, remove: boolean): string {
  return JSON.stringify({ v: 1, t: 'reaction', targetSeq, emoji, remove, ts: Date.now() } satisfies ChatPayload);
}

export function encodeEdit(targetSeq: number, text: string, mentions: string[]): string {
  return JSON.stringify({ v: 1, t: 'edit', targetSeq, text, ...(mentions.length ? { mentions } : {}), ts: Date.now() } satisfies ChatPayload);
}

export function encodePin(targetSeq: number, unpin: boolean): string {
  return JSON.stringify({ v: 1, t: 'pin', targetSeq, ...(unpin ? { unpin: true } : {}), ts: Date.now() } satisfies ChatPayload);
}

export function isContent(p: ChatPayload): p is ContentPayload {
  return p.t === 'msg' || p.t === 'file' || p.t === 'poll' || p.t === 'location' || p.t === 'contact' || p.t === 'call';
}

const MAX_POLL_OPTIONS = 12;

function pollOf(v: unknown): PollSpec | undefined {
  const o = v as Record<string, unknown> | null;
  if (typeof o !== 'object' || o === null || typeof o['q'] !== 'string' || !Array.isArray(o['opts'])) return undefined;
  const opts = o['opts'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.slice(0, 200)).slice(0, MAX_POLL_OPTIONS);
  if (opts.length < 2) return undefined;
  const quiz = typeof o['quiz'] === 'number' && Number.isInteger(o['quiz']) && o['quiz'] >= 0 && o['quiz'] < opts.length ? o['quiz'] : undefined;
  return { q: o['q'].slice(0, 300), opts, multi: o['multi'] === true && quiz === undefined, ...(quiz !== undefined ? { quiz } : {}) };
}

function latLon(lat: unknown, lon: unknown): { lat: number; lon: number } | undefined {
  return typeof lat === 'number' && typeof lon === 'number' && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : undefined;
}

function accOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1_000_000 ? Math.round(v) : undefined;
}

function locOf(v: unknown): LocationSpec | undefined {
  const o = v as Record<string, unknown> | null;
  if (typeof o !== 'object' || o === null) return undefined;
  const ll = latLon(o['lat'], o['lon']);
  if (!ll) return undefined;
  const acc = accOf(o['acc']);
  const live = typeof o['live'] === 'number' && Number.isFinite(o['live']) ? o['live'] : undefined;
  return { ...ll, ...(acc !== undefined ? { acc } : {}), ...(live !== undefined ? { live } : {}) };
}

function contactOf(v: unknown): ContactSpec | undefined {
  const o = v as Record<string, unknown> | null;
  if (typeof o !== 'object' || o === null || typeof o['handle'] !== 'string') return undefined;
  const handle = o['handle'].trim().slice(0, 254);
  if (!/^@?[a-z_][a-z0-9_]{2,19}$/i.test(handle) && !/^[^\s@]+@[^\s@]+$/.test(handle)) return undefined;
  return { handle, ...(typeof o['name'] === 'string' && o['name'].trim() ? { name: o['name'].trim().slice(0, 80) } : {}) };
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const seqOf = (v: unknown): number | undefined => (num(v) && Number.isInteger(v) && v > 0 && v <= 2_000_000_000 ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : undefined);

function mentionsOf(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids = v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 128).slice(0, MAX_MENTIONS);
  return ids.length ? ids : undefined;
}

function isReplyRef(v: unknown): v is ReplyRef {
  const r = v as ReplyRef | null;
  return typeof r === 'object' && r !== null && seqOf(r.seq) !== undefined && typeof r.text === 'string' && typeof r.senderId === 'string';
}

function meta(o: Record<string, unknown>): ContentMeta {
  const replyTo = isReplyRef(o['replyTo']) ? { seq: o['replyTo'].seq, text: o['replyTo'].text.slice(0, 500), senderId: o['replyTo'].senderId } : undefined;
  const mentions = mentionsOf(o['mentions']);
  return {
    ts: num(o['ts']) ? o['ts'] : Date.now(),
    ...(replyTo ? { replyTo } : {}),
    ...(o['fwd'] === true ? { fwd: true as const } : {}),
    ...(mentions ? { mentions } : {}),
    ...(o['once'] === true ? { once: true as const } : {}),
    ...(o['silent'] === true ? { silent: true as const } : {}),
    ...(o['sticker'] === true ? { sticker: true as const } : {}),
    ...(typeof o['bg'] === 'number' && Number.isInteger(o['bg']) && o['bg'] >= 0 && o['bg'] < STORY_BG_COUNT ? { bg: o['bg'] } : {}),
    ...(storyRefOf(o['story']) ? { story: storyRefOf(o['story'])! } : {}),
  };
}

function storyRefOf(v: unknown): StoryRef | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  return typeof r['text'] === 'string' && num(r['ts']) ? { text: r['text'].slice(0, 200), ts: r['ts'] } : undefined;
}

/**
 * Parse a decrypted plaintext into a ChatPayload; tolerates the legacy `{text,ts}` shape.
 * Everything here comes from a peer, so each field is validated rather than trusted — a malformed known shape
 * degrades to plain text, and an unknown `t` to `unknown`, instead of reaching the UI as an arbitrary object.
 */
export function parsePayload(plaintext: string): ChatPayload {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(plaintext);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { v: 1, t: 'msg', text: plaintext.slice(0, MAX_TEXT), ts: Date.now() };
    o = parsed as Record<string, unknown>;
  } catch {
    return { v: 1, t: 'msg', text: plaintext.slice(0, MAX_TEXT), ts: Date.now() };
  }
  const ts = num(o['ts']) ? o['ts'] : Date.now();
  const t = o['t'];
  const target = seqOf(o['targetSeq']);
  switch (t) {
    case 'reaction':
      if (target !== undefined && typeof o['emoji'] === 'string' && o['emoji'].length <= 32) {
        return { v: 1, t: 'reaction', targetSeq: target, emoji: o['emoji'], remove: !!o['remove'], ts };
      }
      break;
    case 'edit': {
      const body = text(o['text']);
      const mentions = mentionsOf(o['mentions']);
      if (target !== undefined && body !== undefined) return { v: 1, t: 'edit', targetSeq: target, text: body, ...(mentions ? { mentions } : {}), ts };
      break;
    }
    case 'pin':
      if (target !== undefined) return { v: 1, t: 'pin', targetSeq: target, ...(o['unpin'] === true ? { unpin: true } : {}), ts };
      break;
    case 'vote':
      if (target !== undefined && Array.isArray(o['choices'])) {
        const choices = [...new Set(o['choices'].filter((c): c is number => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c < MAX_POLL_OPTIONS))];
        return { v: 1, t: 'vote', targetSeq: target, choices, ts };
      }
      break;
    case 'pollclose':
      if (target !== undefined) return { v: 1, t: 'pollclose', targetSeq: target, ts };
      break;
    case 'locupd': {
      const ll = latLon(o['lat'], o['lon']);
      const acc = accOf(o['acc']);
      if (target !== undefined && ll) return { v: 1, t: 'locupd', targetSeq: target, ...ll, ...(acc !== undefined ? { acc } : {}), ...(o['stop'] === true ? { stop: true } : {}), ts };
      break;
    }
    case 'viewed':
      if (target !== undefined) return { v: 1, t: 'viewed', targetSeq: target, ts };
      break;
    case 'event': {
      const ev = o['event'];
      if (typeof ev === 'string' && (GROUP_EVENTS as string[]).includes(ev)) {
        const tgt = typeof o['target'] === 'string' && o['target'].length <= 128 ? o['target'] : undefined;
        const val = typeof o['value'] === 'string' ? o['value'].slice(0, 200) : undefined;
        return { v: 1, t: 'event', event: ev as GroupEventName, ...(tgt ? { target: tgt } : {}), ...(val ? { value: val } : {}), ts };
      }
      break;
    }
    case 'timer': {
      const sec = o['seconds'];
      if (sec === null || (typeof sec === 'number' && Number.isInteger(sec) && sec > 0 && sec <= 31_536_000)) return { v: 1, t: 'timer', seconds: sec as number | null, ts };
      break;
    }
    case 'file':
      if (isAttachmentRef(o['file'])) return { v: 1, t: 'file', file: sanitizeAttachment(o['file']), text: text(o['text']) ?? '', ...meta(o) };
      break;
    case 'poll': {
      const poll = pollOf(o['poll']);
      if (poll) return { v: 1, t: 'poll', poll, text: text(o['text']) ?? poll.q, ...meta(o) };
      break;
    }
    case 'location': {
      const loc = locOf(o['loc']);
      if (loc) return { v: 1, t: 'location', loc, text: text(o['text']) ?? '', ...meta(o) };
      break;
    }
    case 'call': {
      const c = o['call'] as Record<string, unknown> | null;
      if (c && typeof c === 'object' && typeof c['video'] === 'boolean' && typeof c['dur'] === 'number' && c['dur'] >= 0 && c['dur'] <= 86_400 && CALL_STATUSES.includes(c['status'] as CallStatusName)) {
        return { v: 1, t: 'call', call: { video: c['video'], dur: Math.round(c['dur']), status: c['status'] as CallStatusName }, text: '', ...meta(o) };
      }
      break;
    }
    case 'contact': {
      const contact = contactOf(o['contact']);
      if (contact) return { v: 1, t: 'contact', contact, text: text(o['text']) ?? '', ...meta(o) };
      break;
    }
    case 'msg':
    case undefined:
      if (typeof o['text'] === 'string') return { v: 1, t: 'msg', text: text(o['text'])!, ...meta(o) };
      break;
    default:
      if (typeof t === 'string') return { v: 1, t: 'unknown', ts };
  }
  // A malformed control frame changes nothing; malformed content shows what text it has.
  if (t === 'reaction' || t === 'edit' || t === 'pin' || t === 'vote' || t === 'pollclose' || t === 'locupd' || t === 'viewed' || t === 'timer' || t === 'event' || typeof o['text'] !== 'string') return { v: 1, t: 'unknown', ts };
  return { v: 1, t: 'msg', text: text(o['text'])!, ts };
}
