import type { ContactDTO, ConversationSummary } from '@chatforge/types';
import type { ChatState } from '../../lib/chatClient';
import { contactLabel } from '../../lib/contacts';
import { conversationLabel } from '../../lib/displayPref';

export type Peer = ConversationSummary['peers'][number];

/** The other person in a direct chat, with their newest profile (name, picture, status) laid over the stored one. */
export function peerOf(state: ChatState, c: ConversationSummary): Peer | undefined {
  const base = c.peers[0];
  return base ? { ...base, ...state.profiles[base.id] } : undefined;
}

/** What I call a conversation: a group's title, or the person's nickname in my contacts, or their name. */
export function conversationName(state: ChatState, c: ConversationSummary, contacts: ContactDTO[]): string {
  const peer = peerOf(state, c);
  if (c.kind !== 'group' && c.kind !== 'self' && peer) return contactLabel(peer, contacts);
  return conversationLabel({ ...c, peers: peer ? [peer] : c.peers });
}
