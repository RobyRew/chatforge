import type { ConversationSummary } from '@chatforge/types';
import { useState, type ReactNode } from 'react';
import { downloadExport, EXPORT_CHOICES, toCanonical, type ExportPerson } from '../../lib/chatExport';
import type { UiMessage } from '../../lib/chatClient';
import { resolveSaveMode, saveConversationToVault } from '../../lib/vault';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';

/**
 * Take this chat out of ChatForge: download it in a format another app (or the converter) reads, or keep a copy in
 * the Vault. Built from this device's decrypted messages; attachments are listed, not included.
 */
export function ExportSheet({
  conversation,
  title,
  messages,
  me,
  people,
  onClose,
}: {
  conversation: ConversationSummary;
  title: string;
  messages: UiMessage[];
  me: ExportPerson;
  people: ExportPerson[];
  onClose: () => void;
}): ReactNode {
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const build = () => toCanonical(conversation, title, messages, me, people);

  const run = async (key: string, fn: () => Promise<string>): Promise<void> => {
    setBusy(key);
    setError(null);
    setDone(null);
    try {
      setDone(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet label="Export chat" title="Export chat" onClose={onClose} width={420}>
      <div className="cf-optlist">
        <p className="cf-form__note">
          {messages.filter((m) => m.seq !== null).length} messages on this device. Files are listed but not included: they stay encrypted on the server.
        </p>
        {EXPORT_CHOICES.map((c) => (
          <button key={c.format} type="button" className="cf-optlist__row" disabled={!!busy} onClick={() => void run(c.format, async () => (await downloadExport(build(), c.format), `Downloaded as ${c.label}.`))}>
            <span className="cf-optlist__text">
              <strong>{c.label}</strong>
              <small>{c.hint}</small>
            </span>
            {busy === c.format ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name="download" size={16} />}
          </button>
        ))}
        <button
          type="button"
          className="cf-optlist__row"
          disabled={!!busy}
          onClick={() =>
            void run('vault', async () => {
              const { mode, locked } = await resolveSaveMode();
              if (locked) throw new Error('Unlock your Vault passphrase in Settings → Vault first.');
              await saveConversationToVault(build(), mode);
              return 'Saved to your Vault.';
            })
          }
        >
          <span className="cf-optlist__text">
            <strong>Save to Vault</strong>
            <small>An encrypted copy you can open later, even after messages disappear</small>
          </span>
          {busy === 'vault' ? <span className="cf-spinner" aria-hidden="true" /> : <Icon name="lock" size={16} />}
        </button>
        {done && <p className="cf-form__note is-ok">{done}</p>}
        {error && (
          <p className="cf-form__error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}
