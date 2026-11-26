/**
 * Notifications while ChatForge is closed: the service worker (`/sw.js`) and a Web Push subscription handed to the
 * API. Pushes carry no content — just "a message" or "a call" in some conversation — so what reaches Google, Mozilla,
 * Apple or Microsoft is the fact and time of a notification, encrypted to this browser.
 */
import { api } from './api';

function fromB64u(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

/** Whether this browser currently has a push subscription. */
export async function pushEnabled(): Promise<boolean> {
  if (!pushSupported()) return false;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return !!(await reg?.pushManager.getSubscription());
}

/** The server's VAPID key, or null when push is not configured there. */
export async function pushAvailable(): Promise<boolean> {
  if (!pushSupported()) return false;
  return !!(await api.push.key().catch(() => null));
}

export async function enablePush(): Promise<void> {
  const key = await api.push.key();
  if (!key) throw new Error('Notifications while closed are not set up on this server.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed for this site.');
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: new Uint8Array(fromB64u(key)) }));
  const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error('The browser returned an incomplete subscription.');
  await api.push.subscribe({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
}

export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.push.unsubscribe(sub.endpoint).catch(() => undefined);
  await sub.unsubscribe();
}
