import { Link, useNavigate, useRouter, useRouterState, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { MOD, openPalette } from '../../app/Shortcuts';
import { api, type Me, type VaultItem } from '../../lib/api';
import { readLayout, writeLayout } from '../../lib/appearance';
import { signIn } from '../../lib/authClient';
import { chatClient, isMuted } from '../../lib/chatClient';
import { useContacts } from '../../lib/contacts';
import { useMe } from '../../lib/useMe';
import { Banner, IconButton, Notice } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { ContactsSection } from './ContactsSection';
import { badgeCount, ConversationList, folderRows, sortConversations, totalUnread, type ListFilter, type ListView } from './ConversationList';
import { FoldersSheet } from './Folders';
import { LinkDeviceScreen } from './LinkDevice';
import { NewChat } from './NewChat';
import { StarredSheet } from './StarredSheet';
import { StoriesBar, StoryComposer, StoryViewer } from './Stories';
import { Thread } from './Thread';
import { useChat } from './useChat';
import { VaultSection } from './VaultSection';
import { VaultView } from './VaultView';

type List = 'chats' | 'contacts' | 'vault';
const LIST_TITLE: Record<List, string> = { chats: 'Chats', contacts: 'Contacts', vault: 'Vault' };
const LIST_MIN = 264;
const LIST_MAX = 460;
const LIST_DEFAULT = 336;

export function ChatPage(): ReactNode {
  const { me, loading } = useMe();

  if (loading) return <ChatSkeleton />;
  if (!me) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice
          icon="message"
          title="Chat that only the two of you can read"
          actions={
            <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => signIn()}>
              Sign in or create an account
            </button>
          }
        >
          Messages, files and calls are encrypted on your device before they leave it. The server passes them on and
          cannot open them.
        </Notice>
      </div>
    );
  }
  return <ChatApp me={me} />;
}

/** The shape of the page while the session is read, so nothing jumps when it arrives. */
function ChatSkeleton(): ReactNode {
  return (
    <div className="cf-chat-host" role="status" aria-label="Loading">
      <div className="cf-chat" data-focus="list">
        <div className="cf-pane cf-pane--list cf-skel">
          <span className="cf-skel__title" />
          <span className="cf-skel__field" />
          {Array.from({ length: 9 }, (_, i) => (
            <span key={i} className="cf-skel__row">
              <i />
              <b>
                <em style={{ width: `${40 + ((i * 17) % 35)}%` }} />
                <em style={{ width: `${55 + ((i * 23) % 40)}%` }} />
              </b>
            </span>
          ))}
        </div>
        <div className="cf-pane cf-pane--thread" />
      </div>
    </div>
  );
}

/** What the address says is open: `#c=<conversation>` (with `&m=<seq>` to jump to), `#v=<vault item>` or `#new`. */
function readHash(hash: string): { chat: string | null; at: number | null; vault: string | null; creating: boolean } {
  if (hash === 'new') return { chat: null, at: null, vault: null, creating: true };
  const p = new URLSearchParams(hash);
  const at = Number(p.get('m'));
  return { chat: p.get('c'), at: p.has('m') && Number.isInteger(at) ? at : null, vault: p.get('v'), creating: false };
}

/**
 * The chat page: a list (chats, contacts or the Vault, chosen in the rail) beside the open conversation. Container
 * queries on `.cf-chat-host` decide the layout from the page's own width: below 680 px one pane at a time
 * (`data-focus`), with a back button in the conversation.
 *
 * What is open lives in the address: the browser's Back returns to the list on a phone, a reload keeps the chat, and
 * the command palette opens chats from any page. With nothing in the address no chat is opened: picking the newest
 * one by itself marked it as read before anyone had looked at it.
 */
