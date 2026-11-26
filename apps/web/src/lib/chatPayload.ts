/**
 * The structured, versioned message payload carried INSIDE the E2E (MLS) ciphertext. The server only
 * ever sees the worker's opaque bytes — never this. Replies, reactions, edits and pins reference a message by its
 * `seq` (the stable per-conversation id both peers share; local ids differ between sender/receiver).
 * Attachments ride here too: the blob's decryption key, filename and MIME type are part of the
 * payload, so the server holds ciphertext it cannot name, type or open (see lib/attachments.ts).
 *
 * Two families:
 *  - content (`msg`, `file`): something someone wrote; it becomes a message in the timeline;
 *  - control (`reaction`, `edit`, `pin`): changes an earlier message or the conversation, referenced by `seq`.
 * A `t` this build does not know parses as `unknown` and is ignored, so a newer client's control frames never
 * show up as raw JSON in an older one.
 */
import { isAttachmentRef, type AttachmentRef } from './attachments';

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
}

export type ContentPayload = ({ v: 1; t: 'msg'; text: string } & ContentMeta) | ({ v: 1; t: 'file'; file: AttachmentRef; text: string } & ContentMeta);

export type ControlPayload =
  | { v: 1; t: 'reaction'; targetSeq: number; emoji: string; remove?: boolean; ts: number }
  /** The sender replaces the text of one of their own messages. Receivers ignore an edit from anyone else. */
  | { v: 1; t: 'edit'; targetSeq: number; text: string; mentions?: string[]; ts: number }
  | { v: 1; t: 'pin'; targetSeq: number; unpin?: boolean; ts: number }
  | { v: 1; t: 'unknown'; ts: number };

export type ChatPayload = ContentPayload | ControlPayload;

/** What a content payload is built from. */
export interface ContentInput {
  text: string;
  file?: AttachmentRef;
  replyTo?: ReplyRef;
  fwd?: boolean;
  mentions?: string[];
}

const MAX_TEXT = 65_536;
const MAX_MENTIONS = 50;

export function encodeContent(input: ContentInput): string {
  const meta: ContentMeta = {
    ts: Date.now(),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(input.fwd ? { fwd: true as const } : {}),
    ...(input.mentions?.length ? { mentions: input.mentions.slice(0, MAX_MENTIONS) } : {}),
  };
  const p: ContentPayload = input.file ? { v: 1, t: 'file', file: input.file, text: input.text, ...meta } : { v: 1, t: 'msg', text: input.text, ...meta };
  return JSON.stringify(p);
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
  return p.t === 'msg' || p.t === 'file';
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
  };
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
    case 'file':
      if (isAttachmentRef(o['file'])) return { v: 1, t: 'file', file: o['file'], text: text(o['text']) ?? '', ...meta(o) };
      break;
    case 'msg':
    case undefined:
      if (typeof o['text'] === 'string') return { v: 1, t: 'msg', text: text(o['text'])!, ...meta(o) };
      break;
    default:
      if (typeof t === 'string') return { v: 1, t: 'unknown', ts };
  }
  // A malformed control frame changes nothing; malformed content shows what text it has.
  if (t === 'reaction' || t === 'edit' || t === 'pin' || typeof o['text'] !== 'string') return { v: 1, t: 'unknown', ts };
  return { v: 1, t: 'msg', text: text(o['text'])!, ts };
}
