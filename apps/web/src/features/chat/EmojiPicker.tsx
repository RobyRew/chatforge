import { useMemo, useRef, useState, type ReactNode } from 'react';
import { EMOJI_GROUPS, recentEmoji, rememberEmoji, searchEmoji } from '../../lib/emoji';
import { Sheet } from '../../ui/Sheet';

/**
 * An emoji grid in a sheet: search, recently used, then the groups. Opens at an anchor (a button) or a pointer
 * position on wide screens and as a bottom sheet on phones, like every other menu here.
 */
export function EmojiPicker({
  onPick,
  onClose,
  anchor,
  at,
  label = 'Choose an emoji',
}: {
  onPick: (emoji: string) => void;
  onClose: () => void;
  anchor?: HTMLElement | null;
  at?: { x: number; y: number };
  label?: string;
}): ReactNode {
  const [query, setQuery] = useState('');
  const recent = useMemo(() => recentEmoji(), []);
  const found = useMemo(() => searchEmoji(query), [query]);
  const body = useRef<HTMLDivElement>(null);

  const pick = (e: string): void => {
    rememberEmoji(e);
    onPick(e);
  };

  const grid = (items: string[], key: string): ReactNode => (
    <div className="cf-emoji__grid" key={key}>
      {items.map((e) => (
        <button key={e} type="button" className="cf-emoji__btn" onClick={() => pick(e)} aria-label={e}>
          {e}
        </button>
      ))}
    </div>
  );

  return (
    <Sheet label={label} onClose={onClose} {...(anchor ? { anchor } : {})} {...(at ? { at } : {})} width={340}>
      <div className="cf-emoji">
        <input
          className="rw-field cf-emoji__search"
          type="search"
          placeholder="Search emoji"
          aria-label="Search emoji"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          data-autofocus
        />
        {!query && (
          <div className="cf-emoji__tabs" role="tablist" aria-label="Emoji groups">
            {EMOJI_GROUPS.map((group) => (
              <button
                key={group.id}
                type="button"
                className="cf-emoji__tab"
                title={group.label}
                aria-label={group.label}
                onClick={() => {
                  const box = body.current;
                  const target = box?.querySelector<HTMLElement>(`[data-group="${group.id}"]`);
                  if (box && target) box.scrollTop = target.offsetTop - box.offsetTop;
                }}
              >
                {group.icon}
              </button>
            ))}
          </div>
        )}
        <div className="cf-emoji__body" ref={body}>
          {query ? (
            found.length ? (
              grid(found, 'found')
            ) : (
              <p className="cf-emoji__none">No emoji match “{query}”.</p>
            )
          ) : (
            <>
              {recent.length > 0 && (
                <section>
                  <h3 className="cf-emoji__head">Recently used</h3>
                  {grid(recent, 'recent')}
                </section>
              )}
              {EMOJI_GROUPS.map((group) => (
                <section key={group.id} data-group={group.id}>
                  <h3 className="cf-emoji__head">{group.label}</h3>
                  {grid(
                    group.items.map(([e]) => e),
                    group.id,
                  )}
                </section>
              ))}
            </>
          )}
        </div>
      </div>
    </Sheet>
  );
}
