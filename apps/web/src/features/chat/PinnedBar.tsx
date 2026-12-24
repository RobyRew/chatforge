import { useEffect, useState, type ReactNode } from 'react';
import { excerpt, type UiMessage } from '../../lib/chatClient';
import { IconButton } from '../../ui/controls';
import { Icon } from '../../ui/Icon';

/**
 * The pinned messages above the conversation. Shows the newest pin; tapping jumps to it and moves on to the one
 * before, as in Telegram. Pins whose message this device does not hold (removed for me, or from before I joined)
 * are left out.
 */
export function PinnedBar({ pins, messages, onJump, onUnpin }: { pins: number[]; messages: UiMessage[]; onJump: (seq: number) => void; onUnpin: (seq: number) => void }): ReactNode {
  const present = pins.map((seq) => messages.find((m) => m.seq === seq && !m.deleted)).filter((m): m is UiMessage => !!m);
  const [index, setIndex] = useState(present.length - 1);
  useEffect(() => setIndex(present.length - 1), [present.length]);
  if (!present.length) return null;
  const at = Math.min(Math.max(index, 0), present.length - 1);
  const current = present[at]!;

  return (
    <div className="cf-pinned">
      <button
        type="button"
        className="cf-pinned__main"
        onClick={() => {
          onJump(current.seq!);
          setIndex((at - 1 + present.length) % present.length);
        }}
        title="Show the pinned message"
      >
        <span className="cf-pinned__bars" aria-hidden="true">
          {present.length > 1 && present.slice(-4).map((m) => <i key={m.id} className={m.id === current.id ? 'is-on' : undefined} />)}
        </span>
        <Icon name="tack" size={16} />
        <span className="cf-pinned__text">
          <strong>{present.length > 1 ? `Pinned message ${at + 1} of ${present.length}` : 'Pinned message'}</strong>
          <span>{excerpt(current, 90) || 'Message'}</span>
        </span>
      </button>
      <IconButton icon="x" label="Unpin for everyone" onClick={() => onUnpin(current.seq!)} />
    </div>
  );
}
