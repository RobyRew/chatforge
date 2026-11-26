import { SLOW_MODE_OPTIONS, type ConversationSummary, type GroupRole } from '@chatforge/types';
import { useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { canManageGroup, chatClient, type ChatState } from '../../lib/chatClient';
import { contactLabel, useContacts } from '../../lib/contacts';
import { peerLabel } from '../../lib/displayPref';
import { slowLabel } from '../../lib/notices';
import { Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { ErrorText } from '../../ui/kit';
import { Menu, Sheet, type MenuEntry } from '../../ui/Sheet';
import { Avatar, GroupMark } from './Avatar';

const ROLE_LABEL: Record<GroupRole, string> = { owner: 'Owner', admin: 'Admin', member: '' };

/**
 * Everything about a group: its picture, name and description, members and their roles, invite link and join
 * requests, permissions, and leaving.
 *
 * Adding or removing someone is not just a database row — each relays an MLS commit that rotates the group secrets.
 * Removal in particular is what actually revokes access; the controls stay disabled until it completes.
 */
export function GroupPanel({ conversation, state, myId, onClose }: { conversation: ConversationSummary; state: ChatState; myId: string; onClose: () => void }): ReactNode {
  const { contacts } = useContacts();
  const g = conversation.group;
  const role = g?.myRole ?? 'member';
  const manage = canManageGroup(conversation);
  const isOwner = role === 'owner';
  const canEdit = manage || g?.onlyAdminsEdit === false;
  const noun = g?.broadcast ? 'channel' : 'group';
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(conversation.title ?? '');
  const [description, setDescription] = useState(g?.description ?? '');
  const [memberMenu, setMemberMenu] = useState<{ id: string; el: HTMLElement } | null>(null);
  const [handOver, setHandOver] = useState(false);
  const [copied, setCopied] = useState(false);
  const pictureInput = useRef<HTMLInputElement>(null);

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const people = conversation.peers.map((p) => ({ ...p, ...state.profiles[p.id] }));
  const roleOf = (id: string): GroupRole => (id === myId ? role : (g?.roles[id] ?? 'member'));
  const order: Record<GroupRole, number> = { owner: 0, admin: 1, member: 2 };
  const sorted = [...people].sort((a, b) => order[roleOf(a.id)] - order[roleOf(b.id)]);
  const link = g?.inviteCode ? `${location.origin}/join/${g.inviteCode}` : null;

  const memberEntries = (id: string): MenuEntry[] => {
    const r = roleOf(id);
    return [
      isOwner && r === 'member' && { label: 'Make admin', icon: 'shield', onSelect: () => void act(() => chatClient.setRole(conversation.id, id, 'admin')) },
      isOwner && r === 'admin' && { label: 'Remove as admin', icon: 'shield', onSelect: () => void act(() => chatClient.setRole(conversation.id, id, 'member')) },
      isOwner && {
        label: 'Make owner',
        icon: 'key',
        hint: 'You become an admin',
        onSelect: () => {
          if (window.confirm(`Make ${peerLabel(people.find((p) => p.id === id)!)} the owner? You become an admin.`)) void act(() => chatClient.transferOwnership(conversation.id, id));
        },
      },
      (isOwner || (role === 'admin' && r === 'member')) && 'separator',
      (isOwner || (role === 'admin' && r === 'member')) && {
        label: `Remove from ${noun}`,
        icon: 'minusCircle',
        danger: true,
        onSelect: () => void act(() => chatClient.removeGroupMember(conversation.id, id)),
      },
    ].filter(Boolean) as MenuEntry[];
  };

  return (
    <Sheet label={`${noun} info`} title={g?.broadcast ? 'Channel' : 'Group'} onClose={onClose} width={480}>
      <div className="cf-gpanel">
        <div className="cf-gpanel__head">
          <button
            type="button"
            className="cf-gpanel__pic"
            disabled={!canEdit || busy}
            onClick={() => pictureInput.current?.click()}
            title={canEdit ? 'Change the picture' : undefined}
            aria-label={canEdit ? 'Change the picture' : 'Group picture'}
          >
            <GroupMark size={72} image={g?.image} channel={g?.broadcast} />
            {canEdit && (
              <span className="cf-gpanel__picedit" aria-hidden="true">
                <Icon name="image" size={14} />
              </span>
            )}
          </button>
          <input
            ref={pictureInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void act(async () => chatClient.updateGroupInfo(conversation.id, { image: (await api.blobs.uploadAvatar(file)).url }));
            }}
          />
          {editing ? (
            <form
              className="cf-form cf-gpanel__edit"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  if (title.trim() !== (conversation.title ?? '')) await chatClient.updateGroupInfo(conversation.id, { title: title.trim() });
                  if ((description.trim() || null) !== (g?.description ?? null)) await chatClient.updateGroupInfo(conversation.id, { description: description.trim() || null });
                  setEditing(false);
                });
              }}
            >
              <input className="rw-field" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} aria-label="Name" data-autofocus />
              <textarea className="rw-field" rows={3} maxLength={500} value={description} placeholder="Description" onChange={(e) => setDescription(e.target.value)} aria-label="Description" />
              <div className="cf-form__actions">
                <button type="button" className="rw-btn" onClick={() => setEditing(false)}>
                  Cancel
                </button>
                <button type="submit" className="rw-btn rw-btn--primary" disabled={busy || !title.trim()}>
                  Save
                </button>
              </div>
            </form>
          ) : (
            <>
              <p className="cf-gpanel__title">
                {conversation.title || 'Untitled'}
                {canEdit && (
                  <button type="button" className="cf-iconbtn" aria-label="Edit name and description" onClick={() => setEditing(true)}>
                    <Icon name="pencil" size={15} />
                  </button>
                )}
              </p>
              {g?.description && <p className="cf-gpanel__desc">{g.description}</p>}
              <p className="cf-gpanel__sub">
                {conversation.peers.length + 1} {g?.broadcast ? 'subscribers' : 'members'}
                {ROLE_LABEL[role] ? ` · you are ${role === 'owner' ? 'the owner' : 'an admin'}` : ''}
              </p>
            </>
          )}
        </div>

        {manage && (
          <section className="cf-gpanel__section">
            <h3>Invite link</h3>
            {link ? (
              <div className="cf-invite">
                <code className="cf-invite__link">{link}</code>
                <div className="cf-invite__actions">
                  <button
                    type="button"
                    className="rw-btn rw-btn--sm"
                    onClick={() =>
                      void navigator.clipboard?.writeText(link).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      })
                    }
                  >
                    <Icon name="copy" size={14} />
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                  <button type="button" className="rw-btn rw-btn--sm" disabled={busy} onClick={() => void act(() => chatClient.createInvite(conversation.id))}>
                    <Icon name="refresh" size={14} />
                    New link
                  </button>
                  <button type="button" className="rw-btn rw-btn--sm rw-btn--danger" disabled={busy} onClick={() => void act(() => chatClient.revokeInvite(conversation.id))}>
                    Turn off
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="rw-btn rw-btn--sm" disabled={busy} onClick={() => void act(() => chatClient.createInvite(conversation.id))}>
                <Icon name="link" size={14} />
                Create an invite link
              </button>
            )}
            <div className="cf-form__switch">
              <span>
                Approve new members
                <small>{g?.joinApproval ? 'People who use the link wait for an admin.' : 'People who use the link are added as soon as an admin is online.'}</small>
              </span>
              <Switch label="Approve new members" checked={!!g?.joinApproval} disabled={busy} onChange={(v) => void act(() => chatClient.setGroupPermissions(conversation.id, { joinApproval: v }))} />
            </div>
          </section>
        )}

        {manage && (g?.joinRequests?.length ?? 0) > 0 && (
          <section className="cf-gpanel__section">
            <h3>Waiting to join</h3>
            <ul className="cf-members">
              {g!.joinRequests!.map((p) => (
                <li key={p.id} className="cf-member">
                  <Avatar image={p.image} label={peerLabel(p)} size={32} />
                  <span className="cf-member__name">{contactLabel(p, contacts)}</span>
                  <button type="button" className="rw-btn rw-btn--sm" disabled={busy} onClick={() => void act(() => chatClient.declineJoin(conversation.id, p.id))}>
                    Decline
                  </button>
                  <button type="button" className="rw-btn rw-btn--sm rw-btn--primary" disabled={busy} onClick={() => void act(() => chatClient.addRequested(conversation.id, p.id))}>
                    Add
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="cf-gpanel__section">
          <h3>{g?.broadcast ? 'Subscribers' : 'Members'}</h3>
          <ul className="cf-members">
            <li className="cf-member">
              <Avatar label="me" size={32} />
              <span className="cf-member__name">You</span>
              {ROLE_LABEL[role] && <span className="rw-badge rw-badge--accent">{ROLE_LABEL[role]}</span>}
            </li>
            {sorted.map((p) => {
              const r = roleOf(p.id);
              const entries = memberEntries(p.id);
              return (
                <li key={p.id} className="cf-member">
                  <Avatar image={p.image} label={peerLabel(p)} size={32} />
                  <span className="cf-member__name">{contactLabel(p, contacts)}</span>
                  {ROLE_LABEL[r] && <span className={`rw-badge${r === 'owner' ? ' rw-badge--accent' : ''}`}>{ROLE_LABEL[r]}</span>}
                  {entries.length > 0 && (
                    <button type="button" className="cf-iconbtn" aria-label={`Actions for ${peerLabel(p)}`} disabled={busy} onClick={(e) => setMemberMenu({ id: p.id, el: e.currentTarget })}>
                      <Icon name="more" size={16} />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {manage && (
            <form
              className="cf-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!handle.trim()) return;
                void act(async () => {
                  await chatClient.addGroupMember(conversation.id, handle);
                  setHandle('');
                });
              }}
            >
              <input className="rw-field" placeholder="Add someone: email or @username" aria-label="Add a member" value={handle} disabled={busy} onChange={(e) => setHandle(e.target.value)} />
              <button type="submit" className="rw-btn rw-btn--primary" disabled={busy || !handle.trim()}>
                <Icon name="userPlus" size={16} />
                Add
              </button>
            </form>
          )}
        </section>

        {manage && (
          <section className="cf-gpanel__section">
            <h3>Permissions</h3>
            {!g?.broadcast && (
              <div className="cf-form__switch">
                <span>
                  Only admins send messages
                  <small>Everyone else can still react and vote.</small>
                </span>
                <Switch label="Only admins send messages" checked={!!g?.onlyAdminsSend} disabled={busy} onChange={(v) => void act(() => chatClient.setGroupPermissions(conversation.id, { onlyAdminsSend: v }))} />
              </div>
            )}
            <div className="cf-form__switch">
              <span>Only admins edit the name, description and picture</span>
              <Switch label="Only admins edit the info" checked={g?.onlyAdminsEdit !== false} disabled={busy} onChange={(v) => void act(() => chatClient.setGroupPermissions(conversation.id, { onlyAdminsEdit: v }))} />
            </div>
            {!g?.broadcast && (
              <label className="cf-form__switch">
                <span>
                  Slow mode
                  <small>How long members wait between messages. Admins are not held to it.</small>
                </span>
                <select
                  className="rw-field cf-select"
                  value={g?.slowModeSec ?? ''}
                  disabled={busy}
                  onChange={(e) => {
                    const v = e.target.value ? Number(e.target.value) : null;
                    void act(() => chatClient.setGroupPermissions(conversation.id, { slowModeSec: v }));
                  }}
                >
                  <option value="">Off</option>
                  {SLOW_MODE_OPTIONS.map((sec) => (
                    <option key={sec} value={sec}>
                      {slowLabel(sec)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </section>
        )}

        <div className="cf-gpanel__foot">
          {isOwner ? (
            conversation.peers.length > 0 && (
              <button type="button" className="rw-btn rw-btn--danger" disabled={busy} onClick={() => setHandOver(true)}>
                <Icon name="logOut" size={16} />
                Hand over and leave
              </button>
            )
          ) : (
            <button
              type="button"
              className="rw-btn rw-btn--danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await chatClient.leaveGroup(conversation.id);
                  onClose();
                })
              }
            >
              <Icon name="logOut" size={16} />
              Leave {noun}
            </button>
          )}
        </div>

        <ErrorText>{error}</ErrorText>
        <p className="cf-fineprint">
          Adding or removing someone re-keys the {noun}. A removed member cannot read anything sent afterwards, but they keep whatever they already
          received — that is how forward secrecy works, not a gap.
        </p>
      </div>

      {memberMenu && (
        <Sheet label="Member actions" anchor={memberMenu.el} width={240} onClose={() => setMemberMenu(null)}>
          <Menu label="Member actions" entries={memberEntries(memberMenu.id)} onClose={() => setMemberMenu(null)} />
        </Sheet>
      )}

      {handOver && (
        <Sheet label="Hand over the group" title="Choose the new owner" onClose={() => setHandOver(false)} width={400}>
          <ul className="cf-pick__list">
            {sorted.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="cf-pick__row"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await chatClient.transferOwnership(conversation.id, p.id);
                      await chatClient.leaveGroup(conversation.id);
                      setHandOver(false);
                      onClose();
                    })
                  }
                >
                  <Avatar image={p.image} label={peerLabel(p)} size={32} />
                  <span className="cf-pick__label">{contactLabel(p, contacts)}</span>
                  {ROLE_LABEL[roleOf(p.id)] && <small className="cf-pick__hint">{ROLE_LABEL[roleOf(p.id)]}</small>}
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </Sheet>
  );
}
