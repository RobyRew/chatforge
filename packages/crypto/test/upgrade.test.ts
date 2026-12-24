import { beforeAll, describe, expect, it } from 'vitest';
import { CLASSICAL_CIPHERSUITE, createMlsProvider, type KeyPackageBundle, type MlsProvider } from '../src/mls';
import { safetyNumber } from '../src/safetyNumber';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

let old: MlsProvider;
let pq: MlsProvider;
/** A classical group of these people, with each one's own state. */
async function classicalGroup(names: string[]): Promise<Record<string, Uint8Array>> {
  const kps: Record<string, KeyPackageBundle> = {};
  for (const n of names) kps[n] = await old.generateKeyPackage(enc(n));
  const [first, ...rest] = names as [string, ...string[]];
  const res = await old.addMembers(await old.createGroup(enc('conv'), kps[first]!), rest.map((n) => kps[n]!.publicPackage));
  const states: Record<string, Uint8Array> = { [first]: res.groupState };
  for (const n of rest) states[n] = await old.joinGroup(res.welcome, kps[n]!);
  return states;
}
async function read(state: Uint8Array, ciphertext: Uint8Array): Promise<string> {
  const got = await pq.decrypt(state, ciphertext);
  if (got.type !== 'application') throw new Error('expected a message');
  return dec(got.plaintext);
}

beforeAll(async () => {
  old = await createMlsProvider(CLASSICAL_CIPHERSUITE);
  pq = await createMlsProvider();
});

describe('moving a classical group to the post-quantum one', () => {
  it('keeps everyone, their signature keys and the safety number', async () => {
    const was = await classicalGroup(['alice', 'bob', 'carol']);
    const offers: Record<string, KeyPackageBundle> = {};
    for (const n of Object.keys(was)) offers[n] = await pq.upgradeOffer(was[n]!);
    for (const n of Object.keys(was)) expect(await pq.isUpgradeOffer(was['alice']!, enc(n), offers[n]!.publicPackage)).toBe(true);

    const made = await pq.createUpgrade(was['carol']!, enc('conv/pq1'), offers['carol']!, [offers['alice']!.publicPackage, offers['bob']!.publicPackage]);
    const alice = await pq.joinUpgrade(was['alice']!, made.welcome!, offers['alice']!);
    const bob = await pq.joinUpgrade(was['bob']!, made.welcome!, offers['bob']!);
    expect(pq.isPostQuantum(was['alice']!)).toBe(false);
    expect(pq.isPostQuantum(alice)).toBe(true);

    const out = await pq.encrypt(alice, enc('new group'));
    expect(await read(bob, out.ciphertext)).toBe('new group');
    expect(await read(made.groupState, out.ciphertext)).toBe('new group');
    expect(dec(pq.messageGroupId(out.ciphertext))).toBe('conv/pq1');

    const number = async (state: Uint8Array) => {
      const m = await pq.groupMembers(state);
      return safetyNumber(m.find((x) => dec(x.identity) === 'alice')!, m.find((x) => dec(x.identity) === 'bob')!);
    };
    expect(await number(alice)).toBe(await number(was['alice']!));
  });

  it('still reads the old group afterwards: a message sent in it that arrives late', async () => {
    const was = await classicalGroup(['alice', 'bob']);
    const late = await pq.encrypt(was['alice']!, enc('sent before the change'));
    expect(dec(pq.messageGroupId(late.ciphertext))).toBe('conv');
    expect(await read(was['bob']!, late.ciphertext)).toBe('sent before the change');
  });

  it('refuses an offer that is not from that member', async () => {
    const was = await classicalGroup(['alice', 'bob']);
    // The server (or anyone) making its own KeyPackage in Bob's name.
    const forged = await pq.generateKeyPackage(enc('bob'));
    expect(await pq.isUpgradeOffer(was['alice']!, enc('bob'), forged.publicPackage)).toBe(false);
    // Bob's own offer passed off as Alice's.
    const bobs = await pq.upgradeOffer(was['bob']!);
    expect(await pq.isUpgradeOffer(was['alice']!, enc('alice'), bobs.publicPackage)).toBe(false);
    // Bob's offer with a byte of its encryption key changed: the signature no longer fits.
    const changed = bobs.publicPackage.slice();
    changed[40] = changed[40]! ^ 1;
    expect(await pq.isUpgradeOffer(was['alice']!, enc('bob'), changed)).toBe(false);
    // An offer in the classical suite.
    const classical = await old.generateKeyPackage(enc('bob'));
    expect(await pq.isUpgradeOffer(was['alice']!, enc('bob'), classical.publicPackage)).toBe(false);
    const own = await pq.upgradeOffer(was['alice']!);
    await expect(pq.createUpgrade(was['alice']!, enc('conv/pq1'), own, [forged.publicPackage])).rejects.toThrow('does not belong');
  });

  it('refuses a new group that holds an outsider, or a member with another key', async () => {
    const was = await classicalGroup(['alice', 'bob']);
    const bobs = await pq.upgradeOffer(was['bob']!);
    const mine = await pq.upgradeOffer(was['alice']!);
    for (const extra of ['mallory', 'alice']) {
      const outsider = await pq.generateKeyPackage(enc(extra));
      const created = await pq.createGroup(enc('conv/pq1'), mine);
      const { welcome } = await pq.addMembers(created, [bobs.publicPackage, outsider.publicPackage]);
      await expect(pq.joinUpgrade(was['bob']!, welcome, bobs)).rejects.toThrow('someone who is not in this one');
    }
  });

  it('moves a group with one device in it', async () => {
    const state = await old.createGroup(enc('notes'), await old.generateKeyPackage(enc('alice')));
    const made = await pq.createUpgrade(state, enc('notes/pq1'), await pq.upgradeOffer(state), []);
    expect(made.welcome).toBeNull();
    expect(pq.isPostQuantum(made.groupState)).toBe(true);
  });
});

describe('suites', () => {
  it('knows only the two this app uses', async () => {
    await expect(createMlsProvider('MLS_128_DHKEMP256_AES128GCM_SHA256_P256')).rejects.toThrow('unsupported encryption');
  });

  it('does not mix them: a classical KeyPackage cannot enter a post-quantum group, nor the reverse', async () => {
    const group = await pq.createGroup(enc('g'), await pq.generateKeyPackage(enc('alice')));
    await expect(pq.addMembers(group, [(await old.generateKeyPackage(enc('bob'))).publicPackage])).rejects.toThrow();
    const classical = await old.createGroup(enc('g'), await old.generateKeyPackage(enc('alice')));
    await expect(pq.addMembers(classical, [(await pq.generateKeyPackage(enc('bob'))).publicPackage])).rejects.toThrow();
  });

  it('seals the key exchange with ML-KEM: an X-Wing public key and ciphertext are over a kilobyte', async () => {
    const bob = await pq.generateKeyPackage(enc('bob'));
    expect(bob.publicPackage.length).toBeGreaterThan(2 * 1216); // its two keys, 32 bytes each before
    expect((await old.generateKeyPackage(enc('bob'))).publicPackage.length).toBeLessThan(1000);
  });

  it('pads messages, so similar lengths look the same', async () => {
    const state = await pq.createGroup(enc('g'), await pq.generateKeyPackage(enc('alice')));
    const size = async (n: number) => (await pq.encrypt(state, enc('x'.repeat(n)))).ciphertext.length;
    expect(await size(1)).toBe(await size(60));
    expect(await size(150)).toBe(await size(370));
    expect(await size(400)).toBe(await size(880));
    expect(await size(5000)).toBe(await size(8000));
    expect(await size(60)).toBeLessThan(await size(150));
  });
});
