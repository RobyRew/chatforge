import type { InvitePreview } from '@chatforge/types';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { signIn } from '../../lib/authClient';
import { chatClient } from '../../lib/chatClient';
import { useMe } from '../../lib/useMe';
import { Loading, Notice } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { GroupMark } from './Avatar';
import { useChat } from './useChat';

/**
 * Opening an invite link: what the group is, and a Join button. Joining puts me on the group's waiting list; an
 * admin's client adds me (MLS needs a member to do it), right away when the group does not ask for approval and an
 * admin is online. The group then appears in my chats.
 */
export function JoinPage(): ReactNode {
  const { code } = useParams({ from: '/join/$code' });
  const { me, loading } = useMe();
  const navigate = useNavigate();
  const state = useChat(me);
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'busy' | 'requested'>('idle');

  useEffect(() => {
    if (!me) return;
    api.chat
      .invitePreview(code)
      .then(setInvite)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [me, code]);

  // Once an admin's client added me, the group shows up in my list: go there.
  const joinedId = invite && state.conversations.some((c) => c.id === invite.conversationId) ? invite.conversationId : null;
  useEffect(() => {
    if (joinedId && status === 'requested') void navigate({ to: '/chat' });
  }, [joinedId, status, navigate]);

  if (loading) return <div className="cf-page"><Loading /></div>;
  if (!me) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice
          icon="users"
          title="You were invited to a group"
          actions={
            <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => signIn()}>
              Sign in to join
            </button>
          }
        >
          Sign in or create an account, then open this link again.
        </Notice>
      </div>
    );
  }
  if (error) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice icon="alert" title="Can't open this invite">
          {error}
        </Notice>
      </div>
    );
  }
  if (!invite) return <div className="cf-page"><Loading /></div>;

  const join = async (): Promise<void> => {
    setStatus('busy');
    try {
      const res = await chatClient.joinInvite(code);
      if (res.joined) void navigate({ to: '/chat' });
      else setStatus('requested');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('idle');
    }
  };

  return (
    <div className="cf-page cf-page--narrow">
      <div className="cf-joincard">
        <GroupMark size={84} image={invite.image} channel={invite.broadcast} />
        <h1 className="cf-joincard__title">{invite.title}</h1>
        {invite.description && <p className="cf-joincard__desc">{invite.description}</p>}
        <p className="cf-joincard__sub">
          {invite.broadcast ? 'Channel' : 'Group'} · {invite.memberCount} {invite.broadcast ? 'subscribers' : 'members'}
        </p>
        {invite.alreadyMember ? (
          <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => void navigate({ to: '/chat' })}>
            <Icon name="message" size={16} />
            Open chat
          </button>
        ) : status === 'requested' ? (
          <p className="cf-joincard__wait">
            <span className="cf-spinner" aria-hidden="true" />
            {invite.joinApproval ? 'Request sent. An admin will let you in.' : 'Request sent. You will be added as soon as an admin is online.'}
          </p>
        ) : (
          <button type="button" className="rw-btn rw-btn--primary rw-btn--lg" disabled={status === 'busy'} onClick={() => void join()}>
            <Icon name="userPlus" size={16} />
            {invite.joinApproval ? 'Ask to join' : 'Join'}
          </button>
        )}
        <p className="cf-fineprint">Messages here are end-to-end encrypted. You will see what is sent after you join, not earlier history.</p>
      </div>
    </div>
  );
}
