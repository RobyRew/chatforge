import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, type Me, type VaultItem } from '../../lib/api';
import { signIn } from '../../lib/authClient';
import { chatClient, isMuted } from '../../lib/chatClient';
import { useContacts } from '../../lib/contacts';
import { useMe } from '../../lib/useMe';
import { Banner, IconButton, Loading, Notice, Segmented } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { ContactsSection } from './ContactsSection';
import { badgeCount, ConversationList, folderRows, type ListFilter, type ListView } from './ConversationList';
import { FoldersSheet } from './Folders';
import { LinkDeviceScreen } from './LinkDevice';
import { StoriesBar, StoryComposer, StoryViewer } from './Stories';
import { NewChat } from './NewChat';
import { StarredSheet } from './StarredSheet';
import { Thread } from './Thread';
import { useChat } from './useChat';
import { VaultSection } from './VaultSection';
import { VaultView } from './VaultView';

type Tab = 'chats' | 'contacts' | 'vault';

export function ChatPage(): ReactNode {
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
          icon="message"
          title="End-to-end encrypted chat"
          actions={
            <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => signIn()}>
              Sign in or create an account
            </button>
          }
        >
          Messages, files and group chats are encrypted on your device with MLS before they reach the server, which
          only ever stores ciphertext.
        </Notice>
      </div>
    );
  }
  return <ChatApp me={me} />;
}

/**
 * The chat app frame, laid out like chat-converter's: a list pane (Chats · Contacts · Vault) beside the open
 * conversation. Container queries on `.cf-chat-host` decide the layout from the frame's own width: below 760 px
 * one pane at a time (`data-focus`), with a back button in the conversation.
 */
