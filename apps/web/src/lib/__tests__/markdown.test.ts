import { describe, expect, it } from 'vitest';
import { emojiOnlyCount, mentionedHandles, parseInline, parseMessage, plainText } from '../markdown';

describe('parseInline', () => {
  it('parses the common markers', () => {
    expect(parseInline('a *b* c')).toEqual([{ t: 'text', v: 'a ' }, { t: 'bold', c: [{ t: 'text', v: 'b' }] }, { t: 'text', v: ' c' }]);
    expect(parseInline('**b** _i_ __u__ ~s~ ~~s2~~')).toEqual([
      { t: 'bold', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'italic', c: [{ t: 'text', v: 'i' }] },
      { t: 'text', v: ' ' },
      { t: 'underline', c: [{ t: 'text', v: 'u' }] },
      { t: 'text', v: ' ' },
      { t: 'strike', c: [{ t: 'text', v: 's' }] },
      { t: 'text', v: ' ' },
      { t: 'strike', c: [{ t: 'text', v: 's2' }] },
    ]);
  });

  it('leaves markers inside words and arithmetic alone', () => {
    expect(parseInline('snake_case_name')).toEqual([{ t: 'text', v: 'snake_case_name' }]);
    expect(parseInline('2*3*4 = 24')).toEqual([{ t: 'text', v: '2*3*4 = 24' }]);
    expect(parseInline('* not bold *')).toEqual([{ t: 'text', v: '* not bold *' }]);
  });

  it('nests and handles code and spoilers', () => {
    expect(parseInline('*bold _and italic_*')).toEqual([
      { t: 'bold', c: [{ t: 'text', v: 'bold ' }, { t: 'italic', c: [{ t: 'text', v: 'and italic' }] }] },
    ]);
    expect(parseInline('run `npm *test*` now')).toEqual([{ t: 'text', v: 'run ' }, { t: 'code', v: 'npm *test*' }, { t: 'text', v: ' now' }]);
    expect(parseInline('||secret||')).toEqual([{ t: 'spoiler', c: [{ t: 'text', v: 'secret' }] }]);
  });

  it('links http(s) and www URLs, trimming sentence punctuation', () => {
    expect(parseInline('see https://example.com/a_b_c.')).toEqual([
      { t: 'text', v: 'see ' },
      { t: 'link', href: 'https://example.com/a_b_c', v: 'https://example.com/a_b_c' },
      { t: 'text', v: '.' },
    ]);
    expect(parseInline('(www.example.org)')).toEqual([
      { t: 'text', v: '(' },
      { t: 'link', href: 'https://www.example.org', v: 'www.example.org' },
      { t: 'text', v: ')' },
    ]);
    expect(parseInline('javascript:alert(1)')).toEqual([{ t: 'text', v: 'javascript:alert(1)' }]);
  });

  it('finds mentions only at a word start', () => {
    expect(parseInline('hi @Alice!')).toEqual([{ t: 'text', v: 'hi ' }, { t: 'mention', handle: 'alice' }, { t: 'text', v: '!' }]);
    expect(parseInline('mail me@example.com')).toEqual([{ t: 'text', v: 'mail me@example.com' }]);
  });

  it('bounds nesting depth', () => {
    const deep = '*'.repeat(0) + Array.from({ length: 40 }, () => '||').join('') + 'x';
    expect(() => parseInline(deep)).not.toThrow();
  });
});

describe('parseMessage', () => {
  it('splits code fences, quotes and paragraphs', () => {
    expect(parseMessage('look:\n```ts\nconst a = 1;\n```\n> quoted *bold*\nafter')).toEqual([
      { t: 'p', c: [{ t: 'text', v: 'look:' }] },
      { t: 'pre', v: 'const a = 1;', lang: 'ts' },
      { t: 'quote', c: [{ t: 'text', v: 'quoted ' }, { t: 'bold', c: [{ t: 'text', v: 'bold' }] }] },
      { t: 'p', c: [{ t: 'text', v: 'after' }] },
    ]);
  });

  it('keeps an unclosed fence as text', () => {
    expect(parseMessage('```oops')).toEqual([{ t: 'p', c: [{ t: 'text', v: '```oops' }] }]);
  });
});

describe('helpers', () => {
  it('lists mentioned handles and strips markup', () => {
    expect(mentionedHandles('@bob and @carol, not `@dave`')).toEqual(['bob', 'carol']);
    expect(plainText('*hi* _there_ ||x||')).toBe('hi there ▒▒▒');
  });

  it('counts emoji-only messages up to three', () => {
    expect(emojiOnlyCount('👍')).toBe(1);
    expect(emojiOnlyCount('❤️ 😂')).toBe(2);
    expect(emojiOnlyCount('👨‍👩‍👧')).toBe(1);
    expect(emojiOnlyCount('🇪🇸')).toBe(1);
    expect(emojiOnlyCount('😀😀😀😀')).toBe(0);
    expect(emojiOnlyCount('ok 👍')).toBe(0);
    expect(emojiOnlyCount('123')).toBe(0);
  });
});
