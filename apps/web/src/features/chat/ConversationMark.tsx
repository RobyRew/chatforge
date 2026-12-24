import type { ConversationSummary } from '@chatforge/types';
import type { ReactNode } from 'react';
import type { ChatState } from '../../lib/chatClient';
import { peerLabel } from '../../lib/displayPref';
import { Avatar, GroupMark, PresenceDot, presenceKind, SavedMark } from './Avatar';
import { peerOf } from './names';

/** A conversation's picture: Saved messages, a group or channel, or the person with their presence. */
export function ConversationMark({ c, state, size, presence = true }: { c: ConversationSummary; state: ChatState; size: number; presence?: boolean }): ReactNode {
  if (c.kind === 'self') return <SavedMark size={size} />;
  if (c.kind === 'group') return <GroupMark size={size} image={c.group?.image} channel={c.group?.broadcast} />;
  const peer = peerOf(state, c);
  return (
    <>
      <Avatar image={peer?.image} label={peer ? peerLabel(peer) : '?'} size={size} />
      {presence && <PresenceDot kind={presenceKind(peer ? state.presence[peer.id] : undefined)} />}
    </>
  );
}
