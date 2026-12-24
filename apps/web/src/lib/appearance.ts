import { useSyncExternalStore } from 'react';

/**
 * How this device draws the app: the colour of my messages, text size and list density. Kept in localStorage and
 * stamped on <html> as data attributes, which styles.css reads; nothing is sent anywhere.
 */
export type BubbleColour = 'auto' | 'graphite' | 'blue' | 'green' | 'plum' | 'rust';
export type TextSize = 'small' | 'normal' | 'large' | 'larger';
export type Density = 'comfortable' | 'compact';

export interface Appearance {
  bubble: BubbleColour;
  text: TextSize;
  density: Density;
}

const KEY = 'chatforge:appearance';
const BUBBLES: BubbleColour[] = ['auto', 'graphite', 'blue', 'green', 'plum', 'rust'];
const TEXTS: TextSize[] = ['small', 'normal', 'large', 'larger'];
const DEFAULTS: Appearance = { bubble: 'auto', text: 'normal', density: 'comfortable' };

function read(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Appearance>;
    return {
      bubble: BUBBLES.includes(v.bubble as BubbleColour) ? (v.bubble as BubbleColour) : DEFAULTS.bubble,
      text: TEXTS.includes(v.text as TextSize) ? (v.text as TextSize) : DEFAULTS.text,
      density: v.density === 'compact' ? 'compact' : DEFAULTS.density,
    };
  } catch {
    return DEFAULTS;
  }
}

let current = read();
const listeners = new Set<() => void>();

function stamp(): void {
  const d = document.documentElement.dataset;
  d['bubble'] = current.bubble;
  d['text'] = current.text;
  d['density'] = current.density;
}

/** Called once before the first render (main.tsx), and after every change. */
export function applyAppearance(): void {
  stamp();
}

export function setAppearance(patch: Partial<Appearance>): void {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode: the choice lasts until the page closes */
  }
  stamp();
  for (const l of listeners) l();
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}

/** A yes/no or numeric choice about the layout on this device (the info panel, the list's width). */
export function readLayout<T extends string | number | boolean>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`chatforge:layout:${key}`);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
export function writeLayout(key: string, value: string | number | boolean): void {
  try {
    localStorage.setItem(`chatforge:layout:${key}`, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}
