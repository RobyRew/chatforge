import { describe, expect, it } from 'vitest';
import { openBackup, sealBackup } from '../backup';

// Fewer PBKDF2 rounds than the real 600 000 keep the test quick; the floor accepted on open is 100 000.
const ROUNDS = 100_000;

describe('chat backup sealing', () => {
  it('round-trips binary MLS state and nested records', async () => {
    // A phrase with spaces: base64 has none, so random ciphertext cannot contain it. (A two-letter text could turn up by chance.)
    const text = 'see you at the station';
    const payload = { groups: [['c1', new Uint8Array([1, 2, 3, 250])]], messages: [['k', { text, seq: 1 }]] };
    const file = await sealBackup('u1', 'correct horse battery', payload, ROUNDS);
    expect(file).not.toContain(text);
    const back = (await openBackup('u1', file, 'correct horse battery')) as typeof payload;
    expect(back.messages).toEqual(payload.messages);
    expect(back.groups[0]![1]).toBeInstanceOf(Uint8Array);
    expect([...(back.groups[0]![1] as Uint8Array)]).toEqual([1, 2, 3, 250]);
  });

  it('refuses a wrong passphrase, another account, and a short passphrase', async () => {
    const file = await sealBackup('u1', 'correct horse battery', { a: 1 }, ROUNDS);
    await expect(openBackup('u1', file, 'wrong horse battery')).rejects.toThrow('Wrong passphrase');
    await expect(openBackup('u2', file, 'correct horse battery')).rejects.toThrow('another account');
    await expect(sealBackup('u1', 'short', {}, ROUNDS)).rejects.toThrow('at least');
    const tampered = JSON.stringify({ ...JSON.parse(file), userId: 'u2' });
    await expect(openBackup('u2', tampered, 'correct horse battery')).rejects.toThrow('Wrong passphrase'); // the AAD binds the account
  });
});