function ChatApp({ me }: { me: Me }): ReactNode {
  const state = useChat(me);
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ from: '/chat' });
  const hash = useRouterState({ select: (s) => s.location.hash });
  const open = useMemo(() => readHash(hash), [hash]);
  const { contacts } = useContacts();
  const list: List = search.list ?? 'chats';
  const [vaultItems, setVaultItems] = useState<VaultItem[] | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ListFilter>('all');
  const [view, setView] = useState<ListView>('main');
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [storyAt, setStoryAt] = useState<number | null>(null);
  const [composingStory, setComposingStory] = useState(false);
  const [starredOpen, setStarredOpen] = useState(false);
  const [listWidth, setListWidth] = useState<number>(() => readLayout<number>('list', LIST_DEFAULT));
  const contactIds = useMemo(() => new Set(contacts.map((c) => c.id)), [contacts]);
  /** Set once a conversation was opened from the list here, so the back button can step back instead of adding a page. */
  const cameFromList = useRef(false);
  /** A message to show once its conversation is open (from search or the starred list); `n` re-triggers it. */
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const active = open.chat ? (state.conversations.find((c) => c.id === open.chat) ?? null) : null;
  const focus = open.chat || open.vault ? 'thread' : 'list';

  // A deleted folder's tab falls back to All.
  useEffect(() => {
    if (filter.startsWith('f:') && !state.folders.some((f) => `f:${f.id}` === filter)) setFilter('all');
  }, [filter, state.folders]);
  useEffect(() => {
    if (open.at !== null) setJump((j) => ({ seq: open.at!, n: (j?.n ?? 0) + 1 }));
  }, [open]);

  // The tab title carries the unread total, as messaging apps do.
  const unread = totalUnread(state);
  useEffect(() => {
    const base = 'ChatForge';
    document.title = unread ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
    // The installed app's icon badge, where the browser supports it.
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    void (unread ? nav.setAppBadge?.(unread) : nav.clearAppBadge?.())?.catch(() => undefined);
    return () => {
      document.title = base;
    };
  }, [unread]);

  useEffect(() => {
    void api.vault
      .list()
      .then(setVaultItems)
      .catch(() => setVaultItems([]));
  }, []);

  const go = useCallback(
    (nextHash: string, nextList: List) => {
      cameFromList.current = true;
      void navigate({ to: '/chat', search: nextList === 'chats' ? {} : { list: nextList }, hash: nextHash });
    },
    [navigate],
  );
  const openConversation = useCallback((id: string): void => go(`c=${id}`, 'chats'), [go]);
  const openAt = (id: string, seq: number): void => {
    if (id === open.chat) setJump((j) => ({ seq, n: (j?.n ?? 0) + 1 }));
    else go(`c=${id}&m=${seq}`, 'chats');
  };
  const back = (): void => {
    if (cameFromList.current) {
      cameFromList.current = false;
      router.history.back();
    } else void navigate({ to: '/chat', search, hash: '', replace: true });
  };
  const closeNew = (): void => void navigate({ to: '/chat', search, hash: '', replace: true });
  const startNew = (): void => void navigate({ to: '/chat', search, hash: 'new' });

  // ⌥↑ and ⌥↓ step through the chats in the order the list shows them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || document.querySelector('dialog[open]')) return;
      const order = sortConversations(chatClient.getState()).filter((c) => !c.settings?.archived && c.settings?.accepted !== false);
      if (!order.length) return;
      e.preventDefault();
      const i = order.findIndex((c) => c.id === open.chat);
      const next = i === -1 ? order[0]! : order[(i + (e.key === 'ArrowDown' ? 1 : -1) + order.length) % order.length]!;
      void navigate({ to: '/chat', search: {}, hash: `c=${next.id}`, replace: open.chat !== null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, open.chat]);

  if (state.device && !state.device.approved) return <LinkDeviceScreen state={state} />;

  const showStories = list === 'chats' && !query && view === 'main';
  const showFilters = showStories && state.conversations.length > 0;
  return (
    <div className="cf-chat-host">
      <div className="cf-chat" data-focus={focus} style={{ '--list-w': `${listWidth}px` } as CSSProperties}>
        <aside className="cf-pane cf-pane--list" aria-label={LIST_TITLE[list]}>
          <header className="cf-pane__head">
            <h1 className="cf-pane__title">{LIST_TITLE[list]}</h1>
            {!state.ready && (
              <span className="cf-pane__sub" role="status">
                <span className="cf-spinner" aria-hidden="true" />
                {state.conversations.length ? 'Updating…' : 'Connecting…'}
              </span>
            )}
            {list === 'chats' && (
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
                <button type="button" className="cf-newbtn" aria-label="New chat" title="New chat" onClick={startNew}>
                  <Icon name="pencil" size={17} />
                </button>
              </div>
            )}
          </header>
          {list === 'chats' && state.conversations.length > 0 && (
            <div className="cf-pane__search" role="search">
              <Icon name="search" size={16} />
              <input
                type="search"
                className="cf-pane__searchfield"
                placeholder="Search"
                aria-label="Search chats and messages"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
              />
              {!query && (
                <button type="button" className="cf-pane__kbd" onClick={openPalette} aria-label="Go to anything" title="Go to a chat, a page or an action">
                  <kbd>{MOD}</kbd>
                  <kbd>K</kbd>
                </button>
              )}
            </div>
          )}
          {state.error && (
            <div className="cf-pane__note">
              <Banner tone="error">{state.error}</Banner>
            </div>
          )}
          <div className="cf-pane__scroll">
            {showStories && <StoriesBar state={state} myName={me.name || me.email} onOpen={setStoryAt} onCompose={() => setComposingStory(true)} />}
            {showFilters && (
              <div className="cf-filters" role="group" aria-label="Show">
                {(
                  [
                    ['all', 'All'],
                    ['unread', 'Unread'],
                    ['personal', 'People'],
                    ['groups', 'Groups'],
                  ] as Array<[ListFilter, string]>
                ).map(([value, label]) => (
                  <button key={value} type="button" className="cf-filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                    {label}
                    {value === 'unread' && unread > 0 && <span className="cf-filter__count">{unread > 99 ? '99+' : unread}</span>}
                  </button>
                ))}
                {state.folders.map((f) => {
                  const value: ListFilter = `f:${f.id}`;
                  const n = folderRows(state, f, contactIds).reduce((sum, c) => (isMuted(c) ? sum : sum + badgeCount(state, c)), 0);
                  return (
                    <button key={f.id} type="button" className="cf-filter" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                      {f.emoji ? <span aria-hidden="true">{f.emoji}</span> : null}
                      {f.name}
                      {n > 0 && <span className="cf-filter__count">{n > 99 ? '99+' : n}</span>}
                    </button>
                  );
                })}
                <button type="button" className="cf-filter cf-filter--icon" aria-label="Chat folders" title="Chat folders" onClick={() => setFoldersOpen(true)}>
                  <Icon name="folder" size={16} />
                </button>
              </div>
            )}
            {list === 'chats' && (
              <ConversationList
                state={state}
                activeId={open.chat}
                query={query}
                filter={filter}
                view={view}
                onView={setView}
                onSelect={openConversation}
                onOpenHit={(h) => (h.seq !== null ? openAt(h.conversationId, h.seq) : openConversation(h.conversationId))}
                onNew={startNew}
              />
            )}
            {list === 'contacts' && <ContactsSection state={state} onOpen={openConversation} />}
            {list === 'vault' && <VaultSection items={vaultItems} activeId={open.vault} onOpen={(id) => go(`v=${id}`, 'vault')} />}
          </div>
          <ListHandle width={listWidth} onWidth={setListWidth} />
        </aside>

        <section className="cf-pane cf-pane--thread" aria-label="Conversation">
          {open.vault ? (
            <VaultView id={open.vault} conversations={state.conversations} onChanged={() => undefined} onBack={back} />
          ) : active ? (
            // One thread per chat: a new chat starts with its own scroll position, reply and unread line, read before
            // anything on screen is marked as read.
            <Thread
              key={active.id}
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
          ) : open.chat && state.ready ? (
            <div className="cf-empty">
              <p className="cf-empty__title">This chat is not on this device</p>
              <p className="cf-empty__text">It may have been deleted, or belong to another account.</p>
              <button type="button" className="rw-btn" onClick={closeNew}>
                Back to chats
              </button>
            </div>
          ) : (
            !open.chat && <Welcome list={list} hasChats={state.conversations.length > 0} onNew={startNew} />
          )}
        </section>
      </div>

      {starredOpen && <StarredSheet state={state} onOpen={openAt} onClose={() => setStarredOpen(false)} />}
      {foldersOpen && <FoldersSheet state={state} onClose={() => setFoldersOpen(false)} />}
      {storyAt !== null && <StoryViewer state={state} start={storyAt} onClose={() => setStoryAt(null)} onOpenChat={openConversation} />}
      {composingStory && <StoryComposer state={state} onClose={() => setComposingStory(false)} />}
      {open.creating && <NewChat onClose={closeNew} onCreated={(id) => void navigate({ to: '/chat', search: {}, hash: `c=${id}`, replace: true })} />}
    </div>
  );
}

