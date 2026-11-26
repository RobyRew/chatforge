import type { PublicProfile } from '@chatforge/types';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { signIn } from '../../lib/authClient';
import { chatClient } from '../../lib/chatClient';
import { contactsStore, useContacts } from '../../lib/contacts';
import { useMe } from '../../lib/useMe';
import { Loading, Notice } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Avatar } from './Avatar';

/** A profile link (`/u/<handle>`): who the person is, and buttons to message them or save them. */
export function ProfilePage(): ReactNode {
  const { handle } = useParams({ from: '/u/$handle' });
  const { me, loading } = useMe();
  const navigate = useNavigate();
  const { contacts } = useContacts();
  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!me) return;
    api.chat
      .profile(handle)
      .then(setProfile)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [me, handle]);

  if (loading) return <div className="cf-page"><Loading /></div>;
  if (!me) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice icon="contact" title={`@${handle} on ChatForge`} actions={<button type="button" className="rw-btn rw-btn--primary rw-btn--lg" onClick={() => signIn()}>Sign in to message them</button>}>
          Sign in or create an account to start an end-to-end encrypted chat.
        </Notice>
      </div>
    );
  }
  if (error) return <div className="cf-page cf-page--narrow"><Notice icon="alert" title="Not found">{error}</Notice></div>;
  if (!profile) return <div className="cf-page"><Loading /></div>;

  const isMe = profile.id === me.id;
  const saved = contacts.some((c) => c.id === profile.id);
  const message = async (): Promise<void> => {
    setBusy(true);
    try {
      await chatClient.newChat(`@${profile.username}`);
      void navigate({ to: '/chat' });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cf-page cf-page--narrow">
      <div className="cf-joincard">
        <Avatar image={profile.image} label={profile.name ?? profile.username} size={96} />
        <h1 className="cf-joincard__title">{profile.name ?? `@${profile.username}`}</h1>
        <p className="cf-joincard__sub">@{profile.username}</p>
        {(profile.statusEmoji || profile.statusText) && (
          <p className="cf-joincard__desc">
            {profile.statusEmoji} {profile.statusText}
          </p>
        )}
        {profile.bio && <p className="cf-joincard__desc">{profile.bio}</p>}
        {!isMe && (
          <div className="cf-form__actions">
            {!saved && (
              <button type="button" className="rw-btn" disabled={busy} onClick={() => void contactsStore.save(`@${profile.username}`).catch(() => undefined)}>
                <Icon name="star" size={16} />
                Save contact
              </button>
            )}
            <button type="button" className="rw-btn rw-btn--primary" disabled={busy} onClick={() => void message()}>
              <Icon name="message" size={16} />
              Message
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
