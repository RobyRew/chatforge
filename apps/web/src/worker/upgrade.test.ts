import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CLASSICAL_CIPHERSUITE, createMlsProvider, type MlsProvider } from '@chatforge/crypto/mls';
import type { StoredBundle, StoredUpgrade } from '../lib/chatDb';
import type { ChatWorkerRequest, ChatWorkerResponse } from '../lib/chatProtocol';

/**
 * The chat worker's move from a classical group to a post-quantum one (ADR-0047), with several devices, each its own
 * worker over an in-memory store, reading one conversation in the order a server would give it.
 */
const CONV = 'conv-1';
const enc = (s: string) => new TextEncoder().encode(s);

type Call = { [T in ChatWorkerRequest['type']]: Omit<Extract<ChatWorkerRequest, { type: T }>, 'id'> }[ChatWorkerRequest['type']];
interface Device {
  who: string;
  call: <T>(req: Call) => Promise<T>;
  groups: Map<string, Uint8Array>;
  upgrades: Map<string, StoredUpgrade>;
  bundles: Map<number, StoredBundle>;
}

async function device(who: string, state?: Uint8Array): Promise<Device> {
  const groups = new Map<string, Uint8Array>(state ? [[CONV, state]] : []);
  const upgrades = new Map<string, StoredUpgrade>();
  const bundles = new Map<number, StoredBundle>();
  let nextId = 1;
  vi.resetModules();
  vi.doMock('../lib/chatDb', () => ({
    setChatDbUser: () => undefined,
    addBundle: async (b: StoredBundle) => (bundles.set(nextId, { ...b, id: nextId }), nextId++),
    putBundle: async (b: StoredBundle) => bundles.set(b.id!, b),
    allBundles: async () => [...bundles.values()],
    deleteBundle: async (id: number) => bundles.delete(id),
    getGroup: async (id: string) => groups.get(id),
    putGroup: async (id: string, s: Uint8Array) => groups.set(id, s),
    allGroups: async () => [...groups],
    getUpgrade: async (id: string) => (upgrades.has(id) ? structuredClone(upgrades.get(id)) : undefined),
    allUpgrades: async () => [...upgrades],
    deleteUpgrade: async (id: string) => upgrades.delete(id),
    putGroupAndUpgrade: async (id: string, s: Uint8Array, up: StoredUpgrade) => {
      groups.set(id, s);
      upgrades.set(id, structuredClone(up));
    },
  }));
  const scope: { onmessage?: (e: { data: ChatWorkerRequest }) => void; postMessage: (m: ChatWorkerResponse) => void } = { postMessage: (m) => waiting.get(m.id)?.(m) };
  const waiting = new Map<string, (m: ChatWorkerResponse) => void>();
  vi.stubGlobal('self', scope);
  await import('./chat.worker');
  const call = <T,>(req: Call): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      waiting.set(id, (m) => (m.ok ? resolve(m.result as T) : reject(new Error(m.error))));
      scope.onmessage!({ data: { ...req, id } as ChatWorkerRequest });
    });
  await call({ type: 'init', userId: who });
  return { who, call, groups, upgrades, bundles };
}

let old: MlsProvider;
let pq: MlsProvider;
beforeAll(async () => {
  old = await createMlsProvider(CLASSICAL_CIPHERSUITE);
  pq = await createMlsProvider();
});

