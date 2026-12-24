/**
 * Fills this browser with the dev server's demo account (apps/api/src/dev/demo.ts), so the chat can be looked at with
 * full lists. Decrypted messages exist only in the browser's own database, so this is the one place they can be put.
 *
 * Not imported by the app, so no build contains it. With the dev API started by `npm run dev:demo -w @chatforge/api`
 * and Alice signed in, run this in the console of the chat page:
 *
 *   await import('/src/dev/demo.ts')
 */
import type { StoredMessage } from '../lib/chatDb';
import { putConvState, putMessage, setChatDbUser, setCursor } from '../lib/chatDb';
import { encryptAndUpload } from '../lib/attachments';

type PlanMessage = Omit<StoredMessage, 'key' | 'conversationId' | 'attachment'> & { photo?: number; voice?: number; file?: { name: string; mime: string; size: number } };
interface Plan {
  conversations: Array<{ id: string; messages: PlanMessage[]; pins?: number[]; draft?: string }>;
}

/** Drawn landscapes: sky, sun and three ridges, a different hour of the day each time. */
const SKIES: Array<[string, string, string]> = [
  ['#f7b267', '#f25c54', '#3d2c4a'],
  ['#8ecae6', '#e9f5db', '#31572c'],
  ['#1b2a49', '#6d597a', '#0b132b'],
  ['#cfe8ff', '#ffffff', '#6b8fb5'],
  ['#ffd6a5', '#fdffb6', '#7f5539'],
];

async function picture(n: number): Promise<{ file: File; thumb: string; w: number; h: number }> {
  const tall = n % 3 === 1;
  const w = tall ? 900 : 1400;
  const h = tall ? 1200 : 930;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d')!;
  const [top, low, land] = SKIES[n % SKIES.length]!;
  const sky = g.createLinearGradient(0, 0, 0, h * 0.75);
  sky.addColorStop(0, top);
  sky.addColorStop(1, low);
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgb(255 255 255 / 0.85)';
  g.beginPath();
  g.arc(w * (0.25 + (n % 4) * 0.16), h * 0.32, w * 0.045, 0, 7);
  g.fill();
  for (let ridge = 0; ridge < 3; ridge++) {
    g.fillStyle = land;
    g.globalAlpha = 0.38 + ridge * 0.31;
    g.beginPath();
    g.moveTo(0, h);
    const base = h * (0.52 + ridge * 0.13);
    for (let x = 0; x <= w; x += 8) g.lineTo(x, base + Math.sin(x / (150 + ridge * 60) + n * 2 + ridge) * h * 0.07 + Math.sin(x / 47 + n) * h * 0.015);
    g.lineTo(w, h);
    g.fill();
  }
  g.globalAlpha = 1;
  const small = document.createElement('canvas');
  small.width = tall ? 24 : 32;
  small.height = tall ? 32 : 21;
  small.getContext('2d')!.drawImage(canvas, 0, 0, small.width, small.height);
  const blob = await new Promise<Blob>((ok) => canvas.toBlob((b) => ok(b!), 'image/jpeg', 0.86));
  return { file: new File([blob], `photo-${n + 1}.jpg`, { type: 'image/jpeg' }), thumb: small.toDataURL('image/jpeg', 0.6), w, h };
}

const res = await fetch('/api/dev/demo');
if (!res.ok) throw new Error('start the dev API with DEV_DEMO=1');
const plan = (await res.json()) as Plan;
setChatDbUser('dev-alice');
let count = 0;
for (const c of plan.conversations) {
  for (const { photo, voice, file, ...m } of c.messages) {
    const stored: StoredMessage = { ...m, key: `${c.id}:${m.seq}`, conversationId: c.id };
    if (photo !== undefined) {
      const p = await picture(photo);
      stored.attachment = await encryptAndUpload(p.file, c.id, { thumb: p.thumb, w: p.w, h: p.h });
    }
    if (voice !== undefined) {
      const wave = Array.from({ length: 48 }, (_, i) => Math.round(6 + 22 * Math.abs(Math.sin(i * 0.7) * Math.cos(i * 0.23))));
      stored.attachment = await encryptAndUpload(new File([new Uint8Array(4000)], 'voice.webm', { type: 'audio/webm' }), c.id, { dur: voice, voice: true, wave });
    }
    if (file) {
      stored.attachment = { ...(await encryptAndUpload(new File([new Uint8Array(2000)], file.name, { type: file.mime }), c.id)), size: file.size };
    }
    // Waiting for each write would take minutes at this count; the last one of a conversation is awaited below.
    void putMessage(stored);
    count += 1;
  }
  await putConvState(c.id, { pins: c.pins ?? [], ...(c.draft ? { draft: c.draft } : {}) });
  await setCursor(c.id, c.messages.length);
}
document.documentElement.dataset.demo = String(count);
