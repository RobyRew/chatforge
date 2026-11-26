import { describe, expect, it } from 'vitest';
import { fold, searchMessages, type Searchable } from '../chatSearch';

const m = (id: string, text: string, ts: number, extra: Partial<Searchable> = {}): Searchable => ({ id, conversationId: 'c', seq: ts, senderId: 'u', text, ts, ...extra });

describe('search', () => {
  it('folds case and accents without changing length', () => {
    expect(fold('Café ÀÉÎ')).toBe('cafe aei');
    expect(fold('Ünïcödé').length).toBe('Ünïcödé'.length);
  });

  it('matches every word, newest first, skipping deleted messages and notices', () => {
    const hits = searchMessages(
      [m('1', 'Dinner at the café', 1), m('2', 'cafe tomorrow?', 3), m('3', 'Café', 2, { deleted: true }), m('4', 'café', 4, { service: {} })],
      'CAFE',
    );
    expect(hits.map((h) => h.id)).toEqual(['2', '1']);
    expect(searchMessages([m('1', 'red apple pie', 1), m('2', 'red car', 2)], 'pie red').map((h) => h.id)).toEqual(['1']);
  });

  it('searches attachment names and ignores markup', () => {
    expect(searchMessages([m('1', '', 1, { attachment: { name: 'Invoice-2026.pdf' } })], 'invoice')).toHaveLength(1);
    expect(searchMessages([m('1', '*bold* move', 1)], 'bold move')).toHaveLength(1);
  });

  it('marks where the match is in the snippet', () => {
    const [hit] = searchMessages([m('1', 'x '.repeat(40) + 'needle here', 1)], 'needle');
    expect(hit!.snippet.slice(hit!.start, hit!.start + hit!.length)).toBe('needle');
  });

  it('needs two characters', () => {
    expect(searchMessages([m('1', 'a', 1)], 'a')).toEqual([]);
  });
});
