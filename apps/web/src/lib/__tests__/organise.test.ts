import { DEFAULT_PRIVACY, type ChatFolder, type ConversationSummary } from '@chatforge/types';
import { describe, expect, it } from 'vitest';
import { replyThreads } from '../../features/chat/Replies';
import { inFolder, slowModeWait, storyReels, type ChatState, type UiMessage } from '../chatClient';
import { encodeContent, parsePayload } from '../chatPayload';
import { quickTimes, whenLabel } from '../../features/chat/Schedule';

const conv = (id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  peers: [{ id: `p-${id}`, email: `${id}@x` }],
  lastReadSeq: 0,
  lastSeq: 0,
  lastMessageAt: null,
  createdAt: 0,
  reads: {},
  delivered: {},
  kind: 'dm',
  ...extra,
});
const group = (id: string, extra: Partial<NonNullable<ConversationSummary['group']>> = {}, role: 'owner' | 'member' = 'member'): ConversationSummary =>
  conv(id, {
    kind: 'group',
    group: { description: null, image: null, onlyAdminsSend: false, onlyAdminsEdit: true, broadcast: false, joinApproval: false, slowModeSec: null, myRole: role, roles: {}, ...extra },
  });
const msg = (seq: number, extra: Partial<UiMessage> = {}): UiMessage => ({ id: `m${seq}`, conversationId: 'c', senderId: 'u2', ts: seq * 1000, seq, pending: false, mine: false, text: `t${seq}`, ...extra });
const state = (conversations: ConversationSummary[], messages: Record<string, UiMessage[]> = {}): ChatState => ({
  ready: true,
  conversations,
  messages,
  presence: {},
  listening: {},
  profiles: {},
  typing: {},
  reads: {},
  delivered: {},
  classical: [],
  myRead: {},
  local: {},
  blocked: [],
  privacy: DEFAULT_PRIVACY,
  folders: [],
  scheduled: [],
  stories: [],
  storySettings: { audience: 'contacts', list: [] },
  device: null,
  devicesVersion: 0,
  otherTab: false,
});
const folder = (extra: Partial<ChatFolder>): ChatFolder => ({ id: 'f', name: 'F', include: [], exclude: [], ...extra });

describe('chat folders', () => {
  const saved = new Set(['p-a']);
  const a = conv('a');
  const b = conv('b');
  const g = group('g');
  const ch = group('ch', { broadcast: true });
  const s = state([a, b, g, ch], { b: [msg(1)] });

  it('takes in chats by type: people I saved, others, groups, channels', () => {
    const pick = (f: Partial<ChatFolder>): string[] => [a, b, g, ch].filter((c) => inFolder(s, folder(f), c, saved)).map((c) => c.id);
    expect(pick({ contacts: true })).toEqual(['a']);
    expect(pick({ nonContacts: true })).toEqual(['b']);
    expect(pick({ groups: true })).toEqual(['g']);
    expect(pick({ channels: true })).toEqual(['ch']);
  });

  it('always includes and never includes chosen chats, and leaves out read, muted and archived ones when asked', () => {
    expect(inFolder(s, folder({ include: ['g'] }), g, saved)).toBe(true);
    expect(inFolder(s, folder({ groups: true, exclude: ['g'] }), g, saved)).toBe(false);
    expect(inFolder(s, folder({ nonContacts: true, excludeRead: true }), b, saved)).toBe(true); // one unread
    expect(inFolder(s, folder({ contacts: true, excludeRead: true }), a, saved)).toBe(false);
    const muted = conv('m', { settings: { mutedUntil: Date.now() + 60_000, archived: false, pinned: false, markedUnread: false, accepted: true } });
    expect(inFolder(s, folder({ nonContacts: true, excludeMuted: true }), muted, saved)).toBe(false);
    const archived = conv('r', { settings: { mutedUntil: null, archived: true, pinned: false, markedUnread: false, accepted: true } });
    expect(inFolder(s, folder({ nonContacts: true }), archived, saved)).toBe(true);
    expect(inFolder(s, folder({ nonContacts: true, excludeArchived: true }), archived, saved)).toBe(false);
  });

  it('never shows a message request through a rule', () => {
    const req = conv('q', { settings: { mutedUntil: null, archived: false, pinned: false, markedUnread: false, accepted: false } });
    expect(inFolder(s, folder({ nonContacts: true }), req, saved)).toBe(false);
  });
});

describe('slow mode', () => {
  it('counts down from my newest message, and not for admins or when off', () => {
    const g = group('g', { slowModeSec: 30 });
    const mine = msg(5, { mine: true, senderId: 'me', ts: 100_000 });
    expect(slowModeWait(state([g], { g: [mine] }), g, 110_000)).toBe(20_000);
    expect(slowModeWait(state([g], { g: [mine] }), g, 131_000)).toBe(0);
    expect(slowModeWait(state([g], { g: [msg(6)] }), g, 110_000)).toBe(0); // only others wrote
    const admin = group('g', { slowModeSec: 30 }, 'owner');
    expect(slowModeWait(state([admin], { g: [mine] }), admin, 110_000)).toBe(0);
    const off = group('g');
    expect(slowModeWait(state([off], { g: [mine] }), off, 110_000)).toBe(0);
  });
});

