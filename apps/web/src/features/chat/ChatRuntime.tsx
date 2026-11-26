import type { ReactNode } from 'react';
import { useMe } from '../../lib/useMe';
import { CallOverlay } from './CallOverlay';
import { useChat } from './useChat';

/**
 * Chat that runs on every page while someone is signed in: the connection (so messages, notifications and calls
 * arrive wherever they are in the app) and the call overlay.
 */
export function ChatRuntime(): ReactNode {
  const { me } = useMe();
  useChat(me);
  return me ? <CallOverlay /> : null;
}
