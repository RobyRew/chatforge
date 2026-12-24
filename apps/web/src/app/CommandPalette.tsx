import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ADMIN_SECTIONS } from '../features/admin/registry';
import { badgeCount, shortTime, sortConversations } from '../features/chat/ConversationList';
import { ConversationMark } from '../features/chat/ConversationMark';
import { conversationName } from '../features/chat/names';
import { useChat } from '../features/chat/useChat';
import { SETTINGS_SECTIONS } from '../features/settings/registry';
import { signIn } from '../lib/authClient';
import { chatClient } from '../lib/chatClient';
import { fold, searchMessages } from '../lib/chatSearch';
import { useContacts } from '../lib/contacts';
import { useMe } from '../lib/useMe';
import { Icon, type IconName } from '../ui/Icon';

interface Command {
  id: string;
  group: 'Chats' | 'Messages' | 'Actions' | 'Go to';
  label: string;
  /** Extra words that find it. */
  words?: string;
  detail?: ReactNode;
  mark: ReactNode;
  run: () => void;
}

const MAX_CHATS = 6;
const MAX_MESSAGES = 6;

function glyph(icon: IconName): ReactNode {
  return (
    <span className="cf-cmd__glyph">
      <Icon name={icon} size={18} />
    </span>
  );
}

/**
 * ⌘K: one field that opens a chat, finds a message, goes to a page or a settings section, or runs an action. Message
 * search runs over this device's decrypted copy, as the list's search does; nothing typed here leaves the browser.
 */
