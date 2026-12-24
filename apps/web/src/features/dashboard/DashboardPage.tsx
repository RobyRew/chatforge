import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { openPalette } from '../../app/Shortcuts';
import { api, type Me, type VaultItem } from '../../lib/api';
import { signIn } from '../../lib/authClient';
import type { ChatState } from '../../lib/chatClient';
import { useContacts } from '../../lib/contacts';
import { plainText } from '../../lib/markdown';
import { notificationsPref } from '../../lib/notifications';
import { useMe } from '../../lib/useMe';
import { vaultPassphraseEnabled } from '../../lib/vaultCrypto';
import { Loading, Notice, PageHead } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Card, ui } from '../../ui/kit';
import { badgeCount, Row, shortTime, sortConversations } from '../chat/ConversationList';
import { ConversationMark } from '../chat/ConversationMark';
import { conversationName } from '../chat/names';
import { useChat } from '../chat/useChat';

const MAX_CHATS = 6;
const MAX_SCHEDULED = 4;
const MAX_VAULT = 4;

export function DashboardPage(): ReactNode {
  const { me, loading } = useMe();

  if (loading) {
    return (
      <div className="cf-page">
        <Loading />
      </div>
    );
  }
  if (!me) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice
          icon="grid"
          title="Sign in to see your overview"
          actions={
            <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => signIn()}>
              Sign in
            </button>
          }
        >
          Unread chats, messages waiting to be sent and what you keep in the Vault, on one page.
        </Notice>
      </div>
    );
  }
  return <Overview me={me} />;
}

/** What is waiting for me: unread chats first, then what is scheduled, saved and still to be set up. */
function Overview({ me }: { me: Me }): ReactNode {
  const state = useChat(me);
  const navigate = useNavigate();
  const { contacts } = useContacts();
  const [vault, setVault] = useState<VaultItem[] | null>(null);
  useEffect(() => {
    void api.vault
      .list()
      .then(setVault)
      .catch(() => setVault([]));
  }, []);

  const live = sortConversations(state).filter((c) => c.settings?.accepted !== false && !c.settings?.archived);
  const unread = live.filter((c) => badgeCount(state, c) > 0);
  const chats = (unread.length ? unread : live).slice(0, MAX_CHATS);
  const waiting = state.scheduled.slice(0, MAX_SCHEDULED);
  const openChat = (id: string): void => void navigate({ to: '/chat', search: {}, hash: `c=${id}` });

  return (
    <div className="cf-page">
      <PageHead
        title="Overview"
        lead={
          !state.ready && !live.length
            ? 'Opening your chats…'
            : unread.length
              ? `${unread.length} ${unread.length === 1 ? 'chat has' : 'chats have'} something new.`
              : 'You are up to date.'
        }
        actions={
          <>
            <button type="button" className="rw-btn" onClick={openPalette}>
              <Icon name="search" size={16} />
              Go to…
            </button>
            <Link to="/chat" hash="new" className="rw-btn rw-btn--primary">
              <Icon name="pencil" size={16} />
              New chat
            </Link>
          </>
        }
      />

      <div className="cf-over">
        <div className="cf-over__col">
          <Card flush title={unread.length ? 'Unread' : 'Recent chats'} actions={<Link to="/chat" className="rw-btn rw-btn--sm">All chats</Link>}>
            {chats.length ? (
              <ul className="cf-rows">
                {chats.map((c) => (
                  <Row key={c.id} c={c} state={state} active={false} label={conversationName(state, c, contacts)} onSelect={openChat} />
                ))}
              </ul>
            ) : (
              <p className="cf-over__none">{state.ready ? 'No chats yet. Start one with New chat.' : 'Opening your chats…'}</p>
            )}
          </Card>

          {waiting.length > 0 && (
            <Card flush title="Waiting to be sent" description="These go out from this browser at their time.">
              <ul className="cf-rows">
                {waiting.map((s) => {
                  const c = state.conversations.find((x) => x.id === s.conversationId);
                  if (!c) return null;
                  return (
                    <li key={s.id}>
                      <button type="button" className="cf-row" onClick={() => openChat(c.id)}>
                        <span className="cf-row__avatar">
                          <ConversationMark c={c} state={state} size={44} presence={false} />
                        </span>
                        <span className="cf-row__main">
                          <span className="cf-row__top">
                            <span className="cf-row__title">{conversationName(state, c, contacts)}</span>
                            <span className="cf-row__time">{when(s.at)}</span>
                          </span>
                          <span className="cf-row__sub">{plainText(s.text).replace(/\s+/g, ' ')}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </div>

        <div className="cf-over__col">
          <SetUp me={me} state={state} />
          <Card flush title="Vault" actions={<Link to="/" className="rw-btn rw-btn--sm">Add an export</Link>}>
            {!vault ? (
              <div className="cf-over__none">
                <Loading />
              </div>
            ) : vault.length ? (
              <ul className="cf-rows">
                {vault.slice(0, MAX_VAULT).map((v) => (
                  <li key={v.id}>
                    <Link to="/chat" search={{ list: 'vault' }} hash={`v=${v.id}`} className="cf-row">
                      <span className="cf-row__avatar">
                        <span className="cf-tile cf-tile--vault" aria-hidden="true">
                          <Icon name="lock" size={18} />
                        </span>
                      </span>
                      <span className="cf-row__main">
                        <span className="cf-row__top">
                          <span className="cf-row__title">{v.label || 'Saved chat'}</span>
                          <span className="cf-row__time">{shortTime(v.createdAt)}</span>
                        </span>
                        <span className="cf-row__sub">
                          {v.messageCount} {v.messageCount === 1 ? 'message' : 'messages'}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cf-over__none">Nothing saved. Open an export from another app and keep an encrypted copy here.</p>
            )}
          </Card>
        </div>
      </div>

      <Card title="Your access" description={`Role ${me.role}. The server checks these on every request.`}>
        <div className="cf-perms">
          {me.permissions.length ? (
            me.permissions.map((p) => (
              <span key={p} className={ui.pill}>
                {p}
              </span>
            ))
          ) : (
            <span className="cf-muted">No permissions.</span>
          )}
        </div>
      </Card>
    </div>
  );
}

function when(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
}

/** What is worth setting up once. Gone when everything on it is done. */
function SetUp({ me, state }: { me: Me; state: ChatState }): ReactNode {
  const [passphrase, setPassphrase] = useState<boolean | null>(null);
  useEffect(() => {
    void vaultPassphraseEnabled()
      .then(setPassphrase)
      .catch(() => setPassphrase(null));
  }, []);
  // Wait for the answers instead of listing something as missing that is not.
  if (passphrase === null || !state.ready) return null;
  const steps: Array<{ label: string; detail: string; hash: string; done: boolean }> = [
    { label: 'Pick a username', detail: 'So people can find you without your email.', hash: 'profile', done: !!me.username },
    { label: 'Turn on notifications', detail: 'For this browser.', hash: 'chat', done: notificationsPref() },
    { label: 'Set a Vault passphrase', detail: 'It opens your saved chats on any device.', hash: 'vault', done: passphrase },
  ];
  if (steps.every((s) => s.done)) return null;
  return (
    <Card flush title="Finish setting up">
      <ul className="cf-steps">
        {steps.map((s) => (
          <li key={s.hash}>
            {s.done ? (
              <div className="is-done">
                <Icon name="checkCircle" size={20} />
                <span>{s.label}</span>
              </div>
            ) : (
              <Link to="/settings" hash={s.hash}>
                <span>
                  {s.label}
                  <small>{s.detail}</small>
                </span>
                <Icon name="chevronRight" size={16} />
              </Link>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
