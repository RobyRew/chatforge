import type { ServerFrame } from '@chatforge/types';

/**
 * Seam for fanning a frame out to all of a user's conversation peers (e.g. a live profile/status
 * change from the account module). The chat gateway registers the implementation on startup; if no
 * gateway is running (tests), this is a no-op.
 */
type Broadcaster = (userId: string, frame: ServerFrame) => void;

let current: Broadcaster | null = null;

export function setBroadcaster(b: Broadcaster | null): void {
  current = b;
}

export function broadcastToPeers(userId: string, frame: ServerFrame): void {
  current?.(userId, frame);
}

/** Send a frame to one specific user's connections (not their peers). */
type DirectSender = (userId: string, frame: ServerFrame) => void;

let direct: DirectSender | null = null;

export function setDirectSender(d: DirectSender | null): void {
  direct = d;
}

export function broadcastTo(userId: string, frame: ServerFrame): void {
  direct?.(userId, frame);
}

/**
 * Seam for "who currently has a live connection". Used by the Spotify poller so it only polls for
 * people actually using the app — on a small VPS, polling every account forever is wasted work.
 */
type OnlineLister = () => string[];

let lister: OnlineLister | null = null;

export function setOnlineLister(l: OnlineLister | null): void {
  lister = l;
}

export function onlineUserIds(): string[] {
  return lister?.() ?? [];
}

/** Close the sockets one device has open (it was removed). The gateway registers it; a no-op without a gateway. */
type DeviceDisconnector = (userId: string, deviceId: string) => void;

let disconnector: DeviceDisconnector | null = null;

export function setDeviceDisconnector(d: DeviceDisconnector | null): void {
  disconnector = d;
}

export function disconnectDevice(userId: string, deviceId: string): void {
  disconnector?.(userId, deviceId);
}
