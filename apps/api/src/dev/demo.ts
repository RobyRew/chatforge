/**
 * Demo data for the local dev server: Alice's account at the size a real one reaches (people, groups, a channel, a
 * few thousand messages), so the web app can be looked at and timed with full lists instead of empty ones.
 *
 *   DEV_DEMO=1 npm run dev:local -w @chatforge/api
 *
 * The server never sees message text, so the text cannot be seeded here: the rows below hold only membership, read
 * positions and one placeholder frame per conversation (which carries the last `seq`). The messages themselves are in
 * the plan served at /api/dev/demo, and apps/web/src/dev/demo.ts writes them into the browser's own database, where
 * decrypted messages live. Everyone and everything in it is made up.
 */
import type { openPglite } from '../db/pglite';
import { chatContacts, chatConversations, chatMembers, chatMessages, user } from '../db/schema';

type Db = Awaited<ReturnType<typeof openPglite>>['db'];

const ME = 'dev-alice';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export interface DemoMessage {
  seq: number;
  senderId: string;
  ts: number;
  text: string;
  /** Index of a generated picture; the browser draws, encrypts and uploads it. */
  photo?: number;
  voice?: number;
  file?: { name: string; mime: string; size: number };
  replyTo?: { seq: number; text: string; senderId: string };
  reactions?: { emoji: string; by: string[] }[];
  poll?: { q: string; opts: string[]; multi: boolean };
  votes?: Record<string, number[]>;
  call?: { video: boolean; dur: number; status: 'ended' | 'missed' };
  location?: { lat: number; lon: number };
  service?: { kind: 'event'; event: 'add' | 'title'; target?: string; value?: string };
  editedAt?: number;
  starred?: boolean;
}
export interface DemoPlan {
  conversations: Array<{ id: string; messages: DemoMessage[]; pins?: number[]; draft?: string }>;
}

/** A small seeded generator, so every run draws the same data. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PEOPLE: Array<[string, string, string?, string?]> = [
  ['marta', 'Marta Vidal', '🏔️', 'In the mountains until Sunday'],
  ['jonas', 'Jonas Weber', '🎧', 'Deep work'],
  ['ioana', 'Ioana Pop'],
  ['tom', 'Tom Okafor', '✈️', 'Lisbon'],
  ['nuria', 'Núria Soler'],
  ['ana', 'Ana Ferreira', '🍞', 'Baking'],
  ['lukas', 'Lukas Brandt'],
  ['yuki', 'Yuki Tanaka', '🌙', 'Asleep, reply tomorrow'],
  ['priya', 'Priya Raman'],
  ['mateo', 'Mateo García López'],
  ['elena', 'Elena Dumitrescu'],
  ['sam', 'Sam Whitfield'],
  ['clara', 'Clara Riera'],
  ['oliver', 'Oliver Bennett-Carrington'],
  ['fatima', 'Fatima Zahra'],
  ['pau', 'Pau Ferrer'],
  ['ines', 'Inês Rocha'],
  ['viktor', 'Viktor Lindqvist'],
  ['aisha', 'Aisha Mbeki'],
  ['george', 'George Popescu'],
  ['leo', 'Leo Marchetti'],
  ['sofia', 'Sofia Hansen'],
  ['dan', 'Dan'],
  ['ruth', 'Ruth Abernathy'],
];

/** Short exchanges; a leading '>' is the other side. Chats are made by chaining them. */
const TALK: string[][] = [
  ['>Are you still coming tonight?', 'Yes! Leaving in ten', '>Perfect, we saved you a seat'],
  ['>Did you see the new layout?', 'Just opened it', 'The spacing finally makes sense', '>Right? It only took three tries'],
  ['Can you send me the address again?', '>Carrer de la Riera 14, second floor. The bell does not work, call me when you are down'],
  ['>I will be about 15 min late, sorry', 'No rush, I am still ordering'],
  ['Found it. The cable was behind the desk the whole time', '>Of course it was 😂', '>That is where I said it would be', 'I refuse to confirm that'],
  ['>What time does the train get in?', '18:42 if it is on time', '>So 19:10', 'Exactly'],
  ['>Could you look over the budget before Friday? I am most unsure about the travel line, the hotel went up again and I would rather cut something now than explain it later.', 'Sure, sending notes tomorrow morning', '>Thank you, that helps a lot'],
  ['Happy birthday!! 🎉', '>Thank you!! Come by on Saturday, there is cake', 'I was already coming for the cake'],
  ['>The tests pass on my machine', 'Famous last words', '>Fair'],
  ['Did the parcel arrive?', '>This morning. It is bigger than I thought', 'How much bigger', '>We need a new shelf'],
  ['>Do you have a minute?', 'In a call until 11, after that yes', '>Great, nothing urgent'],
  ['Thinking of a walk along the coast on Sunday if the weather holds', '>In. I will bring coffee', '>And the good biscuits'],
  ['>https://example.com/articles/quiet-interfaces', '>This is worth reading', 'Saved it for the train'],
  ['Which one do you prefer?', '>The second. The first looks heavy', 'Agreed, going with the second'],
  ['>Good morning ☀️', 'Morning! Slept well?', '>Like a stone'],
  ['I moved the meeting to 14:30, hope that works', '>Works for me'],
  ['>Remind me to call the landlord', 'Call the landlord', '>Thank you, I hate it'],
  ['The soup turned out really good', '>Recipe please', 'Leeks, potato, too much butter', '>There is no such thing'],
];

