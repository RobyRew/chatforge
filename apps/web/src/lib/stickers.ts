/**
 * My sticker collection: images kept on this device (in the account's IndexedDB, and in its encrypted backups), sent
 * like any attachment — encrypted for the conversation — and shown large without a bubble. A sticker someone sends
 * can be added to the collection from its menu; nothing about the collection reaches the server.
 */
import { allStickers, deleteSticker, putSticker, type StoredSticker } from './chatDb';

export type Sticker = StoredSticker;

/** Longest side, in pixels (Telegram and WhatsApp use 512). */
const SIDE = 512;
/** A sticker kept as it is (an animated GIF or WebP) must be at most this big. */
const MAX_BYTES = 512 * 1024;
const MAX_STICKERS = 200;

const listeners = new Set<() => void>();
export function onStickersChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
const changed = (): void => listeners.forEach((cb) => cb());

export function listStickers(): Promise<Sticker[]> {
  return allStickers().catch(() => []);
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('could not read the image'));
    r.readAsDataURL(blob);
  });
}

async function decode(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob);
  } catch {
    throw new Error('That image could not be read.');
  }
}

/**
 * Turn an image into a sticker: scaled to fit 512 × 512 with its transparency kept (WebP where the browser can write
 * it, PNG otherwise). An animated GIF or WebP that is small enough is kept as it is, so it still moves.
 */
export async function normalizeSticker(blob: Blob): Promise<{ blob: Blob; w: number; h: number }> {
  if (!blob.type.startsWith('image/') || blob.type === 'image/svg+xml') throw new Error('A sticker is made from a photo or picture.');
  const bmp = await decode(blob);
  const scale = Math.min(1, SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  if ((blob.type === 'image/gif' || blob.type === 'image/webp') && blob.size <= MAX_BYTES && scale === 1) {
    bmp.close();
    return { blob, w, h };
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot draw the sticker.');
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
  const png = !out || out.type !== 'image/webp' ? await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png')) : null;
  const result = png ?? out;
  if (!result) throw new Error('This browser cannot write the sticker.');
  if (result.size > MAX_BYTES) throw new Error('That picture is too detailed for a sticker. Try a simpler one.');
  return { blob: result, w, h };
}

/** Add an image to my stickers (made into a sticker first). */
export async function addSticker(blob: Blob): Promise<Sticker> {
  const existing = await listStickers();
  if (existing.length >= MAX_STICKERS) throw new Error(`You can keep up to ${MAX_STICKERS} stickers. Remove some first.`);
  const n = await normalizeSticker(blob);
  const dataUrl = await toDataUrl(n.blob);
  const dupe = existing.find((s) => s.dataUrl === dataUrl);
  if (dupe) return dupe;
  const sticker: Sticker = {
    id: crypto.randomUUID(),
    dataUrl,
    mime: n.blob.type,
    w: n.w,
    h: n.h,
    addedAt: Date.now(),
  };
  await putSticker(sticker);
  changed();
  return sticker;
}

export async function removeSticker(id: string): Promise<void> {
  await deleteSticker(id);
  changed();
}

/** The sticker as a file, ready to encrypt and send. */
export async function stickerFile(s: Sticker): Promise<File> {
  const blob = await (await fetch(s.dataUrl)).blob();
  const ext = s.mime === 'image/gif' ? 'gif' : s.mime === 'image/png' ? 'png' : 'webp';
  return new File([blob], `sticker.${ext}`, { type: s.mime });
}
