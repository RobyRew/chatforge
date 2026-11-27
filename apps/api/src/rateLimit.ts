/**
 * Fixed-window counters in process memory: `take(key, limit, windowMs)` is true while `key` has been taken fewer than
 * `limit` times in the current window. One API process serves ChatForge, so this needs no shared store; counters reset
 * on restart. Old windows are dropped as the map grows.
 */
const windows = new Map<string, { start: number; count: number }>();

export function take(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const w = windows.get(key);
  if (!w || now - w.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 50_000) for (const [k, v] of windows) if (now - v.start >= 3_600_000) windows.delete(k);
    return true;
  }
  if (w.count >= limit) return false;
  w.count += 1;
  return true;
}

/** For tests. */
export function resetRateLimits(): void {
  windows.clear();
}
