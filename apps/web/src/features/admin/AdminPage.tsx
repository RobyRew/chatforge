import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { signIn } from '../../lib/authClient';
import { useMe } from '../../lib/useMe';
import { Loading, Notice, PageHead } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { ADMIN_SECTIONS } from './registry';

export function AdminPage(): ReactNode {
  const { me, loading } = useMe();
  const active = useRouterState({ select: (s) => s.location.hash });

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
          icon="shield"
          title="Sign in to open the admin console"
          actions={
            <button type="button" className="rw-btn rw-btn--primary" onClick={() => signIn()}>
              Sign in
            </button>
          }
        />
      </div>
    );
  }

  const sections = ADMIN_SECTIONS.filter((s) => me.permissions.includes(s.permission));
  if (!sections.length) {
    return (
      <div className="cf-page cf-page--narrow">
        <Notice icon="shield" title="No access">
          Your account doesn’t have access to the admin console.
        </Notice>
      </div>
    );
  }

  const current = sections.find((s) => s.id === active) ?? sections[0]!;
  const Active = current.Component;

  return (
    <div className="cf-page cf-page--wide">
      <PageHead title="Admin" />
      <div className="cf-settings">
        <nav aria-label="Admin sections" className="cf-settings__nav">
          {sections.map((x) => (
            <Link key={x.id} to="/admin" hash={x.id} hashScrollIntoView={false} activeOptions={{ includeHash: true }} resetScroll={false} aria-current={x.id === current.id ? 'page' : undefined} className="cf-settings__link">
              <Icon name={x.icon} size={18} />
              {x.label}
            </Link>
          ))}
        </nav>
        <div className="cf-settings__cards">
          <Active me={me} />
        </div>
      </div>
    </div>
  );
}
