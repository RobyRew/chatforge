import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EMOJI_GROUPS, recentEmoji, rememberEmoji, searchEmoji } from '../../lib/emoji';
import { addSticker, listStickers, onStickersChange, removeSticker, type Sticker } from '../../lib/stickers';
import { Icon } from '../../ui/Icon';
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
  onSticker,
}: {
  onPick: (emoji: string) => void;
  onClose: () => void;
  anchor?: HTMLElement | null;
  at?: { x: number; y: number };
  label?: string;
  /** With this, a Stickers tab sits next to the emoji: my stickers, sent on a tap. */
  onSticker?: (s: Sticker) => void;
}): ReactNode {
  const [tab, setTab] = useState<'emoji' | 'stickers'>('emoji');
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
      {onSticker && (
        <div className="cf-emoji__mode" role="tablist" aria-label="Emoji or stickers">
          <button type="button" role="tab" aria-selected={tab === 'emoji'} className={tab === 'emoji' ? 'is-on' : ''} onClick={() => setTab('emoji')}>
            Emoji
          </button>
          <button type="button" role="tab" aria-selected={tab === 'stickers'} className={tab === 'stickers' ? 'is-on' : ''} onClick={() => setTab('stickers')}>
            Stickers
          </button>
        </div>
      )}
      {tab === 'stickers' && onSticker ? (
        <StickerPanel onSticker={onSticker} />
      ) : (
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
      )}
    </Sheet>
  );
}

/** My stickers: tap to send, add one from a picture, remove in edit mode. Kept on this device only. */
function StickerPanel({ onSticker }: { onSticker: (s: Sticker) => void }): ReactNode {
  const [stickers, setStickers] = useState<Sticker[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    const load = (): void => void listStickers().then((s) => live && setStickers(s));
    load();
    const off = onStickersChange(load);
    return () => {
      live = false;
      off();
    };
  }, []);
  return (
    <div className="cf-stickers">
      <input
        ref={input}
        type="file"
        accept="image/png,image/webp,image/gif,image/jpeg"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          setError(null);
          void addSticker(f).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
        }}
      />
      <div className="cf-stickers__bar">
        <span>{stickers?.length ? 'My stickers' : 'No stickers yet'}</span>
        {!!stickers?.length && (
          <button type="button" className="rw-btn rw-btn--sm" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Done' : 'Edit'}
          </button>
        )}
      </div>
      {error && <p className="cf-stickers__error">{error}</p>}
      <div className="cf-stickers__grid">
        <button type="button" className="cf-stickers__add" onClick={() => input.current?.click()} aria-label="Add a sticker from a picture" title="Add a sticker from a picture">
          <Icon name="plusCircle" size={22} />
        </button>
        {(stickers ?? []).map((s) => (
          <span key={s.id} className="cf-stickers__cell">
            <button type="button" className="cf-stickers__btn" aria-label="Send this sticker" onClick={() => !editing && onSticker(s)}>
              <img src={s.dataUrl} alt="" />
            </button>
            {editing && (
              <button type="button" className="cf-stickers__remove" aria-label="Remove this sticker" onClick={() => void removeSticker(s.id)}>
                <Icon name="x" size={12} />
              </button>
            )}
          </span>
        ))}
      </div>
      {!stickers?.length && (
        <p className="cf-stickers__note">
          Make one from any picture with +, or keep one someone sends you: open its menu and choose Add to stickers. They stay on this device.
        </p>
      )}
    </div>
  );
}