export function CommandPalette({ onClose, onShortcuts }: { onClose: () => void; onShortcuts: () => void }): ReactNode {
  const { me } = useMe();
  const state = useChat(me);
  const { contacts } = useContacts();
  const navigate = useNavigate();
  const ref = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const closed = (): void => {
      if (!dialog.open) closeRef.current();
    };
    dialog.addEventListener('close', closed);
    return () => {
      dialog.removeEventListener('close', closed);
      if (dialog.open) dialog.close();
    };
  }, []);

  const pages = useMemo<Command[]>(() => {
    const go = (label: string, icon: IconName, run: () => void, words = ''): Command => ({ id: `go-${label}`, group: 'Go to', label, words, mark: glyph(icon), run });
    if (!me) return [go('Convert', 'swap', () => void navigate({ to: '/' })), go('Sign in', 'contact', () => signIn())];
    return [
      go('Contacts', 'contact', () => void navigate({ to: '/chat', search: { list: 'contacts' } }), 'people'),
      go('Vault', 'lock', () => void navigate({ to: '/chat', search: { list: 'vault' } }), 'saved exports'),
      go('Convert', 'swap', () => void navigate({ to: '/' }), 'import export telegram whatsapp instagram'),
      go('Overview', 'grid', () => void navigate({ to: '/dashboard' }), 'dashboard home'),
      ...SETTINGS_SECTIONS.map((s) => go(`Settings: ${s.label}`, s.icon, () => void navigate({ to: '/settings', hash: s.id }), s.description)),
      ...(ADMIN_SECTIONS.some((s) => me.permissions.includes(s.permission)) ? [go('Admin', 'shield', () => void navigate({ to: '/admin' }), 'users roles flags audit reports')] : []),
    ];
  }, [me, navigate]);

  const actions = useMemo<Command[]>(() => {
    const act = (label: string, icon: IconName, run: () => void, words = ''): Command => ({ id: `do-${label}`, group: 'Actions', label, words, mark: glyph(icon), run });
    const theme = (value: 'light' | 'dark' | 'system'): void => {
      // The theme runtime listens for clicks on elements that carry the choice (see lib/theme.ts).
      const b = document.createElement('button');
      b.dataset['rwThemeSet'] = value;
      b.hidden = true;
      document.body.append(b);
      b.click();
      b.remove();
    };
    const themes = [act('Use the light theme', 'sun', () => theme('light'), 'appearance'), act('Use the dark theme', 'moon', () => theme('dark'), 'appearance'), act('Match the system theme', 'monitor', () => theme('system'), 'appearance auto')];
    if (!me) return themes;
    return [
      act('New chat', 'pencil', () => void navigate({ to: '/chat', hash: 'new' }), 'conversation group channel message start'),
      act('Saved messages', 'bookmark', () => void chatClient.openSaved().then((id) => navigate({ to: '/chat', hash: `c=${id}` })).catch((e: unknown) => chatClient.showError(String(e))), 'notes to myself'),
      act('Keyboard shortcuts', 'keyboard', onShortcuts, 'keys help'),
      ...themes,
    ];
  }, [me, navigate, onShortcuts]);

  const results = useMemo<Command[]>(() => {
    const q = fold(query.trim());
    const chats = (me ? sortConversations(state) : []).filter((c) => c.kind !== 'story' && (!q || fold(conversationName(state, c, contacts)).includes(q)));
    const chatCommands: Command[] = chats.slice(0, q ? MAX_CHATS + 4 : MAX_CHATS).map((c) => {
      const unread = badgeCount(state, c);
      return {
        id: `chat-${c.id}`,
        group: 'Chats',
        label: conversationName(state, c, contacts),
        detail: unread ? <span className="cf-badge">{unread > 99 ? '99+' : unread}</span> : c.settings?.archived ? 'Archived' : null,
        mark: (
          <span className="cf-cmd__mark">
            <ConversationMark c={c} state={state} size={28} presence={false} />
          </span>
        ),
        run: () => void navigate({ to: '/chat', hash: `c=${c.id}` }),
      };
    });
    const matches = (c: Command): boolean => fold(`${c.label} ${c.words ?? ''}`).includes(q);
    if (!q) return [...chatCommands, ...actions.slice(0, 3)];
    const hits: Command[] =
      me && q.length >= 2
        ? searchMessages(Object.values(state.messages).flat(), query, MAX_MESSAGES).flatMap((h) => {
            const c = state.conversations.find((x) => x.id === h.conversationId);
            if (!c || h.seq === null) return [];
            return [
              {
                id: `msg-${h.conversationId}-${h.id}`,
                group: 'Messages' as const,
                label: conversationName(state, c, contacts),
                detail: shortTime(h.ts),
                mark: (
                  <span className="cf-cmd__mark">
                    <ConversationMark c={c} state={state} size={28} presence={false} />
                  </span>
                ),
                words: h.snippet,
                run: () => void navigate({ to: '/chat', hash: `c=${c.id}&m=${h.seq}` }),
              },
            ];
          })
        : [];
    return [...chatCommands, ...actions.filter(matches), ...pages.filter(matches), ...hits];
  }, [query, me, state, contacts, actions, pages, navigate]);

  useEffect(() => setAt(0), [query]);
  const current = Math.min(at, Math.max(0, results.length - 1));
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current, results]);

  const choose = (c: Command | undefined): void => {
    if (!c) return;
    ref.current?.close();
    c.run();
  };
  const onKey = (e: KeyboardEvent): void => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step && results.length) {
      e.preventDefault();
      setAt((current + step + results.length) % results.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(results[current]);
    }
  };

  let group = '';
  return (
    <dialog ref={ref} className="cf-cmd" aria-label="Go to" onClick={(e) => e.target === e.currentTarget && ref.current?.close()}>
      <div className="cf-cmd__box" onKeyDown={onKey}>
        <div className="cf-cmd__field">
          <Icon name="search" size={19} />
          <input
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="cf-cmd-list"
            aria-activedescendant={results[current] ? `cmd-${results[current].id}` : undefined}
            aria-label="Go to a chat, a page or an action"
            placeholder={me ? 'Go to a chat, a message, a page…' : 'Go to…'}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>Esc</kbd>
        </div>
        <div ref={list} id="cf-cmd-list" className="cf-cmd__list" role="listbox" aria-label="Results">
          {results.map((c, i) => {
            const head = c.group !== group ? (group = c.group) : null;
            return (
              <div key={c.id} role="presentation">
                {head && (
                  <p className="cf-cmd__head" role="presentation">
                    {head === 'Chats' && !query.trim() ? 'Recent chats' : head}
                  </p>
                )}
                <div id={`cmd-${c.id}`} role="option" aria-selected={i === current} className="cf-cmd__row" onMouseMove={() => i !== current && setAt(i)} onClick={() => choose(c)}>
                  {c.mark}
                  <span className="cf-cmd__label">
                    {c.label}
                    {c.group === 'Messages' && <small>{c.words}</small>}
                  </span>
                  {c.detail && <span className="cf-cmd__detail">{c.detail}</span>}
                </div>
              </div>
            );
          })}
          {!results.length && <p className="cf-cmd__none">Nothing matches “{query.trim()}”.</p>}
        </div>
      </div>
    </dialog>
  );
}
