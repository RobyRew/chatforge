import { useSyncExternalStore } from 'react';
import { api, ApiError, type Me } from './api';

/**
 * The signed-in person, read from `/api/me` once and shared by every component that asks. Each `useMe()` used to
 * fetch for itself (and `useSession()` before it), so every page change started at "Loading…" again and the header
 * showed "Sign in" to someone who was signed in until its own request answered.
 *
 * Signing in and out are full-page redirects, so the value only changes here through `refresh()` (a saved profile).
 */
interface SessionState {
  me: Me | null;
  /** True until the first answer; a refresh keeps the current value on screen. */
  loading: boolean;
}

const HINT = 'chatforge:signed-in';

/** Whether this browser was signed in the last time it asked. Only for drawing the right frame while the answer is out. */
export function wasSignedIn(): boolean {
  try {
    return localStorage.getItem(HINT) === '1';
  } catch {
    return false;
  }
}

function remember(signedIn: boolean): void {
  try {
    if (signedIn) localStorage.setItem(HINT, '1');
    else localStorage.removeItem(HINT);
  } catch {
    /* storage is off: the frame starts signed out */
  }
}

let state: SessionState = { me: null, loading: true };
let inflight: Promise<void> | null = null;
let started = false;
const listeners = new Set<() => void>();

function set(next: SessionState): void {
  state = next;
  for (const l of listeners) l();
}

async function load(): Promise<void> {
  try {
    set({ me: await api.me(), loading: false });
    remember(true);
  } catch (e) {
    set({ me: null, loading: false }); // 401 (signed out), or the API is unreachable
    if (e instanceof ApiError) remember(false);
    else console.warn('Could not read the session', e);
  }
}

export function refreshSession(): Promise<void> {
  inflight ??= load().finally(() => {
    inflight = null;
  });
  return inflight;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    void refreshSession();
  }
  return () => listeners.delete(listener);
}

export function useSessionState(): SessionState {
  return useSyncExternalStore(subscribe, () => state);
}
