import { MAX_FOLDERS, type ChatFolder, type ConversationSummary } from '@chatforge/types';
import { useMemo, useState, type ReactNode } from 'react';
import { chatClient, inFolder, type ChatState } from '../../lib/chatClient';
import { fold } from '../../lib/chatSearch';
import { contactLabel, useContacts } from '../../lib/contacts';
import { conversationLabel } from '../../lib/displayPref';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';

function run(p: Promise<unknown>): void {
  p.catch((e: unknown) => chatClient.showError(e instanceof Error ? e.message : String(e)));
}

/** The label a chat has in pickers: the group's title, or the person as I saved them. */
export function useChatLabel(state: ChatState): (c: ConversationSummary) => string {
  const { contacts } = useContacts();
  return (c: ConversationSummary): string => {
    if (c.kind === 'self') return 'Saved messages';
    const base = c.peers[0];
    const peer = base ? { ...base, ...state.profiles[base.id] } : undefined;
    return c.kind !== 'group' && peer ? contactLabel(peer, contacts) : conversationLabel({ ...c, peers: peer ? [peer] : c.peers });
  };
}

/** Telegram's suggested folders, offered when there are none yet. */
const SUGGESTED: Array<Omit<ChatFolder, 'id'>> = [
  {
    name: 'Personal',
    emoji: '👤',
    include: [],
    exclude: [],
    contacts: true,
    nonContacts: true,
  },
  { name: 'Groups', emoji: '👥', include: [], exclude: [], groups: true },
  {
    name: 'Unread',
    emoji: '🔵',
    include: [],
    exclude: [],
    contacts: true,
    nonContacts: true,
    groups: true,
    channels: true,
    excludeRead: true,
  },
];

