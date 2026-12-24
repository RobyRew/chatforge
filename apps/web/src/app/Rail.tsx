import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useRef, useState, type ReactNode } from 'react';
import { SignOutSheet } from '../features/auth/SignOutSheet';
import { ADMIN_SECTIONS } from '../features/admin/registry';
import { Avatar } from '../features/chat/Avatar';
import { totalUnread } from '../features/chat/ConversationList';
import { ACCOUNT_URL, signIn } from '../lib/authClient';
import { chatClient } from '../lib/chatClient';
import { useThemePreference, type ThemePreference } from '../lib/theme';
import { wasSignedIn } from '../lib/session';
import { useMe } from '../lib/useMe';
import { useChat } from '../features/chat/useChat';
import { Icon, type IconName } from '../ui/Icon';
import { Menu, Sheet, type MenuEntry } from '../ui/Sheet';

/** The router marks a link current by itself when its path is part of the address; here only the page itself is. */
const EXACT = { exact: true } as const;

const THEMES: Array<{ id: ThemePreference; label: string; short: string; icon: IconName }> = [
  { id: 'system', label: 'Match the system', short: 'Auto', icon: 'monitor' },
  { id: 'light', label: 'Light', short: 'Light', icon: 'sun' },
  { id: 'dark', label: 'Dark', short: 'Dark', icon: 'moon' },
];

/**
 * The app's one navigation: a labelled rail down the left side on wide screens, a tab bar along the bottom on
 * phones, from the same markup. Chats, Contacts and Vault are the lists of the chat page (`/chat?list=…`), so they
 * no longer need a second row of tabs inside it. What does not fit five phone tabs (Overview, Settings, Admin) is
 * in the account menu.
 */
