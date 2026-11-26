import { useRef, useState, type ReactNode } from 'react';
import { createBackup, inspectBackup, MIN_PASSPHRASE, restoreBackup } from '../../../lib/backup';
import { Card, ErrorText, ui } from '../../../ui/kit';
import type { SettingsSectionProps } from '../registry';

/**
 * Back up this browser's chats into an encrypted file, or restore one to move them here. Chat keys and history live
 * only on the device, so this is the way to keep them when changing browser or computer.
 */
export function BackupCard({ me }: SettingsSectionProps): ReactNode {
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [restorePass, setRestorePass] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setInfo(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const backup = (): Promise<void> =>
    run(async () => {
      if (pass !== pass2) throw new Error('The two passphrases are not the same.');
      const blob = await createBackup(me.id, pass);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chatforge-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setPass('');
      setPass2('');
      setInfo('Backup downloaded. Keep the file and the passphrase: without the passphrase it cannot be opened, by anyone.');
    });

  const restore = (): Promise<void> =>
    run(async () => {
      if (!file) return;
      const head = await inspectBackup(file);
      if (
        !window.confirm(
          `Replace the chats in this browser with the backup from ${new Date(head.createdAt).toLocaleString()}? This browser becomes the device the backup came from: stop using that one for chat, or the two stop decrypting each other's messages. To chat in both, link this browser as a new device instead (Devices, above).`,
        )
      )
        return;
      await restoreBackup(me.id, file, restorePass);
      location.reload();
    });

  return (
    <Card
      icon="archive"
      title="Chat backup and transfer"
      description="Your chat keys and history exist only in this browser. A backup is one encrypted file you keep; restore it to move this device, history included, to another browser."
    >
      <div className="cf-backup">
        <form
          className="cf-form"
          onSubmit={(e) => {
            e.preventDefault();
            void backup();
          }}
        >
          <strong>Create a backup</strong>
          <input className={ui.field} type="password" autoComplete="new-password" placeholder={`Passphrase (${MIN_PASSPHRASE}+ characters)`} value={pass} onChange={(e) => setPass(e.target.value)} />
          <input className={ui.field} type="password" autoComplete="new-password" placeholder="Passphrase again" value={pass2} onChange={(e) => setPass2(e.target.value)} />
          <button type="submit" className={`${ui.btn} ${ui.primary}`} disabled={busy || pass.length < MIN_PASSPHRASE}>
            Download encrypted backup
          </button>
        </form>
        <form
          className="cf-form"
          onSubmit={(e) => {
            e.preventDefault();
            void restore();
          }}
        >
          <strong>Restore a backup</strong>
          <input ref={input} type="file" accept="application/json,.json" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <input className={ui.field} type="password" autoComplete="current-password" placeholder="The backup's passphrase" value={restorePass} onChange={(e) => setRestorePass(e.target.value)} />
          <button type="submit" className={`${ui.btn} ${ui.danger}`} disabled={busy || !file || !restorePass}>
            Restore here
          </button>
        </form>
      </div>
      {info && <p className="cf-form__note is-ok">{info}</p>}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
