import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleChatRepo } from '../src/chat/repo';
import { setDb } from '../src/db/index';
import { openPglite } from '../src/db/pglite';
import { user } from '../src/db/schema';

// The Drizzle repository against real SQL: PGlite with every migration applied.
const repo = new DrizzleChatRepo();
let close: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const opened = await openPglite();
  close = opened.close;
  setDb(opened.db);
  await opened.db.insert(user).values(
    ['ana', 'ben', 'cid'].map((n) => ({ id: `u-${n}`, logtoSub: `t:${n}`, email: `${n}@x.test`, name: n, username: n })),
  );
}, 30_000);

afterAll(async () => {
  await close();
});

describe('DrizzleChatRepo on PGlite', () => {
  it('lists conversations newest activity first, with the newest seq and time', async () => {
    const dm = await repo.createDm('u-ana', 'u-ben');
    const group = await repo.createGroup('u-ana', 'Trip', ['u-ben', 'u-cid']);
    await repo.appendMessage(dm.id, 'u-ben', 'b25l');
    await new Promise((r) => setTimeout(r, 15));
    await repo.appendMessage(group.id, 'u-cid', 'dHdv');
    await repo.appendMessage(group.id, 'u-ana', 'dGhyZWU=');

    const list = await repo.listConversations('u-ana');
    expect(list.map((c) => c.id)).toEqual([group.id, dm.id]);
    const [g, d] = list;
    expect(g).toMatchObject({ kind: 'group', title: 'Trip', lastSeq: 2, lastReadSeq: 0 });
    expect(d).toMatchObject({ kind: 'dm', lastSeq: 1 });
    expect(typeof g!.lastMessageAt).toBe('number');
    expect(g!.lastMessageAt!).toBeGreaterThanOrEqual(d!.lastMessageAt!);
    expect(Math.abs(g!.lastMessageAt! - Date.now())).toBeLessThan(60_000);
    expect(g!.peers.map((p) => p.id).sort()).toEqual(['u-ben', 'u-cid']);
    expect(g!.reads).toEqual({ 'u-ben': 0, 'u-cid': 0 });
  });

  it('moves read and delivery positions forward only, and shares a read only as a receipt', async () => {
    const { id } = await repo.createDm('u-ben', 'u-cid');
    for (let i = 0; i < 5; i++) await repo.appendMessage(id, 'u-ben', `bSR7aX0=${i}`);

    await repo.setDelivered(id, 'u-cid', 4);
    await repo.setLastRead(id, 'u-cid', 3); // quiet
    let forBen = (await repo.listConversations('u-ben')).find((c) => c.id === id)!;
    expect(forBen.delivered['u-cid']).toBe(4);
    expect(forBen.reads['u-cid']).toBe(0);
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.lastReadSeq).toBe(3);

    await repo.setLastRead(id, 'u-cid', 5, { receipt: true });
    await repo.setLastRead(id, 'u-cid', 2, { receipt: true }); // older: ignored
    await repo.setDelivered(id, 'u-cid', 1); // older: ignored
    forBen = (await repo.listConversations('u-ben')).find((c) => c.id === id)!;
    expect(forBen.reads['u-cid']).toBe(5);
    expect(forBen.delivered['u-cid']).toBe(5);
    expect((await repo.listConversations('u-cid')).find((c) => c.id === id)!.lastReadSeq).toBe(5);
  });

  it('returns an empty conversation with lastSeq 0 and no message time', async () => {
    const { id } = await repo.createDm('u-ana', 'u-cid');
    const c = (await repo.listConversations('u-cid')).find((x) => x.id === id)!;
    expect(c).toMatchObject({ lastSeq: 0, lastMessageAt: null });
    expect(typeof c.createdAt).toBe('number');
  });
});