/** The conversation pane with nothing open. */
function Welcome({ list, hasChats, onNew }: { list: List; hasChats: boolean; onNew: () => void }): ReactNode {
  if (list === 'vault') {
    return (
      <div className="cf-empty">
        <p className="cf-empty__title">Your saved chats open here</p>
        <p className="cf-empty__text">Exports from other apps, encrypted on this device before they are kept.</p>
        <div className="cf-empty__actions">
          <Link to="/" className="rw-btn rw-btn--primary">
            <Icon name="swap" size={16} />
            Open an export
          </Link>
        </div>
      </div>
    );
  }
  return (
    <div className="cf-empty">
      <p className="cf-empty__title">{!hasChats ? 'Start your first chat' : list === 'contacts' ? 'Pick someone to write to' : 'Pick a chat'}</p>
      <p className="cf-empty__text">
        {hasChats ? 'Nothing is marked as read until you open it.' : 'Find someone by their @username or email, or make a group. Only the people in it can read it.'}
      </p>
      <div className="cf-empty__actions">
        <button type="button" className="rw-btn rw-btn--primary" onClick={onNew}>
          <Icon name="pencil" size={16} />
          New chat
        </button>
        {hasChats && (
          <button type="button" className="rw-btn" onClick={openPalette}>
            Go to…
            <span className="cf-empty__kbd">
              <kbd>{MOD}</kbd>
              <kbd>K</kbd>
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

/** The edge between the list and the conversation: drag it, or focus it and use the arrow keys; double-click resets. */
function ListHandle({ width, onWidth }: { width: number; onWidth: (w: number) => void }): ReactNode {
  const set = (w: number, keep: boolean): void => {
    const next = Math.round(Math.max(LIST_MIN, Math.min(LIST_MAX, w)));
    onWidth(next);
    if (keep) writeLayout('list', next);
  };
  const onDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const from = e.clientX;
    el.setPointerCapture(e.pointerId);
    let last = width;
    const move = (ev: PointerEvent): void => {
      last = width + ev.clientX - from;
      set(last, false);
    };
    const up = (): void => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      set(last, true);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
    if (!step) return;
    e.preventDefault();
    set(width + step, true);
  };
  return (
    <div
      className="cf-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Width of the list"
      aria-valuemin={LIST_MIN}
      aria-valuemax={LIST_MAX}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onDown}
      onKeyDown={onKey}
      onDoubleClick={() => set(LIST_DEFAULT, true)}
    />
  );
}
