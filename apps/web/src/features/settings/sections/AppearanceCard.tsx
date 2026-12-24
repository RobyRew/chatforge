import type { ReactNode } from 'react';
import { ThemeSwitch } from '../../../app/Rail';
import { setAppearance, useAppearance, type BubbleColour, type Density, type TextSize } from '../../../lib/appearance';
import { Segmented } from '../../../ui/controls';
import { Card } from '../../../ui/kit';

const COLOURS: Array<{ value: BubbleColour; label: string }> = [
  { value: 'auto', label: 'Automatic' },
  { value: 'graphite', label: 'Graphite' },
  { value: 'blue', label: 'Blue' },
  { value: 'green', label: 'Green' },
  { value: 'plum', label: 'Plum' },
  { value: 'rust', label: 'Rust' },
];

export function ThemeCard(): ReactNode {
  return (
    <Card title="Theme" description="Automatic follows your system.">
      <ThemeSwitch />
    </Card>
  );
}

/** Colour, size and spacing of the chat, with a sample that changes as they do. Kept in this browser. */
export function ChatLookCard(): ReactNode {
  const look = useAppearance();
  return (
    <Card title="Messages" description="How chats are drawn in this browser. Other people see their own choice.">
      <div className="cf-form">
        <div className="cf-preview" aria-hidden="true">
          <div className="cf-msg cf-msg--in is-last">
            <div className="cf-msg__line">
              <div className="cf-bubble">
                <p className="cf-bubble__text">Did you get the tickets?</p>
              </div>
            </div>
          </div>
          <div className="cf-msg cf-msg--out">
            <div className="cf-msg__line">
              <div className="cf-bubble">
                <p className="cf-bubble__text">Both of them, second row.</p>
              </div>
            </div>
          </div>
          <div className="cf-msg cf-msg--out is-cont is-last">
            <div className="cf-msg__line">
              <div className="cf-bubble">
                <p className="cf-bubble__text">See you there at eight</p>
              </div>
            </div>
          </div>
        </div>
        <div className="cf-optrow">
          <span id="bubble-colour">Colour of my messages</span>
          <div className="cf-swatches" role="radiogroup" aria-labelledby="bubble-colour">
            {COLOURS.map((c) => (
              <button
                key={c.value}
                type="button"
                role="radio"
                aria-checked={look.bubble === c.value}
                className="cf-swatch"
                data-bubble={c.value}
                title={c.value === 'auto' ? 'Graphite in the dark theme, blue in the light one' : undefined}
                onClick={() => setAppearance({ bubble: c.value })}
              >
                <span aria-hidden="true" />
                {c.label}
              </button>
            ))}
          </div>
        </div>
        <div className="cf-optrow">
          <span>Text size</span>
          <Segmented<TextSize>
            label="Text size"
            value={look.text}
            onChange={(text) => setAppearance({ text })}
            options={[
              { value: 'small', label: 'Small' },
              { value: 'normal', label: 'Normal' },
              { value: 'large', label: 'Large' },
              { value: 'larger', label: 'Larger' },
            ]}
          />
        </div>
        <div className="cf-optrow">
          <span>Spacing</span>
          <Segmented<Density>
            label="Spacing"
            value={look.density}
            onChange={(density) => setAppearance({ density })}
            options={[
              { value: 'comfortable', label: 'Comfortable' },
              { value: 'compact', label: 'Compact' },
            ]}
          />
        </div>
      </div>
    </Card>
  );
}