/** Devices already in one classical group, and the conversation's messages as the server keeps them. */
async function conversation(...names: string[]) {
  const kps = await Promise.all(names.map((n) => old.generateKeyPackage(enc(n))));
  const res = await old.addMembers(await old.createGroup(enc(CONV), kps[0]!), kps.slice(1).map((k) => k.publicPackage));
  const devices: Record<string, Device> = {};
  for (const [i, n] of names.entries()) devices[n] = await device(n, i === 0 ? res.groupState : await old.joinGroup(res.welcome, kps[i]!));
  const stream: Array<{ from: string; ciphertext: string }> = [];
  const seen: Record<string, number> = {};
  const send = (from: string, ciphertext: string) => void stream.push({ from, ciphertext });
  return {
    devices,
    users: names,
    send,
    /** What a device has to send for the move, put into the conversation. */
    step: async (who: string, create = true, users = names) => {
      const { frames } = await devices[who]!.call<{ frames: Array<{ ciphertext: string }> }>({ type: 'upgrade', conversationId: CONV, users, create });
      for (const f of frames) if (!stream.some((m) => m.ciphertext === f.ciphertext)) send(who, f.ciphertext);
      return frames.length;
    },
    say: async (who: string, text: string) => (await devices[who]!.call<{ ciphertext: string }>({ type: 'encrypt', conversationId: CONV, payload: text })).ciphertext,
    /** A device reads what is new to it, in order. Resolves to the texts it got and how its own frames ended. */
    read: async (who: string) => {
      const texts: string[] = [];
      const own: Array<{ moved: boolean; again: boolean }> = [];
      for (const m of stream.slice(seen[who] ?? 0)) {
        if (m.from === who) own.push(await devices[who]!.call({ type: 'ownFrame', conversationId: CONV, ciphertext: m.ciphertext }));
        else {
          const r = await devices[who]!.call<{ kind: string; plaintext?: string }>({ type: 'decrypt', conversationId: CONV, ciphertext: m.ciphertext });
          if (r.kind === 'application') texts.push(r.plaintext!);
        }
      }
      seen[who] = stream.length;
      return { texts, own };
    },
    epochKey: async (who: string) => Buffer.from((await pq.exportSecret(devices[who]!.groups.get(CONV)!, 'test', 32)).secret).toString('hex'),
    isPq: (who: string) => pq.isPostQuantum(devices[who]!.groups.get(CONV)!),
  };
}

describe('moving a conversation to post-quantum encryption', () => {
  it('settles two groups made at once by their order in the conversation', async () => {
    const c = await conversation('ana', 'ben', 'eva');
    for (const n of c.users) await c.step(n, false);
    for (const n of c.users) await c.read(n);
    // Ana and Ben both have every offer and make a group before seeing the other's.
    await c.step('ana');
    await c.step('ben');
    expect(c.users.map(c.isPq)).toEqual([false, false, false]); // nobody moves before their place in the order
    expect((await c.read('ben')).own).toEqual([{ moved: false, again: false }]); // Ana's came first
    expect((await c.read('ana')).own).toEqual([{ moved: true, again: false }]);
    await c.read('eva');
    expect(c.users.map(c.isPq)).toEqual([true, true, true]);
    expect(new Set(await Promise.all(c.users.map(c.epochKey))).size).toBe(1);
    c.send('ben', await c.say('ben', 'hello'));
    expect((await c.read('eva')).texts).toEqual(['hello']);
    // The keys that could open the new group's Welcome, and the group that lost, are gone.
    expect(c.devices['ben']!.upgrades.get(CONV)).toEqual({ offers: {}, old: expect.anything() });
  });

  it('needs an offer from everyone still in the conversation, and leaves out someone who left', async () => {
    const c = await conversation('ana', 'ben', 'eva');
    await c.step('ana');
    await c.read('ben');
    await c.step('ben');
    await c.read('ana');
    expect(await c.step('ana')).toBe(0); // Eva's is missing: nothing more to send
    expect(await c.step('ana', true, ['ana', 'ben'])).toBe(1); // Eva left
    await c.read('ana');
    await c.read('ben');
    expect([c.isPq('ana'), c.isPq('ben')]).toEqual([true, true]);
    expect(await c.devices['ben']!.call({ type: 'memberIdentities', conversationId: CONV })).toEqual({ identities: ['ana', 'ben'] });
    await c.read('eva');
    expect(c.isPq('eva')).toBe(false);
  });

  it('drops a group that still holds someone removed before it came round, and makes it again', async () => {
    const c = await conversation('ana', 'ben', 'eva');
    for (const n of c.users) await c.step(n, false);
    for (const n of c.users) await c.read(n);
    const { commit } = await c.devices['ana']!.call<{ commit: string }>({ type: 'removeMember', conversationId: CONV, peerId: 'eva' });
    c.send('ana', commit);
    await c.step('ben'); // made with Eva in it, stored after the removal
    expect((await c.read('ben')).own).toEqual([{ moved: false, again: true }]);
    await c.read('ana');
    expect([c.isPq('ana'), c.isPq('ben')]).toEqual([false, false]);
    await c.step('ben', true, ['ana', 'ben']);
    await c.read('ben');
    await c.read('ana');
    expect([c.isPq('ana'), c.isPq('ben')]).toEqual([true, true]);
  });

  it('reads a message from before the move that arrives after it, but not from someone who is out', async () => {
    const c = await conversation('ana', 'ben', 'eva');
    const late = await c.say('ben', 'typed offline');
    const fromEva = await c.say('eva', 'typed offline too');
    await c.step('ana');
    await c.read('ben');
    await c.step('ben');
    await c.read('ana');
    await c.step('ana', true, ['ana', 'ben']); // without Eva
    await c.read('ana');
    c.send('ben', late);
    expect((await c.read('ana')).texts).toEqual(['typed offline']);
    c.send('eva', fromEva);
    await expect(c.read('ana')).rejects.toThrow('someone who is not in this one');
  });

  it('does not count an offer that is not signed with the key its sender has in the group', async () => {
    const c = await conversation('ana', 'ben');
    const kp = Buffer.from((await pq.generateKeyPackage(enc('ben'))).publicPackage).toString('base64');
    c.send('ben', await c.say('ben', JSON.stringify({ v: 1, t: 'pq-offer', kp })));
    expect((await c.read('ana')).texts).toEqual([]);
    expect(await c.step('ana')).toBe(1); // her offer, not a group
    expect(c.devices['ana']!.upgrades.get(CONV)).toMatchObject({ offers: {} });
    expect(c.devices['ana']!.upgrades.get(CONV)!.made).toBeUndefined();
  });

  it('sends the same frames again after a reload, and nothing once moved', async () => {
    const c = await conversation('ana', 'ben');
    const frames = async (who: string) => (await c.devices[who]!.call<{ frames: Array<{ clientId: string }> }>({ type: 'upgrade', conversationId: CONV, users: c.users, create: true })).frames;
    expect(await frames('ana')).toEqual(await frames('ana'));
    await c.step('ana');
    await c.read('ben');
    await c.step('ben'); // Ben has every offer: he makes the group without sending his own
    await c.read('ana');
    await c.read('ben');
    expect([c.isPq('ana'), c.isPq('ben')]).toEqual([true, true]);
    expect([await frames('ana'), await frames('ben')]).toEqual([[], []]);
  });
});

