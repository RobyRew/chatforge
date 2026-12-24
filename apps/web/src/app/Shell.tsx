import { Link, Outlet } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { ChatRuntime } from '../features/chat/ChatRuntime';
import { Icon } from '../ui/Icon';
import { CommandPalette } from './CommandPalette';
import { Rail } from './Rail';
import { isTyping, ShortcutsSheet } from './Shortcuts';

const SOURCE_URL = 'https://github.com/RobyRew/chatforge';

/** The frame around every page: the rail (a tab bar on phones), the page, and what can open from anywhere. */
export function Shell(): ReactNode {
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((v) => !v);
      } else if (e.key === '?' && !e.metaKey && !e.ctrlKey && !isTyping(e.target) && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        setShortcuts(true);
      }
    };
    const onOpen = (): void => setPalette(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('cf:palette', onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('cf:palette', onOpen);
    };
  }, []);

  return (
    <>
      <a className="cf-skip" href="#main">
        Skip to content
      </a>
      <Rail onShortcuts={() => setShortcuts(true)} />
      <div className="cf-frame">
        <main id="main" className="cf-main">
          <Outlet />
        </main>
        <footer className="cf-foot">
          <p className="cf-foot__privacy">
            <Icon name="shield" size={16} />
            Conversions run in your browser. Chats and saved conversations are end-to-end encrypted.
          </p>
          <nav className="cf-foot__links" aria-label="Footer">
            <Link to="/" activeOptions={{ exact: true }}>Convert</Link>
            <Link to="/chat">Chat</Link>
            <a href={SOURCE_URL} rel="noopener">
              Source code (Apache-2.0)
            </a>
          </nav>
        </footer>
      </div>
      <ChatRuntime />
      {palette && (
        <CommandPalette
          onClose={() => setPalette(false)}
          onShortcuts={() => {
            setPalette(false);
            setShortcuts(true);
          }}
        />
      )}
      {shortcuts && <ShortcutsSheet onClose={() => setShortcuts(false)} />}
    </>
  );
}
