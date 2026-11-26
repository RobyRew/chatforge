/**
 * Search over this device's decrypted cache. The server holds only ciphertext, so search can only ever be local:
 * it covers what this browser has decrypted, in every conversation it holds.
 */
import { plainText } from './markdown';

export interface Searchable {
  id: string;
  conversationId: string;
  seq: number | null;
  senderId: string;
  text: string;
  ts: number;
  deleted?: boolean;
  service?: unknown;
  attachment?: { name: string };
}

export interface SearchHit {
  conversationId: string;
  id: string;
  seq: number | null;
  senderId: string;
  ts: number;
  /** The text around the first match, with the match's position inside it. */
  snippet: string;
  start: number;
  length: number;
}

/** Case-, accent- and width-insensitive form for matching ("Café" finds "cafe"). Keeps string length stable. */
export function fold(s: string): string {
  return Array.from(s, (ch) => {
    const base = ch.normalize('NFKD').replace(/\p{M}/gu, '');
    return (base.length === 1 ? base : ch).toLowerCase();
  }).join('');
}

function searchableText(m: Searchable): string {
  const body = plainText(m.text);
  return m.attachment ? `${m.attachment.name} ${body}`.trim() : body;
}

/**
 * Messages whose text (or attachment name) contains every word of `query`, newest first. `limit` caps the
 * result; a query shorter than two characters matches nothing (one letter would match almost everything).
 */
export function searchMessages(messages: Iterable<Searchable>, query: string, limit = 200): SearchHit[] {
  const words = fold(query.trim()).split(/\s+/).filter(Boolean);
  if (!words.length || words.join('').length < 2) return [];
  const hits: SearchHit[] = [];
  for (const m of messages) {
    if (m.deleted || m.service) continue;
    const raw = searchableText(m);
    if (!raw) continue;
    const folded = fold(raw);
    if (!words.every((w) => folded.includes(w))) continue;
    const at = folded.indexOf(words[0]!);
    const from = Math.max(0, at - 40);
    const snippet = (from > 0 ? '…' : '') + raw.slice(from, at + 120).replace(/\s+/g, ' ');
    hits.push({
      conversationId: m.conversationId,
      id: m.id,
      seq: m.seq,
      senderId: m.senderId,
      ts: m.ts,
      snippet,
      start: at - from + (from > 0 ? 1 : 0),
      length: words[0]!.length,
    });
  }
  return hits.sort((a, b) => b.ts - a.ts).slice(0, limit);
}