/** My folders: add, edit, reorder, delete. */
export function FoldersSheet({ state, onClose }: { state: ChatState; onClose: () => void }): ReactNode {
  const [editing, setEditing] = useState<ChatFolder | 'new' | null>(null);
  const folders = state.folders;
  const move = (i: number, d: -1 | 1): void => {
    const next = [...folders];
    const [f] = next.splice(i, 1);
    next.splice(i + d, 0, f!);
    run(chatClient.saveFolders(next));
  };

  if (editing) {
    return <FolderEditor state={state} folder={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />;
  }
  return (
    <Sheet label="Chat folders" title="Chat folders" onClose={onClose} width={420}>
      <div className="cf-form">
        <p className="cf-form__note">Folders sort your chats into tabs above the list. Only you see them; they follow you to every device you sign in on.</p>
        {folders.length > 0 && (
          <ul className="cf-folderlist">
            {folders.map((f, i) => (
              <li key={f.id}>
                <span className="cf-folderlist__emoji" aria-hidden="true">
                  {f.emoji || <Icon name="folder" size={16} />}
                </span>
                <button type="button" className="cf-folderlist__name" onClick={() => setEditing(f)}>
                  {f.name}
                </button>
                <button type="button" className="cf-iconbtn" aria-label={`Move ${f.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  <Icon name="chevronDown" size={16} className="cf-flip" />
                </button>
                <button type="button" className="cf-iconbtn" aria-label={`Move ${f.name} down`} disabled={i === folders.length - 1} onClick={() => move(i, 1)}>
                  <Icon name="chevronDown" size={16} />
                </button>
                <button
                  type="button"
                  className="cf-iconbtn"
                  aria-label={`Delete ${f.name}`}
                  onClick={() => {
                    if (window.confirm(`Delete the folder “${f.name}”? The chats in it stay where they are.`))
                      run(chatClient.saveFolders(folders.filter((x) => x.id !== f.id)));
                  }}
                >
                  <Icon name="trash" size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {!folders.length && (
          <div className="cf-optlist">
            <p className="cf-form__note">Suggested</p>
            {SUGGESTED.map((s) => (
              <button
                key={s.name}
                type="button"
                className="cf-optlist__row cf-optlist__row--start"
                onClick={() => run(chatClient.saveFolders([...folders, { ...s, id: crypto.randomUUID() }]))}
              >
                <span aria-hidden="true">{s.emoji}</span>
                <span>Add “{s.name}”</span>
              </button>
            ))}
          </div>
        )}
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Done
          </button>
          <button type="button" className="rw-btn rw-btn--primary" disabled={folders.length >= MAX_FOLDERS} onClick={() => setEditing('new')}>
            <Icon name="plusCircle" size={16} />
            New folder
          </button>
        </div>
      </div>
    </Sheet>
  );
}

const TYPES: Array<[keyof Pick<ChatFolder, 'contacts' | 'nonContacts' | 'groups' | 'channels'>, string]> = [
  ['contacts', 'People you saved'],
  ['nonContacts', 'Other people'],
  ['groups', 'Groups'],
  ['channels', 'Channels'],
];
const HIDES: Array<[keyof Pick<ChatFolder, 'excludeMuted' | 'excludeRead' | 'excludeArchived'>, string]> = [
  ['excludeMuted', 'Muted'],
  ['excludeRead', 'Read'],
  ['excludeArchived', 'Archived'],
];

/** One folder: its name, the chat types it takes in, what it hides, and chats always or never in it. */
export function FolderEditor({ state, folder, onClose }: { state: ChatState; folder: ChatFolder | null; onClose: () => void }): ReactNode {
  const [draft, setDraft] = useState<ChatFolder>(
    () =>
      folder ?? {
        id: crypto.randomUUID(),
        name: '',
        emoji: null,
        include: [],
        exclude: [],
      },
  );
  const [picking, setPicking] = useState<'include' | 'exclude' | null>(null);
  const [busy, setBusy] = useState(false);
  const label = useChatLabel(state);
  const byId = useMemo(() => new Map(state.conversations.map((c) => [c.id, c])), [state.conversations]);
  const set = (patch: Partial<ChatFolder>): void => setDraft((d) => ({ ...d, ...patch }));
  const anyRule = TYPES.some(([k]) => draft[k]) || draft.include.length > 0;

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      const list = state.folders.some((f) => f.id === draft.id) ? state.folders.map((f) => (f.id === draft.id ? draft : f)) : [...state.folders, draft];
      await chatClient.saveFolders(list.map((f) => (f.id === draft.id ? { ...f, name: f.name.trim(), emoji: f.emoji?.trim() || null } : f)));
      onClose();
    } catch (e) {
      chatClient.showError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  if (picking) {
    return (
      <ChatPicker
        state={state}
        title={picking === 'include' ? 'Always include' : 'Never include'}
        selected={draft[picking]}
        onDone={(ids) => {
          // A chat is in one list at most.
          const other = picking === 'include' ? 'exclude' : 'include';
          set({
            [picking]: ids,
            [other]: draft[other].filter((x) => !ids.includes(x)),
          } as Partial<ChatFolder>);
          setPicking(null);
        }}
        onClose={() => setPicking(null)}
      />
    );
  }

  const chips = (ids: string[], key: 'include' | 'exclude'): ReactNode =>
    ids.length ? (
      <ul className="cf-folderchats">
        {ids.map((id) => {
          const c = byId.get(id);
          return (
            <li key={id}>
              <span>{c ? label(c) : 'A chat you left'}</span>
              <button
                type="button"
                className="cf-iconbtn"
                aria-label="Remove"
                onClick={() =>
                  set({
                    [key]: ids.filter((x) => x !== id),
                  } as Partial<ChatFolder>)
                }
              >
                <Icon name="x" size={14} />
              </button>
            </li>
          );
        })}
      </ul>
    ) : null;

  return (
    <Sheet label={folder ? `Edit ${folder.name}` : 'New folder'} title={folder ? 'Edit folder' : 'New folder'} onClose={onClose} width={440}>
      <form
        className="cf-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.name.trim() && anyRule) void save();
        }}
      >
        <div className="cf-form__row">
          <label className="cf-form__field cf-form__field--emoji">
            <span>Icon</span>
            <input
              className="rw-field"
              maxLength={8}
              placeholder="📁"
              value={draft.emoji ?? ''}
              onChange={(e) => set({ emoji: e.target.value })}
              aria-label="Folder icon (an emoji)"
            />
          </label>
          <label className="cf-form__field cf-form__field--grow">
            <span>Name</span>
            <input className="rw-field" maxLength={24} required value={draft.name} onChange={(e) => set({ name: e.target.value })} data-autofocus />
          </label>
        </div>
        <fieldset className="cf-form__field">
          <legend>Chats it takes in</legend>
          {TYPES.map(([k, text]) => (
            <label key={k} className="cf-form__check">
              <input type="checkbox" checked={!!draft[k]} onChange={(e) => set({ [k]: e.target.checked })} />
              <span>{text}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="cf-form__field">
          <legend>Leave out</legend>
          <div className="cf-chips cf-chips--inline">
            {HIDES.map(([k, text]) => (
              <button key={k} type="button" className={`cf-chip${draft[k] ? ' is-on' : ''}`} aria-pressed={!!draft[k]} onClick={() => set({ [k]: !draft[k] })}>
                {text}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="cf-form__field">
          <span className="cf-form__label">Always include</span>
          {chips(draft.include, 'include')}
          <button type="button" className="rw-btn rw-btn--sm" onClick={() => setPicking('include')}>
            <Icon name="plusCircle" size={14} />
            Choose chats
          </button>
        </div>
        <div className="cf-form__field">
          <span className="cf-form__label">Never include</span>
          {chips(draft.exclude, 'exclude')}
          <button type="button" className="rw-btn rw-btn--sm" onClick={() => setPicking('exclude')}>
            <Icon name="minusCircle" size={14} />
            Choose chats
          </button>
        </div>
        {!anyRule && <p className="cf-form__note">Pick at least one kind of chat, or choose chats to include.</p>}
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="rw-btn rw-btn--primary" disabled={busy || !draft.name.trim() || !anyRule}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** Pick chats from the whole list (searchable), with checkboxes. */
function ChatPicker({
  state,
  title,
  selected,
  onDone,
  onClose,
}: {
  state: ChatState;
  title: string;
  selected: string[];
  onDone: (ids: string[]) => void;
  onClose: () => void;
}): ReactNode {
  const [ids, setIds] = useState<string[]>(selected);
  const [q, setQ] = useState('');
  const label = useChatLabel(state);
  const rows = state.conversations.filter((c) => c.settings?.accepted !== false).filter((c) => !q.trim() || fold(label(c)).includes(fold(q.trim())));
  return (
    <Sheet label={title} title={title} onClose={onClose} width={400}>
      <div className="cf-form">
        <input className="rw-field" placeholder="Search" aria-label="Search chats" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="cf-optlist cf-optlist--scroll">
          {rows.map((c) => (
            <label key={c.id} className={`cf-optlist__row${ids.includes(c.id) ? ' is-on' : ''}`}>
              <input
                type="checkbox"
                checked={ids.includes(c.id)}
                onChange={(e) => setIds((cur) => (e.target.checked ? [...cur, c.id] : cur.filter((x) => x !== c.id)))}
              />
              <span>{label(c)}</span>
            </label>
          ))}
          {!rows.length && <p className="cf-form__note">No chats match.</p>}
        </div>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="rw-btn rw-btn--primary" onClick={() => onDone(ids)}>
            Done
          </button>
        </div>
      </div>
    </Sheet>
  );
}

/** From a chat's menu: which of my folders it is in. */
export function FolderPickSheet({ state, conversation, onClose }: { state: ChatState; conversation: ConversationSummary; onClose: () => void }): ReactNode {
  const [creating, setCreating] = useState(false);
  const { contacts } = useContacts();
  const contactIds = useMemo(() => new Set(contacts.map((c) => c.id)), [contacts]);
  const label = useChatLabel(state);
  if (creating) {
    return (
      <FolderEditor
        state={state}
        folder={{
          id: crypto.randomUUID(),
          name: '',
          emoji: null,
          include: [conversation.id],
          exclude: [],
        }}
        onClose={() => setCreating(false)}
      />
    );
  }
  return (
    <Sheet label="Add to folder" title={`“${label(conversation)}” in folders`} onClose={onClose} width={360}>
      <div className="cf-form">
        <div className="cf-optlist">
          {state.folders.map((f) => {
            const on = inFolder(state, f, conversation, contactIds);
            return (
              <label key={f.id} className={`cf-optlist__row${on ? ' is-on' : ''}`}>
                <input type="checkbox" checked={on} onChange={(e) => run(chatClient.setInFolder(f.id, conversation.id, e.target.checked))} />
                <span>
                  {f.emoji ? `${f.emoji} ` : ''}
                  {f.name}
                </span>
              </label>
            );
          })}
          {!state.folders.length && <p className="cf-form__note">You have no folders yet.</p>}
        </div>
        <div className="cf-form__actions">
          <button type="button" className="rw-btn" onClick={() => setCreating(true)} disabled={state.folders.length >= MAX_FOLDERS}>
            <Icon name="plusCircle" size={16} />
            New folder
          </button>
          <button type="button" className="rw-btn rw-btn--primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Sheet>
  );
}
