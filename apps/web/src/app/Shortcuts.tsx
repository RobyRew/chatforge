import type { ReactNode } from 'react';
import { Sheet } from '../ui/Sheet';

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = IS_MAC ? '⌘' : 'Ctrl';
const ALT = IS_MAC ? '⌥' : 'Alt';

const GROUPS: Array<{ title: string; keys: Array<[string[], string]> }> = [
  {
    title: 'Anywhere',
    keys: [
      [[MOD, 'K'], 'Go to a chat, a page or an action'],
      [['?'], 'Show these shortcuts'],
    ],
  },
  {
    title: 'In a chat',
    keys: [
      [[ALT, '↑'], 'Previous chat'],
      [[ALT, '↓'], 'Next chat'],
      [[MOD, 'F'], 'Search in this chat'],
      [[MOD, '.'], 'Show or hide chat info'],
    ],
  },
  {
    title: 'Writing',
    keys: [
      [['Enter'], 'Send'],
      [['Shift', 'Enter'], 'New line'],
      [['↑'], 'Edit your last message, in an empty field'],
      [['Esc'], 'Cancel a reply or an edit'],
      [[MOD, 'B'], 'Bold the selection'],
      [[MOD, 'I'], 'Italic'],
      [[MOD, 'E'], 'Code'],
      [[MOD, 'Shift', 'X'], 'Strikethrough'],
    ],
  },
];

export function ShortcutsSheet({ onClose }: { onClose: () => void }): ReactNode {
  return (
    <Sheet label="Keyboard shortcuts" title="Keyboard shortcuts" width={460} onClose={onClose}>
      <div className="cf-keys">
        {GROUPS.map((g) => (
          <section key={g.title}>
            <h3>{g.title}</h3>
            <dl>
              {g.keys.map(([keys, what]) => (
                <div key={what}>
                  <dt>
                    {keys.map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Sheet>
  );
}

/** Whether a key press belongs to a text field, so single-key shortcuts stay out of the way of typing. */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

/** Opens the palette from a button (the search field's ⌘K hint). */
export function openPalette(): void {
  window.dispatchEvent(new Event('cf:palette'));
}
