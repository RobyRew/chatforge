import { ConversationSchema } from '@robyrew/chat-converter/model';
import { describe, expect, it } from 'vitest';
import type { ConversationSummary } from '@chatforge/types';
import type { UiMessage } from '../chatClient';
import { toCanonical } from '../chatExport';

const summary: ConversationSummary = { id: 'c1', peers: [{ id: 'u2', email: 'b@x' }], lastReadSeq: 0, lastSeq: 9, lastMessageAt: 1, createdAt: 1, reads: {}, delivered: {}, kind: 'dm' };
const msg = (seq: number, extra: Partial<UiMessage>): UiMessage => ({ id: `m${seq}`, conversationId: 'c1', senderId: 'u1', text: '', ts: 1_700_000_000_000 + seq, seq, pending: false, mine: true, ...extra });

describe('live chat export', () => {
  const messages: UiMessage[] = [
    msg(1, { text: 'hi *there*', reactions: [{ emoji: '👍', by: ['u2'] }] }),
    msg(2, { senderId: 'u2', mine: false, text: 'reply', replyTo: { seq: 1, text: 'hi', senderId: 'u1' }, editedAt: 1_700_000_000_500 }),
    msg(3, { attachment: { blobId: 'b', key: 'k', iv: 'i', name: 'a.png', mime: 'image/png', size: 9, w: 4, h: 3 } }),
    msg(4, { poll: { q: 'Q', opts: ['a', 'b'], multi: false }, votes: { u1: [1], u2: [1] } }),
    msg(5, { location: { lat: 1, lon: 2 } }),
    msg(6, { contact: { handle: '@carol', name: 'Carol' } }),
    msg(7, { call: { video: true, dur: 61, status: 'ended' } }),
    msg(8, { deleted: true }),
    msg(9, { service: { kind: 'pin', targetSeq: 1, excerpt: 'hi' } }),
    { ...msg(10, { text: 'not sent' }), seq: null, failed: true },
  ];
  const conv = toCanonical(summary, 'Bob', messages, { id: 'u1', label: 'Me', username: 'me' }, [{ id: 'u2', label: 'Bob', username: 'bob' }]);

  it('produces a conversation chat-converter accepts', () => {
    expect(() => ConversationSchema.parse(conv)).not.toThrow();
    expect(conv.messages).toHaveLength(9); // the unsent one is left out
    expect(conv.participants.map((p) => p.handles?.[0])).toEqual(['@me', '@bob']);
  });

  it('maps each kind of message', () => {
    const byId = Object.fromEntries(conv.messages.map((m) => [m.id, m]));
    expect(byId['seq-1']).toMatchObject({ kind: 'text', content: { text: 'hi there' }, reactions: [{ emoji: '👍', senderId: 'u2' }] });
    expect(byId['seq-2']).toMatchObject({ replyToId: 'seq-1', editedAt: 1_700_000_000_500 });
    expect(byId['seq-3']).toMatchObject({ kind: 'media', attachments: [{ kind: 'image', fileName: 'a.png', width: 4, height: 3, present: false, omitted: 'not_included' }] });
    expect(byId['seq-4']).toMatchObject({ kind: 'poll', poll: { question: 'Q', totalVoters: 2, options: [{ votes: 0 }, { votes: 2, chosen: true }] } });
    expect(byId['seq-5']).toMatchObject({ kind: 'location', location: { lat: 1, lng: 2 } });
    expect(byId['seq-7']).toMatchObject({ kind: 'call', call: { durationSec: 61, video: true } });
    expect(byId['seq-8']).toMatchObject({ deleted: true });
    expect(byId['seq-9']).toMatchObject({ kind: 'service', service: { action: 'pin' } });
  });

  it('can be written by an exporter', async () => {
    const cc = await import('@robyrew/chat-converter');
    const art = await cc.markdownExporter.serialize(conv, { media: new cc.MediaStore(), warn: () => undefined }, { includeMedia: false });
    const text = new TextDecoder().decode(art.files[0]!.bytes);
    expect(text).toContain('hi there');
    expect(text).toContain('reply');
  });
});
