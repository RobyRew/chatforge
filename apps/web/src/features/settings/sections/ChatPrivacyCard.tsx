import type { BlockedUserDTO, GroupAddPolicy, PresenceVisibility, PrivacySettings } from '@chatforge/types';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../../lib/api';
import { chatClient } from '../../../lib/chatClient';
import { peerLabel } from '../../../lib/displayPref';
import { Segmented, Switch } from '../../../ui/controls';
import { Card, ErrorText, ui, useAction } from '../../../ui/kit';
import { Avatar } from '../../chat/Avatar';

/**
 * Who sees what of you in chat. Enforced by the server, so it holds whatever another person's client does: someone
 * who may not see your online status gets plain "offline", and read receipts off means the server tells nobody.
 */
export function ChatPrivacyCard(): ReactNode {
  const [p, setP] = useState<PrivacySettings | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => run(async () => setP(await api.chat.getPrivacy())), []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = (patch: Partial<PrivacySettings>): void =>
    run(async () => {
      await chatClient.setPrivacy(patch);
      setP(await api.chat.getPrivacy());
    });

  return (
    <Card icon="eye" title="Who can see what" description="Applies to all your chats. The server enforces it, not only this app.">
      {p && (
        <div className="cf-privacy">
          <div className="cf-privacy__row">
            <span>
              <strong>Online status and last seen</strong>
              <small>“My contacts” means people you saved.</small>
            </span>
            <Segmented<PresenceVisibility>
              label="Online status and last seen"
              value={p.presenceVisibility}
              onChange={(v) => save({ presenceVisibility: v })}
              options={[
                { value: 'everyone', label: 'Everyone' },
                { value: 'contacts', label: 'My contacts' },
                { value: 'nobody', label: 'Nobody' },
              ]}
            />
          </div>
          <div className="cf-privacy__row">
            <span>
              <strong>Who can add me to groups</strong>
              <small>Others get an error and need you to save them first.</small>
            </span>
            <Segmented<GroupAddPolicy>
              label="Who can add me to groups"
              value={p.groupAddPolicy}
              onChange={(v) => save({ groupAddPolicy: v })}
              options={[
                { value: 'everyone', label: 'Everyone' },
                { value: 'contacts', label: 'My contacts' },
              ]}
            />
          </div>
          <div className="cf-privacy__row">
            <span>
              <strong>Read receipts</strong>
              <small>Off: nobody sees when you read their messages. Delivery ticks still show.</small>
            </span>
            <Switch label="Read receipts" checked={p.readReceipts} disabled={busy} onChange={(v) => save({ readReceipts: v })} />
          </div>
          <div className="cf-privacy__row">
            <span>
              <strong>Typing indicator</strong>
              <small>Show others when you are typing.</small>
            </span>
            <Switch label="Typing indicator" checked={p.typingIndicators} disabled={busy} onChange={(v) => save({ typingIndicators: v })} />
          </div>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

/** People you blocked, with Unblock. Blocking happens from a chat's menu. */
export function BlockedCard(): ReactNode {
  const [list, setList] = useState<BlockedUserDTO[] | null>(null);
  const { busy, error, run } = useAction();
  const load = (): void => run(async () => setList(await api.chat.listBlocked()));
  useEffect(() => load(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Card icon="block" title="Blocked people" description="They are not told. Their messages do not reach you, and they see nothing of your status.">
      {list && list.length === 0 && <p className="cf-form__note">Nobody. Block someone from the ⋯ menu of your chat with them.</p>}
      {list && list.length > 0 && (
        <ul className="cf-blocklist">
          {list.map((b) => (
            <li key={b.id}>
              <Avatar image={b.image} label={peerLabel(b)} size={32} />
              <span className="cf-blocklist__name">
                {peerLabel(b)}
                <small>since {new Date(b.blockedAt).toLocaleDateString()}</small>
              </span>
              <button type="button" className={`${ui.btn} ${ui.sm}`} disabled={busy} onClick={() => run(async () => (await chatClient.unblock(b.id), load()))}>
                Unblock
              </button>
            </li>
          ))}
        </ul>
      )}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
