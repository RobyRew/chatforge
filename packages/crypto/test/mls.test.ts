import { describe, expect, it } from 'vitest';
import { createMlsProvider } from '../src/mls';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe('MLS provider (ts-mls, 1:1 DM)', () => {
  it('forms a 2-member group and exchanges encrypted messages both ways', async () => {
    const mls = await createMlsProvider();
    expect(mls.ciphersuite).toBe('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519');

    // Each device generates a KeyPackage. In the app the public half is published, the private sealed.
    const alice = await mls.generateKeyPackage(enc('alice'));
    const bob = await mls.generateKeyPackage(enc('bob'));

    // Alice starts the DM using Bob's published public KeyPackage.
    const invite = await mls.startDm(enc('conversation-1'), alice, bob.publicPackage);
    let aliceState = invite.groupState;

    // Bob joins from the relayed Welcome using only his own sealed KeyPackage (tree rides in the Welcome).
    let bobState = await mls.joinGroup(invite.welcome, bob);

    // Alice → Bob.
    const out = await mls.encrypt(aliceState, enc('hello bob'));
    aliceState = out.groupState;
    // The relayed ciphertext is opaque — the server (and anyone on the wire) cannot read it.
    expect(dec(out.ciphertext).includes('hello bob')).toBe(false);

    const inbound = await mls.decrypt(bobState, out.ciphertext);
    expect(inbound.type).toBe('application');
    if (inbound.type !== 'application') throw new Error('expected an application message');
    bobState = inbound.groupState;
    expect(dec(inbound.plaintext)).toBe('hello bob');

    // Bob → Alice (proves the ratchet advances bidirectionally).
    const reply = await mls.encrypt(bobState, enc('hi alice 👋'));
    bobState = reply.groupState;
    const inboundA = await mls.decrypt(aliceState, reply.ciphertext);
    if (inboundA.type !== 'application') throw new Error('expected an application message');
    expect(dec(inboundA.plaintext)).toBe('hi alice 👋');
  });

  it('persists + restores group state across a "reload" (state crosses the seam as bytes)', async () => {
    const mls = await createMlsProvider();
    const alice = await mls.generateKeyPackage(enc('alice'));
    const bob = await mls.generateKeyPackage(enc('bob'));
    const invite = await mls.startDm(enc('conversation-2'), alice, bob.publicPackage);
    const bobState = await mls.joinGroup(invite.welcome, bob);

    // A brand-new provider instance (the provider is stateless) operates purely on the persisted bytes —
    // exactly what happens after a page reload that re-seals/restores group state from IndexedDB.
    const reloaded = await createMlsProvider();
    const out = await reloaded.encrypt(invite.groupState, enc('after reload'));
    const got = await reloaded.decrypt(bobState, out.ciphertext);
    if (got.type !== 'application') throw new Error('expected an application message');
    expect(dec(got.plaintext)).toBe('after reload');
  });

  it('rejects a foreign ciphertext (wrong group cannot decrypt)', async () => {
    const mls = await createMlsProvider();
    const alice = await mls.generateKeyPackage(enc('alice'));
    const bob = await mls.generateKeyPackage(enc('bob'));
    const mallory = await mls.generateKeyPackage(enc('mallory'));
    const eve = await mls.generateKeyPackage(enc('eve'));

    const dm1 = await mls.startDm(enc('c-a'), alice, bob.publicPackage);
    const dm2 = await mls.startDm(enc('c-b'), mallory, eve.publicPackage);
    const bobState = await mls.joinGroup(dm1.welcome, bob);

    const out = await mls.encrypt(dm2.groupState, enc('not for bob'));
    await expect(mls.decrypt(bobState, out.ciphertext)).rejects.toThrow();
  });
});

