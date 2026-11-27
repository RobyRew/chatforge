import { broadcastTo } from './broadcast';
import type { ChatRepo } from './repo';

/**
 * Disappearing messages, server side: every minute, blank the messages whose expiry passed (like a delete for
 * everyone), reclaim the attachments linked to them, and tell the members, whose clients drop their decrypted copy.
 * Clients also remove expired messages on their own, so a member who was offline loses them on their next start.
 */
/** Welcomes nobody used within this long are deleted (a junk one would otherwise stay pending forever). */
const WELCOME_TTL_MS = 30 * 86_400_000;

export async function sweepExpiredMessages(repo: ChatRepo, now = new Date()): Promise<number> {
  await repo.expireWelcomes(new Date(now.getTime() - WELCOME_TTL_MS)).catch(() => 0);
  const expired = await repo.expireMessages(now);
  if (!expired.length) return 0;
  const { deleteBlobsForMessage } = await import('../storage/blobGc');
  const members = new Map<string, string[]>();
  for (const { conversationId, seq } of expired) {
    await deleteBlobsForMessage(conversationId, seq).catch(() => undefined);
    let list = members.get(conversationId);
    if (!list) {
      list = await repo.memberIds(conversationId);
      members.set(conversationId, list);
    }
    for (const m of list) broadcastTo(m, { t: 'deleted', conversationId, seq, by: '' });
  }
  return expired.length;
}

export function startExpirySweeper(repo: ChatRepo, everyMs = 60_000): () => void {
  const timer = setInterval(() => {
    sweepExpiredMessages(repo).catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error('[chat] expiry sweep failed:', err instanceof Error ? err.message : err);
    });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
