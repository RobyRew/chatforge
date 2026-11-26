import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { fold } from '../../lib/chatSearch';
import { emojiOnlyCount, parseMessage, type Inline } from '../../lib/markdown';

export interface MentionInfo {
  label: string;
  isMe: boolean;
}

/**
 * A message's text with its formatting: React elements built from the parsed tree, never HTML, so markup a peer
 * types cannot inject anything. Links open in a new tab with no referrer; mentions of members are highlighted (more
 * strongly when they mention me); `highlight` marks search matches.
 */
export function MessageText({
  text,
  resolveMention,
  highlight,
  className = 'cf-bubble__text',
}: {
  text: string;
  resolveMention?: (handle: string) => MentionInfo | null;
  highlight?: string;
  className?: string;
}): ReactNode {
  const blocks = useMemo(() => parseMessage(text), [text]);
  const big = useMemo(() => emojiOnlyCount(text), [text]);
  const needle = highlight ? fold(highlight.trim()) : '';

  if (big) return <p className={`${className} cf-bubble__text--emoji is-${big}`}>{text.trim()}</p>;

  return (
    <div className={className}>
      {blocks.map((b, i) =>
        b.t === 'pre' ? (
          <pre key={i} className="cf-md-pre" data-lang={b.lang}>
            <code>{b.v}</code>
          </pre>
        ) : b.t === 'quote' ? (
          <blockquote key={i} className="cf-md-quote">
            <Inlines nodes={b.c} resolveMention={resolveMention} needle={needle} />
          </blockquote>
        ) : (
          <p key={i} className="cf-md-p">
            <Inlines nodes={b.c} resolveMention={resolveMention} needle={needle} />
          </p>
        ),
      )}
    </div>
  );
}

function Inlines({ nodes, resolveMention, needle }: { nodes: Inline[]; resolveMention: ((h: string) => MentionInfo | null) | undefined; needle: string }): ReactNode {
  return (
    <>
      {nodes.map((n, i) => (
        <Fragment key={i}>{renderInline(n, resolveMention, needle)}</Fragment>
      ))}
    </>
  );
}

function renderInline(n: Inline, resolveMention: ((h: string) => MentionInfo | null) | undefined, needle: string): ReactNode {
  switch (n.t) {
    case 'text':
      return <Highlighted text={n.v} needle={needle} />;
    case 'code':
      return <code>{n.v}</code>;
    case 'link':
      return (
        <a href={n.href} target="_blank" rel="noopener noreferrer nofollow">
          <Highlighted text={n.v} needle={needle} />
        </a>
      );
    case 'mention': {
      const who = resolveMention?.(n.handle);
      if (!who) return `@${n.handle}`;
      return (
        <span className={`cf-mention${who.isMe ? ' is-me' : ''}`} title={who.label}>
          @{n.handle}
        </span>
      );
    }
    case 'spoiler':
      return <Spoiler>{<Inlines nodes={n.c} resolveMention={resolveMention} needle={needle} />}</Spoiler>;
    case 'bold':
      return (
        <strong>
          <Inlines nodes={n.c} resolveMention={resolveMention} needle={needle} />
        </strong>
      );
    case 'italic':
      return (
        <em>
          <Inlines nodes={n.c} resolveMention={resolveMention} needle={needle} />
        </em>
      );
    case 'underline':
      return (
        <u>
          <Inlines nodes={n.c} resolveMention={resolveMention} needle={needle} />
        </u>
      );
    case 'strike':
      return (
        <s>
          <Inlines nodes={n.c} resolveMention={resolveMention} needle={needle} />
        </s>
      );
  }
}

/** Hidden until tapped, as in Telegram and Discord; tapping again hides it. */
function Spoiler({ children }: { children: ReactNode }): ReactNode {
  const [shown, setShown] = useState(false);
  return (
    <span
      role="button"
      tabIndex={0}
      className={`cf-spoiler${shown ? ' is-shown' : ''}`}
      aria-label={shown ? undefined : 'Spoiler, tap to reveal'}
      onClick={(e) => {
        e.stopPropagation();
        setShown((s) => !s);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setShown((s) => !s);
        }
      }}
    >
      {children}
    </span>
  );
}

function Highlighted({ text, needle }: { text: string; needle: string }): ReactNode {
  if (!needle || needle.length < 2) return text;
  const hay = fold(text);
  const parts: ReactNode[] = [];
  let from = 0;
  let at = hay.indexOf(needle);
  while (at !== -1) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={at} className="cf-hit">
        {text.slice(at, at + needle.length)}
      </mark>,
    );
    from = at + needle.length;
    at = hay.indexOf(needle, from);
  }
  if (!parts.length) return text;
  if (from < text.length) parts.push(text.slice(from));
  return <>{parts}</>;
}
