import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { signIn } from '../../lib/authClient';
import { useMe } from '../../lib/useMe';
import { Loading, Notice, PageHead } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { SETTINGS_SECTIONS } from './registry';

/**
 * Settings. Sections come from the registry, so adding one is a single entry there: the list, the heading and the
 * address follow. The open section is the page's hash (`/settings#privacy`), so it can be linked and Back works.
 */
export function SettingsPage(): ReactNode {
  const { me, loading, refresh } = useMe();
  const activeId = useRouterState({ select: (s) => s.location.hash });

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
          icon="sliders"
          title="Sign in to manage your settings"
          actions={
            <button type="button" className="rw-btn rw-btn--primary" onClick={() => signIn()}>
              Sign in
            </button>
          }
        />
      </div>
    );
  }

  const active = SETTINGS_SECTIONS.find((s) => s.id === activeId) ?? SETTINGS_SECTIONS[0]!;

  return (
    <div className="cf-page">
      <PageHead title="Settings" />

      <div className="cf-settings">
        <nav aria-label="Settings sections" className="cf-settings__nav">
          {SETTINGS_SECTIONS.map((s) => (
            <Link key={s.id} to="/settings" hash={s.id} hashScrollIntoView={false} activeOptions={{ includeHash: true }} resetScroll={false} aria-current={s.id === active.id ? 'page' : undefined} className="cf-settings__link">
              <Icon name={s.icon} size={18} />
              {s.label}
            </Link>
          ))}
        </nav>

        <div className="cf-settings__cards">
          <header className="cf-settings__head">
            <h2>{active.label}</h2>
            <p>{active.description}</p>
          </header>
          {active.Cards.map((Card, i) => (
            <Card key={`${active.id}-${i}`} me={me} onSaved={refresh} />
          ))}
        </div>
      </div>
    </div>
  );
}
