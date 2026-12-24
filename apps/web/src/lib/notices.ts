import { ttlLabel } from './chatClient';
import type { ServiceNotice } from './chatDb';

/**
 * The sentence for a timeline notice. `actor` is who did it ("You" for me) and `nameOf` names anyone else involved.
 * Used by the timeline and by the conversation list's preview line.
 */
export function noticeText(n: ServiceNotice, actor: string, nameOf: (userId: string) => string): string {
  const text = phrase(n, actor, nameOf);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function phrase(n: ServiceNotice, actor: string, nameOf: (userId: string) => string): string {
  switch (n.kind) {
    case 'pin':
      return `${actor} ${n.unpin ? 'unpinned' : 'pinned'} “${n.excerpt}”`;
    case 'timer':
      return n.seconds ? `${actor} set messages to disappear after ${ttlLabel(n.seconds)}` : `${actor} turned off disappearing messages`;
    case 'pq':
      return 'this chat moved to post-quantum encryption';
    case 'event': {
      const who = n.target ? nameOf(n.target) : 'someone';
      switch (n.event) {
        case 'add':
          return `${actor} added ${who}`;
        case 'join':
          return `${who} joined with the invite link`;
        case 'remove':
          return `${actor} removed ${who}`;
        case 'leave':
          return `${actor} left`;
        case 'promote':
          return `${actor} made ${who} an admin`;
        case 'demote':
          return `${actor} removed ${who} as an admin`;
        case 'owner':
          return `${actor} made ${who} the owner`;
        case 'title':
          return `${actor} renamed the group to “${n.value ?? ''}”`;
        case 'info':
          return `${actor} changed the group info`;
        case 'perm':
          return n.value === 'only-admins-send' ? `${actor} let only admins send messages` : `${actor} let everyone send messages`;
        case 'slow': {
          const sec = Number(n.value);
          return sec > 0 ? `${actor} turned on slow mode: one message every ${slowLabel(sec)}` : `${actor} turned off slow mode`;
        }
      }
    }
  }
}

/** "30 seconds", "5 minutes", "1 hour". */
export function slowLabel(sec: number): string {
  if (sec < 60) return `${sec} seconds`;
  if (sec < 3600) return sec === 60 ? '1 minute' : `${sec / 60} minutes`;
  return sec === 3600 ? '1 hour' : `${sec / 3600} hours`;
}