describe('groups (P6): add + remove with real commits', () => {
  const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
  const decode = (u: Uint8Array): string => new TextDecoder().decode(u);

  it('adds a third member: the commit advances the existing members, the Welcome onboards the new one', async () => {
    const mls = await createMlsProvider();
    const a = await mls.generateKeyPackage(utf8('alice'));
    const b = await mls.generateKeyPackage(utf8('bob'));
    const c = await mls.generateKeyPackage(utf8('carol'));

    // alice + bob
    const dm = await mls.startDm(utf8('group-1'), a, b.publicPackage);
    let aState = dm.groupState;
    let bState = await mls.joinGroup(dm.welcome, b);

    // alice adds carol
    const add = await mls.addMember(aState, c.publicPackage);
    aState = add.groupState;
    const cState = await mls.joinGroup(add.welcome, c);

    // bob MUST process the commit or he falls a whole epoch behind
    const applied = await mls.decrypt(bState, add.commit);
    expect(applied.type).toBe('handshake');
    bState = applied.groupState;

    expect((await mls.groupMembers(aState)).map((m) => decode(m.identity)).sort()).toEqual(['alice', 'bob', 'carol']);

    // all three now share one epoch: alice speaks, bob and carol both read it
    const sent = await mls.encrypt(aState, utf8('hello group'));
    const atBob = await mls.decrypt(bState, sent.ciphertext);
    const atCarol = await mls.decrypt(cState, sent.ciphertext);
    expect(atBob.type).toBe('application');
    expect(atCarol.type).toBe('application');
    if (atBob.type === 'application') expect(decode(atBob.plaintext)).toBe('hello group');
    if (atCarol.type === 'application') expect(decode(atCarol.plaintext)).toBe('hello group');
  });

  it('removes a member so they can no longer read what follows', async () => {
    const mls = await createMlsProvider();
    const a = await mls.generateKeyPackage(utf8('alice'));
    const b = await mls.generateKeyPackage(utf8('bob'));
    const c = await mls.generateKeyPackage(utf8('carol'));

    const dm = await mls.startDm(utf8('group-2'), a, b.publicPackage);
    let aState = dm.groupState;
    let bState = await mls.joinGroup(dm.welcome, b);
    const add = await mls.addMember(aState, c.publicPackage);
    aState = add.groupState;
    const cState = await mls.joinGroup(add.welcome, c);
    bState = (await mls.decrypt(bState, add.commit)).groupState;

    // alice removes carol
    const carol = (await mls.groupMembers(aState)).find((m) => decode(m.identity) === 'carol');
    expect(carol).toBeDefined();
    const removed = await mls.removeMember(aState, carol!.leafIndex);
    aState = removed.groupState;
    bState = (await mls.decrypt(bState, removed.commit)).groupState;

    expect((await mls.groupMembers(aState)).map((m) => decode(m.identity)).sort()).toEqual(['alice', 'bob']);

    // the secrets rotated: bob still reads alice, carol cannot
    const after = await mls.encrypt(aState, utf8('after removal'));
    const atBob = await mls.decrypt(bState, after.ciphertext);
    expect(atBob.type).toBe('application');
    if (atBob.type === 'application') expect(decode(atBob.plaintext)).toBe('after removal');
    await expect(mls.decrypt(cState, after.ciphertext)).rejects.toThrow();
  });
});

