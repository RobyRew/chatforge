/**
 * Message formatting: the markup people already type in WhatsApp, Telegram and Discord, parsed into a small tree
 * that the bubble renders as React elements (never as HTML, so nothing a peer sends can inject markup).
 *
 *   *bold*  **bold**  _italic_  __underline__  ~strike~  ~~strike~~  `code`  ||spoiler||
 *   ```code block```   > quote   https://links   @mentions
 *
 * Markers follow WhatsApp's word-boundary rule: an opening marker follows a boundary (start, space or punctuation)
 * and precedes a non-space; a closing marker follows a non-space and precedes a boundary. So `snake_case`, `2*3*4`
 * and `a~b` stay plain text. The text in the payload stays as typed, so a client without this parser still shows
 * something readable.
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler'; c: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'link'; href: string; v: string }
  | { t: 'mention'; handle: string };

export type Block = { t: 'p'; c: Inline[] } | { t: 'quote'; c: Inline[] } | { t: 'pre'; v: string; lang?: string };

const MARKERS: Array<{ m: string; t: 'bold' | 'italic' | 'underline' | 'strike' }> = [
  { m: '**', t: 'bold' },
  { m: '__', t: 'underline' },
  { m: '~~', t: 'strike' },
  { m: '*', t: 'bold' },
  { m: '_', t: 'italic' },
  { m: '~', t: 'strike' },
];

const HANDLE = /^@([a-z_][a-z0-9_]{2,19})/i;
const URL_START = /^(?:https?:\/\/|www\.)[^\s<>]+/i;
/** Nesting depth limit: a hostile message cannot make the parser recurse without bound. */
const MAX_DEPTH = 6;

function isBoundary(ch: string | undefined): boolean {
  return ch === undefined || /[\s\p{P}\p{S}]/u.test(ch);
}
function isSpace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

/** Trailing punctuation is usually the sentence's, not the URL's; an unmatched `)` too. */
function trimUrl(url: string): string {
  let u = url.replace(/[.,;:!?'"»”’]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) u = u.slice(0, -1);
  return u;
}

function pushText(out: Inline[], v: string): void {
  if (!v) return;
  const last = out[out.length - 1];
  if (last?.t === 'text') last.v += v;
  else out.push({ t: 'text', v });
}

/** Parse inline markup. Exported for tests. */
export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const prev = i > 0 ? src[i - 1] : undefined;

    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i + 1) {
        out.push({ t: 'code', v: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    if (ch === '|' && src[i + 1] === '|' && depth < MAX_DEPTH) {
      const end = src.indexOf('||', i + 2);
      if (end > i + 2) {
        out.push({ t: 'spoiler', c: parseInline(src.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    if ((ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') && isBoundary(prev)) {
      const m = URL_START.exec(src.slice(i));
      if (m) {
        const v = trimUrl(m[0]);
        if (v.length > 4) {
          out.push({ t: 'link', href: /^https?:\/\//i.test(v) ? v : `https://${v}`, v });
          i += v.length;
          continue;
        }
      }
    }

    if (ch === '@' && isBoundary(prev)) {
      const m = HANDLE.exec(src.slice(i));
      if (m && isBoundary(src[i + m[0].length])) {
        out.push({ t: 'mention', handle: m[1]!.toLowerCase() });
        i += m[0].length;
        continue;
      }
    }

    if ((ch === '*' || ch === '_' || ch === '~') && depth < MAX_DEPTH) {
      let matched = false;
      for (const { m, t } of MARKERS) {
        if (!src.startsWith(m, i)) continue;
        const after = src[i + m.length];
        // Opening: after a boundary that is not this marker's own character, before a non-space.
        if (!isBoundary(prev) || prev === ch || isSpace(after) || after === ch) continue;
        let j = src.indexOf(m, i + m.length + 1);
        while (j !== -1) {
          const before = src[j - 1];
          const next = src[j + m.length];
          if (!isSpace(before) && before !== ch && isBoundary(next) && next !== ch) break;
          j = src.indexOf(m, j + 1);
        }
        if (j === -1) continue;
        const inner = src.slice(i + m.length, j);
        if (inner.includes('\n\n')) continue;
        out.push({ t, c: parseInline(inner, depth + 1) });
        i = j + m.length;
        matched = true;
        break;
      }
      if (matched) continue;
    }

    pushText(out, ch);
    i += 1;
  }
  return out;
}

/** Parse a whole message into blocks: fenced code, quotes, and paragraphs (newlines kept inside them). */
export function parseMessage(text: string): Block[] {
  const blocks: Block[] = [];
  let rest = text;
  while (rest.length) {
    const open = rest.indexOf('```');
    const close = open === -1 ? -1 : rest.indexOf('```', open + 3);
    if (open === -1 || close === -1) {
      textBlocks(rest, blocks);
      break;
    }
    if (open > 0) textBlocks(rest.slice(0, open).replace(/\n$/, ''), blocks);
    let body = rest.slice(open + 3, close);
    let lang: string | undefined;
    const firstLine = /^([a-z0-9+#.-]{1,20})\n/i.exec(body);
    if (firstLine) {
      lang = firstLine[1]!.toLowerCase();
      body = body.slice(firstLine[0].length);
    } else if (body.startsWith('\n')) {
      body = body.slice(1);
    }
    blocks.push({ t: 'pre', v: body.replace(/\n$/, ''), ...(lang ? { lang } : {}) });
    rest = rest.slice(close + 3).replace(/^\n/, '');
  }
  return blocks;
}

function textBlocks(text: string, out: Block[]): void {
  if (!text) return;
  const lines = text.split('\n');
  let para: string[] = [];
  let quote: string[] = [];
  const flushPara = (): void => {
    if (para.length) out.push({ t: 'p', c: parseInline(para.join('\n')) });
    para = [];
  };
  const flushQuote = (): void => {
    if (quote.length) out.push({ t: 'quote', c: parseInline(quote.join('\n')) });
    quote = [];
  };
  for (const line of lines) {
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      flushPara();
      quote.push(q[1]!);
    } else {
      flushQuote();
      para.push(line);
    }
  }
  flushQuote();
  flushPara();
}

/** The handles a text mentions, lowercase, without the @. */
export function mentionedHandles(text: string): string[] {
  const found = new Set<string>();
  const walk = (nodes: Inline[]): void => {
    for (const n of nodes) {
      if (n.t === 'mention') found.add(n.handle);
      else if ('c' in n) walk(n.c);
    }
  };
  for (const b of parseMessage(text)) if (b.t !== 'pre') walk(b.c);
  return [...found];
}

/** Text with the markup removed, for previews, notifications and reply quotes. */
export function plainText(text: string): string {
  const flat = (nodes: Inline[]): string =>
    nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'link' ? n.v : n.t === 'mention' ? `@${n.handle}` : n.t === 'spoiler' ? '▒▒▒' : flat(n.c))).join('');
  return parseMessage(text)
    .map((b) => (b.t === 'pre' ? b.v : flat(b.c)))
    .join('\n');
}

const EMOJI_ONLY = /^(?:(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:️|⃣|\p{Emoji_Modifier}|‍(?:\p{Extended_Pictographic}|\p{Regional_Indicator})️?)*\s*)+$/u;

/** How many emoji a message is made of, when it is only emoji (1–3 are shown large); otherwise 0. */
export function emojiOnlyCount(text: string): number {
  const t = text.trim();
  if (!t || t.length > 40 || !EMOJI_ONLY.test(t)) return 0;
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let n = 0;
  for (const s of seg.segment(t)) if (s.segment.trim()) n += 1;
  return n <= 3 ? n : 0;
}
