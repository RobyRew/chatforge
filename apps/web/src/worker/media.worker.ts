/// <reference lib="webworker" />
/**
 * Seals and opens a call's media frames (lib/mediaCrypto.ts). One worker per call, for all its tracks: it numbers every
 * frame it seals, which is what keeps nonces from repeating. A frame that does not open is dropped.
 */
import { mediaKeys, openFrame, sealFrame, type MediaKeyInput, type MediaKeys, type MediaTransformOptions } from '../lib/mediaCrypto';

interface EncodedFrame {
  data: ArrayBuffer;
}

let setKeys: (k: Promise<MediaKeys>) => void;
/**
 * Comes with the answer; a frame before it waits. A second set of keys is ignored: the count goes with the first. The
 * keys are made here and not passed in: to clone a CryptoKey, WebKit needs an entry in the system's keychain.
 */
const keys = new Promise<MediaKeys>((resolve) => (setKeys = resolve));
let sealed = 0;

const ctx = self as unknown as DedicatedWorkerGlobalScope;
ctx.onmessage = (e: MessageEvent<MediaKeyInput>) => setKeys(mediaKeys(...e.data));
ctx.onrtctransform = ({ transformer: { readable, writable, options } }) => {
  const { op, kind } = options as MediaTransformOptions;
  const work = new TransformStream<EncodedFrame, EncodedFrame>({
    async transform(frame, out) {
      if (!frame.data.byteLength) return;
      try {
        const k = await keys;
        const data = new Uint8Array(frame.data);
        frame.data = op === 'seal' ? await sealFrame(k.seal, kind, data, ++sealed) : await openFrame(k.open, kind, data);
      } catch {
        return;
      }
      out.enqueue(frame);
    },
  });
  void readable.pipeThrough(work).pipeTo(writable).catch(() => undefined); // the call ended
};
