import type { ReactNode } from 'react';
import { ICON_PATHS } from '@robyrew/chat-converter/ui/icons';

/**
 * Icons ChatForge needs that chat-converter's set (`@robyrew/chat-converter/ui/icons`) does not have, drawn on
 * the same grid: 24×24, `currentColor`, 1.8 stroke, round caps and joins.
 */
const CHATFORGE_PATHS = {
  star: '<path d="m12 3.8 2.5 5.1 5.6.8-4 4 .9 5.6-5-2.6-5 2.6.9-5.6-4-4 5.6-.8z"/>',
  bell: '<path d="M6.5 16V11a5.5 5.5 0 0 1 11 0v5l1.5 2.2h-14z"/><path d="M10 20.5a2.3 2.3 0 0 0 4 0"/>',
  key: '<circle cx="8.5" cy="15.5" r="4"/><path d="m11.4 12.6 8.1-8.1"/><path d="m16.5 7.5 2.5 2.5M14 10l1.8 1.8"/>',
  logOut: '<path d="M14 4.5h3.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H14"/><path d="M10 16.5 5.5 12 10 7.5"/><path d="M5.5 12H15"/>',
  userPlus: '<circle cx="10" cy="8.5" r="3.5"/><path d="M3.5 19.5a6.5 6.5 0 0 1 13 0"/><path d="M19 8.5v6M16 11.5h6"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  external: '<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5V9H15"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
  checks: '<path d="m2 12.5 4.5 4.5L16 7.5"/><path d="m11 16 1 1 9.5-9.5"/>',
  play: '<path d="M8 5.5v13a.8.8 0 0 0 1.2.7l10.3-6.5a.8.8 0 0 0 0-1.4L9.2 4.8A.8.8 0 0 0 8 5.5z"/>',
  pause: '<rect x="6.5" y="5" width="3.8" height="14" rx="1"/><rect x="13.7" y="5" width="3.8" height="14" rx="1"/>',
  bellOff: '<path d="M8.6 5.6A5.5 5.5 0 0 1 17.5 11v5l1.5 2.2H8"/><path d="M6.5 11v5L5 18.2h3"/><path d="M10 20.5a2.3 2.3 0 0 0 4 0"/><path d="m3.5 3.5 17 17"/>',
  archive: '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
  timer: '<circle cx="12" cy="13.5" r="7"/><path d="M12 9.5v4l2.5 2"/><path d="M9.5 3h5"/>',
  block: '<circle cx="12" cy="12" r="8.5"/><path d="m6 18 12-12"/>',
  flag: '<path d="M5.5 20.5V4"/><path d="M5.5 4.5h11l-2.2 4 2.2 4h-11"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  micOff: '<path d="M9 9v2a3 3 0 0 0 5 2.2"/><path d="M15 9.5V6a3 3 0 0 0-5.6-1.5"/><path d="M5.5 11a6.5 6.5 0 0 0 10.6 5"/><path d="M18.5 11a6.4 6.4 0 0 1-.6 2.7"/><path d="M12 17.5V21"/><path d="m3.5 3.5 17 17"/>',
  cameraOff: '<path d="M14.5 17.5H5a1.5 1.5 0 0 1-1.5-1.5V8A1.5 1.5 0 0 1 5 6.5h1.5"/><path d="M10 6.5h4.5A1.5 1.5 0 0 1 16 8v4.5l4.5-3v9"/><path d="m3.5 3.5 17 17"/>',
  phoneOff: '<path d="M4.5 13.6a14 14 0 0 1 15 0l-.4 2.6a1.2 1.2 0 0 1-1.4 1l-2.6-.6a1.2 1.2 0 0 1-.9-1v-1.8a10 10 0 0 0-4.4 0v1.8a1.2 1.2 0 0 1-.9 1l-2.6.6a1.2 1.2 0 0 1-1.4-1z"/>',
  screen: '<rect x="3" y="4.5" width="18" height="12" rx="1.8"/><path d="M8.5 20h7M12 16.5V20"/><path d="m9.5 10.5 2.5-2.5 2.5 2.5M12 8v5"/>',
  at: '<circle cx="12" cy="12" r="3.5"/><path d="M15.5 12v1.5a2.5 2.5 0 0 0 5 0V12a8.5 8.5 0 1 0-3.3 6.7"/>',
  keyboard: '<rect x="2.8" y="6" width="18.4" height="12" rx="2.2"/><path d="M6.5 9.8h.01M10.2 9.8h.01M13.8 9.8h.01M17.5 9.8h.01M8 14.2h8"/>',
  tack: '<path d="M8.8 4.2h6.4M9.8 4.2v5L6.9 12.6v1.6h10.2v-1.6l-2.9-3.4v-5"/><path d="M12 14.2v5.6"/>',
  palette: '<path d="M12 3.8a8.2 8.2 0 1 0 0 16.4c1.3 0 1.9-.8 1.9-1.7 0-1.2-1-1.5-1-2.6 0-.9.7-1.5 1.7-1.5h1.9a3.7 3.7 0 0 0 3.7-3.8c0-3.8-3.7-6.8-8.2-6.8z"/><path d="M8 11h.01M10.6 7.8h.01M14.6 7.9h.01"/>',
  bookmark: '<path d="M7 4.5h10a1 1 0 0 1 1 1v14l-6-3.8-6 3.8v-14a1 1 0 0 1 1-1z"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 20h1M20 14v1"/>',
} as const;

const PATHS: Record<IconName, string> = { ...ICON_PATHS, ...CHATFORGE_PATHS };

export type IconName = keyof typeof ICON_PATHS | keyof typeof CHATFORGE_PATHS;

/** An inline SVG icon; decorative (aria-hidden), so the control holding it carries the label. */
export function Icon({ name, size = 18, filled = false, className }: { name: IconName; size?: number; filled?: boolean; className?: string }): ReactNode {
  return (
    <svg
      className={className ? `cf-icon ${className}` : 'cf-icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      // The paths are constants from this file and from @robyrew/chat-converter; nothing user-supplied.
      dangerouslySetInnerHTML={{ __html: PATHS[name] }}
    />
  );
}