describe('reply threads', () => {
  it('gathers replies to replies under the first message, once', () => {
    const ref = (seq: number) => ({ seq, text: `t${seq}`, senderId: 'u2' });
    const list = [msg(1), msg(2, { replyTo: ref(1) }), msg(3), msg(4, { replyTo: ref(2) }), msg(5, { replyTo: ref(1) }), msg(6, { replyTo: ref(3), deleted: true })];
    const t = replyThreads(list);
    expect([...t.counts.entries()]).toEqual([[1, 3]]);
    expect(t.members(1).map((m) => m.seq)).toEqual([2, 4, 5]);
    expect(t.members(3)).toEqual([]);
  });
});

describe('payload flags', () => {
  it('carries silent and sticker (a sticker only with a file)', () => {
    const file = { blobId: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e', key: 'a2V5', iv: 'aXY=', name: 's.webp', mime: 'image/webp', size: 3 };
    expect(parsePayload(encodeContent({ text: 'shh', silent: true }))).toMatchObject({ t: 'msg', silent: true });
    expect(parsePayload(encodeContent({ text: '', file, sticker: true }))).toMatchObject({ t: 'file', sticker: true });
    expect(parsePayload(encodeContent({ text: 'x', sticker: true }))).not.toHaveProperty('sticker');
  });
});

describe('send later', () => {
  it('offers an hour from now, this evening (or tomorrow evening once it is late), tomorrow morning and next Monday', () => {
    const noon = new Date(2026, 10, 26, 12, 0).getTime(); // a Thursday
    const q = quickTimes(noon);
    expect(q[0]!.at).toBe(noon + 3_600_000);
    expect(new Date(q[1]!.at).getHours()).toBe(21);
    expect(new Date(q[1]!.at).getDate()).toBe(26);
    expect(new Date(q[2]!.at).getDate()).toBe(27);
    expect(new Date(q[3]!.at).getDay()).toBe(1);
    const late = new Date(2026, 10, 26, 20, 55).getTime();
    const lq = quickTimes(late);
    expect(lq.map((o) => o.at)).toEqual([...lq.map((o) => o.at)].sort((a, b) => a - b));
    expect(lq.some((o) => new Date(o.at).getDate() === 27 && new Date(o.at).getHours() === 21)).toBe(true);
    // On a Sunday, next Monday 09:00 is also tomorrow 09:00: offered once.
    const sunday = new Date(2026, 10, 29, 12, 0).getTime();
    expect(new Set(quickTimes(sunday).map((o) => o.at)).size).toBe(quickTimes(sunday).length);
    expect(whenLabel(noon + 3_600_000, noon)).toMatch(/^Today /);
    expect(whenLabel(noon + 86_400_000, noon)).toMatch(/^Tomorrow /);
  });
});

describe('stories', () => {
  const story = (id: string, owner: string): ConversationSummary => conv(id, { kind: 'story', createdBy: owner, peers: [{ id: owner, email: `${owner}@x` }] });
  it('lists my reel first, then unseen ones, and leaves out expired posts and empty reels of others', () => {
    const now = 10 * 86_400_000;
    const s = state([], {
      mine: [msg(1, { mine: true, senderId: 'me', ts: now - 1000 })],
      a: [msg(1, { ts: now - 90_000_000 })], // older than a day
      b: [msg(1, { ts: now - 5000 }), msg(2, { ts: now - 4000 })],
      c: [msg(1, { ts: now - 3000 })],
    });
    s.stories = [story('a', 'ua'), story('b', 'ub'), story('c', 'uc'), story('mine', 'me')];
    s.myRead = { c: 1 };
    const reels = storyReels(s, 'me', now);
    expect(reels.map((r) => r.conversation.id)).toEqual(['mine', 'b', 'c']);
    expect(reels.map((r) => r.unseen)).toEqual([false, true, false]);
    expect(reels[1]!.items.map((m) => m.seq)).toEqual([1, 2]);
  });

  it('carries a story background and a story reference in payloads, and drops bad ones', () => {
    expect(parsePayload(encodeContent({ text: 'hi', bg: 3 }))).toMatchObject({ bg: 3 });
    expect(parsePayload(JSON.stringify({ v: 1, t: 'msg', text: 'x', bg: 99, ts: 1 }))).not.toHaveProperty('bg');
    expect(parsePayload(encodeContent({ text: 'nice', story: { text: 'Beach day', ts: 5 } }))).toMatchObject({ story: { text: 'Beach day', ts: 5 } });
    expect(parsePayload(JSON.stringify({ v: 1, t: 'msg', text: 'x', story: { text: 3 }, ts: 1 }))).not.toHaveProperty('story');
  });
});
