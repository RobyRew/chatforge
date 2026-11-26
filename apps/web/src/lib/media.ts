/**
 * Media handling in the browser before anything is encrypted: tiny previews for images and videos, downscaling large
 * photos (as WhatsApp and Telegram do unless a file is sent as a document), and recording voice notes. Everything
 * here runs locally; only the encrypted result is uploaded.
 */
import type { AttachmentExtras } from './attachments';

/** Longest side of a preview thumbnail. Small enough that the data URL stays a few KB inside the payload. */
const THUMB_PX = 40;
/** Photos larger than this on their longest side are scaled down before sending. */
const PHOTO_MAX_PX = 2560;
/** …and so are photos heavier than this. */
const PHOTO_MAX_BYTES = 1_500_000;

function canvasThumb(source: CanvasImageSource, w: number, h: number): string {
  const scale = Math.min(1, THUMB_PX / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext('2d')?.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.5);
}

/** Size and a blurred-preview thumbnail of an image or video, or nothing when the browser cannot decode it. */
export async function mediaExtras(file: File): Promise<AttachmentExtras> {
  try {
    if (/^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(file.type)) {
      const bmp = await createImageBitmap(file);
      const out = { w: bmp.width, h: bmp.height, thumb: canvasThumb(bmp, bmp.width, bmp.height) };
      bmp.close();
      return out;
    }
    if (/^video\//.test(file.type)) return await videoExtras(file);
    if (/^audio\//.test(file.type)) return await audioExtras(file);
  } catch {
    /* a preview is optional */
  }
  return {};
}

function videoExtras(file: File): Promise<AttachmentExtras> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    const done = (out: AttachmentExtras): void => {
      URL.revokeObjectURL(url);
      resolve(out);
    };
    const timer = setTimeout(() => done({}), 5000);
    v.muted = true;
    v.preload = 'metadata';
    v.onloadeddata = () => {
      v.currentTime = Math.min(0.1, v.duration / 2 || 0);
    };
    v.onseeked = () => {
      clearTimeout(timer);
      const w = v.videoWidth;
      const h = v.videoHeight;
      done(w && h ? { w, h, dur: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : undefined, thumb: canvasThumb(v, w, h) } : {});
    };
    v.onerror = () => {
      clearTimeout(timer);
      done({});
    };
    v.src = url;
  });
}

function audioExtras(file: File): Promise<AttachmentExtras> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = document.createElement('audio');
    const done = (out: AttachmentExtras): void => {
      URL.revokeObjectURL(url);
      resolve(out);
    };
    const timer = setTimeout(() => done({}), 4000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      clearTimeout(timer);
      done(Number.isFinite(a.duration) ? { dur: Math.round(a.duration * 10) / 10 } : {});
    };
    a.onerror = () => {
      clearTimeout(timer);
      done({});
    };
    a.src = url;
  });
}

/**
 * Scale a large photo down to PHOTO_MAX_PX on its longest side (JPEG, quality 0.86). GIFs keep their animation and
 * small photos are sent as they are. "Send as file" skips this.
 */
export async function compressPhoto(file: File): Promise<File> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const longest = Math.max(bmp.width, bmp.height);
    if (longest <= PHOTO_MAX_PX && file.size <= PHOTO_MAX_BYTES) {
      bmp.close();
      return file;
    }
    const scale = Math.min(1, PHOTO_MAX_PX / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.86));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.(png|webp|jpe?g)$/i, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  }
}

/** The first container format this browser's MediaRecorder can write: Opus in WebM (Chromium, Firefox) or AAC in MP4 (Safari). */
function recorderMime(): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

export interface VoiceRecording {
  /** Live loudness 0–1 for the meter, updated while recording. */
  level: () => number;
  /** Seconds since recording started. */
  elapsed: () => number;
  /** Stop and return the note, or null when nothing usable was recorded. */
  stop: () => Promise<{ file: File; dur: number; wave: number[] } | null>;
  /** Stop and throw the recording away. */
  cancel: () => void;
}

const WAVE_BARS = 48;
/** Voice notes stop on their own after this long, as a guard against a forgotten recording. */
export const MAX_VOICE_SECONDS = 15 * 60;

/** Start recording a voice note from the microphone (the browser asks for permission the first time). */
export async function startVoiceRecording(): Promise<VoiceRecording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This browser cannot record audio.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const mime = recorderMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32_000 } : undefined);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const samples: number[] = [];
  let current = 0;
  const started = performance.now();
  const sampler = setInterval(() => {
    analyser.getByteTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    current = Math.min(1, peak / 100);
    samples.push(current);
    if ((performance.now() - started) / 1000 > MAX_VOICE_SECONDS && rec.state === 'recording') rec.stop();
  }, 80);
  rec.start(500);

  const release = (): void => {
    clearInterval(sampler);
    for (const t of stream.getTracks()) t.stop();
    void ctx.close().catch(() => undefined);
  };

  return {
    level: () => current,
    elapsed: () => (performance.now() - started) / 1000,
    cancel: () => {
      if (rec.state !== 'inactive') rec.stop();
      release();
    },
    stop: () =>
      new Promise((resolve) => {
        const dur = (performance.now() - started) / 1000;
        const finish = (): void => {
          release();
          if (dur < 0.6 || !chunks.length) return resolve(null);
          const type = (rec.mimeType || mime || 'audio/webm').split(';')[0]!;
          const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
          const blob = new Blob(chunks, { type });
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          resolve({ file: new File([blob], `voice-${stamp}.${ext}`, { type }), dur: Math.round(dur * 10) / 10, wave: downsample(samples, WAVE_BARS) });
        };
        if (rec.state === 'inactive') finish();
        else {
          rec.onstop = finish;
          rec.stop();
        }
      }),
  };
}

/** Peak per bucket, scaled to 0–31 (the range the payload carries). */
export function downsample(samples: number[], bars: number): number[] {
  if (!samples.length) return [];
  const out: number[] = [];
  const size = samples.length / bars;
  for (let i = 0; i < bars; i++) {
    const slice = samples.slice(Math.floor(i * size), Math.max(Math.floor((i + 1) * size), Math.floor(i * size) + 1));
    out.push(Math.round(Math.min(1, Math.max(0, ...slice)) * 31));
  }
  return out;
}

/** 0:07, 1:05, 1:02:03 */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}