function ChatApp({ me }: { me: Me }): ReactNode {
  const state = useChat(me);
  const { contacts } = useContacts();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeVaultId, setActiveVaultId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('chats');
  const [focus, setFocus] = useState<'list' | 'thread'>('list');
  const [creating, setCreating] = useState(false);
  const [vaultItems, setVaultItems] = useState<VaultItem[] | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ListFilter>('all');
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [storyAt, setStoryAt] = useState<number | null>(null);
  const [composingStory, setComposingStory] = useState(false);
  const contactIds = useMemo(() => new Set(contacts.map((c) => c.id)), [contacts]);
  // A deleted folder's tab falls back to All.
  useEffect(() => {
    if (filter.startsWith('f:') && !state.folders.some((f) => `f:${f.id}` === filter)) setFilter('all');
  }, [filter, state.folders]);
  const [view, setView] = useState<ListView>('main');
  const [starredOpen, setStarredOpen] = useState(false);
  /** A message to show once its conversation is open (from search or the starred list); `n` re-triggers it. */
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const active = state.conversations.find((c) => c.id === activeId) ?? null;

  // The tab title carries the unread total, as messaging apps do; muted, archived chats and requests are left out.
  const totalUnread = state.conversations.reduce((n, c) => (isMuted(c) || c.settings?.archived || c.settings?.accepted === false ? n : n + badgeCount(state, c)), 0);
  useEffect(() => {
    const base = 'ChatForge';
    document.title = totalUnread ? `(${totalUnread > 99 ? '99+' : totalUnread}) ${base}` : base;
    // The installed app's icon badge, where the browser supports it.
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    void (totalUnread ? nav.setAppBadge?.(totalUnread) : nav.clearAppBadge?.())?.catch(() => undefined);
    return () => {
      document.title = base;
    };
  }, [totalUnread]);

  useEffect(() => {
    void api.vault
      .list()
      .then(setVaultItems)
      .catch(() => setVaultItems([]));
  }, []);

  useEffect(() => {
    if (!activeId && !activeVaultId && state.conversations[0]) setActiveId(state.conversations[0].id);
  }, [state.conversations, activeId, activeVaultId]);

  const openConversation = (id: string): void => {
    setActiveVaultId(null);
    setActiveId(id);
    setTab('chats');
    setFocus('thread');
  };
  const openAt = (id: string, seq: number): void => {
    openConversation(id);
    setJump((j) => ({ seq, n: (j?.n ?? 0) + 1 }));
  };
  const openVault = (id: string): void => {
    setActiveId(null);
    setActiveVaultId(id);
    setFocus('thread');
  };
  const back = (): void => setFocus('list');

  if (state.device && !state.device.approved) return <LinkDeviceScreen state={state} />;
  return (
    <div className="cf-chat-host">
      <div className="cf-chat" data-focus={focus}>
        <aside className="cf-pane cf-pane--list" aria-label="Conversations">
          <header className="cf-pane__head">
            <div className="cf-pane__titles">
              <h1 className="cf-pane__title">Chat</h1>
              <p className="cf-pane__sub">
                <span className={`cf-live${state.ready && !state.error ? ' is-on' : ''}`} aria-hidden="true" />
                {state.ready ? 'End-to-end encrypted' : 'Connecting…'}
              </p>
            </div>
            <div className="cf-pane__headactions">
              <IconButton
                icon="bookmark"
                label="Saved messages"
                onClick={() =>
                  void chatClient
                    .openSaved()
                    .then(openConversation)
                    .catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)))
                }
              />
              <IconButton icon="star" label="Starred messages" onClick={() => setStarredOpen(true)} />
              <IconButton icon="pencil" label="New conversation" onClick={() => setCreating(true)} />
            </div>
          </header>
          <div className="cf-pane__tabs">
            <Segmented<Tab>
              role="tab"
              label="Lists"
              value={tab}
              onChange={setTab}
              options={[
                { value: 'chats', label: 'Chats', count: state.conversations.length },
                { value: 'contacts', label: 'Contacts', count: contacts.length },
                { value: 'vault', label: 'Vault', count: vaultItems?.length },
              ]}
            />
          </div>
          {tab === 'chats' && state.conversations.length > 0 && (
            <div className="cf-pane__search" role="search">
              <Icon name="search" size={15} />
              <input
                type="search"
                className="cf-pane__searchfield"
                placeholder="Search chats and messages"
                aria-label="Search chats and messages"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
              />
            </div>
          )}
          {tab === 'chats' && !query && view === 'main' && <StoriesBar state={state} myName={me.name || me.email} onOpen={setStoryAt} onCompose={() => setComposingStory(true)} />}
          {tab === 'chats' && state.conversations.length > 0 && !query && view === 'main' && (
            <div className="cf-chips" role="group" aria-label="Show">
              {(
                [
                  ['all', 'All'],
                  ['unread', 'Unread'],
                  ['personal', 'Personal'],
                  ['groups', 'Groups'],
                ] as Array<[ListFilter, string]>
              ).map(([value, label]) => (
                <button key={value} type="button" className={`cf-chip${filter === value ? ' is-on' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
                  {label}
                </button>
              ))}
              {state.folders.map((f) => {
                const value: ListFilter = `f:${f.id}`;
                const unread = folderRows(state, f, contactIds).reduce((n, c) => (isMuted(c) ? n : n + badgeCount(state, c)), 0);
                return (
                  <button key={f.id} type="button" className={`cf-chip${filter === value ? ' is-on' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
                    {f.emoji ? <span aria-hidden="true">{f.emoji}</span> : null}
                    {f.name}
                    {unread > 0 && <span className="cf-chip__count">{unread > 99 ? '99+' : unread}</span>}
                  </button>
                );
              })}
              <button type="button" className="cf-chip cf-chip--icon" aria-label="Chat folders" title="Chat folders" onClick={() => setFoldersOpen(true)}>
                <Icon name={state.folders.length ? 'sliders' : 'folder'} size={14} />
                {state.folders.length ? null : 'Folders'}
              </button>
            </div>
          )}
          {state.error && (
            <div className="cf-pane__note">
              <Banner tone="error">{state.error}</Banner>
            </div>
          )}
          <div className="cf-pane__scroll">
            {tab === 'chats' && (
              <ConversationList
                state={state}
                activeId={activeId}
                query={query}
                filter={filter}
                view={view}
                onView={setView}
                onSelect={openConversation}
                onOpenHit={(h) => (h.seq !== null ? openAt(h.conversationId, h.seq) : openConversation(h.conversationId))}
                onNew={() => setCreating(true)}
              />
            )}
            {tab === 'contacts' && <ContactsSection state={state} onOpen={openConversation} />}
            {tab === 'vault' && <VaultSection items={vaultItems} activeId={activeVaultId} onOpen={openVault} />}
          </div>
        </aside>

        <section className="cf-pane cf-pane--thread" aria-label="Conversation">
          {activeVaultId ? (
            <VaultView id={activeVaultId} conversations={state.conversations} onChanged={() => undefined} onBack={back} />
          ) : active ? (
            <Thread
              conversation={active}
              state={state}
              myId={me.id}
              onBack={back}
              jump={jump}
              onOpenChat={(handle) =>
                void chatClient
                  .newChat(handle)
                  .then((id) => id && openConversation(id))
                  .catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)))
              }
            />
          ) : (
            <div className="cf-empty">
              <span className="cf-tile cf-tile--lg" aria-hidden="true">
                <Icon name="message" size={22} />
              </span>
              <p className="cf-empty__title">No conversation open</p>
              <p className="cf-empty__text">Choose one from the list, or start a new one.</p>
              <button type="button" className="rw-btn rw-btn--primary" onClick={() => setCreating(true)}>
                <Icon name="pencil" size={16} />
                New conversation
              </button>
            </div>
          )}
        </section>
      </div>

      {starredOpen && <StarredSheet state={state} onOpen={openAt} onClose={() => setStarredOpen(false)} />}
      {foldersOpen && <FoldersSheet state={state} onClose={() => setFoldersOpen(false)} />}
      {storyAt !== null && <StoryViewer state={state} start={storyAt} onClose={() => setStoryAt(null)} onOpenChat={openConversation} />}
      {composingStory && <StoryComposer state={state} onClose={() => setComposingStory(false)} />}

      {creating && (
        <NewChat
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            openConversation(id);
          }}
        />
      )}
    </div>
  );
}