describe('classical leftovers', () => {
  it('opens a Welcome made with a classical KeyPackage, and deletes those KeyPackages after their time', async () => {
    const dan = await device('dan');
    const mine = await old.generateKeyPackage(enc('dan'));
    dan.bundles.set(90, { id: 90, pub: mine.publicPackage, priv: mine.privatePackage });
    const spare = await old.generateKeyPackage(enc('dan'));
    dan.bundles.set(91, { id: 91, pub: spare.publicPackage, priv: spare.privatePackage });
    await dan.call({ type: 'generateKeyPackages', count: 1 });
    expect(await dan.call({ type: 'bundleCount' })).toEqual({ count: 1 });
    expect(await dan.call({ type: 'classical' })).toEqual({ groups: [], bundles: 2 });

    const invite = await old.startDm(enc(CONV), await old.generateKeyPackage(enc('ana')), mine.publicPackage);
    const welcome = Buffer.from(invite.welcome).toString('base64');
    expect(await dan.call({ type: 'join', conversationId: CONV, welcome, allowedUsers: ['ana', 'dan'] })).toEqual({ joined: true });
    expect(await dan.call({ type: 'classical' })).toEqual({ groups: [CONV], bundles: 1 });
    dan.bundles.set(91, { ...dan.bundles.get(91)!, until: Date.now() - 1 });
    expect(await dan.call({ type: 'classical' })).toEqual({ groups: [CONV], bundles: 0 });
    expect(dan.bundles.size).toBe(1);
  });

  it('refuses a post-quantum Welcome made for another conversation, and one for a group it is in', async () => {
    const dan = await device('dan');
    const { published } = await dan.call<{ published: string[] }>({ type: 'generateKeyPackages', count: 2 });
    const welcomeFor = async (id: string, kp: string) =>
      Buffer.from((await pq.startDm(enc(id), await pq.generateKeyPackage(enc('ana')), new Uint8Array(Buffer.from(kp, 'base64')))).welcome).toString('base64');
    const join = (welcome: string) => dan.call({ type: 'join', conversationId: CONV, welcome, allowedUsers: ['ana', 'dan'] });
    expect(await join(await welcomeFor('conv-2/pq1', published[0]!))).toEqual({ joined: false, reason: 'mismatch' });
    expect(await join(await welcomeFor(CONV, published[0]!))).toEqual({ joined: false, reason: 'mismatch' });
    expect(await join(await welcomeFor(`${CONV}/pq1`, published[0]!))).toEqual({ joined: true });
    expect(await join(await welcomeFor(`${CONV}/pq1`, published[1]!))).toEqual({ joined: false, reason: 'exists' });
  });
});