export function Rail({ onShortcuts }: { onShortcuts: () => void }): ReactNode {
  const { me, loading } = useMe();
  // While the session is read, the links of the last answer: the bar does not change shape on every load.
  const inside = !!me || (loading && wasSignedIn());
  const state = useChat(me);
  const { pathname, search } = useRouterState({ select: (s) => ({ pathname: s.location.pathname, search: s.location.search as { list?: string } }), structuralSharing: true });
  // Server-computed permissions decide which links show; the API still enforces every action regardless.
  const canAdmin = !!me && ADMIN_SECTIONS.some((s) => me.permissions.includes(s.permission));
  const unread = me ? totalUnread(state) : 0;
  const onChat = pathname === '/chat';
  const list = onChat ? (search.list ?? 'chats') : null;

  return (
    <nav className="cf-rail" aria-label="Main">
      <Link to="/" activeOptions={EXACT} className="cf-rail__brand" aria-label="ChatForge, home">
        <BrandMark />
      </Link>
      <ul className="cf-rail__list">
        <li>
          <Link to="/chat" search={{}} activeOptions={EXACT} className="cf-rail__item" data-on={list === 'chats' || undefined} aria-current={list === 'chats' ? 'page' : undefined}>
            <span className="cf-rail__icon">
              <Icon name="message" size={21} />
              {unread > 0 && (
                <span className="cf-badge" aria-label={`${unread} unread`}>
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </span>
            {inside ? 'Chats' : 'Chat'}
          </Link>
        </li>
        {inside && (
          <>
            <li>
              <Link to="/chat" search={{ list: 'contacts' }} activeOptions={EXACT} className="cf-rail__item" data-on={list === 'contacts' || undefined} aria-current={list === 'contacts' ? 'page' : undefined}>
                <span className="cf-rail__icon">
                  <Icon name="contact" size={21} />
                </span>
                Contacts
              </Link>
            </li>
            <li>
              <Link to="/chat" search={{ list: 'vault' }} activeOptions={EXACT} className="cf-rail__item" data-on={list === 'vault' || undefined} aria-current={list === 'vault' ? 'page' : undefined}>
                <span className="cf-rail__icon">
                  <Icon name="lock" size={21} />
                </span>
                Vault
              </Link>
            </li>
          </>
        )}
        <RailLink to="/" icon="swap" label="Convert" on={pathname === '/'} />
      </ul>
      <ul className="cf-rail__list cf-rail__foot">
        {inside && (
          <>
            <RailLink to="/dashboard" icon="grid" label="Overview" on={pathname === '/dashboard'} wideOnly />
            {canAdmin && <RailLink to="/admin" icon="shield" label="Admin" on={pathname === '/admin'} wideOnly />}
            <RailLink to="/settings" icon="sliders" label="Settings" on={pathname === '/settings'} wideOnly />
          </>
        )}
        <li>
          {me ? (
            <AccountButton email={me.email} name={me.name} userId={me.id} canAdmin={canAdmin} onShortcuts={onShortcuts} at={pathname === '/account' ? 'here' : ['/settings', '/admin', '/dashboard'].includes(pathname) ? 'inside' : undefined} />
          ) : loading ? (
            // Neither signed in nor out yet: hold the place instead of offering "Sign in" to someone who is.
            <span className="cf-rail__item is-wait" aria-hidden="true">
              <span className="cf-rail__icon" />
            </span>
          ) : (
            <button type="button" className="cf-rail__item" onClick={() => signIn()}>
              <span className="cf-rail__icon">
                <Icon name="contact" size={21} />
              </span>
              Sign in
            </button>
          )}
        </li>
      </ul>
    </nav>
  );
}

function RailLink({ to, icon, label, on, wideOnly }: { to: '/' | '/dashboard' | '/admin' | '/settings'; icon: IconName; label: string; on: boolean; wideOnly?: boolean }): ReactNode {
  return (
    <li className={wideOnly ? 'cf-rail__wide' : undefined}>
      <Link to={to} activeOptions={EXACT} className="cf-rail__item" data-on={on || undefined} aria-current={on ? 'page' : undefined}>
        <span className="cf-rail__icon">
          <Icon name={icon} size={21} />
        </span>
        {label}
      </Link>
    </li>
  );
}

/** The ChatForge mark: a speech bubble closed like a seal. */
export function BrandMark({ size = 34 }: { size?: number }): ReactNode {
  return (
    <span className="cf-mark" style={{ width: size, height: size }} aria-hidden="true">
      <Icon name="message" size={Math.round(size * 0.56)} />
    </span>
  );
}

/**
 * Auto · Light · Dark, shared with the converter element. Clicks are handled by @robyrew/ui's initThemeControls()
 * through `data-rw-theme-set` (see lib/theme.ts).
 */
export function ThemeSwitch(): ReactNode {
  const pref = useThemePreference();
  return (
    <div className="cf-theme" role="radiogroup" aria-label="Theme">
      {THEMES.map((t) => (
        <button key={t.id} type="button" role="radio" aria-checked={pref === t.id} data-rw-theme-set={t.id} title={t.label}>
          <Icon name={t.icon} size={16} />
          <span>{t.short}</span>
        </button>
      ))}
    </div>
  );
}

/** The signed-in person: their initials, opening the account menu (theme, pages, sign out). */
function AccountButton({ email, name, userId, canAdmin, at, onShortcuts }: { email: string; name?: string; userId: string; canAdmin: boolean; at?: 'here' | 'inside' | undefined; onShortcuts: () => void }): ReactNode {
  const navigate = useNavigate();
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const label = name?.trim() || email;
  const image = chatClient.getState().profiles[userId]?.image;
  const entries: MenuEntry[] = [
    { label: 'Overview', icon: 'grid', onSelect: () => void navigate({ to: '/dashboard' }) },
    { label: 'Settings', icon: 'sliders', onSelect: () => void navigate({ to: '/settings' }) },
    canAdmin && { label: 'Admin', icon: 'shield', onSelect: () => void navigate({ to: '/admin' }) },
    { label: 'Account', icon: 'contact', onSelect: () => void navigate({ to: '/account' }) },
    { label: 'Password and passkeys', icon: 'external', hint: `Opens ${new URL(ACCOUNT_URL, location.href).host}`, onSelect: () => window.open(ACCOUNT_URL, '_blank', 'noopener') },
    { label: 'Keyboard shortcuts', icon: 'keyboard', onSelect: onShortcuts },
    'separator',
    { label: 'Sign out', icon: 'logOut', danger: true, onSelect: () => setSigningOut(true) },
  ];
  return (
    <>
      <button ref={button} type="button" className="cf-rail__item cf-rail__me" data-menu={menu || undefined} data-on={at} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(true)} title={email}>
        <span className="cf-rail__icon">
          <Avatar image={image} label={label} size={30} />
        </span>
        You
      </button>
      {menu && (
        <Sheet label="Account" anchor={button.current} side width={272} onClose={() => setMenu(false)}>
          <Menu
            label="Account"
            onClose={() => setMenu(false)}
            header={
              <div className="cf-menu__top">
                <div className="cf-menu__who">
                  <Avatar image={image} label={label} size={36} />
                  <span>
                    <strong>{label}</strong>
                    {label !== email && <small>{email}</small>}
                  </span>
                </div>
                <ThemeSwitch />
              </div>
            }
            entries={entries}
          />
        </Sheet>
      )}
      {signingOut && <SignOutSheet userId={userId} onClose={() => setSigningOut(false)} />}
    </>
  );
}
