import { useEffect, useState, type ReactNode } from 'react';
import { chatClient, type ChatState } from '../../lib/chatClient';
import { formatDuration } from '../../lib/media';
import { Icon } from '../../ui/Icon';

/**
 * A browser that is not one of my devices yet (ADR-0045): it shows the code a device I already use types in. Until
 * then it holds no conversation keys, so nothing can be read here.
 */
export function LinkDeviceScreen({ state }: { state: ChatState }): ReactNode {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const device = state.device;
  const left = device?.codeExpiresAt ? Math.max(0, Math.round((device.codeExpiresAt - Date.now()) / 1000)) : null;
  const code = device?.code ? `${device.code.slice(0, 4)} ${device.code.slice(4)}` : null;
  return (
    <div className="cf-page cf-page--narrow">
      <div className="cf-linkdev">
        <span className="cf-linkdev__icon" aria-hidden="true">
          <Icon name="monitor" size={28} />
        </span>
        <h1>Link this browser</h1>
        <p>
          You already use ChatForge somewhere else. To read your chats here too, open ChatForge on a device you already use, go to <strong>Settings → Chat → Devices</strong>,
          choose <strong>Link a device</strong> and enter:
        </p>
        {code ? (
          <p className="cf-linkdev__code" aria-label={`Code ${device?.code?.split('').join(' ')}`}>
            {code}
          </p>
        ) : (
          <p className="cf-linkdev__code is-none">Getting a code…</p>
        )}
        {left !== null && left > 0 && <p className="cf-linkdev__left">The code works for {formatDuration(left)}.</p>}
        {left === 0 && <p className="cf-linkdev__left">This code expired.</p>}
        <button type="button" className="rw-btn" onClick={() => void chatClient.renewLinkCode()}>
          <Icon name="refresh" size={15} />
          Get a new code
        </button>
        <p className="cf-form__note">
          This browser gets its own encryption keys: chats start appearing here from the moment it is linked, and your other devices keep working. Messages from before
          stay on the devices that already have them.
        </p>
      </div>
    </div>
  );
}
