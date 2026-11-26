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

describe('media and card payloads', () => {
  it('round-trips polls, locations, contacts and their control frames', async () => {
    const { encodeContent, encodeVote, encodePollClose, encodeLocUpdate, encodeViewed } = await import('../chatPayload');
    expect(parsePayload(encodeContent({ text: 'Q?', poll: { q: 'Q?', opts: ['a', 'b'], multi: true } }))).toMatchObject({ t: 'poll', poll: { q: 'Q?', opts: ['a', 'b'], multi: true } });
    expect(parsePayload(encodeContent({ text: '', loc: { lat: 41.1, lon: 1.2, acc: 12, live: 99 } }))).toMatchObject({ t: 'location', loc: { lat: 41.1, lon: 1.2, acc: 12, live: 99 } });
    expect(parsePayload(encodeContent({ text: '', contact: { handle: '@carol', name: 'Carol' } }))).toMatchObject({ t: 'contact', contact: { handle: '@carol', name: 'Carol' } });
    expect(parsePayload(encodeVote(3, [0, 2]))).toMatchObject({ t: 'vote', targetSeq: 3, choices: [0, 2] });
    expect(parsePayload(encodePollClose(3))).toMatchObject({ t: 'pollclose', targetSeq: 3 });
    expect(parsePayload(encodeLocUpdate(3, { lat: 1, lon: 2 }, true))).toMatchObject({ t: 'locupd', targetSeq: 3, lat: 1, lon: 2, stop: true });
    expect(parsePayload(encodeViewed(3))).toMatchObject({ t: 'viewed', targetSeq: 3 });
    expect(parsePayload(encodeContent({ text: '', file, once: true }))).toMatchObject({ t: 'file', once: true });
  });

  it('rejects polls, locations and contacts that do not check out', () => {
    expect(parsePayload(JSON.stringify({ t: 'poll', poll: { q: 'x', opts: ['only one'] }, text: 'x' }))).toMatchObject({ t: 'msg', text: 'x' });
    expect(parsePayload(JSON.stringify({ t: 'location', loc: { lat: 200, lon: 0 }, text: '' }))).toMatchObject({ t: 'msg' });
    expect(parsePayload(JSON.stringify({ t: 'contact', contact: { handle: 'not a handle!' }, text: '' }))).toMatchObject({ t: 'msg' });
    expect(parsePayload(JSON.stringify({ t: 'locupd', targetSeq: 2, lat: 'x', lon: 1 }))).toMatchObject({ t: 'unknown' });
    // A quiz cannot also be multiple choice, and the right answer must exist.
    expect(parsePayload(JSON.stringify({ t: 'poll', poll: { q: 'q', opts: ['a', 'b'], multi: true, quiz: 1 }, text: 'q' }))).toMatchObject({ poll: { multi: false, quiz: 1 } });
    expect(parsePayload(JSON.stringify({ t: 'poll', poll: { q: 'q', opts: ['a', 'b'], quiz: 5 }, text: 'q' }))).not.toHaveProperty('poll.quiz');
    // Votes keep only whole, in-range, distinct indexes.
    expect(parsePayload(JSON.stringify({ t: 'vote', targetSeq: 2, choices: [1, 1, -1, 2.5, 'a', 40] }))).toMatchObject({ choices: [1] });
  });

  it('keeps only safe attachment metadata from a peer', () => {
    const p = parsePayload(
      JSON.stringify({
        t: 'file',
        text: '',
        file: { ...file, name: '../../etc/passwd', w: 800, h: 600, dur: 12.5, voice: true, wave: [0, 40, -3, 'x'], thumb: 'data:text/html;base64,PHNjcmlwdD4=' },
      }),
    );
    expect(p).toMatchObject({ t: 'file', file: { name: '.._.._etc_passwd', w: 800, h: 600, dur: 12.5, voice: true, wave: [0, 31, 0, 0] } });
    expect(p).not.toHaveProperty('file.thumb');
    const ok = parsePayload(JSON.stringify({ t: 'file', text: '', file: { ...file, thumb: 'data:image/jpeg;base64,/9j/4AAQ' } }));
    expect(ok).toHaveProperty('file.thumb', 'data:image/jpeg;base64,/9j/4AAQ');
  });
});