const LAST: Record<string, string> = {
  marta: 'Look at this view',
  jonas: 'I pushed the fix, can you check the staging build when you have a second?',
  ioana: 'See you at 8 then!',
  tom: 'Landed 🎉',
  nuria: 'ok 👍',
  ana: 'The sourdough finally worked',
};

const ids = PEOPLE.map(([h]) => `demo-${h}`);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let plan: DemoPlan | null = null;
export const demoPlan = (): DemoPlan | null => plan;

export async function seedDemo(db: Db): Promise<void> {
  const r = rng(7);
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const now = Date.now();
  for (const [handle, name, emoji, status] of PEOPLE) {
    await db
      .insert(user)
      .values({ id: `demo-${handle}`, logtoSub: `demo:${handle}`, email: `${handle}@chatforge.test`, name, username: handle, statusEmoji: emoji ?? null, statusText: status ?? null })
      .onConflictDoNothing();
  }
  await db
    .insert(chatContacts)
    .values(ids.slice(0, 16).map((contactId) => ({ ownerId: ME, contactId })))
    .onConflictDoNothing();

  /** Chain exchanges into `count` messages ending at `end`, a few per sitting, with nights in between. */
  const talk = (count: number, others: string[], end: number, last?: string): DemoMessage[] => {
    const raw: Array<{ senderId: string; text: string; gap: number }> = [];
    while (raw.length < count) {
      const them = pick(others);
      const reply = others.length > 1 && r() < 0.6 ? pick(others) : ME;
      pick(TALK).forEach((t, i) => raw.push({ senderId: t.startsWith('>') ? them : reply, text: t.replace(/^>/, ''), gap: i ? r() * 3 * MIN : r() < 0.35 ? 7 * HOUR + r() * 18 * HOUR : 20 * MIN + r() * 2 * HOUR }));
    }
    raw.length = count;
    if (last) raw[count - 1] = { senderId: others[0]!, text: last, gap: 4 * MIN };
    let ts = end;
    const out: DemoMessage[] = [];
    for (let i = count - 1; i >= 0; i--) {
      out.unshift({ seq: i + 1, senderId: raw[i]!.senderId, ts: Math.round(ts), text: raw[i]!.text });
      ts -= raw[i]!.gap + 5000;
    }
    for (const m of out) {
      if (r() < 0.05) m.reactions = [{ emoji: pick(['❤️', '😂', '👍', '🔥', '🎉']), by: others.length > 1 ? [pick(others), ME] : [m.senderId === ME ? others[0]! : ME] }];
      if (r() < 0.025 && m.seq > 4) {
        const o = out[m.seq - 4]!;
        m.replyTo = { seq: o.seq, text: o.text, senderId: o.senderId };
      }
      if (r() < 0.02) m.editedAt = m.ts + MIN;
    }
    return out;
  };

  const conversations: DemoPlan['conversations'] = [];
  const add = async (
    n: number,
    c: { kind: 'dm' | 'group' | 'self'; title?: string; description?: string; broadcast?: boolean; ttl?: number; members: string[]; messages: DemoMessage[]; unread?: number; pinned?: boolean; muted?: boolean; archived?: boolean; request?: boolean; pins?: number[]; draft?: string; owner?: string },
  ): Promise<void> => {
    const id = uuid(n);
    const lastSeq = c.messages.length;
    const first = c.messages[0]?.ts ?? now;
    await db
      .insert(chatConversations)
      .values({ id, kind: c.kind, title: c.title ?? null, description: c.description ?? null, broadcast: !!c.broadcast, onlyAdminsSend: !!c.broadcast, messageTtl: c.ttl ?? null, createdBy: c.kind === 'group' ? (c.owner ?? ME) : null, createdAt: new Date(first) })
      .onConflictDoNothing();
    const owner = c.owner ?? ME;
    await db
      .insert(chatMembers)
      .values(
        [ME, ...c.members].map((userId, i) => ({
          conversationId: id,
          userId,
          role: c.kind === 'group' ? (userId === owner ? 'owner' : i === 1 ? 'admin' : 'member') : 'member',
          lastReadSeq: userId === ME ? lastSeq - (c.unread ?? 0) : lastSeq,
          receiptSeq: userId === ME ? lastSeq - (c.unread ?? 0) : Math.max(0, lastSeq - 1),
          deliveredSeq: lastSeq,
          pinnedAt: userId === ME && c.pinned ? new Date(now) : null,
          mutedUntil: userId === ME && c.muted ? new Date(now + 3650 * DAY) : null,
          archivedAt: userId === ME && c.archived ? new Date(now) : null,
          accepted: !(userId === ME && c.request),
        })),
      )
      .onConflictDoNothing();
    const last = c.messages.at(-1);
    if (last) await db.insert(chatMessages).values({ conversationId: id, senderId: last.senderId, seq: lastSeq, ciphertext: 'ZGVtbw==', createdAt: new Date(last.ts) }).onConflictDoNothing();
    conversations.push({ id, messages: c.messages, ...(c.pins ? { pins: c.pins } : {}), ...(c.draft ? { draft: c.draft } : {}) });
  };
  const at = (list: DemoMessage[], back: number, patch: Partial<DemoMessage>): void => {
    Object.assign(list[list.length - back]!, patch);
  };

  const marta = talk(1400, ['demo-marta'], now - 6 * MIN, LAST.marta);
  at(marta, 1, { photo: 0 });
  at(marta, 2, { text: '', photo: 1 });
  at(marta, 5, { text: '', voice: 14, senderId: 'demo-marta' });
  at(marta, 9, { text: '', call: { video: true, dur: 1312, status: 'ended' }, senderId: ME });
  at(marta, 12, { text: '', file: { name: 'Route and huts.pdf', mime: 'application/pdf', size: 1_840_000 }, senderId: 'demo-marta' });
  at(marta, 15, { text: 'The *second hut* is better. Bring:\n- warm socks\n- the small stove\n- cash, they take no cards', senderId: 'demo-marta', starred: true });
  at(marta, 22, { photo: 2, text: '' });
  await add(1, { kind: 'dm', members: ['demo-marta'], messages: marta, unread: 2, pinned: true, pins: [marta.length - 14] });

  const design = talk(900, ['demo-jonas', 'demo-priya', 'demo-clara', 'demo-sam', 'demo-oliver'], now - 18 * MIN, 'New screens are in the folder, comments by tomorrow please');
  at(design, 4, { text: '', senderId: 'demo-priya', poll: { q: 'When do we review?', opts: ['Tuesday 10:00', 'Tuesday 16:00', 'Wednesday 9:30'], multi: false }, votes: { 'demo-jonas': [0], 'demo-clara': [0], 'demo-sam': [2], [ME]: [0] } });
  at(design, 7, { photo: 3, text: 'First pass at the empty state', senderId: 'demo-clara' });
  at(design, 11, { text: '', service: { kind: 'event', event: 'add', target: 'demo-oliver' }, senderId: ME });
  await add(2, { kind: 'group', title: 'Design review', description: 'Screens, words and everything in between. Post early, post rough.', members: ['demo-jonas', 'demo-priya', 'demo-clara', 'demo-sam', 'demo-oliver'], messages: design, unread: 14, pinned: true });

  const family = talk(420, ['demo-ioana', 'demo-george', 'demo-elena'], now - 52 * MIN, 'Who brings dessert?');
  at(family, 3, { photo: 4, text: '', senderId: 'demo-elena' });
  await add(3, { kind: 'group', title: 'Family', members: ['demo-ioana', 'demo-george', 'demo-elena'], messages: family, unread: 3 });
  await add(4, { kind: 'dm', members: ['demo-jonas'], messages: talk(260, ['demo-jonas'], now - 75 * MIN, LAST.jonas), draft: 'Looking at it now, one thing about the header' });
  await add(5, { kind: 'dm', members: ['demo-ioana'], messages: talk(180, ['demo-ioana'], now - 2 * HOUR, LAST.ioana) });
  await add(6, { kind: 'dm', members: ['demo-tom'], messages: talk(96, ['demo-tom'], now - 3 * HOUR, LAST.tom), unread: 1 });
  await add(7, { kind: 'group', title: 'City news', broadcast: true, owner: 'demo-viktor', description: 'Road works, events, weather.', members: ['demo-viktor', ...ids.slice(8, 20)], messages: talk(140, ['demo-viktor'], now - 4 * HOUR, 'Line 3 runs every 6 minutes again from Monday.').map((m) => ({ ...m, senderId: 'demo-viktor' })), muted: true, unread: 22 });
  await add(8, { kind: 'self', members: [], messages: ['Passport number is in the blue folder', 'Gift ideas: the green teapot, a good lamp', 'https://example.com/tickets/4471', 'Wifi at the cabin: ask Núria'].map((text, i) => ({ seq: i + 1, senderId: ME, ts: now - (5 - i) * DAY, text })) });
  await add(9, { kind: 'dm', members: ['demo-nuria'], messages: talk(64, ['demo-nuria'], now - 9 * HOUR, LAST.nuria), ttl: 7 * 86400 });
  await add(10, { kind: 'dm', members: ['demo-ana'], messages: talk(120, ['demo-ana'], now - 22 * HOUR, LAST.ana) });
  await add(11, { kind: 'group', title: 'Sunday football ⚽', members: ids.slice(3, 14), messages: talk(310, ids.slice(3, 9), now - 26 * HOUR), muted: true });
  for (let i = 0; i < 18; i++) {
    const who = ids[6 + i]!;
    await add(20 + i, { kind: 'dm', members: [who], messages: talk(8 + Math.floor(r() * 70), [who], now - (28 + i * 19 + r() * 9) * HOUR), ...(i === 16 || i === 15 ? { archived: true } : {}), ...(i === 17 ? { request: true, unread: 1 } : {}) });
  }
  for (const [i, title] of ['Book club', 'Flat 2B', 'Lisbon in May', 'Climbing Tuesdays', 'Neighbours association, building 14', 'Photo walks'].entries()) {
    await add(50 + i, { kind: 'group', title, members: ids.slice(i * 2, i * 2 + 5), messages: talk(30 + i * 17, ids.slice(i * 2, i * 2 + 5), now - (40 + i * 60) * HOUR) });
  }
  plan = { conversations };
}