describe('linked devices: several leaves per person (ADR-0045)', () => {
  it('adds every device of a person in one commit with one Welcome, so each device reads, and my own other device reads what I send', async () => {
    const mls = await createMlsProvider();
    const aLaptop = await mls.generateKeyPackage(enc('alice/laptop'));
    const aPhone = await mls.generateKeyPackage(enc('alice/phone'));
    const bLaptop = await mls.generateKeyPackage(enc('bob/laptop'));
    const bPhone = await mls.generateKeyPackage(enc('bob/phone'));
    let laptop = await mls.createGroup(enc('dm-devices'), aLaptop);
    const add = await mls.addMembers(laptop, [aPhone.publicPackage, bLaptop.publicPackage, bPhone.publicPackage]);
    laptop = add.groupState;
    let phone = await mls.joinGroup(add.welcome, aPhone);
    let bob1 = await mls.joinGroup(add.welcome, bLaptop);
    let bob2 = await mls.joinGroup(add.welcome, bPhone);
    expect((await mls.groupMembers(laptop)).map((m) => dec(m.identity)).sort()).toEqual(['alice/laptop', 'alice/phone', 'bob/laptop', 'bob/phone']);

    expect(dec(mls.keyPackageIdentity(bPhone.publicPackage)!)).toBe('bob/phone');
    expect(dec(mls.groupId(laptop))).toBe('dm-devices');
    const out = await mls.encrypt(laptop, enc('from my laptop'));
    laptop = out.groupState;
    for (const [name, state] of [
      ['phone', phone],
      ['bob1', bob1],
      ['bob2', bob2],
    ] as const) {
      const r = await mls.decrypt(state, out.ciphertext);
      if (r.type !== 'application') throw new Error(`${name}: expected an application message`);
      expect(dec(r.plaintext)).toBe('from my laptop');
      // The authenticated sender: the leaf whose signature verified, whatever a server labels the message.
      expect(dec(r.senderIdentity!)).toBe('alice/laptop');
      if (name === 'phone') phone = r.groupState;
      else if (name === 'bob1') bob1 = r.groupState;
      else bob2 = r.groupState;
    }

    // Removing one device (Bob's phone) in one commit: the rest read on, it cannot.
    const leaf = (await mls.groupMembers(laptop)).find((m) => dec(m.identity) === 'bob/phone')!.leafIndex;
    const rm = await mls.removeMembers(laptop, [leaf]);
    laptop = rm.groupState;
    phone = (await mls.decrypt(phone, rm.commit)).groupState;
    bob1 = (await mls.decrypt(bob1, rm.commit)).groupState;
    const after = await mls.encrypt(laptop, enc('after the removal'));
    const r1 = await mls.decrypt(bob1, after.ciphertext);
    expect(r1.type === 'application' && dec(r1.plaintext)).toBe('after the removal');
    await expect(mls.decrypt(bob2, after.ciphertext)).rejects.toThrow();
    expect((await mls.groupMembers(laptop)).map((m) => dec(m.identity))).not.toContain('bob/phone');
  });
});

describe('exporter secret (call signaling)', () => {
  it('is the same for both members of a DM, differs by label, and does not move the message ratchet', async () => {
    const mls = await createMlsProvider();
    const alice = await mls.generateKeyPackage(enc('alice'));
    const bob = await mls.generateKeyPackage(enc('bob'));
    const invite = await mls.startDm(enc('conversation-x'), alice, bob.publicPackage);
    const aliceState = invite.groupState;
    const bobState = await mls.joinGroup(invite.welcome, bob);

    const a = await mls.exportSecret(aliceState, 'chatforge-signal', 32);
    const b = await mls.exportSecret(bobState, 'chatforge-signal', 32);
    expect(a.secret).toHaveLength(32);
    expect(Buffer.from(a.secret).equals(Buffer.from(b.secret))).toBe(true);
    expect(a.epoch).toBe(b.epoch);
    const other = await mls.exportSecret(aliceState, 'another-label', 32);
    expect(Buffer.from(other.secret).equals(Buffer.from(a.secret))).toBe(false);

    // Exporting reads the state; messages still decrypt in order afterwards.
    const out = await mls.encrypt(aliceState, enc('still fine'));
    const got = await mls.decrypt(bobState, out.ciphertext);
    expect(got.type === 'application' && dec(got.plaintext)).toBe('still fine');
  });

  it('changes when the epoch changes (a commit)', async () => {
    const mls = await createMlsProvider();
    const alice = await mls.generateKeyPackage(enc('alice'));
    const bob = await mls.generateKeyPackage(enc('bob'));
    const carol = await mls.generateKeyPackage(enc('carol'));
    const invite = await mls.startDm(enc('conversation-y'), alice, bob.publicPackage);
    const before = await mls.exportSecret(invite.groupState, 'chatforge-signal', 32);
    const added = await mls.addMember(invite.groupState, carol.publicPackage);
    const after = await mls.exportSecret(added.groupState, 'chatforge-signal', 32);
    expect(after.epoch).toBe(before.epoch + 1);
    expect(Buffer.from(after.secret).equals(Buffer.from(before.secret))).toBe(false);
  });
});
