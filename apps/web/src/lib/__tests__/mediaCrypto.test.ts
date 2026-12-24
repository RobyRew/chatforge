import { expect, it } from 'vitest';
import { mediaKeys, newMediaSecret, openFrame, sealFrame } from '../mediaCrypto';

const bytes = (n: number, first = 1): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i === 0 ? first : (i * 7) % 256));
const call = async (id = 'call-1') => {
  const [a, b] = [newMediaSecret(), newMediaSecret()];
  return { a, b, caller: await mediaKeys(id, a, b, true), callee: await mediaKeys(id, a, b, false) };
};
const open = async (...args: Parameters<typeof openFrame>) => new Uint8Array(await openFrame(...args));
const seal = async (...args: Parameters<typeof sealFrame>) => new Uint8Array(await sealFrame(...args));

it('opens on the other side what one side sealed, audio and video, whatever the size', async () => {
  const { caller, callee } = await call();
  let n = 0;
  for (const size of [1, 2, 9, 10, 11, 80, 158, 159, 5000]) {
    for (const kind of size < 10 ? (['audio'] as const) : (['audio', 'video'] as const)) {
      const frame = bytes(size, 0);
      expect(await open(callee.open, kind, await seal(caller.seal, kind, frame, ++n))).toEqual(frame);
      expect(await open(caller.open, kind, await seal(callee.seal, kind, frame, ++n))).toEqual(frame);
    }
  }
});

it('leaves readable only the start of a VP8 frame, and nothing of audio', async () => {
  const { caller } = await call();
  const key = await seal(caller.seal, 'video', bytes(100, 0), 1);
  expect(key.slice(0, 10)).toEqual(bytes(100, 0).slice(0, 10));
  expect(key.slice(10, 20)).not.toEqual(bytes(100, 0).slice(10, 20));
  const delta = await seal(caller.seal, 'video', bytes(100, 1), 2);
  expect(delta.slice(0, 3)).toEqual(bytes(100, 1).slice(0, 3));
  expect(delta.slice(3, 13)).not.toEqual(bytes(100, 1).slice(3, 13));
  expect((await seal(caller.seal, 'audio', bytes(100), 3)).slice(0, 8)).not.toEqual(bytes(100).slice(0, 8));
});

it('makes audio frames the same size, silence and speech alike', async () => {
  const { caller } = await call();
  const size = async (n: number) => (await seal(caller.seal, 'audio', bytes(n), n)).length;
  expect(new Set(await Promise.all([3, 40, 81, 120, 158].map(size))).size).toBe(1);
});

it('refuses a changed frame, one sent back to its sender, and one passed off as the other kind', async () => {
  const { caller, callee } = await call();
  for (const kind of ['audio', 'video'] as const) {
    const sealed = await seal(caller.seal, kind, bytes(60), 7);
    for (const at of [0, 1, 30, sealed.length - 1]) {
      const changed = sealed.slice();
      changed[at]! ^= 2;
      await expect(openFrame(callee.open, kind, changed)).rejects.toThrow();
    }
    await expect(openFrame(caller.open, kind, sealed)).rejects.toThrow();
    await expect(openFrame(callee.open, kind, sealed.slice(0, 12))).rejects.toThrow();
  }
  const audio = await seal(caller.seal, 'audio', bytes(60), 8);
  await expect(openFrame(callee.open, 'video', audio)).rejects.toThrow();
});

it('has other keys for another call, another device answering, or a changed secret', async () => {
  const one = await call();
  const sealed = await seal(one.caller.seal, 'audio', bytes(50), 1);
  await expect(openFrame((await mediaKeys('call-2', one.a, one.b, false)).open, 'audio', sealed)).rejects.toThrow();
  await expect(openFrame((await mediaKeys('call-1', one.a, newMediaSecret(), false)).open, 'audio', sealed)).rejects.toThrow();
  await expect(openFrame((await mediaKeys('call-1', newMediaSecret(), one.b, false)).open, 'audio', sealed)).rejects.toThrow();
  await expect(mediaKeys('call-1', one.a, new Uint8Array(16), true)).rejects.toThrow('malformed');
});

it('gives every frame number its own nonce, past 32 bits too', async () => {
  const { caller, callee } = await call();
  const frame = bytes(20);
  const numbers = [1, 2, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, 2 ** 40];
  const sealed = await Promise.all(numbers.map((n) => seal(caller.seal, 'audio', frame, n)));
  expect(new Set(sealed.map((s) => String(s.slice(-6)))).size).toBe(numbers.length);
  expect(new Set(sealed.map((s) => String(s.slice(0, 16)))).size).toBe(numbers.length);
  for (const s of sealed) expect(await open(callee.open, 'audio', s)).toEqual(frame);
});
