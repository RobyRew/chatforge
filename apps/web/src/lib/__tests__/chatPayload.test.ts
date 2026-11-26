import { describe, expect, it } from 'vitest';
import { encodeContent, encodeEdit, encodePin, encodeReaction, parsePayload } from '../chatPayload';

const file = { blobId: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e', key: 'a2V5', iv: 'aXY=', name: 'a.png', mime: 'image/png', size: 3 };

describe('chat payload', () => {
  it('round-trips content with reply, forward and mentions', () => {
    const p = parsePayload(encodeContent({ text: 'hi @bob', replyTo: { seq: 3, text: 'q', senderId: 'u1' }, fwd: true, mentions: ['u2'] }));
    expect(p).toMatchObject({ t: 'msg', text: 'hi @bob', replyTo: { seq: 3 }, fwd: true, mentions: ['u2'] });
    expect(parsePayload(encodeContent({ text: '', file }))).toMatchObject({ t: 'file', file: { name: 'a.png' } });
  });

  it('round-trips control frames', () => {
    expect(parsePayload(encodeReaction(4, '👍', false))).toMatchObject({ t: 'reaction', targetSeq: 4, emoji: '👍' });
    expect(parsePayload(encodeEdit(4, 'fixed', ['u2']))).toMatchObject({ t: 'edit', targetSeq: 4, text: 'fixed', mentions: ['u2'] });
    expect(parsePayload(encodePin(4, true))).toMatchObject({ t: 'pin', targetSeq: 4, unpin: true });
  });

  it('ignores unknown and malformed control frames instead of showing JSON', () => {
    expect(parsePayload(JSON.stringify({ v: 1, t: 'hologram', ts: 1 }))).toMatchObject({ t: 'unknown' });
    expect(parsePayload(JSON.stringify({ v: 1, t: 'edit', targetSeq: -1, text: 'x' }))).toMatchObject({ t: 'unknown' });
    expect(parsePayload(JSON.stringify({ v: 1, t: 'pin', targetSeq: 'a' }))).toMatchObject({ t: 'unknown' });
  });

  it('treats non-JSON and legacy shapes as text', () => {
    expect(parsePayload('plain')).toMatchObject({ t: 'msg', text: 'plain' });
    expect(parsePayload(JSON.stringify({ text: 'old', ts: 5 }))).toMatchObject({ t: 'msg', text: 'old', ts: 5 });
    expect(parsePayload('[1,2]')).toMatchObject({ t: 'msg', text: '[1,2]' });
  });

  it('drops fields that do not check out', () => {
    const p = parsePayload(JSON.stringify({ v: 1, t: 'msg', text: 'x', replyTo: { seq: 'no' }, mentions: [1, 'ok'], fwd: 'yes' }));
    expect(p).toEqual({ v: 1, t: 'msg', text: 'x', ts: expect.any(Number), mentions: ['ok'] });
  });
});
